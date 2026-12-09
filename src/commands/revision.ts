/** Attended `band resume <attempt>` and `band cancel <attempt>` commands for document-revision/1 attempts. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { verifyTaskClaim } from "../adapters/tasks/index.ts";
import { cancelledNote, documentNextStep, verdictNote, writeToTask } from "../adapters/tasks/notes.ts";
import { readRequest } from "../adapters/tasks/snapshot.ts";
import {
	type AdmissionStore,
	admissionValue,
	cancelAdmission,
	evidenceDigest,
	matchesReservation,
	openAdmission,
	readAdmission,
	repairAdmission,
} from "../admission/index.ts";
import { type Attempt, openLocked, setState } from "../attempts.ts";
import { captureCommand } from "../capture.ts";
import { isRevisionKind, loadKind, loadPolicy } from "../config.ts";
import { type RevisionInbox, relayInbox } from "../conversation/index.ts";
import { type FrozenInput, type SealedInput, recheckInput, revisionDocumentAttempt } from "../curation/index.ts";
import { ownedBytes } from "../document.ts";
import { bandEnv, which, workEnv, writeTasksShim } from "../environment.ts";
import { EventLog } from "../events.ts";
import { type Overrides, computeGrant, kindDigest } from "../grant.ts";
import { checkLocalQualification } from "../local.ts";
import { type LockHandle, tryLock } from "../lock.ts";
import { heldDetail, launchEnv, relayLauncher, reportOf } from "../quiet-host.ts";
import { recoverOne, settleRecordedReservation, userFileChanges } from "../recovery.ts";
import { renderReport } from "../report.ts";
import { canonicalJson } from "../request.ts";
import { settleUnderItem } from "../reservation-recovery.ts";
import { tryItemLock } from "../resolution-store.ts";
import type { SourceId } from "../resolution.ts";
import { publicationCapability } from "../resolve.ts";
import { reconcileRevisionQuestion } from "../revision/index.ts";
import { detectDocumentProcedure, projectRounds, readRevisionQuestion } from "../revision/projection/index.ts";
import type { RunDeps } from "../run.ts";
import { REVIEW_THINKING } from "../runtime/index.ts";
import { stopAttemptUnits } from "../scopes.ts";
import { TasksCli, runCommand } from "../tasks-cli.ts";
import { digestFiles, watchedFiles } from "../userfiles.ts";
import type { Verdict } from "../verdict.ts";

export const REVISION_USAGE = `  band resume <attempt-id>
  band cancel <attempt-id>`;

const ATTEMPT_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type RevisionCommandContext = {
	policyPath: string;
	attemptsRoot: string;
	bandRoot: string;
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	now?: () => number;
	runDeps?: RunDeps;
};

type CreatedMeta = {
	source: SourceId;
	root: string;
	project: string;
	kindName: string;
	overrides: Overrides;
	policyDigest: string;
	admissionMeta: {
		namespace: string | null;
		kindDigest: string;
		grantDigest: string | null;
	};
};

function readAttemptMeta(
	attemptsRoot: string,
	attemptId: string,
): { events: ReturnType<EventLog["read"]>["events"]; tornTail: boolean; meta: CreatedMeta } {
	const logPath = join(attemptsRoot, attemptId, "events.jsonl");
	if (!existsSync(logPath)) throw new Error(`attempt-not-found: ${attemptId}`);
	const { events, tornTail } = new EventLog(logPath).read();
	if (detectDocumentProcedure(events) !== "document-revision/1") {
		throw new Error(`unsupported-procedure: attempt ${attemptId} does not use document-revision/1`);
	}
	const created = events.filter((e) => e.type === "created");
	const c = created[0];
	const item = c?.item as { source?: unknown; ref?: unknown } | undefined;
	const req = c?.request as { overrides?: Overrides } | undefined;
	const adm = c?.admission as
		| { namespace?: string | null; kindDigest?: string; grantDigest?: string | null }
		| undefined;
	if (
		created.length !== 1 ||
		item?.source !== "tasks" ||
		typeof c.project !== "string" ||
		!c.project ||
		typeof item.ref !== "string" ||
		!item.ref.startsWith(`${c.project}-`) ||
		typeof c.root !== "string" ||
		!isAbsolute(c.root) ||
		typeof c.kind !== "string" ||
		typeof c.policyDigest !== "string" ||
		typeof adm?.kindDigest !== "string"
	) {
		throw new Error("attempt-invalid: missing or malformed created metadata");
	}
	return {
		events,
		tornTail,
		meta: {
			source: { kind: "tasks", project: c.project, ref: item.ref },
			root: c.root,
			project: c.project,
			kindName: c.kind,
			overrides: req?.overrides ?? {},
			policyDigest: c.policyDigest,
			admissionMeta: {
				namespace: adm.namespace ?? null,
				kindDigest: adm.kindDigest,
				grantDigest: adm.grantDigest ?? null,
			},
		},
	};
}

function loadSealedInput(attemptDir: string, events: ReturnType<EventLog["read"]>["events"]): SealedInput {
	const inputEv = events.find((e) => e.type === "input") as { digest?: unknown } | undefined;
	if (typeof inputEv?.digest !== "string" || !/^[a-f0-9]{64}$/.test(inputEv.digest)) {
		throw new Error("frozen-evidence-unavailable: missing input event");
	}
	const bytes = ownedBytes(join(attemptDir, "input.json"), attemptDir);
	const digest = sha(bytes);
	if (digest !== inputEv.digest) {
		throw new Error("frozen-evidence-unavailable: input.json digest mismatch");
	}
	const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as FrozenInput;
	return { input, bytes, digest };
}

function recordedDisposition(attemptId: string, dir: string, events: ReturnType<EventLog["read"]>["events"]) {
	const ended = events.findLast((e) => e.type === "ended") as { reason?: string; detail?: string } | undefined;
	const verdict = events.findLast((e) => e.type === "verdict") as
		| (Verdict & { type?: string; at?: string })
		| undefined;
	const proj = projectRounds(events, attemptId);
	const reportPath = join(dir, "attempt-report.md");
	return {
		attemptId,
		status: "ended" as const,
		ended: ended?.reason ?? "unknown",
		...(ended?.detail ? { detail: ended.detail } : {}),
		verdict: verdict ? { outcome: verdict.outcome, reasons: verdict.reasons, judges: verdict.judges } : null,
		selectedSubject: proj.ok ? proj.selectedSubject : null,
		selectedRound: proj.ok ? (proj.selected?.round ?? null) : null,
		reportPath: existsSync(reportPath) ? reportPath : null,
	};
}

async function reportRevisionTerminal(i: {
	attempt: Attempt;
	tasks: TasksCli;
	taskId: string;
	note: string;
	park: { next: string; reason: "review" | "session" };
	stopUnits: (attemptId: string, env: Record<string, string>) => Promise<string[]>;
	env: NodeJS.ProcessEnv;
	reportPath: string;
	ended: string;
	endedDetail?: string;
	verdict: Verdict;
	verifyClaimFirst?: boolean;
}): Promise<{ ok: true } | { ok: false; exitCode: 4 | 5; detail: string }> {
	setState(i.attempt, "reporting");
	const preEvents = i.attempt.log.read().events;
	writeFileSync(
		i.reportPath,
		renderReport(preEvents, {
			userFileChanges: userFileChanges(preEvents),
			ended: "unfinished (reporting pending; recovery finishes it)",
			attemptId: i.attempt.id,
			attemptDir: i.attempt.dir,
		}),
	);
	let writeError: unknown;
	const failures: unknown[] = [];
	try {
		if (i.verifyClaimFirst) {
			await verifyTaskClaim({
				read: () => i.tasks.showNoFetch(i.taskId),
				attemptId: i.attempt.id,
				taskId: i.taskId,
				log: i.attempt.log,
				write: "note",
			});
		}
		await writeToTask(i.attempt, i.tasks, i.taskId, { kind: "note", text: i.note });
		if (i.verifyClaimFirst) {
			await verifyTaskClaim({
				read: () => i.tasks.showNoFetch(i.taskId),
				attemptId: i.attempt.id,
				taskId: i.taskId,
				log: i.attempt.log,
				write: "park",
			});
		}
		await writeToTask(i.attempt, i.tasks, i.taskId, { kind: "park", ...i.park });
	} catch (error) {
		writeError = error;
		failures.push(error);
	}
	try {
		await i.stopUnits(i.attempt.id, bandEnv(i.env));
	} catch (error) {
		failures.push(error);
		try {
			i.attempt.log.append("cleanup-failed", { detail: msg(error) });
		} catch (logError) {
			failures.push(logError);
		}
	}
	if (failures.length) {
		const detail = failures.map(msg).join("; ");
		try {
			i.attempt.log.append("error", { message: detail });
		} catch {}
		try {
			const nowEvents = i.attempt.log.read().events;
			writeFileSync(
				i.reportPath,
				renderReport(nowEvents, {
					userFileChanges: userFileChanges(nowEvents),
					ended: writeError
						? "unfinished (a write to the task failed; recovery finishes it)"
						: "unfinished (scope cleanup failed; recovery finishes it)",
					attemptId: i.attempt.id,
					attemptDir: i.attempt.dir,
				}),
			);
		} catch {}
		return { ok: false, exitCode: writeError ? 4 : 5, detail };
	}
	const finalEvents = i.attempt.log.read().events;
	writeFileSync(
		i.reportPath,
		renderReport(finalEvents, {
			userFileChanges: userFileChanges(finalEvents),
			ended: i.ended,
			attemptId: i.attempt.id,
			attemptDir: i.attempt.dir,
		}),
	);
	i.attempt.log.append("ended", {
		reason: i.ended,
		...(i.endedDetail ? { detail: i.endedDetail } : {}),
	});
	return { ok: true };
}

/** One quiet-host launch spans the whole resume: its claim reacquisition and round 2 (docs/attempts.md#quiet-host-holds). */
export async function revisionResumeMain(
	args: string[],
	ctx: RevisionCommandContext,
): Promise<{ exitCode: number; output: unknown }> {
	if (args.length !== 1 || !ATTEMPT_ID.test(args[0])) {
		return { exitCode: 2, output: { status: "refused", check: "invalid-input", detail: REVISION_USAGE.trim() } };
	}
	const attemptId = args[0];
	const launcher =
		ctx.runDeps?.launch ??
		relayLauncher({ relayBin: ctx.runDeps?.relayBin ?? null, env: launchEnv(ctx.env), pid: process.pid });
	const launch = await launcher.enter(`band resume ${attemptId}`);
	if (launch.state === "held")
		return { exitCode: 7, output: { attemptId, status: "held", detail: heldDetail(launch) } };
	if (launch.state === "refused")
		return { exitCode: 2, output: { attemptId, status: "refused", check: "quiet-host", detail: launch.code } };
	if (launch.state === "cancelled")
		return {
			exitCode: 130,
			output: { attemptId, status: "cancelled", detail: "quiet-host: cancelled during launch admission" },
		};
	let leave: string | undefined;
	let result: { exitCode: number; output: unknown };
	try {
		result = await resumeAttempt(attemptId, ctx);
	} finally {
		leave = await launcher.leave(launch.id);
	}
	return { ...result, output: { ...(result.output as object), launch: reportOf(launch, leave) } };
}

