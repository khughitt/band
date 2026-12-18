import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { recoverTask } from "./adapters/tasks/index.ts";
import { type PublicationValidator, readSourceDecisions } from "./adapters/tasks/resolution.ts";
import {
	type AdmissionStore,
	type ReservationRef,
	admissionValue,
	confirmedStartEvents,
	matchesReservation,
	missingAdmissionHistory,
	openAdmission,
	readAdmission,
	repairAdmission,
} from "./admission/index.ts";
import {
	type Attempt,
	isDocumentAttempt,
	readAttemptSummaries,
	runnerIdentity,
	stateBeforeRecovery,
	stateOf,
	unfinishedIds,
} from "./attempts.ts";
import { controlsSettled } from "./capture.ts";
import { loadPolicy } from "./config.ts";
import { type RevisionInbox, relayInbox } from "./conversation/index.ts";
import { type FrozenInput, recheckInput } from "./curation/index.ts";
import type { Decision, SourceId } from "./decision.ts";
import { ownedBytes } from "./document.ts";
import { bandEnv, insideScope, which } from "./environment.ts";
import { type BandEvent, EventLog } from "./events.ts";
import type { Issue } from "./frozen-subject.ts";
import { type LockHandle, tryLock } from "./lock.ts";
import { renderReport } from "./report.ts";
import { canonicalJson } from "./request.ts";
import { settleUnderItem } from "./reservation-recovery.ts";
import { itemLockPath, readRetryRecords, repairPublication, tryItemLock } from "./resolution-store.ts";
import { decisionDigest, parseDecision, terminalSubject } from "./resolution.ts";
import { closePendingQuestionState } from "./revision/index.ts";
import {
	detectDocumentProcedure,
	isWaitingRevisionHandoff,
	readRevisionQuestion,
} from "./revision/projection/index.ts";
import { reviewMeasures } from "./runtime/index.ts";
import { type Exit, stopAttemptUnits, unitName } from "./scopes.ts";
import { TasksCli } from "./tasks-cli.ts";
import { changedFiles } from "./userfiles.ts";

export interface Recovered {
	id: string;
	operationId?: string | null;
	case: number | null;
	ended: string | null;
	skipped?: "locked" | "already-ended" | "waiting";
	retry?: { predecessor: string; consumed: boolean; replacement: string | null };
	error?: string;
	sourceRecoveryFailed?: true;
	issues?: Issue[];
	settlement?: { ref: ReservationRef; executionHeld: boolean; reviewHeld: boolean };
}

export interface RecoveryDeps {
	policyPath?: string;
	admission?: AdmissionStore | null;
	env: NodeJS.ProcessEnv;
	tasksBin: string;
	now?: () => number;
	inbox?: (attemptDir: string, route: string) => RevisionInbox;
	/** Operator context and semantic evidence validation supplied by resolution orchestration, never worker identity. */
	publication?: { tasks: (source: SourceId, root: string) => TasksCli; validate: PublicationValidator };
	/** Stops the attempt's units and verifies none is left; throws when it cannot (Task 5's stopAttemptUnits). */
	stopUnits?: (attemptId: string, env: Record<string, string>) => Promise<string[]>;
}

export function userFileChanges(events: BandEvent[]): string[] {
	const before = events.find((e) => e.type === "user-files" && e.phase === "before") as
		| { digests?: Record<string, string | null> }
		| undefined;
	const after = events.filter((e) => e.type === "user-files" && e.phase === "after").at(-1) as
		| { digests?: Record<string, string | null> }
		| undefined;
	return before?.digests && after?.digests ? changedFiles(before.digests, after.digests) : [];
}

/** docs/attempts.md#recovery-and-locks: lock, recovery-started, stop scopes, reconcile, report, and only then `ended`. */
export async function recoverAll(root: string, deps: RecoveryDeps): Promise<Recovered[]> {
	try {
		const d = bindRecovery(root, deps);
		const out: Recovered[] = [];
		for (const id of worklist(root, d)) out.push(await recoverOne(root, id, d));
		return out;
	} catch (error) {
		return [{ id: "admission", case: null, ended: null, error: (error as Error).message }];
	}
}

