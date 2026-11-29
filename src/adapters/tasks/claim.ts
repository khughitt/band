import { createHash } from "node:crypto";
import { fstatSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ReservationRef, resumePublication, startPublication } from "../../admission/index.ts";
import type { Attempt } from "../../attempts.ts";
import type { BandEvent, EventLog } from "../../events.ts";
import type { LockHandle } from "../../lock.ts";
import { canonicalJson } from "../../request.ts";
import { NoFetchUnsupported, type TaskShow, type TasksCli, TasksError } from "../../tasks-cli.ts";
import type { ClaimBasis, QualifiedWriter } from "../../tasks-fence.ts";

export function claimStateDigest(show: TaskShow): string {
	return createHash("sha256")
		.update(canonicalJson({ task: show.task, claim: show.claim, park: show.park }))
		.digest("hex");
}

type FencedClaim = {
	itemLock: LockHandle;
	writer: QualifiedWriter;
	basis: ClaimBasis;
	stateDigest: string;
	reservation: ReservationRef | null;
};

/** Caller holds the canonical item lock. Only the writer's bound result proves publication. */
export function observeClaimEffect(i: {
	events: BandEvent[];
	taskId: string;
	attempt: string;
	reservation: ReservationRef | null;
	itemLock: LockHandle;
	expectedLock: string;
	current: TaskShow;
	basis: ClaimBasis;
}): { state: "unknown" | "owned" | "settled" | "untouched"; evidence: { record: string; digest: string } | null } {
	const unknown = { state: "unknown" as const, evidence: null };
	const session = `band:${i.attempt}`;
	if (i.expectedLock !== i.itemLock.path || i.current.task.id !== i.taskId) return unknown;
	const linked = i.itemLock.withDescriptor((fd) => {
		const held = fstatSync(fd, { bigint: true });
		const path = statSync(i.expectedLock, { bigint: true });
		return held.dev === path.dev && held.ino === path.ino;
	});
	if (!linked) return unknown;
	const verified = startPublication(i.events, i.attempt, i.taskId, i.basis.record, i.reservation);
	if (!verified) return unknown;
	const { intent, result, outcome } = verified;
	const digest = claimStateDigest(i.current);
	const qEv = i.events.find(
		(e) => e.type === "question" && e.round === 1 && e.attempt === i.attempt && typeof e.parkNextStep === "string",
	);
	const consultationPark =
		!i.current.claim &&
		i.current.park?.session === session &&
		(i.current.park.reason === "decision" ||
			(qEv !== undefined && i.current.park.waiting_on === "agent" && i.current.park.next_step === qEv.parkNextStep));
	const terminalPark = !i.current.claim && i.current.park?.session === session && !consultationPark;
	const hasResume = i.events.some((e) => e.type === "resume-claiming" || e.type === "resume-claim-publication");
	if (hasResume) {
		if (outcome !== "committed") return unknown;
		const resumed = resumePublication(i.events, i.attempt, i.taskId, i.basis.record, i.reservation);
		if (!resumed) return unknown;
		const expectedResolution = resumed.intent.decisionResolution as {
			decisionId: string;
			outcome: string;
			text: string;
		};
		const matchingDecision = i.current.decisions?.find(
			(d) =>
				d.id === expectedResolution.decisionId &&
				d.state === "resolved" &&
				d.resolution?.data?.outcome === expectedResolution.outcome &&
				d.resolution?.data?.text === expectedResolution.text,
		);
		if (!matchingDecision) return unknown;
		const resumeEvidence = {
			record: `attempt:${i.attempt}:resume-claim-publication`,
			digest: createHash("sha256")
				.update(canonicalJson([intent, result, resumed.intent, resumed.result, i.basis, digest]))
				.digest("hex"),
		};
		if (
			resumed.outcome === "refused" &&
			digest === resumed.intent.stateDigest &&
			canonicalJson(i.basis) === canonicalJson(resumed.intent.basis) &&
			!i.current.claim &&
			i.current.park?.session === session
		)
			return { state: terminalPark ? "settled" : "owned", evidence: resumeEvidence };
		if (resumed.outcome !== "committed") return unknown;
		if (terminalPark) return { state: "settled", evidence: resumeEvidence };
		if (consultationPark) return { state: "owned", evidence: resumeEvidence };
		if (
			i.current.claim?.session === session &&
			i.current.claim.live &&
			i.current.claim.owner === "band" &&
			i.current.task.status === "doing" &&
			!i.current.park
		)
			return { state: "owned", evidence: resumeEvidence };
		return unknown;
	}
	const evidence = {
		record: `attempt:${i.attempt}:claim-publication`,
		digest: createHash("sha256")
			.update(canonicalJson([intent, result, i.basis, digest]))
			.digest("hex"),
	};
	if (outcome === "refused" && digest === intent.stateDigest && canonicalJson(i.basis) === canonicalJson(intent.basis))
		return { state: "untouched", evidence };
	if (outcome !== "committed") return unknown;
	if (terminalPark) return { state: "settled", evidence };
	if (consultationPark) return { state: "owned", evidence };
	if (
		i.current.claim?.session === session &&
		i.current.claim.live &&
		i.current.claim.owner === "band" &&
		i.current.task.status === "doing" &&
		!i.current.park
	)
		return { state: "owned", evidence };
	return unknown;
}