async function resumeAttempt(
	attemptId: string,
	ctx: RevisionCommandContext,
): Promise<{ exitCode: number; output: unknown }> {
	if (!existsSync(ctx.policyPath)) {
		return {
			exitCode: 2,
			output: { status: "refused", check: "policy-missing", detail: `no policy at ${ctx.policyPath}` },
		};
	}

	let metaRead: ReturnType<typeof readAttemptMeta>;
	try {
		metaRead = readAttemptMeta(ctx.attemptsRoot, attemptId);
	} catch (error) {
		return { exitCode: 2, output: { attemptId, status: "refused", detail: msg(error) } };
	}

	const { meta } = metaRead;
	let itemLock: LockHandle | null = null;
	let a: Attempt | null = null;
	try {
		itemLock = tryItemLock(ctx.attemptsRoot, meta.source);
		if (!itemLock) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: "item-locked", detail: `${meta.source.ref} is locked` },
			};
		}
		const dir = join(ctx.attemptsRoot, attemptId);
		const rawLock = tryLock(join(dir, "lock"), { existing: true });
		if (!rawLock) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: "attempt-locked", detail: `attempt ${attemptId} is locked` },
			};
		}
		a = { id: attemptId, dir, log: new EventLog(join(dir, "events.jsonl")), lock: rawLock };

		const read = a.log.read();
		if (read.events.some((e) => e.type === "ended")) {
			return { exitCode: 0, output: recordedDisposition(attemptId, dir, read.events) };
		}
		if (read.tornTail) {
			return {
				exitCode: 1,
				output: { attemptId, status: "error", check: "attempt-evidence-torn", detail: "attempt log has a torn tail" },
			};
		}

		const policy = loadPolicy(ctx.policyPath);
		if (!policy.tasks.admission) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: "admission-unconfigured", detail: "missing admission policy" },
			};
		}
		const store = admissionValue(openAdmission(policy.tasks.admission, ctx.policyPath, ctx.attemptsRoot));
		admissionValue(repairAdmission(store));
		const basis = admissionValue(readAdmission(store));
		const res = basis.reservations.get(attemptId);
		if (!res || !matchesReservation(read.events, res) || !res.revision) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: "admission-mismatch", detail: "reservation missing or invalid" },
			};
		}

		const bandRoot = ctx.runDeps?.bandRoot ?? ctx.bandRoot;
		const tasksBin = ctx.runDeps?.tasksBin ?? which("tasks", ctx.env.PATH ?? "");
		const piBin = ctx.runDeps?.pi ?? which("pi", ctx.env.PATH ?? "");
		const stopUnits = ctx.runDeps?.stopUnits ?? stopAttemptUnits;
		const now = ctx.now ?? ctx.runDeps?.now ?? (() => Date.now());
		const graceMs = ctx.runDeps?.graceMs ?? 10_000;

		const tasksRO = new TasksCli({ bin: tasksBin, cwd: meta.root, env: bandEnv(ctx.env) });
		const tasks = tasksRO.withEnv(bandEnv(ctx.env, { attemptId, runnerPid: process.pid }));
		const recordsRoot = await tasksRO.projectRecords(meta.project);
		const trackerDir = join(recordsRoot, "tasks");
		const sealed = loadSealedInput(dir, read.events);

		const kind = loadKind(join(bandRoot, "kinds", `${meta.kindName}.toml`));
		if (!isRevisionKind(kind)) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: "kind-changed", detail: "kind is not document-revision/1" },
			};
		}
		const preflightEv = read.events.findLast((e) => e.type === "preflight" && e.ok === true) as
			| { piVersion?: string }
			| undefined;
		const recordedPiVersion = preflightEv?.piVersion ?? "1.1.0";

		const revalidateGrant = ():
			| {
					ok: true;
					questionRoute: string;
					grant: Extract<ReturnType<typeof computeGrant>, { ok: true }>["grant"] & { procedure: "document-revision/1" };
			  }
			| { ok: false; check: string; detail: string } => {
			try {
				const freshPolicy = loadPolicy(ctx.policyPath);
				const freshKind = loadKind(join(bandRoot, "kinds", `${meta.kindName}.toml`));
				if (freshPolicy.digest !== meta.policyDigest || kindDigest(freshKind) !== meta.admissionMeta.kindDigest) {
					return { ok: false, check: "policy-changed", detail: "policy or kind changed since admission" };
				}
				const computed = computeGrant(freshKind, meta.overrides, freshPolicy.tasks, meta.project);
				if (!computed.ok || computed.grant.procedure !== "document-revision/1") {
					return {
						ok: false,
						check: computed.ok ? "grant-changed" : computed.check,
						detail: computed.ok ? "computed grant procedure changed" : computed.detail,
					};
				}
				if (evidenceDigest(computed.grant) !== meta.admissionMeta.grantDigest) {
					return { ok: false, check: "grant-changed", detail: "effective grant digest changed since admission" };
				}
				const prodPin = checkLocalQualification({
					model: computed.grant.revision.producer.model,
					piVersion: recordedPiVersion,
					tools: [],
					thinking: computed.grant.revision.producer.model.thinking,
				});
				if (!prodPin.ok) return { ok: false, check: prodPin.check, detail: prodPin.detail };
				const revPin = checkLocalQualification({
					model: computed.grant.revision.reviewer.model,
					piVersion: recordedPiVersion,
					tools: [],
					thinking: REVIEW_THINKING,
				});
				if (!revPin.ok) return { ok: false, check: revPin.check, detail: revPin.detail };
				return {
					ok: true,
					questionRoute: computed.grant.revision.questionRoute ?? "",
					grant: computed.grant,
				};
			} catch (error) {
				return { ok: false, check: "policy-changed", detail: msg(error) };
			}
		};

		const storedQ = readRevisionQuestion(read.events, attemptId);
		if (!storedQ) {
			return {
				exitCode: 2,
				output: {
					attemptId,
					status: "refused",
					check: "not-waiting",
					detail: "attempt has no durable clarification question; use band recover if interrupted",
				},
			};
		}
		if (
			res.revision.launches[2].consumed !== null ||
			read.events.some((e) => e.round === 2 || e.type === "verdict" || e.type === "recovery-started")
		) {
			return {
				exitCode: 2,
				output: {
					attemptId,
					status: "refused",
					check: "already-resumed",
					detail: "attempt already entered round 2 or terminal recovery; use band recover if interrupted",
				},
			};
		}

		let inbox: RevisionInbox;
		try {
			inbox = ctx.runDeps?.inbox
				? ctx.runDeps.inbox(dir, storedQ.questionRoute)
				: relayInbox(ctx.runDeps?.relayBin ?? which("relay", ctx.env.PATH ?? ""), bandEnv(ctx.env), dir);
		} catch (error) {
			return {
				exitCode: 1,
				output: { attemptId, status: "error", check: "question-route-unavailable", detail: msg(error) },
			};
		}

		const rec = await reconcileRevisionQuestion({
			attempt: a,
			itemLock,
			tasks,
			inbox,
			admission: store,
			reservation: res.ref,
			attemptDir: dir,
			project: meta.project,
			revalidateGrant: () => {
				const r = revalidateGrant();
				return r.ok ? { ok: true, questionRoute: r.questionRoute } : r;
			},
			readSemanticRequest: async (detail) => {
				const r = await readRequest(tasksRO, detail, kind.name);
				return r.ok && r.id
					? { ok: true, id: r.id }
					: { ok: false, check: r.ok ? "request-unbound" : r.check, detail: r.ok ? "unbound" : r.detail };
			},
			nowMs: now(),
			cancelled: ctx.signal.aborted || res.cancel !== null,
		});

		if (rec.kind === "waiting") {
			return {
				exitCode: 0,
				output: {
					attemptId,
					status: "waiting",
					ended: null,
					questionId: rec.questionId,
					round: 1,
					deadlineMs: res.revision.deadlineMs,
					executionHeld: res.executionHeld,
					reviewHeld: res.reviewHeld,
					cancelCommand: `band cancel ${attemptId}`,
				},
			};
		}

		if (rec.kind === "error") {
			const transient = ["relay-unavailable", "relay-publish-uncertain", "resume-claim-publication-unknown"].includes(
				rec.check,
			);
			return {
				exitCode: transient ? 1 : 2,
				output: { attemptId, status: transient ? "unfinished" : "refused", check: rec.check, detail: rec.detail },
			};
		}

		const reportPath = join(dir, "attempt-report.md");
		const settlementDeps = { env: ctx.env, tasksBin, stopUnits };

		if (rec.kind === "closed") {
			if (!rec.cleanupComplete && rec.conflict !== "foreign-owner") {
				return {
					exitCode: 1,
					output: {
						attemptId,
						status: "unfinished",
						reason: rec.reason,
						cleanupComplete: false,
						detail: "external question cleanup unconfirmed; retry resume or cancel",
					},
				};
			}
			const recheck = recheckInput(sealed.input, trackerDir);
			a.log.append("input-recheck", { records: recheck });
			a.log.append("user-files", { phase: "after", digests: digestFiles(watchedFiles(ctx.env)) });

			const proj = projectRounds(a.log.read().events, attemptId);
			const r1 = proj.ok ? proj.rounds.find((r) => r.round === 1) : null;
			const p1Count = r1?.findings.filter((f) => f.finding.severity === "P1").length ?? 0;
			const p2Count = r1?.findings.filter((f) => f.finding.severity === "P2").length ?? 0;
			const unvCount = r1?.unverified.length ?? 0;
			const reasons = [
				...(p1Count || p2Count ? [`review: ${p1Count} P1, ${p2Count} P2`] : []),
				...(unvCount ? [`review: ${unvCount} unverified`] : []),
				rec.reason === "cancelled" ? "cancelled" : `clarification closed: ${rec.reason}`,
			];
			const preGrant = (read.events.findLast((e) => e.type === "preflight")?.grant ?? {}) as {
				worker?: { id?: string };
				reviewer?: { id?: string };
			};
			const workerId = preGrant.worker?.id ?? res.revision.launches[0].model;
			const reviewerId = preGrant.reviewer?.id ?? res.revision.launches[1].model;
			const verdict: Verdict = {
				outcome: "not-passed",
				reasons,
				judges: ["proposal checks (observed, band)", `review (inferred, ${reviewerId})`],
			};
			a.log.append("verdict", { ...verdict });

			if (rec.conflict === "foreign-owner") {
				const finalEvents = a.log.read().events;
				writeFileSync(
					reportPath,
					renderReport(finalEvents, {
						userFileChanges: userFileChanges(finalEvents),
						ended: "interrupted",
						attemptId,
						attemptDir: dir,
					}),
				);
				a.log.append("ended", { reason: "interrupted", detail: `clarification closed (${rec.reason}): foreign-owner` });
				a.lock.release();
				a = null;
				itemLock.release();
				itemLock = null;
				await settleRecordedReservation(store, res.ref, settlementDeps).catch(() => {});
				return {
					exitCode: 4,
					output: { attemptId, status: "closed", reason: rec.reason, conflict: "foreign-owner", verdict },
				};
			}

			const selectedSubject = proj.ok ? proj.selectedSubject : null;
			const next = documentNextStep(
				attemptId,
				verdict.outcome,
				selectedSubject,
				recheck,
				proj.ok
					? {
							proposalPath: proj.selected?.artifact?.mdPath,
							selectedRound: proj.selected?.round ?? null,
							unreviewed: proj.unreviewed,
							laterInterruption: proj.laterInterruption,
						}
					: {},
			);
			const endReason = rec.reason === "cancelled" ? "cancelled" : "completed";
			const reported = await reportRevisionTerminal({
				attempt: a,
				tasks,
				taskId: meta.source.ref,
				note:
					endReason === "cancelled"
						? cancelledNote(attemptId, "clarification")
						: verdictNote(attemptId, verdict.outcome, workerId, reviewerId),
				park: { next, reason: endReason === "cancelled" ? "session" : "review" },
				stopUnits,
				env: ctx.env,
				reportPath,
				ended: endReason,
				endedDetail: `clarification closed: ${rec.reason}`,
				verdict,
			});
			if (!reported.ok) {
				return {
					exitCode: reported.exitCode,
					output: {
						attemptId,
						status: "unfinished",
						ended: "unfinished",
						verdict,
						reportPath,
						detail: reported.detail,
					},
				};
			}
			a.lock.release();
			a = null;
			itemLock.release();
			itemLock = null;
			await settleRecordedReservation(store, res.ref, settlementDeps);
			return {
				exitCode: endReason === "cancelled" ? 130 : 0,
				output: {
					attemptId,
					status: "closed",
					ended: endReason,
					reason: rec.reason,
					verdict,
					selectedSubject,
					reportPath,
				},
			};
		}

		// rec.kind === "resumed": live fenced claim reacquired! Release item lock and execute round 2.
		const validGrant = revalidateGrant();
		if (!validGrant.ok) {
			return {
				exitCode: 2,
				output: { attemptId, status: "refused", check: validGrant.check, detail: validGrant.detail },
			};
		}
		if (!ctx.runDeps) {
			const ver = await captureCommand(piBin, ["--version"], bandEnv(ctx.env), 10_000);
			if (ver.code !== 0 || ver.out.trim() !== recordedPiVersion) {
				return {
					exitCode: 2,
					output: {
						attemptId,
						status: "refused",
						check: "pi-version-changed",
						detail: `observed pi version ${ver.out.trim() || "unavailable"} differs from ${recordedPiVersion}`,
					},
				};
			}
		}

		const currentTask = await tasksRO.showNoFetch(meta.source.ref);
		itemLock.release();
		itemLock = null;

		const shimDir = join(dir, "shim");
		if (!existsSync(join(shimDir, "tasks"))) writeTasksShim(shimDir, tasksBin);
		const ghDir = join(dir, "gh-empty");
		mkdirSync(ghDir, { recursive: true });
		const work = workEnv({
			base: ctx.env,
			shimDir,
			ghConfigDir: ghDir,
			passthrough: policy.tasks.projectEnv[meta.project] ?? {},
		});

		const lockedAttempt = a;
		const revOut = await revisionDocumentAttempt({
			attempt: lockedAttempt,
			kind,
			grant: validGrant.grant,
			admission: store,
			reservation: res.ref,
			recheckGrant: () => revalidateGrant().ok,
			piVersion: recordedPiVersion,
			pi: piBin,
			sealed,
			task: currentTask.task,
			source: meta.source,
			trackerDir,
			rubricPath: join(bandRoot, kind.review.rubric),
			spawner: ctx.runDeps?.spawner ?? (await import("../scopes.ts")).scopeSpawner,
			env: work,
			userFiles: watchedFiles(ctx.env),
			graceMs,
			checkClaim: async () => {
				await verifyTaskClaim({
					read: () => tasks.showNoFetch(meta.source.ref),
					attemptId: lockedAttempt.id,
					taskId: meta.source.ref,
					log: lockedAttempt.log,
					write: "note",
				});
			},
			signal: ctx.signal,
			now,
			settledClarification: {
				questionId: rec.questionId,
				prompt: rec.asked.items[0]?.prompt ?? "",
				answerId: rec.answer.answerId,
				answerText: rec.answerText,
				answerDigest: sha(canonicalJson(rec.answer)),
			},
		});

		if (revOut.kind !== "terminal") {
			throw new Error("round 2 cannot request another clarification");
		}

		const reportedR2 = await reportRevisionTerminal({
			attempt: a,
			tasks,
			taskId: meta.source.ref,
			note: verdictNote(a.id, revOut.verdict.outcome, validGrant.grant.worker.id, validGrant.grant.reviewer.id),
			park: { next: revOut.next, reason: "review" },
			stopUnits,
			env: ctx.env,
			reportPath,
			ended: revOut.ended,
			verdict: revOut.verdict,
			verifyClaimFirst: true,
		});
		if (!reportedR2.ok) {
			return {
				exitCode: reportedR2.exitCode,
				output: {
					attemptId,
					status: "unfinished",
					ended: "unfinished",
					verdict: revOut.verdict,
					reportPath,
					detail: reportedR2.detail,
				},
			};
		}
		a.lock.release();
		a = null;
		await settleRecordedReservation(store, res.ref, settlementDeps);
		return {
			exitCode: revOut.exitCode,
			output: {
				attemptId,
				status: revOut.ended,
				ended: revOut.ended,
				verdict: revOut.verdict,
				selectedSubject: revOut.selectedSubject,
				reportPath,
			},
		};
	} catch (error) {
		if (a) {
			try {
				const stopUnits = ctx.runDeps?.stopUnits ?? stopAttemptUnits;
				await stopUnits(attemptId, bandEnv(ctx.env));
			} catch {}
			try {
				a.log.append("error", { message: msg(error) });
			} catch {}
		}
		return {
			exitCode: 1,
			output: { attemptId, status: "unfinished", ended: "unfinished", detail: msg(error) },
		};
	} finally {
		a?.lock.release();
		itemLock?.release();
	}
}