function bindRecovery(root: string, d: RecoveryDeps): RecoveryDeps {
	if (d.admission !== undefined) {
		if (d.admission && d.admission.attempts !== root) throw Error("admission recovery root mismatch");
		return d;
	}
	const path = d.policyPath ?? join(d.env.XDG_CONFIG_HOME || join(d.env.HOME ?? "", ".config"), "band", "policy.toml");
	const config = existsSync(path) ? loadPolicy(path).tasks.admission : null;
	if (!config) {
		if (existsSync(join(dirname(root), "admission")))
			throw Error("admission policy required to recover this namespace");
		return { ...d, admission: null };
	}
	const store = admissionValue(openAdmission(config, path, root));
	admissionValue(repairAdmission(store));
	return { ...d, admission: store };
}
function worklist(root: string, d: RecoveryDeps, source?: SourceId): string[] {
	const nowMs = (d.now ?? Date.now)();
	const ids = new Set(
		unfinishedIds(root, { nowMs, skip: (id, events) => isWaitingRevisionHandoff(events, id, nowMs) }),
	);
	if (d.admission)
		for (const r of admissionValue(readAdmission(d.admission)).reservations.values())
			if ((r.executionHeld || r.reviewHeld) && (!source || same(source, r.binding.source))) ids.add(r.ref.attempt);
	return [...ids].sort();
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Read identity without repairing bytes or taking an attempt lock before the item lock. */
function identity(root: string, id: string): { source: SourceId; root: string } {
	const events = new EventLog(join(root, id, "events.jsonl")).read().events;
	const created = events.filter((e) => e.type === "created");
	const c = created[0];
	const item = c?.item as { source?: unknown; ref?: unknown } | undefined;
	if (
		created.length !== 1 ||
		item?.source !== "tasks" ||
		typeof c.project !== "string" ||
		!c.project ||
		typeof item.ref !== "string" ||
		!item.ref.startsWith(`${c.project}-`) ||
		typeof c.root !== "string" ||
		!isAbsolute(c.root)
	)
		throw new Error("attempt source identity unavailable or invalid");
	return { source: { kind: item.source, project: c.project, ref: item.ref }, root: c.root };
}

/** One attempt, item first and nonblocking. No source/log mutation is possible without a verified identity. */
export async function recoverOne(root: string, id: string, deps: RecoveryDeps): Promise<Recovered> {
	let item: LockHandle | null = null;
	try {
		const d = bindRecovery(root, deps);
		const found = identity(root, id);
		item = tryItemLock(root, found.source);
		if (!item) return { id, case: null, ended: null, skipped: "locked" };
		return await recoverAndSettle(root, id, d, found, item);
	} catch (error) {
		return { id, case: null, ended: null, error: String((error as Error).message ?? error) };
	} finally {
		item?.release();
	}
}

/** Caller retains the item lock; the body never recursively acquires it. */
export async function recoverItem(
	root: string,
	source: SourceId,
	deps: RecoveryDeps,
	heldItemLock: LockHandle,
): Promise<Recovered[]> {
	if (heldItemLock.path !== itemLockPath(root, source))
		throw new Error("held item lock names a different source or store");
	const out: Recovered[] = [];
	const d = bindRecovery(root, deps);
	for (const id of worklist(root, d, source)) {
		try {
			const found = identity(root, id);
			if (same(found.source, source)) out.push(await recoverAndSettle(root, id, d, found, heldItemLock));
		} catch (error) {
			out.push({ id, case: null, ended: null, error: String((error as Error).message ?? error) });
		}
	}
	return out;
}

export async function settleRecordedReservation(store: AdmissionStore, ref: ReservationRef, d: RecoveryDeps) {
	const r = admissionValue(readAdmission(store)).reservations.get(ref.attempt);
	if (!r || !same(r.ref, ref)) throw Error("admission generation mismatch");
	const item = tryItemLock(store.attempts, r.binding.source);
	if (!item) throw Error("item locked; recover the reservation");
	try {
		return await settleUnderItem(store, ref, d, item);
	} finally {
		item.release();
	}
}

async function recoverAndSettle(
	root: string,
	id: string,
	d: RecoveryDeps,
	found: { source: SourceId; root: string },
	item: LockHandle,
): Promise<Recovered> {
	const store = d.admission;
	const basis = store && admissionValue(readAdmission(store));
	const r = basis?.reservations.get(id);
	if (basis && missingAdmissionHistory(basis, readAttemptSummaries(root)).includes(id))
		throw Error("admission evidence missing or inconsistent; inspect original history before recovery");
	const log = new EventLog(join(root, id, "events.jsonl"));
	const { events, tornTail } = log.read();
	if (r && (!same(r.binding.source, found.source) || !matchesReservation(events, r)))
		throw Error("admission history mismatch; inspect the reservation");
	const admitted = events.some((e) => e.type === "reserved" || (e.type === "claiming" && e.reservation));
	if (!r && admitted) throw Error("admission reservation missing; restore verified history");
	const nowMs = (d.now ?? Date.now)();
	if (!tornTail && isWaitingRevisionHandoff(events, id, nowMs, Boolean(r?.cancel))) {
		const q = readRevisionQuestion(events, id);
		if (q) {
			try {
				const tasks = new TasksCli({ bin: d.tasksBin, cwd: found.root, env: bandEnv(d.env) });
				const show = await tasks.showNoFetch(found.source.ref);
				if (
					show.claim === null &&
					show.park?.session === `band:${id}` &&
					show.park.waiting_on === "user" &&
					show.park.reason === "decision" &&
					show.park.decision_id === q.questionId &&
					show.decisions?.some((dec) => dec.id === q.questionId && dec.state === "open")
				) {
					return { id, case: null, ended: null, skipped: "waiting" };
				}
			} catch {
				/* Source unreadable: fall through so recovery reports the failure explicitly. */
			}
		}
	}
	const result = await recoverUnderItem(root, id, d, found, r?.ref);
	if (
		(result.error === undefined || result.sourceRecoveryFailed) &&
		result.skipped !== "locked" &&
		result.skipped !== "waiting" &&
		r &&
		store &&
		(r.executionHeld || r.reviewHeld)
	) {
		const settled = await settleUnderItem(store, r.ref, d, item, result.sourceRecoveryFailed);
		result.settlement = { ref: r.ref, executionHeld: settled.executionHeld, reviewHeld: settled.reviewHeld };
		if (settled.executionHeld || settled.reviewHeld)
			result.issues = [
				...(result.issues ?? []),
				{
					check: "admission-held",
					attempt: id,
					detail: "Inspect unresolved effects before admitting another attempt.",
				},
			];
	}
	return result;
}

async function recoverUnderItem(
	root: string,
	id: string,
	d: RecoveryDeps,
	expected: { source: SourceId; root: string },
	reservation?: ReservationRef,
): Promise<Recovered> {
	const stopUnits = d.stopUnits ?? stopAttemptUnits;
	const held = new Map<string, LockHandle>();
	try {
		const log = new EventLog(join(root, id, "events.jsonl"));
		const initialEvents = log.read().events;
		const initial = initialEvents.find((e) => e.type === "created");
		const initialRetry = initial?.retry as { predecessor?: unknown } | undefined;
		const predecessor = initialRetry?.predecessor;
		const ids = [id];
		if (
			!initialEvents.some((e) => e.type === "ended") &&
			typeof predecessor === "string" &&
			/^[0-9A-HJKMNP-TV-Z]{26}$/.test(predecessor) &&
			predecessor !== id &&
			existsSync(join(root, predecessor))
		)
			ids.push(predecessor);
		for (const historical of ids.sort()) {
			const lock = tryLock(join(root, historical, "lock"));
			if (!lock) {
				if (historical === id) return { id, case: null, ended: null, skipped: "locked" };
				throw new Error(`retry predecessor ${historical} locked; retry recovery later`);
			}
			held.set(historical, lock);
		}
		const a: Attempt = { id, dir: join(root, id), log, lock: held.get(id) as LockHandle };
		if (!same(identity(root, id), expected)) throw new Error("attempt source identity changed under lock");
		if (!same(log.read().events.find((e) => e.type === "created")?.retry, initial?.retry))
			throw new Error("attempt retry reference changed under lock");

		if (log.read().events.some((e) => e.type === "ended"))
			return { id, case: null, ended: null, skipped: "already-ended" };
		if (initial?.origin === "external") {
			const registration = initial.registration as { operationId?: unknown } | undefined;
			const operationId = typeof registration?.operationId === "string" ? registration.operationId : null;
			const detail =
				"external registration incomplete; replay its exact band resolve record input to reconcile observation steps";
			return {
				id,
				case: null,
				ended: null,
				operationId,
				error: detail,
				issues: [{ check: "external-registration-incomplete", detail, attempt: id }],
			};
		}
		if (
			initial?.retry !== undefined &&
			(typeof predecessor !== "string" || !held.has(predecessor) || predecessor === id)
		) {
			await stopUnits(id, bandEnv(d.env));
			throw new Error("retry predecessor evidence unavailable or invalid; consumption unknown");
		}
		const dropped = a.log.repairTornTail();
		if (dropped !== null) a.log.append("torn-tail-dropped", { text: dropped.slice(0, 500) });
		const found = a.log.read().events;
		if (found.some((e) => e.type === "ended")) return { id, case: null, ended: null, skipped: "already-ended" };
		a.log.append("recovery-started", {
			foundIn: stateOf(found),
			runner: runnerIdentity(),
		});
		// A failure here throws, and the attempt stays recovering for the next scan (docs/attempts.md#recovery-and-locks).
		await stopUnits(id, bandEnv(d.env));
		const created = found.filter((e) => e.type === "created")[0];
		const retry = inspectRetry(root, a, expected.source, created, held);
		const intent = found.filter((e) => ["resolution-intent", "retry-authorized", "retry-revoked"].includes(e.type));
		for (const event of intent) {
			const parsed = parseDecision(event.decision);
			if (
				!parsed.ok ||
				event.digest !== decisionDigest(parsed.value) ||
				!same(parsed.value.source, expected.source) ||
				parsed.value.subject.attempt !== id ||
				(event.type === "resolution-intent"
					? ["authorize-retry", "revoke-retry"].includes(parsed.value.action)
					: parsed.value.action !== (event.type === "retry-authorized" ? "authorize-retry" : "revoke-retry"))
			)
				throw new Error("resolution publication intent invalid or source binding mismatch");
		}
		const local = readRetryRecords(found);
		if (!local.ok) throw new Error(`retry evidence invalid: ${local.issues.map((i) => i.detail).join("; ")}`);
		const pending = intent.filter(
			(e) =>
				!found.some(
					(receipt) =>
						receipt.type === (e.type === "resolution-intent" ? "resolution-published" : "retry-published") &&
						same(receipt.reference, { attempt: id, id: (e.decision as { id?: unknown })?.id, digest: e.digest }),
				),
		);
		if (pending.length) {
			// A committed source judgment needs no optional receipt to establish execution finality.
			const tasks = new TasksCli({ bin: d.tasksBin, cwd: expected.root, env: bandEnv(d.env) });
			const source = await readSourceDecisions(tasks, expected.source);
			const needsWrite = pending.some(
				(e) => e.type !== "resolution-intent" || !source.decisions.some((decision) => same(decision, e.decision)),
			);
			if (source.issues.length)
				return { id, case: null, ended: null, error: "resolution source evidence invalid", issues: source.issues };
			const historical = pending.some(
				(e) =>
					needsHistoricalLocks(e.decision as Decision, id) &&
					!source.decisions.some((decision) => same(decision, e.decision)),
			);
			if (historical) {
				const detail = "unfinished publication requires sorted historical attempt locks; use explicit resolver repair";
				return {
					id,
					case: null,
					ended: null,
					error: detail,
					issues: [{ check: "publication-historical-locks-required", detail, attempt: id }],
				};
			}
			if (needsWrite || d.publication) {
				if (!d.publication) {
					const detail =
						"resolution publication capability unavailable: operator TasksCli and semantic evidence validator required";
					return {
						id,
						case: null,
						ended: null,
						error: detail,
						issues: [{ check: "publication-capability-unavailable", detail, attempt: id }],
					};
				}
				const repaired = await repairPublication(
					a,
					d.publication.tasks(expected.source, expected.root),
					d.publication.validate,
				);
				if (!repaired.ok)
					return {
						id,
						case: null,
						ended: null,
						error: `resolution publication refused: ${repaired.issues.map((i) => i.detail).join("; ")}`,
						issues: repaired.issues,
					};
			}
		}
		for (const intent of found.filter((e) => e.type === "workspace-intent")) {
			if (!found.some((e) => e.type === "workspace") && typeof intent.path === "string")
				a.log.append("workspace-observation", {
					path: intent.path,
					exists: existsSync(intent.path),
					ownership: "unknown",
				});
		}
		recordInterruptedReview(a, found);
		const pendingQuestion = readRevisionQuestion(found, id);
		if (
			pendingQuestion &&
			!found.some((e) => ["question-closed", "question-declined", "resume-claimed"].includes(e.type))
		) {
			closePendingQuestionState(a.dir, a, pendingQuestion.questionId, (d.now ?? Date.now)(), "interrupted");
			if (
				found.some((e) => e.type === "relay-ask-intent") &&
				!found.some((e) => e.type === "relay-withdrawn" || e.type === "relay-taken")
			) {
				let inbox: RevisionInbox | null = null;
				try {
					inbox = d.inbox
						? d.inbox(a.dir, pendingQuestion.questionRoute)
						: relayInbox(which("relay", d.env.PATH ?? ""), bandEnv(d.env), a.dir);
				} catch {
					inbox = null;
				}
				if (inbox) {
					if (!a.log.read().events.some((e) => e.type === "relay-withdraw-intent"))
						a.log.append("relay-withdraw-intent", { questionId: pendingQuestion.questionId, reason: "asker" });
					try {
						const w = await inbox.withdraw(pendingQuestion.questionId);
						a.log.append("relay-withdrawn", {
							questionId: pendingQuestion.questionId,
							state: w?.state ?? "pruned",
						});
					} catch (error) {
						a.log.append("cleanup-uncertain", {
							target: "relay-withdraw",
							questionId: pendingQuestion.questionId,
							error: String((error as Error).message ?? error),
						});
					}
				} else {
					a.log.append("cleanup-uncertain", {
						target: "relay-withdraw",
						questionId: pendingQuestion.questionId,
						error: "relay inbox unavailable",
					});
				}
			}
		}
		if (
			detectDocumentProcedure(found) === "document-revision/1" &&
			found.some((e) => e.type === "artifact") &&
			!a.log.read().events.some((e) => e.type === "input-recheck")
		) {
			try {
				const inputEv = found.find((e) => e.type === "input") as { digest?: unknown } | undefined;
				const bytes = ownedBytes(join(a.dir, "input.json"), a.dir);
				const digest = createHash("sha256").update(bytes).digest("hex");
				if (typeof inputEv?.digest === "string" && digest === inputEv.digest) {
					const frozen = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as FrozenInput;
					const tasksRO = new TasksCli({ bin: d.tasksBin, cwd: expected.root, env: bandEnv(d.env) });
					const recordsRoot = await tasksRO.projectRecords(expected.source.project);
					a.log.append("input-recheck", { records: recheckInput(frozen, join(recordsRoot, "tasks")) });
				}
			} catch {
				/* Keep recovery progressing even when input or tracker cannot be rechecked. */
			}
		}
		const reportPath = join(a.dir, "attempt-report.md");
		let kase: 1 | 2 | 3 | 4 = 4;
		{
			const tasks = new TasksCli({
				bin: d.tasksBin,
				cwd: expected.root,
				env: bandEnv(d.env, { attemptId: id, runnerPid: process.pid }),
			});
			try {
				kase = (
					await recoverTask({
						a,
						events: a.log.read().events,
						reservation,
						tasks,
						taskId: expected.source.ref,
					})
				).case;
			} catch (error) {
				return {
					id,
					case: null,
					ended: null,
					error: String((error as Error).message ?? error),
					sourceRecoveryFailed: true,
				};
			}
		}
		const events = a.log.read().events;
		const document = isDocumentAttempt(events);
		const reason = events.some((e) => e.type === "write-failed") ? "report-failed" : "interrupted";
		const observation = events.filter((e) => e.type === "workspace-observation").at(-1);
		const line = `interrupted while ${stateBeforeRecovery(events)}; recovery case ${kase}${retry ? `; retry ${JSON.stringify(retry)}` : ""}${observation ? `; workspace ownership unknown: ${JSON.stringify(observation)}` : ""}`;
		if (existsSync(reportPath)) {
			const report = renderReport(events, {
				userFileChanges: userFileChanges(events),
				ended: reason,
				attemptId: id,
				attemptDir: a.dir,
			});
			const nextAction = report.indexOf("\n## Next action\n");
			const nextSection = report.indexOf("\n## ", nextAction + 1);
			if (nextAction < 0 || nextSection < 0)
				throw new Error("attempt report has no bounded generated Next action section; recovery remains unfinished");
			const recheckRecords = (events.findLast((e) => e.type === "input-recheck")?.records ?? null) as Record<
				string,
				string
			> | null;
			const recoveryExtras = [
				...(recheckRecords
					? Object.entries(recheckRecords).map(([recId, st]) => `- record ${recId}: recheck ${st}`)
					: []),
				...events
					.filter((e) => e.type === "cleanup-uncertain")
					.map(
						(e) =>
							`- unresolved external cleanup: ${String(e.target ?? "unknown")} (${String(e.questionId ?? "unknown")}): ${String(e.error ?? "unconfirmed")}`,
					),
			];
			appendFileSync(
				reportPath,
				`\n## Recovery\n\n- ${line}\n- end: ${reason}\n${recoveryExtras.length ? `${recoveryExtras.join("\n")}\n` : ""}${report.slice(nextAction, nextSection)}`,
			);
		} else
			writeFileSync(
				reportPath,
				renderReport(events, {
					userFileChanges: userFileChanges(events),
					recovery: line,
					ended: reason,
					attemptId: id,
					attemptDir: a.dir,
				}),
			);
		a.log.append("ended", { reason });
		// A complete pre-workspace protocol is certified only after unit cleanup and owned claim reconciliation.
		if (
			document
				? endedBeforeProposal(events, kase)
				: verifiedClaimBeforeWorkspace(events, id, expected.source.ref, expected.root, kase) ||
					(controlsSettled(events) &&
						events.filter((e) => e.type === "preflight").length === 1 &&
						events.some((e) => e.type === "preflight" && e.ok === false) &&
						events.every(
							(e) =>
								[
									"created",
									"retry-admission",
									"reserved",
									"preflight-intent",
									"eligibility",
									"input",
									"preflight",
									"admission-freshness",
									"cleanup-failed",
									"error",
									"recovery-started",
								].includes(e.type) ||
								((e.type === "control-intent" || e.type === "control-ended") && e.operation === "route-probe") ||
								(e.type === "state" && e.state === "preparing") ||
								(e.type === "scope" && e.role === "probe" && same(e.argv, ["true"]) && e.cwd === "/") ||
								(e.type === "scope-ended" &&
									events.some(
										(s) => s.type === "scope" && s.role === "probe" && s.unit === e.unit && typeof s.unit === "string",
									)),
						))
		) {
			const terminal = terminalSubject(
				id,
				readFileSync(a.log.path),
				`execution ended before ${document ? "a proposal was recorded" : "workspace creation"}: ${reason}`,
			);
			if (!terminal.ok) throw new Error(terminal.issues.map((i) => i.detail).join("; "));
			a.log.append("terminal-subject", { subject: terminal.value });
		}
		const unresolvedCleanup = events.filter((e) => e.type === "cleanup-uncertain");
		return {
			id,
			case: kase,
			ended: reason,
			...(retry ? { retry } : {}),
			...(unresolvedCleanup.length
				? {
						issues: [
							{
								check: "cleanup-uncertain",
								attempt: id,
								detail: `Unresolved external effects (${unresolvedCleanup.map((u) => String(u.target ?? "unknown")).join(", ")}); inspect relay inbox and tracker decisions.`,
							},
						],
					}
				: {}),
		};
	} catch (e) {
		return {
			id,
			case: null,
			ended: null,
			error: String((e as Error).message ?? e),
		};
	} finally {
		for (const lock of [...held.values()].reverse()) lock.release();
	}
}

/** A durable intent consumes one possible native session even without a recorded child ID. */
function recordInterruptedReview(a: Attempt, events: BandEvent[]): void {
	const intents = events.filter((event) => event.type === "review-submit-intent");
	if (!intents.length || events.some((event) => event.type === "review")) return;
	if (intents.length !== 1) throw new Error("interrupted attempt has contradictory review submission intents");
	const intent = intents[0];
	const route = intent.reviewRoute as
		| { name?: unknown; harness?: unknown; model?: unknown; digest?: unknown }
		| undefined;
	const packet = intent.packet as { tree?: string; packetDigest?: string; snapshotDigest?: string } | undefined;
	const preflight = events.findLast((event) => event.type === "preflight" && event.ok === true);
	if (
		!route ||
		(route.harness !== "pi" && route.harness !== "claude-code") ||
		!same(preflight?.reviewRoute, route) ||
		!packet?.tree ||
		!packet.packetDigest ||
		!packet.snapshotDigest ||
		(intent.requestedEffort !== "high" && intent.requestedEffort !== "medium")
	)
		throw new Error("interrupted review intent has unavailable route, packet or admission binding");
	const artifact = events.findLast((event) => event.type === "artifact");
	const subject = artifact?.subject as { tree?: string; attempt?: string } | undefined;
	if (!subject || subject.tree !== packet.tree || subject.attempt !== a.id)
		throw new Error("interrupted review intent does not bind its captured subject");
	const started = events.filter((event) => event.type === "review-started");
	if (started.length > 1 || (started[0] && (!same(started[0].reviewRoute, route) || !same(started[0].packet, packet))))
		throw new Error("interrupted review has contradictory native identity evidence");
	const afterIntent = events.slice(events.indexOf(intent) + 1);
	const scopes = afterIntent.filter((event) => event.type === "scope" && event.role === "review");
	if (scopes.length > 1) throw new Error("interrupted review has contradictory native scopes");
	const scope = scopes[0];
	if (scope && scope.unit !== unitName(a.id, "review", 1))
		throw new Error("interrupted review scope does not belong to the attempt");
	const scopeExit =
		scope &&
		afterIntent
			.slice(afterIntent.indexOf(scope) + 1)
			.filter((event) => event.type === "scope-ended" && event.unit === scope.unit);
	if (scopeExit && scopeExit.length > 1) throw new Error("interrupted review has contradictory scope exits");
	const exit = scopeExit?.[0]?.exit as Exit | undefined;
	if (
		scopeExit?.length &&
		(!exit ||
			(exit.code !== null && !Number.isInteger(exit.code)) ||
			(exit.signal !== null && typeof exit.signal !== "string") ||
			typeof exit.timedOut !== "boolean" ||
			typeof exit.stopped !== "boolean")
	)
		throw new Error("interrupted review has malformed scope exit evidence");
	const id = started[0]?.sessionId;
	const nativeRef =
		typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id) ? `${route.harness}:${id}` : null;
	a.log.append("review", {
		ok: false,
		subject,
		reason: "interrupted after durable review submission intent",
		reviewRoute: route,
		reviewFunding: intent.reviewFunding ?? null,
		packet,
		nativeRef,
		observedModel: started[0]?.observedModel ?? null,
		requestedEffort: intent.requestedEffort,
		observedEffort: started[0]?.observedEffort ?? null,
		measures: reviewMeasures(null, null, "unobserved", false),
		usageComplete: false,
		sessionPossiblyConsumed: 1,
		cancelRequested: false,
		cancelAcknowledged: null,
		exit: exit ?? null,
	});
}