/** `claiming` first, so recovery knows the attempt may hold the task even if `claimed` never lands (docs/attempts.md#recovery-and-locks). */
export async function claimTask(
	a: Attempt,
	tasks: TasksCli,
	taskId: string,
	fence?: FencedClaim,
): Promise<{ ok: true; session: string } | { ok: false; detail: string }> {
	const session = `band:${a.id}`;
	const binding = fence
		? {
				ref: taskId,
				fence: 1,
				session,
				writer: fence.writer.sha256,
				basis: fence.basis,
				stateDigest: fence.stateDigest,
				reservation: fence.reservation,
			}
		: { ref: taskId };
	a.log.append("claiming", binding);
	if (fence) {
		const result = await tasks.fencedStart(taskId, fence.itemLock, fence.basis, fence.writer);
		a.log.append("claim-publication", { ...binding, result });
		if (result.outcome === "unknown") throw Error("claim publication unknown; reconcile this exact start");
		if (result.outcome === "refused") {
			a.log.append("claim-refused", { ref: taskId, detail: result.detail });
			return { ok: false, detail: result.detail };
		}
	} else
		try {
			await tasks.start(taskId);
		} catch (error) {
			// A failed transport cannot prove start did not land; recovery owns that uncertainty.
			if (!(error instanceof TasksError) || error.code === null) throw error;
			let source: TaskShow;
			try {
				source = await tasks.showNoFetch(taskId);
			} catch (readError) {
				if (readError instanceof NoFetchUnsupported)
					throw new NoFetchUnsupported(`${readError.message}; start failed: ${error.message}`, { cause: error });
				throw new AggregateError([error, readError], "start failed and source ownership is unreadable");
			}
			if (source.claim?.session === `band:${a.id}`) throw error;
			const detail = error.stderr.trim();
			a.log.append("claim-refused", { ref: taskId, detail });
			return { ok: false, detail };
		}

	await verifyTaskClaim({ read: () => tasks.showNoFetch(taskId), attemptId: a.id, taskId, log: a.log, write: "note" });
	a.log.append("claimed", { ref: taskId, session });
	return { ok: true, session };
}

/** Refuse further live writes after the first failed ownership observation, even across processes. */
export async function verifyTaskClaim<T extends TaskShow>(i: {
	read: () => Promise<T>;
	attemptId: string;
	taskId: string;
	canonicalTaskId?: string;
	log: EventLog;
	write: "note" | "park";
}): Promise<T> {
	const prior = i.log.read().events.find((event) => event.type === "write-failed");
	if (prior) throw new Error(String(prior.error));
	let show: T;
	try {
		show = await i.read();
		const { claim } = show;
		if (
			show.task.id !== (i.canonicalTaskId ?? i.taskId) ||
			typeof show.task.status !== "string" ||
			(claim !== null &&
				(typeof claim.session !== "string" ||
					!claim.session ||
					typeof claim.live !== "boolean" ||
					typeof claim.owner !== "string" ||
					!claim.owner))
		)
			throw new Error("malformed task claim response");
	} catch (error) {
		const diagnostic = `${i.taskId}: cannot verify claim: ${error instanceof Error ? error.message : String(error)}`;
		i.log.append("write-failed", { ref: i.taskId, write: i.write, error: diagnostic });
		if (error instanceof NoFetchUnsupported) throw error;
		throw new Error(diagnostic, { cause: error });
	}
	const session = `band:${i.attemptId}`;
	if (show.claim?.session === session && show.claim.live && show.claim.owner === "band") return show;

	const error = `${i.taskId}: claim is not live for ${session}; observed ${JSON.stringify(show.claim)}`;
	i.log.append("write-failed", { ref: i.taskId, write: i.write, error, cause: "claim-lost" });
	throw new Error(error);
}

/** A helper deadline can interrupt the adapter while it is reading the pre-note claim. */
export const assignmentClaimCheckPath = (log: EventLog): string => join(dirname(log.path), "effort-claim-pending");