export async function revisionCancelMain(
	args: string[],
	ctx: RevisionCommandContext,
): Promise<{ exitCode: number; output: unknown }> {
	if (args.length !== 1 || !ATTEMPT_ID.test(args[0])) {
		return { exitCode: 2, output: { status: "refused", check: "invalid-input", detail: REVISION_USAGE.trim() } };
	}
	const attemptId = args[0];
	if (!existsSync(ctx.policyPath)) {
		return {
			exitCode: 2,
			output: { status: "refused", check: "policy-missing", detail: `no policy at ${ctx.policyPath}` },
		};
	}

	let metaRead: ReturnType<typeof readAttemptMeta>;
	try {
		metaRead = readAttemptMeta(ctx.attemptsRoot, attemptId);
	} catch (error) {
		return { exitCode: 2, output: { attemptId, status: "refused", detail: msg(error) } };
	}
	const { events: initialEvents, meta } = metaRead;
	const dir = join(ctx.attemptsRoot, attemptId);

	const policy = loadPolicy(ctx.policyPath);
	if (!policy.tasks.admission) {
		return {
			exitCode: 2,
			output: { attemptId, status: "refused", check: "admission-unconfigured", detail: "missing admission policy" },
		};
	}
	const store: AdmissionStore = admissionValue(openAdmission(policy.tasks.admission, ctx.policyPath, ctx.attemptsRoot));
	admissionValue(repairAdmission(store));
	const basis = admissionValue(readAdmission(store));
	const res = basis.reservations.get(attemptId);

	if (initialEvents.some((e) => e.type === "ended") && (!res || !res.executionHeld)) {
		return {
			exitCode: 0,
			output: {
				...recordedDisposition(attemptId, dir, initialEvents),
				requested: Boolean(res?.cancel),
				acknowledged: Boolean(res?.cancel),
				stopped: true,
			},
		};
	}
	if (!res || !matchesReservation(initialEvents, res) || !res.revision) {
		return {
			exitCode: 2,
			output: { attemptId, status: "refused", check: "admission-mismatch", detail: "reservation missing or invalid" },
		};
	}

	// 1. Fence cancellation in the admission journal FIRST, before stopping any admitted child!
	const operatorEvidence = {
		record: `operator:cancel:${attemptId}`,
		digest: evidenceDigest({ attempt: attemptId, reservation: res.ref }),
	};
	const cancelRes = cancelAdmission(store, basis, res.ref, operatorEvidence);
	if (!cancelRes.ok) {
		return {
			exitCode: 1,
			output: {
				attemptId,
				status: "cancel-unconfirmed",
				requested: true,
				acknowledged: false,
				stopped: false,
				detail: `${cancelRes.check}: ${cancelRes.detail}`,
			},
		};
	}
	const acknowledged = true;

	const tasksBin = ctx.runDeps?.tasksBin ?? which("tasks", ctx.env.PATH ?? "");
	const bandRoot = ctx.runDeps?.bandRoot ?? ctx.bandRoot;
	const stopUnits = ctx.runDeps?.stopUnits ?? stopAttemptUnits;
	const now = ctx.now ?? ctx.runDeps?.now ?? (() => Date.now());

	// 2. Check whether a live driver owns itemLock or attempt.lock:
	// If owned, stop recorded scope units without writing to the live owner's events.jsonl!
	let itemLock: LockHandle | null = null;
	let a: Attempt | null = null;
	try {
		itemLock = tryItemLock(ctx.attemptsRoot, meta.source);
		a = itemLock ? openLocked(ctx.attemptsRoot, attemptId) : null;
		if (!itemLock || !a) {
			itemLock?.release();
			itemLock = null;
			try {
				await stopUnits(attemptId, bandEnv(ctx.env));
				return {
					exitCode: 0,
					output: {
						attemptId,
						status: "cancel-fenced",
						requested: true,
						acknowledged,
						stopped: true,
						ownerActive: true,
						detail: "cancellation fenced in journal and owned scopes stopped; live owner or recovery reconciles log",
					},
				};
			} catch (stopError) {
				return {
					exitCode: 1,
					output: {
						attemptId,
						status: "stop-ambiguous",
						requested: true,
						acknowledged,
						stopped: false,
						ownerActive: true,
						detail: msg(stopError),
					},
				};
			}
		}
		const heldItem = itemLock;

		// Stop any active child scopes before mutating source or settling capacity!
		try {
			await stopUnits(attemptId, bandEnv(ctx.env));
		} catch (stopError) {
			const detail = msg(stopError);
			try {
				a.log.append("cleanup-failed", { detail });
			} catch {}
			return {
				exitCode: 1,
				output: {
					attemptId,
					status: "stop-ambiguous",
					requested: true,
					acknowledged,
					stopped: false,
					detail,
				},
			};
		}

		const events = a.log.read().events;
		const settlementDeps = { env: ctx.env, tasksBin, stopUnits };
		if (events.some((e) => e.type === "ended")) {
			a.lock.release();
			a = null;
			await settleUnderItem(store, res.ref, settlementDeps, heldItem);
			return {
				exitCode: 0,
				output: {
					...recordedDisposition(attemptId, dir, events),
					requested: true,
					acknowledged,
					stopped: true,
				},
			};
		}

		const q = readRevisionQuestion(events, attemptId);
		const inConsultation =
			q !== null &&
			res.revision.launches[2].consumed === null &&
			!events.some(
				(e) =>
					["resume-claiming", "resume-claim-publication", "resume-claimed", "verdict", "recovery-started"].includes(
						e.type,
					) || e.round === 2,
			);
		if (inConsultation && q) {
			const tasksRO = new TasksCli({ bin: tasksBin, cwd: meta.root, env: bandEnv(ctx.env) });
			const tasks = tasksRO.withEnv(bandEnv(ctx.env, { attemptId, runnerPid: process.pid }));
			const recordsRoot = await tasksRO.projectRecords(meta.project);
			const trackerDir = join(recordsRoot, "tasks");
			const sealed = loadSealedInput(dir, events);

			let inbox: RevisionInbox;
			try {
				inbox = ctx.runDeps?.inbox
					? ctx.runDeps.inbox(dir, q.questionRoute)
					: relayInbox(ctx.runDeps?.relayBin ?? which("relay", ctx.env.PATH ?? ""), bandEnv(ctx.env), dir);
			} catch (inboxError) {
				return {
					exitCode: 1,
					output: {
						attemptId,
						status: "cleanup-uncertain",
						requested: true,
						acknowledged,
						stopped: true,
						cleanupComplete: false,
						detail: msg(inboxError),
					},
				};
			}

			const rec = await reconcileRevisionQuestion({
				attempt: a,
				itemLock: heldItem,
				tasks,
				inbox,
				admission: store,
				reservation: res.ref,
				attemptDir: dir,
				project: meta.project,
				revalidateGrant: () => ({ ok: true, questionRoute: q.questionRoute }),
				readSemanticRequest: async () => ({ ok: true, id: q.request.id }),
				nowMs: now(),
				cancelled: true,
			});

			if (rec.kind !== "closed") {
				return {
					exitCode: 1,
					output: {
						attemptId,
						status: "unfinished",
						requested: true,
						acknowledged,
						stopped: true,
						...(rec.kind === "error"
							? { check: rec.check, detail: rec.detail }
							: { detail: `unexpected consultation state on cancel: ${rec.kind}` }),
					},
				};
			}

			if (!rec.cleanupComplete && rec.conflict !== "foreign-owner") {
				return {
					exitCode: 1,
					output: {
						attemptId,
						status: "cleanup-uncertain",
						requested: true,
						acknowledged,
						stopped: true,
						cleanupComplete: false,
					},
				};
			}

			const recheck = recheckInput(sealed.input, trackerDir);
			a.log.append("input-recheck", { records: recheck });
			a.log.append("user-files", { phase: "after", digests: digestFiles(watchedFiles(ctx.env)) });
			const proj = projectRounds(a.log.read().events, attemptId);
			const preGrant = (events.findLast((e) => e.type === "preflight")?.grant ?? {}) as {
				reviewer?: { id?: string };
			};
			const reviewerId = preGrant.reviewer?.id ?? res.revision.launches[1].model;
			const verdict: Verdict = {
				outcome: "not-passed",
				reasons: ["cancelled"],
				judges: ["proposal checks (observed, band)", `review (inferred, ${reviewerId})`],
			};
			a.log.append("verdict", { ...verdict });

			const reportPath = join(dir, "attempt-report.md");
			if (rec.kind === "closed" && rec.conflict === "foreign-owner") {
				const finalEvents = a.log.read().events;
				writeFileSync(
					reportPath,
					renderReport(finalEvents, {
						userFileChanges: userFileChanges(finalEvents),
						ended: "interrupted",
						attemptId,
						attemptDir: dir,
					}),
				);
				a.log.append("ended", { reason: "interrupted", detail: "clarification closed (cancelled): foreign-owner" });
				a.lock.release();
				a = null;
				await settleUnderItem(store, res.ref, settlementDeps, heldItem).catch(() => {});
				return {
					exitCode: 4,
					output: {
						attemptId,
						status: "closed",
						reason: "cancelled",
						conflict: "foreign-owner",
						requested: true,
						acknowledged,
						stopped: true,
						ended: "interrupted",
						verdict,
						reportPath,
					},
				};
			}

			const next = documentNextStep(
				attemptId,
				verdict.outcome,
				proj.ok ? proj.selectedSubject : null,
				recheck,
				proj.ok
					? {
							proposalPath: proj.selected?.artifact?.mdPath,
							selectedRound: proj.selected?.round ?? null,
							unreviewed: proj.unreviewed,
							laterInterruption: proj.laterInterruption,
						}
					: {},
			);
			const reportedCancel = await reportRevisionTerminal({
				attempt: a,
				tasks,
				taskId: meta.source.ref,
				note: cancelledNote(attemptId, "clarification"),
				park: { next, reason: "session" },
				stopUnits,
				env: ctx.env,
				reportPath,
				ended: "cancelled",
				verdict,
			});
			if (!reportedCancel.ok) {
				return {
					exitCode: reportedCancel.exitCode,
					output: {
						attemptId,
						status: "unfinished",
						requested: true,
						acknowledged,
						stopped: true,
						ended: "unfinished",
						verdict,
						reportPath,
						detail: reportedCancel.detail,
					},
				};
			}
			a.lock.release();
			a = null;
			await settleUnderItem(store, res.ref, settlementDeps, heldItem);
			return {
				exitCode: 0,
				output: {
					attemptId,
					status: "cancelled",
					requested: true,
					acknowledged,
					stopped: true,
					ended: "cancelled",
					verdict,
					reportPath,
				},
			};
		}

		// No question recorded: release locks and run standard recovery under the fenced journal cancel!
		a.lock.release();
		a = null;
		heldItem.release();
		itemLock = null;
		const safeEnv = bandEnv(ctx.env);
		const recovered = await recoverOne(ctx.attemptsRoot, attemptId, {
			policyPath: ctx.policyPath,
			admission: store,
			env: ctx.env,
			tasksBin,
			now,
			inbox: ctx.runDeps?.inbox,
			stopUnits,
			publication: publicationCapability({
				attemptsRoot: ctx.attemptsRoot,
				tasksBin,
				callerCwd: bandRoot,
				env: safeEnv,
				run: runCommand(safeEnv),
				action: meta.kindName,
				retryConfig: { bandRoot, policyPath: ctx.policyPath },
			}),
		});
		return {
			exitCode: recovered.error ? 1 : 0,
			output: {
				attemptId,
				status: recovered.error ? "unfinished" : "cancelled",
				requested: true,
				acknowledged,
				stopped: true,
				ended: recovered.ended,
				...(recovered.error ? { detail: recovered.error } : {}),
			},
		};
	} catch (error) {
		if (a) {
			try {
				await stopUnits(attemptId, bandEnv(ctx.env));
			} catch {}
			try {
				a.log.append("error", { message: msg(error) });
			} catch {}
		}
		return {
			exitCode: 1,
			output: {
				attemptId,
				status: "unfinished",
				requested: true,
				acknowledged,
				stopped: false,
				ended: "unfinished",
				detail: msg(error),
			},
		};
	} finally {
		a?.lock.release();
		itemLock?.release();
	}
}