/**
 * A document exists only once its `artifact` event is durable, and the worker writes nothing outside the attempt (spec §8):
 * with the units stopped, the ending is known when the controls settled and the source effect is known, either no
 * claim was ever attempted or recovery confirmed its own claim or park (cases 1 to 3).
 */
function endedBeforeProposal(events: BandEvent[], recoveryCase: number): boolean {
	return (
		controlsSettled(events) &&
		!events.some((e) => e.type === "artifact") &&
		(!events.some((e) => e.type === "claiming") || recoveryCase !== 4)
	);
}

/** No artifact is inferred from an ended or partial history; this recognizes only the confirmed claim protocol. */
function verifiedClaimBeforeWorkspace(
	events: BandEvent[],
	id: string,
	ref: string,
	root: string,
	recoveryCase: number,
): boolean {
	const preflight = events.filter((e) => e.type === "preflight");
	const claiming = events.filter((e) => e.type === "claiming");
	const claimed = events.filter((e) => e.type === "claimed");
	if (
		recoveryCase === 4 ||
		preflight.length !== 1 ||
		preflight[0].ok !== true ||
		preflight[0].probe !== "ok" ||
		claiming.length !== 1 ||
		claimed.length !== 1 ||
		claiming[0].ref !== ref ||
		claimed[0].ref !== ref ||
		claimed[0].session !== `band:${id}` ||
		events.indexOf(preflight[0]) >= events.indexOf(claiming[0]) ||
		events.indexOf(claiming[0]) >= events.indexOf(claimed[0])
	)
		return false;
	const startEvents = events.filter((e) => ["claiming", "claim-publication", "claimed"].includes(e.type));
	if (!confirmedStartEvents(startEvents, id, ref) || !controlsSettled(events)) return false;
	const scopes = events.filter((e) => e.type === "scope");
	if (
		!scopes.some((e) => same(e.argv, ["true"]) && e.cwd === "/") ||
		new Set(scopes.map((e) => e.unit)).size !== scopes.length
	)
		return false;
	for (const scope of scopes) {
		if (
			scope.role !== "probe" ||
			typeof scope.unit !== "string" ||
			!scope.unit.startsWith(`band-${id}-probe-`) ||
			events.indexOf(scope) > events.indexOf(claiming[0]) ||
			!(
				(same(scope.argv, ["true"]) && scope.cwd === "/") ||
				(scope.cwd === root &&
					[
						same(scope.argv, insideScope(["just", "--summary"])),
						same(scope.argv, insideScope(["just", "--dry-run", "gate"])),
					].some(Boolean))
			)
		)
			return false;
		const ended = events.filter((e) => e.type === "scope-ended" && e.unit === scope.unit);
		const exit = ended[0]?.exit as Record<string, unknown> | undefined;
		if (
			ended.length !== 1 ||
			events.indexOf(ended[0]) < events.indexOf(scope) ||
			events.indexOf(ended[0]) > events.indexOf(claiming[0]) ||
			!exit ||
			exit.code !== 0 ||
			exit.signal !== null ||
			exit.timedOut !== false ||
			exit.stopped !== false ||
			exit.error ||
			exit.stopError ||
			exit.leftover
		)
			return false;
	}
	return events.every(
		(e) =>
			[
				"created",
				"retry-admission",
				"reserved",
				"preflight-intent",
				"preflight",
				"input",
				"admission-freshness",
				"cleanup-failed",
				"error",
				"recovery-started",
			].includes(e.type) ||
			((e.type === "control-intent" || e.type === "control-ended") && e.operation === "route-probe") ||
			(e.type === "state" && e.state === "preparing") ||
			(e.type === "eligibility" && e.ok === true) ||
			startEvents.includes(e) ||
			scopes.includes(e) ||
			(e.type === "scope-ended" && scopes.some((scope) => scope.unit === e.unit)) ||
			(e.type === "source-write-intent" && e.ref === ref && events.indexOf(e) > events.indexOf(claimed[0])) ||
			(e.type === "reported" &&
				e.ref === ref &&
				["note", "park"].includes(String(e.write)) &&
				events.indexOf(e) > events.indexOf(claimed[0])),
	);
}

