import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { observeClaimEffect } from "./adapters/tasks/index.ts";
import {
	type AdmissionStore,
	type ReservationRef,
	cancelAdmission,
	readAdmission,
	settleAdmission,
} from "./admission/index.ts";
import { admissionValue, evidenceDigest, matchesReservation } from "./admission/index.ts";
import { runnerIdentity, syncDirectoryEntries } from "./attempts.ts";
import { bandEnv } from "./environment.ts";
import { EventLog } from "./events.ts";
import { type LockHandle, tryLock } from "./lock.ts";
import { itemLockPath } from "./resolution-store.ts";
import { projectResolution } from "./resolution.ts";
import { readResolution } from "./resolve.ts";
import { localExecutionSettled, stopAttemptUnits } from "./scopes.ts";
import { reviewCapacity } from "./sweep.ts";
import { TasksCli, runCommand } from "./tasks-cli.ts";

export type SettlementDeps = {
	env: NodeJS.ProcessEnv;
	tasksBin: string;
	stopUnits?: typeof stopAttemptUnits;
};

/** The item is held by the caller. Lock the attempt before observing effects, then commit against this scan. */
export async function settleUnderItem(
	store: AdmissionStore,
	ref: ReservationRef,
	d: SettlementDeps,
	item: LockHandle,
	executionOnly = false,
) {
	let basis = admissionValue(readAdmission(store));
	const held = basis.reservations.get(ref.attempt);
	if (!held || ref.sequence !== held.ref.sequence || ref.namespace !== store.namespace)
		throw Error("admission generation mismatch");
	if (!held.executionHeld && !held.reviewHeld) return held;
	const { source } = held.binding;
	if (item.path !== itemLockPath(store.attempts, source)) throw Error("wrong settlement item lock");
	const dir = join(store.attempts, ref.attempt);
	const lock = tryLock(join(dir, "lock"), { existing: true });
	if (!lock) throw Error("attempt locked; retry settlement");
	try {
		const log = new EventLog(join(dir, "events.jsonl"));
		const { events, tornTail } = log.read();
		const created = events[0];
		if (
			tornTail ||
			!matchesReservation(events, held) ||
			events.filter((e) => e.type === "ended").length !== (executionOnly ? 0 : 1) ||
			events.some((e) => e.type === "torn-tail-dropped") ||
			typeof created.root !== "string"
		)
			throw Error("admission settlement needs intact ended history");
		const requests = events.filter((e) => e.type === "cancel-requested");
		if (requests.length) {
			const evidence = { record: `attempt:${ref.attempt}:cancel-requested`, digest: evidenceDigest(requests[0]) };
			const operatorEvidence = {
				record: `operator:cancel:${ref.attempt}`,
				digest: evidenceDigest({ attempt: ref.attempt, reservation: ref }),
			};
			if (
				requests.length !== 1 ||
				evidenceDigest(requests[0].reservation) !== evidenceDigest(ref) ||
				(held.cancel &&
					evidenceDigest(held.cancel) !== evidenceDigest(evidence) &&
					evidenceDigest(held.cancel) !== evidenceDigest(operatorEvidence))
			)
				throw Error("cancellation binding mismatch");
			if (!held.cancel) {
				admissionValue(cancelAdmission(store, basis, ref, evidence));
				basis = admissionValue(readAdmission(store));
			}
		}
		const safeEnv = bandEnv(d.env);
		const manager = await (d.stopUnits ?? stopAttemptUnits)(ref.attempt, safeEnv);
		const runner = runnerIdentity();
		const latestHeld = basis.reservations.get(ref.attempt) ?? held;
		const consumedUnits = latestHeld.revision
			? latestHeld.revision.launches.filter((l) => l.consumed !== null).map((l) => l.unit)
			: [];
		const revisionDrained =
			!latestHeld.revision || latestHeld.revision.launches.every((l) => !l.consumed || l.drained !== null);
		const execution = revisionDrained && localExecutionSettled(events, runner, true, consumedUnits);
		let effect: "unknown" | "owned" | "settled" | "untouched" = "unknown";
		let sourceEvidence: unknown = null;
		let countsReview: boolean | "unknown" = "unknown";
		const hasIntent = events.some((e) => e.type === "claiming");
		const reserved = events.filter((e) => e.type === "reserved");
		const admitted = reserved.length === 1 && evidenceDigest(reserved[0].reservation) === evidenceDigest(ref);
		const beforeEffects = events.every(
			(e) =>
				[
					"created",
					"state",
					"retry-admission",
					"reserved",
					"preflight-intent",
					"preflight",
					"control-intent",
					"control-ended",
					"eligibility",
					"input",
					"scope",
					"scope-ended",
					"cancel-requested",
					"cancel-unconfirmed",
					"error",
					"admission-freshness",
					"cleanup-failed",
					"ended",
					"terminal-subject",
					"recovery-started",
				].includes(e.type) &&
				(e.type !== "scope" || e.role === "probe") &&
				(e.type !== "state" || e.state === "preparing"),
		);
		if (
			!hasIntent &&
			beforeEffects &&
			(admitted || (!reserved.length && !events.some((e) => ["preflight", "scope", "eligibility"].includes(e.type))))
		)
			effect = "untouched";
		if (!executionOnly && hasIntent && admitted) {
			try {
				const tasks = new TasksCli({ bin: d.tasksBin, cwd: created.root, env: safeEnv });
				const record = join(await tasks.projectRecords(source.project), "tasks", `${source.ref}.md`);
				const observed = observeClaimEffect({
					events,
					taskId: source.ref,
					attempt: ref.attempt,
					reservation: ref,
					itemLock: item,
					expectedLock: item.path,
					current: await tasks.showNoFetch(source.ref),
					basis: tasks.claimBasis(record),
				});
				effect = observed.state;
				sourceEvidence = observed.evidence;
				if (effect === "settled") {
					const input = await readResolution(source, {
						attemptsRoot: store.attempts,
						tasksBin: d.tasksBin,
						callerCwd: created.root,
						env: safeEnv,
						run: runCommand(safeEnv),
						action: typeof created.kind === "string" ? created.kind : null,
					});
					const resolution = projectResolution(input);
					const current = resolution.attempts.find((a) => a.id === ref.attempt);
					const capacity = reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: store.config.reviewCap });
					if (
						!capacity.lower_bound &&
						input.task?.park?.session === `band:${ref.attempt}` &&
						!input.task.claim &&
						current
					)
						countsReview = current.countsReview;
				}
			} catch {
				/* Unreadable source evidence retains review independently of confirmed local termination. */
			}
		}
		const releaseExecution = held.executionHeld && execution;
		const writes = events.filter((e) => e.type === "source-write-intent");
		const writesConfirmed = writes.every(
			(w, index) =>
				w.ordinal === index + 1 &&
				events
					.slice(events.indexOf(w) + 1)
					.filter(
						(e) =>
							e.type === "reported" &&
							e.ordinal === w.ordinal &&
							e.ref === w.ref &&
							e.write === w.kind &&
							(w.kind === "note" ? e.text === w.text : w.kind === "park" && e.next === w.next && e.reason === w.reason),
					).length === 1,
		);
		const releaseReview =
			held.reviewHeld &&
			!executionOnly &&
			execution &&
			writesConfirmed &&
			(effect === "untouched" || (effect === "settled" && countsReview !== "unknown"));
		if (!releaseExecution && !releaseReview) return held;
		const file = new EventLog(join(dir, "admission-evidence.jsonl"));
		const existed = existsSync(file.path);
		const bytes = readFileSync(log.path);
		const observation = file.append("settlement-observed", {
			ref,
			execution,
			manager,
			host: runner.host,
			bootId: runner.bootId,
			effect,
			sourceEvidence,
			countsReview,
			eventsLength: bytes.length,
			eventsDigest: createHash("sha256").update(bytes).digest("hex"),
		});
		if (!existed) syncDirectoryEntries(dir);
		const evidence = { record: `attempt:${ref.attempt}:admission-evidence.jsonl`, digest: evidenceDigest(observation) };
		return admissionValue(
			settleAdmission(store, basis, ref, {
				execution: releaseExecution ? evidence : null,
				review: releaseReview ? evidence : null,
			}),
		);
	} finally {
		lock.release();
	}
}