/** Only the predecessor log proves use; missing/corrupt evidence is never an unused grant. */
function inspectRetry(
	root: string,
	a: Attempt,
	source: SourceId,
	created: BandEvent,
	held: Map<string, LockHandle>,
): Recovered["retry"] {
	const value = created.retry;
	if (value === undefined) return undefined;
	const retry = value as { predecessor?: unknown; grant?: unknown } | null;
	if (
		!retry ||
		typeof retry.predecessor !== "string" ||
		!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(retry.predecessor) ||
		retry.predecessor === a.id
	)
		throw new Error("retry reference unavailable or invalid");
	let prior: { source: SourceId; root: string };
	try {
		prior = identity(root, retry.predecessor);
	} catch (error) {
		throw new Error(`retry evidence unavailable: ${(error as Error).message}`);
	}
	if (!same(prior.source, source)) throw new Error("retry predecessor source mismatch");
	const dir = join(root, retry.predecessor);
	if (!held.has(retry.predecessor))
		throw new Error(`retry predecessor ${retry.predecessor} unavailable under historical locks`);
	try {
		const read = new EventLog(join(dir, "events.jsonl")).read();
		if (
			!same(identity(root, retry.predecessor), prior) ||
			read.tornTail ||
			read.events.some((e) => e.type === "torn-tail-dropped")
		)
			throw new Error("retry predecessor evidence incomplete or changed");
		const classified = readRetryRecords(read.events);
		if (!classified.ok)
			throw new Error(`retry predecessor evidence invalid: ${classified.issues.map((i) => i.detail).join("; ")}`);
		const state = classified.value.find((s) => same(s.reference, retry.grant));
		if (!state) throw new Error("retry predecessor authority unavailable; consumption unknown");
		const request = created.request as { id?: unknown } | undefined;
		if (
			state.grant.subject.attempt !== retry.predecessor ||
			state.reference.attempt !== retry.predecessor ||
			!same(state.grant.source, source) ||
			!same(value, { predecessor: retry.predecessor, grant: state.reference }) ||
			state.grant.request.id === null ||
			request?.id !== state.grant.request.id
		)
			throw new Error("retry authority predecessor/source/request binding mismatch");
		if (state.consumedBy !== null && state.consumedBy !== a.id)
			throw new Error("retry consumption names another replacement");
		return { predecessor: retry.predecessor, consumed: state.consumedBy === a.id, replacement: state.consumedBy };
	} catch (error) {
		throw new Error(`retry evidence unavailable: ${(error as Error).message}`);
	}
}

/** Recovery retains its execution lock; multi-subject decisions belong to resolver's sorted historical-lock repair. */
function needsHistoricalLocks(d: Decision, id: string): boolean {
	switch (d.action) {
		case "supersede":
			return d.replacement.attempt !== id;
		case "map-integration":
			return d.landingSubject.attempt !== id;
		case "continue-after-integration":
			return true;
		case "retract-reconciliation":
			return true;
		case "authorize-retry":
			return (
				d.continuationId !== null ||
				d.comparisonSubjects.some((s) => s.attempt !== id) ||
				(d.fix !== null && d.fix.predecessor.attempt !== id)
			);
		default:
			return false;
	}
}
