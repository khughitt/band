import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { checkNoIntegration, observeIntegration } from "./adapters/tasks/integration.ts";
import {
	actorDisplay,
	parseResolutionNote,
	publishSourceDecision,
	readSourceDecisions,
	validatePublication,
} from "./adapters/tasks/resolution.ts";
import { readRequest } from "./adapters/tasks/snapshot.ts";
import { defaultBranch, resolveAttemptBases } from "./adapters/tasks/workspace.ts";
import { admissionView, beginAdmissionScan } from "./admission/index.ts";
import { type AttemptStore, isDocumentAttempt, readAttemptSummaries } from "./attempts.ts";
import type { Attempt } from "./attempts.ts";
import { loadKind, loadPolicy } from "./config.ts";
import { ownedBytes, readDocument } from "./document.ts";
import { type BandEvent, EventLog } from "./events.ts";
import { parseObservationInput, recordObservation } from "./external-registration.ts";
import { computeRetryGrant } from "./grant.ts";
import { type LockHandle, tryLock } from "./lock.ts";
import { canonicalJson } from "./request.ts";
import { type DocumentSubject, type Issue, type Result, type Subject, parseSubject } from "./resolution-schema.ts";
import { readRetryRecords, recordRetryDecision, repairPublication, tryItemLock } from "./resolution-store.ts";
import { validateDecision } from "./resolution-validation.ts";
import {
	type Decision,
	type DecisionRef,
	type FrozenEvidence,
	type Resolution,
	type ResolutionInput,
	type SourceId,
	activeDecisions,
	decisionDigest,
	parseDecision,
	projectResolution,
	terminalSubject,
} from "./resolution.ts";
import { parseReview } from "./review.ts";
import { detectDocumentProcedure, projectRounds, readRevisionQuestion } from "./revision/projection/index.ts";
import { reviewCapacity } from "./sweep.ts";
import { NoFetchUnsupported, type Run, type TaskDetail, TasksCli, prefixOf } from "./tasks-cli.ts";

export type ResolveDeps = {
	attemptsRoot: string;
	tasksBin: string;
	callerCwd: string;
	env: Record<string, string>;
	run: Run;
	action: string | null;
	retryConfig?: { bandRoot: string; policyPath: string };
};
export type ResolveMainDeps = ResolveDeps & { reviewCap: number | null; now?: () => number };

const isAttemptId = (value: string) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);
const publicAttempt = (value: string | null) => (value !== null && isAttemptId(value) ? value : null);
const publicIssues = (issues: Issue[]) =>
	issues.map(({ check, attempt }) => ({ check, attempt: publicAttempt(attempt) }));
const publicObservation = (o: Resolution["attempts"][number]["integration"]) => ({
	attempt: publicAttempt(o.attempt),
	subject: o.subject,
	destination: o.destination,
	landingCommits: o.landingCommits,
	before: o.before,
	after: o.after,
	state: o.state,
	evidence: o.evidence,
	creditedAttempt: publicAttempt(o.creditedAttempt),
	issues: publicIssues(o.issues),
});

const failureExit = (issues: Issue[]): 1 | 2 =>
	issues.some((i) =>
		[
			"source-unavailable",
			"attempt-store-unreadable",
			"request-input-unreadable",
			"attempt-evidence-unavailable",
			"artifact-unavailable",
			"frozen-evidence-unavailable",
			"retry-evidence-unavailable",
			"comparison-evidence-unavailable",
			"integration-unavailable",
			"external-observation-unavailable",
			"registration-source-evidence-unavailable",
			"registration-note-unconfirmed",
			"publication-incomplete",
		].includes(i.check),
	)
		? 1
		: 2;
const publicVerdict = (value: unknown) =>
	typeof value === "string" && ["incomplete", "passed", "not-passed"].includes(value) ? value : null;
const publicEnding = (value: string | null) =>
	value === null ? null : /^[a-z][a-z-]{0,63}$/.test(value) ? value : "recorded";

/** Explicit projection: original events, findings and source prose can contain private local locators. */
export function resolutionReport(
	input: ResolutionInput,
	review: ReturnType<typeof reviewCapacity>,
	options: { admission?: ReturnType<typeof admissionView>; nowMs?: number } = {},
) {
	const r = projectResolution(input);
	const nowMs = options.nowMs ?? Date.now();
	const observedReservations =
		options.admission && options.admission.status === "observed" ? options.admission.reservations : [];
	const revisionDetails = (a: Resolution["attempts"][number]) => {
		if (detectDocumentProcedure(a.agentEvidence) !== "document-revision/1") return null;
		const resView = observedReservations.find((row) => row.ref.attempt === a.id);
		const reservedEv = a.agentEvidence.find((e) => e.type === "reserved") as { deadlineMs?: unknown } | undefined;
		const q = isAttemptId(a.id) ? readRevisionQuestion(a.agentEvidence, a.id) : null;
		const deadlineMs =
			typeof reservedEv?.deadlineMs === "number" && Number.isSafeInteger(reservedEv.deadlineMs)
				? reservedEv.deadlineMs
				: (resView?.revision?.deadlineMs ?? q?.deadlineMs ?? null);
		const proj = isAttemptId(a.id) ? projectRounds(a.agentEvidence, a.id) : null;
		const round = proj?.ok ? (proj.rounds.at(-1)?.round ?? 0) : null;
		const qSettled =
			a.ended !== null ||
			a.agentEvidence.some((e) => ["question-closed", "question-declined", "resume-claimed"].includes(e.type));
		const cutoffMs = q ? Math.min(q.deadlineMs, q.asked.expiresAt) : deadlineMs;
		const expired = a.ended === null && cutoffMs !== null && nowMs >= cutoffMs;
		const pubId = publicAttempt(a.id);
		const waitingQuestion =
			q && !qSettled
				? {
						questionId: q.questionId,
						route: q.questionRoute,
						cutoffMs: Math.min(q.deadlineMs, q.asked.expiresAt),
						expired: nowMs >= Math.min(q.deadlineMs, q.asked.expiresAt),
						resumeCommand: pubId ? `band resume ${pubId}` : null,
						cancelCommand: pubId ? `band cancel ${pubId}` : null,
					}
				: null;
		return {
			procedure: "document-revision/1" as const,
			round,
			deadlineMs,
			expired,
			heldSlots: {
				execution: resView?.executionHeld ?? null,
				review: resView?.reviewHeld ?? null,
				consumedLaunches: resView?.revision?.consumedCount ?? null,
				remainingLaunches: resView?.revision?.remainingLaunches ?? null,
			},
			waitingQuestion,
			cancelCommand: a.ended === null && pubId ? `band cancel ${pubId}` : null,
		};
	};
	return {
		nextActions: r.attempts
			.filter((a) => a.countsReview !== false || a.issues.length)
			.map((a) => {
				const pubId = publicAttempt(a.id) ?? "unbound source attempt";
				const rev = revisionDetails(a);
				if (a.ended === null && rev?.waitingQuestion) {
					return rev.waitingQuestion.expired
						? `${pubId}: revision deadline expired; run band resume ${pubId} or band cancel ${pubId} to close the question`
						: `${pubId}: waiting on clarification ${rev.waitingQuestion.questionId}; answer then run band resume ${pubId}, or run band cancel ${pubId}`;
				}
				return `${pubId}: ${a.ended === null ? "recover or replay the unfinished operation" : a.judgment === "pending" ? "review the frozen subject and record a judgment" : "inspect integration and source completion separately"}`;
			}),
		source: { identity: r.source, status: input.task?.task.status ?? null },
		currentRequest:
			input.request.id !== null && /^req-[a-f0-9]{64}$/.test(input.request.id)
				? { id: input.request.id, reason: null }
				: { id: null, reason: "current request unbound; supply exact action and local inputs" },
		authority: { basis: "supervised-source-instruction", authenticated: false },
		review: {
			cap: review.cap,
			outstanding: review.outstanding,
			lower_bound: review.lower_bound,
			attempts: review.attempts.filter(isAttemptId),
			uncertain: review.uncertain.filter(isAttemptId),
			headroom: review.headroom,
			unboundAttempts: new Set([...review.attempts, ...review.uncertain].filter((id) => !isAttemptId(id))).size,
		},
		observations: input.observations.map(publicObservation),
		resolution: {
			source: r.source,
			decisions: r.decisions,
			noIntegration: r.noIntegration.map((proof) => ({
				reference: proof.reference,
				issues: publicIssues(proof.issues),
			})),
			attempts: r.attempts.map((a) => {
				const rev = revisionDetails(a);
				return {
					id: publicAttempt(a.id),
					subject: a.subject,
					...(a.selectedRound !== undefined ? { selectedRound: a.selectedRound } : {}),
					...(a.unreviewed !== undefined ? { unreviewed: a.unreviewed } : {}),
					...(rev ? { revision: rev } : {}),
					request:
						a.request.id !== null && /^req-[a-f0-9]{64}$/.test(a.request.id)
							? { id: a.request.id, reason: null }
							: { id: null, reason: "historical request unavailable" },
					touched: a.touched,
					judgment: a.judgment,
					supersededBy: a.supersededBy,
					integration: publicObservation(a.integration),
					ended: publicEnding(a.ended),
					countsReview: a.countsReview,
					issues: publicIssues(a.issues),
					agentVerdict: publicVerdict(a.agentEvidence.filter((e) => e.type === "verdict").at(-1)?.outcome),
					evidenceRef: isAttemptId(a.id) ? `attempt:${a.id}` : null,
				};
			}),
			evidence: r.evidence.map((e) => ({
				subject: e.subject,
				reviewBound: e.reviewBound,
				checks: e.checks.map((c) => ({
					code: c.code,
					signal: c.signal === null ? null : /^SIG[A-Z0-9]+$/.test(c.signal) ? c.signal : "unavailable",
					timedOut: c.timedOut,
					stopped: c.stopped,
					failed: c.failed,
				})),
				findingRefs: e.findings.map((f) => ({ id: f.id, severity: f.finding.severity })),
				unverifiedRefs: e.unverified.map((u) => u.id),
				issues: publicIssues(e.issues),
			})),
			retryGrants: r.retryGrants.map((g) => ({
				reference: g.reference,
				confirmed: g.confirmed,
				consumedBy: g.consumedBy,
				revoked: g.revoked,
				usable: g.usable,
				issues: publicIssues(g.issues),
			})),
			issues: publicIssues(r.issues),
			notesSince: { state: r.notesSince.state, count: r.notesSince.count, otherCount: r.notesSince.otherCount },
		},
	};
}
export type ResolutionReport = ReturnType<typeof resolutionReport>;

export async function resolveMain(
	argv: string[],
	dependencies: ResolveMainDeps,
): Promise<{ exitCode: 0 | 1 | 2; output: unknown }> {
	let parsed: ReturnType<typeof parseArgs<{ options: { action: { type: "string" } }; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: argv, allowPositionals: true, options: { action: { type: "string" } } });
	} catch {
		return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
	}
	const d = { ...dependencies, action: parsed.values.action ?? dependencies.action };
	const [command, target, ...extra] = parsed.positionals;
	if (
		!target ||
		target.startsWith("-") ||
		extra.length ||
		!["inspect", "reconcile", "record", "repair"].includes(command)
	)
		return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
	if (command === "record") {
		if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target))
			return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
		let value: unknown;
		try {
			value = readRecord(target);
		} catch (error) {
			return {
				exitCode: error instanceof SyntaxError ? 2 : 1,
				output: {
					issues: [{ check: error instanceof SyntaxError ? "resolve-input-invalid" : "resolve-input-unavailable" }],
				},
			};
		}
		const decision = parseDecision(value);
		if (value && typeof value === "object" && Object.hasOwn(value, "operation")) {
			const observation = parseObservationInput(value);
			if (!observation.ok) return { exitCode: 2, output: { issues: publicIssues(observation.issues) } };
			const result = await recordObservation(observation.value, d, () => readResolution(observation.value.source, d));
			return result.ok
				? { exitCode: 0, output: result.value }
				: {
						exitCode: failureExit(result.issues),
						output: { issues: publicIssues(result.issues) },
					};
		}
		if (!decision.ok) return { exitCode: 2, output: { issues: publicIssues(decision.issues) } };
		return recordDecision(decision.value, d);
	}
	let source: SourceId;
	try {
		source = { kind: "tasks", project: prefixOf(target), ref: target };
		if (!/^[a-z][a-z0-9-]*-[a-f0-9]{6}$/.test(target)) throw new Error("invalid task id");
	} catch {
		return { exitCode: 2, output: { issues: [{ check: "resolve-source-invalid" }] } };
	}
	if (command === "repair") return repairDecisions(source, d);
	const policyPath = d.retryConfig?.policyPath;
	const config = policyPath && existsSync(policyPath) ? loadPolicy(policyPath).tasks.admission : null;
	const scan = beginAdmissionScan(config, policyPath ?? "", d.attemptsRoot);
	const input = await readResolution(source, d);
	const resolutions = await readResolutions(input.store, d, [projectResolution(input)]);
	const storeIssues = input.store.storeError ? [issue("attempt-store-unreadable", "attempt store unreadable")] : [];
	for (const a of input.store.attempts)
		if (!a.ok) storeIssues.push(issue("read-error", "attempt history unavailable", a.id));
	const review = reviewCapacity({ resolutions, storeIssues, cap: d.reviewCap });
	const admission = admissionView(scan, input.store, review);
	const report = {
		...resolutionReport(input, reviewCapacity({ resolutions, storeIssues, cap: d.reviewCap, admission }), {
			admission,
			nowMs: (d.now ?? Date.now)(),
		}),
		admission,
	};
	return {
		exitCode:
			report.resolution.issues.some(
				(i) =>
					i.check !== "accepted-awaiting-integration" &&
					(i.check !== "note-history-unknown" || report.resolution.attempts.length > 0),
			) ||
			report.resolution.evidence.some((e) => e.issues.length) ||
			storeIssues.length
				? 1
				: 0,
		output: report,
	};
}

function readRecord(path: string): unknown {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new SyntaxError("record must be a regular file");
		const bytes = Buffer.alloc(1024 * 1024 + 1);
		let size = 0;
		while (size < bytes.length) {
			const n = readSync(fd, bytes, size, bytes.length - size, null);
			if (n === 0) break;
			size += n;
		}
		if (size > 1024 * 1024) throw new SyntaxError("record exceeds 1 MiB");
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
		} catch {
			throw new SyntaxError("record is not UTF8");
		}
		return JSON.parse(text);
	} finally {
		closeSync(fd);
	}
}

/** Operator capability is constructed here, never from an execution's synthetic identity. */
export function publicationCapability(d: ResolveDeps) {
	return {
		tasks: (_source: SourceId, root: string) => new TasksCli({ bin: d.tasksBin, cwd: root, env: d.env }),
		validate: (decision: Decision) => validatePublicationEvidence(decision, d),
	};
}

async function validatePublicationEvidence(decision: Decision, d: ResolveDeps): Promise<Result<null>> {
	const input = await readResolution(decision.source, d);
	const semantic = validateDecision(decision, input);
	if (!semantic.ok) return semantic;
	const tasks = new TasksCli({ bin: d.tasksBin, cwd: d.callerCwd, env: d.env });
	const root = await tasks.projectRoot(decision.source.project);
	if (decision.action === "authorize-retry") {
		if (decision.constraints.reviewRoute) {
			if (!d.retryConfig)
				return {
					ok: false,
					issues: [
						issue("review-route-input-unreadable", "current retry policy unavailable", decision.subject.attempt),
					],
				};
			const { bandRoot, policyPath } = d.retryConfig;
			try {
				const policy = loadPolicy(policyPath);
				const kind = loadKind(join(bandRoot, "kinds", `${decision.constraints.kind}.toml`));
				const grant = computeRetryGrant(kind, decision.constraints, policy.tasks, decision.source.project);
				if (!grant.ok) return { ok: false, issues: [issue(grant.check, grant.detail, decision.subject.attempt)] };
			} catch {
				return {
					ok: false,
					issues: [
						issue(
							"review-route-input-unreadable",
							"current retry kind or policy unavailable",
							decision.subject.attempt,
						),
					],
				};
			}
		}
		const bases = await resolveAttemptBases(root, decision, null, d.run);
		return bases.ok ? { ok: true, value: null } : bases;
	}
	if (decision.action === "not-integrated") {
		const observation = input.observations.find((o) => same(o.subject, decision.subject));
		if (!observation)
			return {
				ok: false,
				issues: [issue("integration-unavailable", "exact current observation required", decision.subject.attempt)],
			};
		const recordsRoot = await tasks.projectRecords(decision.source.project);
		const proof = await checkNoIntegration({
			source: decision.source,
			decision,
			decisions: [...input.decisions, decision],
			subject: decision.subject,
			root,
			recordsRoot,
			trackerDir: join(recordsRoot, "tasks"),
			destinationRef: `refs/heads/${await defaultBranch(root, d.run)}`,
			observation,
			run: d.run,
		});
		return proof.ok ? { ok: true, value: null } : proof;
	}
	if (decision.action === "map-integration") {
		const observations = await observeIntegration({
			source: decision.source,
			root,
			destinationRef: `refs/heads/${await defaultBranch(root, d.run)}`,
			subjects: input.evidence.map((e) => e.subject),
			fixes: [],
			decisions: [...input.decisions, decision],
			run: d.run,
		});
		const observation = observations.find((o) => same(o.subject, decision.subject));
		if (!observation || observation.state !== "confirmed-mapping" || observation.issues.length)
			return {
				ok: false,
				issues: observation?.issues.length
					? observation.issues
					: [issue("integration-mapping-invalid", "mapping not verified", decision.subject.attempt)],
			};
	}
	return { ok: true, value: null };
}

function involved(decisions: Decision[], input: ResolutionInput): string[] {
	const ids = new Set<string>();
	for (const d of decisions) {
		ids.add(d.subject.attempt);
		if (d.action === "supersede") ids.add(d.replacement.attempt);
		if (d.action === "map-integration") ids.add(d.landingSubject.attempt);
		if (d.action === "authorize-retry") for (const s of d.comparisonSubjects) ids.add(s.attempt);
		if (
			d.action === "continue-after-integration" ||
			d.action === "retract-reconciliation" ||
			(d.action === "authorize-retry" && d.continuationId)
		)
			for (const a of projectResolution(input).attempts) ids.add(a.id);
	}
	if ([...ids].some((id) => !isAttemptId(id)))
		throw new Error("historical attempt identity invalid; restore source/log binding before repair");
	return [...ids].sort();
}

async function recordDecision(decision: Decision, d: ResolveDeps): Promise<{ exitCode: 0 | 1 | 2; output: unknown }> {
	if (decision.source.kind !== "tasks") return { exitCode: 2, output: { issues: [{ check: "source-unsupported" }] } };
	let item: LockHandle | null = null;
	const attempts = new Map<string, Attempt>();
	try {
		item = tryItemLock(d.attemptsRoot, decision.source);
		if (!item) return { exitCode: 2, output: { issues: [{ check: "item-locked" }] } };
		const input = await readResolution(decision.source, d);
		for (const id of involved([decision], input)) {
			const dir = join(d.attemptsRoot, id);
			if (!existsSync(dir)) continue;
			const lock = tryLock(join(dir, "lock"));
			if (!lock) return { exitCode: 2, output: { issues: [{ check: "attempt-locked", attempt: id }] } };
			attempts.set(id, { id, dir, lock, log: new EventLog(join(dir, "events.jsonl")) });
		}
		const current = await readResolution(decision.source, d);
		if (!same(involved([decision], input), involved([decision], current)))
			return { exitCode: 2, output: { issues: [{ check: "historical-lock-set-changed" }] } };
		const registry = new TasksCli({ bin: d.tasksBin, cwd: d.callerCwd, env: d.env });
		const capability = publicationCapability(d);
		const tasks = capability.tasks(decision.source, await registry.projectRoot(decision.source.project));
		const a = attempts.get(decision.subject.attempt);
		if (
			a?.log
				.read()
				.events.some(
					(e) =>
						["resolution-intent", "retry-authorized", "retry-revoked"].includes(e.type) &&
						(e.decision as { id?: unknown } | undefined)?.id === decision.id &&
						(!same(e.decision, decision) || e.digest !== decisionDigest(decision)),
				)
		)
			return {
				exitCode: 2,
				output: { issues: [{ check: "publication-intent-conflict", attempt: decision.subject.attempt }] },
			};
		let result: Result<DecisionRef>;
		if (decision.action === "authorize-retry" || decision.action === "revoke-retry") {
			if (!a)
				return {
					exitCode: 1,
					output: { issues: [{ check: "retry-evidence-unavailable", attempt: decision.subject.attempt }] },
				};
			result = await recordRetryDecision(a, tasks, decision, capability.validate);
		} else {
			const checked = await validatePublication(tasks, decision, capability.validate);
			if (!checked.ok)
				return { exitCode: failureExit(checked.issues), output: { issues: publicIssues(checked.issues) } };
			if (checked.value.replay) return { exitCode: 0, output: checked.value.reference };
			if (a && !a.log.read().events.some((e) => e.type === "resolution-intent" && same(e.decision, decision)))
				a.log.append("resolution-intent", { decision, digest: decisionDigest(decision) });
			result = await publishSourceDecision(tasks, decision, capability.validate);
			const reference = result.ok ? result.value : null;
			if (
				reference &&
				a &&
				!a.log.read().events.some((e) => e.type === "resolution-published" && same(e.reference, reference))
			)
				a.log.append("resolution-published", { reference });
		}
		return result.ok
			? { exitCode: 0, output: result.value }
			: { exitCode: failureExit(result.issues), output: { issues: publicIssues(result.issues) } };
	} catch {
		return {
			exitCode: 1,
			output: { issues: [{ check: "resolution-write-unavailable", attempt: decision.subject.attempt }] },
		};
	} finally {
		for (const a of [...attempts.values()].reverse()) a.lock.release();
		item?.release();
	}
}

async function repairDecisions(source: SourceId, d: ResolveDeps): Promise<{ exitCode: 0 | 1 | 2; output: unknown }> {
	let item: LockHandle | null = null;
	const attempts = new Map<string, Attempt>();
	const intents = (input: ResolutionInput): Result<Decision[]> => {
		const decisions: Decision[] = [];
		for (const a of projectResolution(input).attempts)
			for (const event of a.agentEvidence)
				if (["resolution-intent", "retry-authorized", "retry-revoked"].includes(event.type)) {
					const parsed = parseDecision(event.decision);
					if (
						!parsed.ok ||
						event.digest !== decisionDigest(parsed.value) ||
						parsed.value.subject.attempt !== a.id ||
						!same(parsed.value.source, source) ||
						decisions.some((d) => d.id === parsed.value.id && !same(d, parsed.value))
					)
						return {
							ok: false,
							issues: [issue("publication-intent-invalid", "restore exact intent bindings before repair", a.id)],
						};
					if (!decisions.some((d) => same(d, parsed.value))) decisions.push(parsed.value);
				}
		return { ok: true, value: decisions };
	};
	try {
		item = tryItemLock(d.attemptsRoot, source);
		if (!item) return { exitCode: 2, output: { issues: [{ check: "item-locked" }] } };
		const input = await readResolution(source, d);
		if (!input.task || input.store.storeError) return { exitCode: 1, output: { issues: publicIssues(input.issues) } };
		const before = intents(input);
		if (!before.ok) return { exitCode: 2, output: { issues: publicIssues(before.issues) } };
		const ids = involved(before.value, input);
		for (const id of ids) {
			const dir = join(d.attemptsRoot, id);
			if (!existsSync(dir))
				return { exitCode: 1, output: { issues: [{ check: "attempt-evidence-unavailable", attempt: id }] } };
			const lock = tryLock(join(dir, "lock"));
			if (!lock) return { exitCode: 2, output: { issues: [{ check: "attempt-locked", attempt: id }] } };
			attempts.set(id, { id, dir, lock, log: new EventLog(join(dir, "events.jsonl")) });
		}
		const current = await readResolution(source, d);
		const after = intents(current);
		if (!after.ok) return { exitCode: 2, output: { issues: publicIssues(after.issues) } };
		if (!same(before.value, after.value) || !same(ids, involved(after.value, current)))
			return { exitCode: 2, output: { issues: [{ check: "historical-lock-set-changed" }] } };
		const registry = new TasksCli({ bin: d.tasksBin, cwd: d.callerCwd, env: d.env });
		const capability = publicationCapability(d);
		const tasks = capability.tasks(source, await registry.projectRoot(source.project));
		const references: DecisionRef[] = [];
		for (const id of [...new Set(after.value.map((d) => d.subject.attempt))].sort()) {
			const a = attempts.get(id);
			if (!a) return { exitCode: 1, output: { issues: [{ check: "attempt-evidence-unavailable", attempt: id }] } };
			const result = await repairPublication(a, tasks, capability.validate);
			if (!result.ok)
				return {
					exitCode: failureExit(result.issues),
					output: {
						issues: publicIssues(result.issues),
						nextActions: ["Confirm termination or restore exact evidence before replaying this repair."],
					},
				};
			references.push(...result.value);
		}
		return { exitCode: 0, output: { references } };
	} catch {
		return { exitCode: 1, output: { issues: [{ check: "publication-repair-unavailable" }] } };
	} finally {
		for (const a of [...attempts.values()].reverse()) a.lock.release();
		item?.release();
	}
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({ check, detail, attempt });
const flags = ["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false"];

function memoizeObjectReads(root: string, run: Run): Run {
	const fullId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
	const treeSuffix = "^{tree}";
	const results = new Map<string, Awaited<ReturnType<Run>>>();
	let objectIdWidth: number | undefined;
	return async (bin, args, cwd) => {
		if (bin !== "git" || cwd !== root || !flags.every((flag, index) => args[index] === flag))
			return run(bin, args, cwd);
		const command = args.slice(flags.length);
		const [operation, operand, id] = command;
		let objectId: string;
		if (operation === "cat-file" && command.length === 3 && operand === "-t") objectId = id;
		else if (operation === "rev-parse" && command.length === 2 && operand.endsWith(treeSuffix))
			objectId = operand.slice(0, -treeSuffix.length);
		else return run(bin, args, cwd);
		if (!fullId.test(objectId)) return run(bin, args, cwd);
		// A hex name of the other width can resolve as a ref or abbreviated object.
		if (objectIdWidth === undefined) {
			const format = await run("git", [...flags, "rev-parse", "--show-object-format=storage"], root).catch(() => null);
			const storage = format?.code === 0 ? format.out.trim() : "";
			objectIdWidth = storage === "sha1" ? 40 : storage === "sha256" ? 64 : 0;
		}
		if (objectId.length !== objectIdWidth) return run(bin, args, cwd);
		const key = JSON.stringify(command);
		const cached = results.get(key);
		if (cached) return cached;
		const result = await run(bin, args, cwd);
		if (result.code === 0) results.set(key, result);
		return result;
	};
}

/** What a document's reviewer read: exactly the subject's two digests and the rubric and prompt digests (spec §7). */
function documentPacket(packet: unknown, subject: DocumentSubject): boolean {
	const p = packet as Record<string, unknown> | null;
	return (
		p !== null &&
		typeof p === "object" &&
		!Array.isArray(p) &&
		same(Object.keys(p).sort(), ["digest", "inputDigest", "packetDigest", "rubricDigest"]) &&
		Object.values(p).every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) &&
		p.inputDigest === subject.inputDigest &&
		p.digest === subject.digest
	);
}

/** Reads frozen evidence only; never captures a current checkout or reconstructs an old review. */
async function frozenEvidence(
	subject: Subject,
	events: BandEvent[],
	root: string,
	source: SourceId,
	d: ResolveDeps,
): Promise<FrozenEvidence> {
	const out: FrozenEvidence = {
		subject,
		paths: [],
		findings: [],
		unverified: [],
		reviewBound: false,
		checks: [],
		issues: [],
	};
	const dir = join(d.attemptsRoot, subject.attempt);
	const git = async (...args: string[]) => {
		const result = await d.run("git", [...flags, ...args], root);
		if (result.code !== 0) throw new Error(`Git ${args[0]} could not verify retained evidence`);
		return result.out;
	};
	try {
		if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(subject.attempt)) throw new Error("invalid attempt identity");
		if (subject.kind === "git") {
			const artifact = events.filter((e) => e.type === "artifact" && same(e.subject, subject)).at(-1);
			if (
				!artifact ||
				typeof artifact.manifestPath !== "string" ||
				!/^artifact-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/.test(
					basename(artifact.manifestPath),
				)
			)
				throw new Error("frozen manifest locator unavailable");
			const bytes = ownedBytes(join(dir, basename(artifact.manifestPath)), dir);
			let parsedManifest: unknown;
			try {
				parsedManifest = JSON.parse(bytes.toString("utf8"));
			} catch {
				throw new Error("frozen manifest is not valid JSON");
			}
			if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest))
				throw new Error("manifest must be an object");
			const manifest = parsedManifest as Record<string, unknown>;
			if (
				!manifest ||
				!same(Object.keys(manifest).sort(), ["paths", "retainedRefs", "schema", "subject"]) ||
				manifest.schema !== 1 ||
				!same(manifest.subject, subject) ||
				!Array.isArray(manifest.paths) ||
				manifest.paths.some(
					(p: unknown) => typeof p !== "string" || !p || p.startsWith("/") || p.split("/").includes(".."),
				)
			)
				throw new Error("manifest schema or subject differs");
			const { manifestDigest, ...unsigned } = subject;
			if (
				sha(canonicalJson({ ...manifest, subject: unsigned })) !== manifestDigest ||
				bytes.toString("utf8") !== `${canonicalJson(manifest)}\n`
			)
				throw new Error("manifest digest or canonical bytes differ");
			const objects = [
				["tree", subject.tree, "tree"],
				["head", subject.head, "commit"],
				["start", subject.startCommit, "commit"],
				["review", subject.reviewBase, "commit"],
			];
			const refs = objects.map(([role, id]) => `refs/band/artifacts/${subject.attempt}/${subject.tree}/${role}-${id}`);
			if (!same(manifest.retainedRefs, refs) || !same(artifact.retainedRefs, refs))
				throw new Error("manifest retention references differ");
			for (const [index, [, id, type]] of objects.entries()) {
				const symbolic = await d.run("git", [...flags, "symbolic-ref", "--quiet", "--no-recurse", refs[index]], root);
				if (
					symbolic.code !== 1 ||
					(await git("rev-parse", "--verify", refs[index])).trim() !== id ||
					(await git("cat-file", "-t", id)).trim() !== type
				)
					throw new Error("retained object/ref missing or rebound");
			}
			const paths = (
				await git(
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-renames",
					"--name-only",
					"-z",
					subject.reviewBase,
					subject.tree,
					"--",
				)
			)
				.split("\0")
				.filter(Boolean);
			const patchArgs = [
				"diff",
				"--no-renames",
				"--binary",
				"--unified=3",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				"--submodule=short",
				"--output-indicator-new=+",
				"--output-indicator-old=-",
				"--output-indicator-context= ",
			];
			const patch = await git(...patchArgs, subject.reviewBase, subject.tree, "--");
			const dirty = await git(...patchArgs, subject.head, subject.tree, "--");
			if (
				!same(paths, manifest.paths) ||
				sha(`${patch}\0${paths.join("\0")}`) !== subject.patchDigest ||
				(dirty ? sha(dirty) : null) !== subject.dirtyDigest
			)
				throw new Error("retained tree differs from captured patch/paths/dirty binding");
			if (subject.dirtyDigest === null && (await git("rev-parse", `${subject.head}^{tree}`)).trim() !== subject.tree)
				throw new Error("clean HEAD differs from frozen tree");
			out.paths = paths;
		} else if (subject.kind === "no-artifact") {
			if (
				!events.some((e) => e.type === "terminal-subject" && same(e.subject, subject)) ||
				events.some((e) => ["workspace-intent", "workspace", "artifact"].includes(e.type))
			)
				throw new Error("no-artifact boundary is not established");
			const bytes = ownedBytes(join(dir, "events.jsonl"), dir);
			let end = 0;
			for (const line of bytes.toString("utf8").split("\n")) {
				end += Buffer.byteLength(line) + 1;
				if (JSON.parse(line).type === "ended") break;
			}
			const terminal = terminalSubject(subject.attempt, bytes.subarray(0, end), subject.reason);
			if (!terminal.ok || !same(terminal.value, subject)) throw new Error("terminal log-prefix digest differs");
		} else if (subject.kind === "document") {
			// A sealed file is a document only once its artifact event is durable and round-projected (spec §8).
			const rounds = projectRounds(events, subject.attempt);
			if (!rounds.ok) {
				if (rounds.procedure === "single-pass/1" && rounds.check === "review-evidence-invalid") {
					readDocument(dir, subject, source, {});
				}
				out.issues.push(issue(rounds.check, rounds.detail, subject.attempt));
				return out;
			}
			const round = rounds.rounds.find((r) => r.artifact && same(r.artifact.subject, subject));
			if (!round?.artifact) throw new Error("document artifact event unavailable");
			const createdReq = events.find((e) => e.type === "created")?.request as { id?: string | null } | undefined;
			readDocument(
				dir,
				subject,
				source,
				rounds.procedure === "document-revision/1"
					? {
							requestId: createdReq?.id ?? null,
							revision:
								round.round === 1
									? { round: 1 }
									: {
											round: 2,
											previousDigest: round.artifact.previousDigest ?? "",
											previousReviewDigest: round.artifact.previousReviewDigest ?? "",
										},
						}
					: {},
			);
			out.reviewBound = round.reviewState === "reviewed";
			out.findings.push(...round.findings);
			out.unverified.push(...round.unverified);
			return out;
		} else throw new Error("unsupported external artifact scheme");
	} catch (error) {
		out.issues.push(
			issue(
				"frozen-evidence-unavailable",
				error instanceof Error && !("code" in error) ? error.message : "owned frozen evidence could not be read",
				subject.attempt,
			),
		);
	}
	for (const event of events.filter((e) => e.type === "review" && e.ok === true && same(e.subject, subject))) {
		if (subject.kind === "document" && !documentPacket(event.packet, subject)) {
			out.issues.push(issue("review-evidence-invalid", "review packet differs from the document", subject.attempt));
			continue;
		}
		const parsed = parseReview(
			`\`\`\`band-review\n${JSON.stringify({ findings: event.findings, unverified: event.unverified, verdict: event.verdict })}\n\`\`\``,
		);
		if (!parsed.ok) {
			out.issues.push(issue("review-evidence-invalid", "bound review payload is malformed", subject.attempt));
			continue;
		}
		const findings = parsed.findings.map((finding, index) => ({
			id: `finding-${sha(canonicalJson({ subject, index, finding }))}`,
			finding,
		}));
		const unverified = parsed.unverified.map((item, index) => ({
			id: `unverified-${sha(canonicalJson({ subject, index, unverified: item }))}`,
			item,
		}));
		if (
			!same(
				event.findingRefs,
				findings.map((f) => f.id),
			) ||
			!same(
				event.unverifiedRefs,
				unverified.map((f) => f.id),
			)
		) {
			out.issues.push(
				issue(
					"review-evidence-invalid",
					"original bound finding/unverified references unavailable or mismatched",
					subject.attempt,
				),
			);
			continue;
		}
		out.reviewBound = true;
		out.findings.push(...findings);
		out.unverified.push(...unverified);
	}
	for (const event of events.filter((e) => e.type === "checks" && same(e.subject, subject))) {
		const exit = event.exit as Record<string, unknown> | undefined;
		if (
			!exit ||
			!(exit.code === null || Number.isInteger(exit.code)) ||
			!(exit.signal === null || typeof exit.signal === "string") ||
			typeof exit.timedOut !== "boolean" ||
			typeof exit.stopped !== "boolean"
		) {
			out.issues.push(issue("checks-evidence-invalid", "bound checks lack a complete exit", subject.attempt));
			continue;
		}
		out.checks.push({
			code: exit.code as number | null,
			signal: exit.signal as string | null,
			timedOut: exit.timedOut,
			stopped: exit.stopped,
			failed: Boolean(exit.error || exit.stopError || exit.leftover),
		});
	}
	return out;
}

/** Every subject a decision names, wherever in the decision it sits. */
function decisionSubjects(d: Decision): { kind: string }[] {
	if (d.action === "supersede") return [d.subject, d.replacement];
	if (d.action === "map-integration") return [d.subject, d.landingSubject];
	if (d.action === "continue-after-integration") return [d.subject, ...d.history.map((h) => h.subject)];
	if (d.action === "authorize-retry")
		return [d.subject, ...d.comparisonSubjects, ...(d.fix ? [d.fix.predecessor] : [])];
	return [d.subject];
}

/** Whether every attempt of the source read well and ran a document kind, and no decision names a Git subject. */
function documentHistory(input: ResolutionInput, projected: Resolution): boolean {
	return (
		input.store.storeError === null &&
		projected.attempts.length > 0 &&
		projected.attempts.every((a) =>
			input.store.attempts.some(
				(read) => read.ok && read.summary.id === a.id && !read.summary.tornTail && isDocumentAttempt(read.events),
			),
		) &&
		!input.decisions.some((d) => decisionSubjects(d).some((s) => s.kind === "git"))
	);
}

/**
 * Reads the registered source, local immutable evidence and Git observations. Default inspection takes no locks
 * and performs no writes or repair. Admission can pass a claim-verification callback around task reads that
 * appends and fsyncs a write-failed event in the attempt log if ownership verification fails.
 */
export async function readResolution(
	source: SourceId,
	d: ResolveDeps,
	verifyClaim?: (read: () => Promise<TaskDetail>) => Promise<TaskDetail>,
): Promise<ResolutionInput> {
	const input: ResolutionInput = {
		executionPrefixes: [],
		source,
		task: null,
		request: { id: null, reason: d.action === null ? "request action was not supplied" : "source unavailable" },
		store: readAttemptSummaries(d.attemptsRoot),
		decisions: [],
		observations: [],
		noIntegration: [],
		evidence: [],
		noteClasses: [],
		issues: [],
	};
	if (source.kind !== "tasks") {
		input.issues.push(issue("source-unsupported", "only tasks source reads are implemented"));
		return input;
	}
	const registry = new TasksCli({ bin: d.tasksBin, cwd: d.callerCwd, env: d.env });
	let root: string;
	let recordsRoot: string;
	let registrations: Awaited<ReturnType<typeof readSourceDecisions>>["registrations"] = [];
	try {
		root = await registry.projectRoot(source.project);
		recordsRoot = await registry.projectRecords(source.project);
		const tasks = new TasksCli({ bin: d.tasksBin, cwd: root, env: d.env });
		const show = () => tasks.showNoFetch(source.ref);
		const readTask = verifyClaim ? () => verifyClaim(show) : show;
		input.task = await readTask();
		if (d.action !== null) {
			const request = await readRequest(tasks, input.task, d.action);
			input.request = request.ok ? { id: request.id, reason: null } : { id: null, reason: request.check };
			if (!request.ok && request.check === "request-input-unreadable")
				input.issues.push(issue(request.check, "local request inputs unavailable"));
		}
		const sourceRead = await readSourceDecisions(tasks, source, readTask);
		registrations = sourceRead.registrations;
		input.decisions = sourceRead.decisions;
		input.noteClasses = sourceRead.noteClasses;
		input.issues.push(...sourceRead.issues);
		// Two source reads must agree; inspection does not turn a mixed snapshot into proof.
		if (!same(input.task, sourceRead.detail) || !same(input.task, await readTask()))
			input.issues.push(issue("source-changed", "source changed during resolution read"));
		const relevant = input.store.attempts.filter(
			(a) =>
				a.ok && a.summary.ref === source.ref && (a.summary.project === source.project || a.summary.project === null),
		);
		for (const a of relevant) {
			if (!a.ok) continue;
			const classified = readRetryRecords(a.events);
			if (!classified.ok) input.issues.push(...classified.issues);
			for (const e of a.events.filter((e) => ["retry-authorized", "retry-revoked"].includes(e.type))) {
				const parsed = parseDecision(e.decision);
				if (
					!parsed.ok ||
					!same(parsed.value.source, source) ||
					parsed.value.subject.attempt !== a.summary.id ||
					e.digest !== decisionDigest(parsed.value)
				) {
					input.issues.push(
						issue("retry-evidence-invalid", "local retry source/attempt/digest binding differs", a.summary.id),
					);
					continue;
				}
				input.decisions.push(parsed.value);
			}
			for (const e of a.events.filter((e) => e.type === "resolution-intent")) {
				const parsed = parseDecision(e.decision);
				if (
					!parsed.ok ||
					e.digest !== decisionDigest(parsed.value) ||
					!input.decisions.some((existing) => same(existing, parsed.value))
				)
					input.issues.push(
						issue("publication-incomplete", "source resolution intent remains uncommitted or invalid", a.summary.id),
					);
			}
		}
		for (const note of input.task.task.notes) {
			const envelope = parseResolutionNote(note.text);
			if (!envelope?.ok || !envelope.value.retry) continue;
			const record = input.decisions.find((x) =>
				same({ attempt: x.subject.attempt, id: x.id, digest: decisionDigest(x) }, envelope.value.retry),
			);
			if (record && (record.action !== envelope.value.action || actorDisplay(record) !== envelope.value.actorDisplay))
				input.issues.push(
					issue(
						"resolution-invalid",
						"retry source display disagrees with authoritative payload",
						record.subject.attempt,
					),
				);
		}
		for (const ref of sourceRead.retryRefs)
			if (
				!input.decisions.some(
					(x) => x.subject.attempt === ref.attempt && x.id === ref.id && decisionDigest(x) === ref.digest,
				)
			)
				input.issues.push(
					issue(
						"retry-evidence-unavailable",
						"source retry index has no exact authoritative local record",
						ref.attempt,
					),
				);
		// A local publication receipt without its source index is not a completed cross-store publication.
		for (const a of relevant)
			if (a.ok)
				for (const e of a.events.filter((e) => e.type === "retry-published"))
					if (!sourceRead.retryRefs.some((ref) => same(ref, e.reference)))
						input.issues.push(
							issue("publication-incomplete", "local retry receipt lacks its source index", a.summary.id),
						);
	} catch (error) {
		if (error instanceof NoFetchUnsupported) throw error;
		input.issues.push(issue("source-unavailable", "registered source records could not be read"));
		return input;
	}
	const projected = projectResolution(input);
	const subjects = new Map<string, Subject>();
	const attemptById = new Map(projected.attempts.map((a) => [a.id, a]));
	for (const a of projected.attempts) {
		if (a.subject) subjects.set(canonicalJson(a.subject), a.subject);
		if (isDocumentAttempt(a.agentEvidence)) {
			const rounds = projectRounds(a.agentEvidence, a.id);
			if (!rounds.ok) {
				if (!(rounds.procedure === "single-pass/1" && rounds.check === "review-evidence-invalid" && a.subject))
					input.issues.push(issue(rounds.check, rounds.detail, a.id));
				continue;
			}
			for (const r of rounds.rounds) {
				if (r.artifact) subjects.set(canonicalJson(r.artifact.subject), r.artifact.subject);
			}
			for (const e of a.agentEvidence.filter((e) => e.type === "terminal-subject")) {
				const parsed = parseSubject(e.subject);
				if (parsed.ok && parsed.value.attempt === a.id && parsed.value.kind === "no-artifact")
					subjects.set(canonicalJson(parsed.value), parsed.value);
				else input.issues.push(issue("subject-invalid", "local terminal subject malformed or mismatched", a.id));
			}
			continue;
		}
		for (const e of a.agentEvidence.filter((e) => e.type === "artifact" || e.type === "terminal-subject")) {
			const parsed = parseSubject(e.subject);
			if (parsed.ok && parsed.value.attempt === a.id) subjects.set(canonicalJson(parsed.value), parsed.value);
			else input.issues.push(issue("subject-invalid", "local artifact subject malformed or mismatched", a.id));
		}
	}
	for (const d of input.decisions) if (d.subject.kind !== "unknown") subjects.set(canonicalJson(d.subject), d.subject);
	// Share only exact object reads inside this observation, including its integration proofs.
	const run = memoizeObjectReads(root, d.run);
	const evidenceDeps = { ...d, run };
	for (const subject of subjects.values()) {
		const events = attemptById.get(subject.attempt)?.agentEvidence ?? [];
		const evidence = await frozenEvidence(subject, events, root, source, evidenceDeps);
		if (subject.kind === "git" && subject.repository !== source.project)
			evidence.issues.push(
				issue("subject-source-mismatch", "artifact repository differs from registered source", subject.attempt),
			);
		input.evidence.push(evidence);
		input.issues.push(...evidence.issues);
	}
	const prefixRequests = activeDecisions(input.decisions).active.flatMap((d) =>
		d.action === "evidence-unavailable" ? d.missing : [],
	);
	const logBytes = new Map<string, Buffer | null>();
	for (const reference of new Set(prefixRequests)) {
		const match = reference.match(/^execution-log:([0-7][0-9A-HJKMNP-TV-Z]{25}):([1-9][0-9]*):([a-f0-9]{64})$/);
		if (!match || !Number.isSafeInteger(Number(match[2]))) continue;
		const [_, attempt, length, digest] = match;
		try {
			if (!logBytes.has(attempt)) {
				const dir = join(d.attemptsRoot, attempt);
				const bytes = ownedBytes(join(dir, "events.jsonl"), dir);
				const events = bytes.toString("utf8").split("\n");
				if (
					events.pop() !== "" ||
					!same(
						events.map((line) => JSON.parse(line)),
						attemptById.get(attempt)?.agentEvidence,
					)
				)
					throw new Error("execution changed");
				logBytes.set(attempt, bytes);
			}
			const bytes = logBytes.get(attempt);
			const count = Number(length);
			if (bytes && count <= bytes.length && bytes[count - 1] === 10 && sha(bytes.subarray(0, count)) === digest)
				input.executionPrefixes.push({ attempt, bytes: count, digest });
		} catch {
			logBytes.set(attempt, null);
		}
	}

	// A history of document attempts alone holds nothing Git could observe (spec §7); any other history reads Git.
	if (documentHistory(input, projected)) {
		input.observations = [...subjects.values()].map((subject) => ({
			attempt: subject.attempt,
			subject,
			destination: null,
			landingCommits: [],
			before: null,
			after: null,
			state: "not-applicable",
			evidence: [],
			creditedAttempt: null,
			issues: [],
		}));
		return input;
	}
	try {
		const known = new Set(
			input.store.attempts.flatMap((a) => (a.ok && a.summary.branch ? [`refs/heads/${a.summary.branch}`] : [])),
		);
		const branches = await d.run(
			"git",
			[...flags, "for-each-ref", "--format=%(refname)", `refs/heads/band/${source.ref}-*`],
			root,
		);
		if (branches.code !== 0) throw new Error("branch inventory unavailable");
		for (const ref of branches.out.trim().split("\n").filter(Boolean))
			if (!known.has(ref)) input.issues.push(issue("stray-attempt-branch", "source has an unaccounted band branch"));
		const destinationRef = `refs/heads/${await defaultBranch(root, d.run)}`;
		const fixes: { subject: Subject; predecessor: Subject }[] = [];
		const verifiedProjection = projectResolution(input);
		for (const a of projected.attempts) {
			const created = a.agentEvidence.find((e) => e.type === "created");
			const fix = created?.fix as { predecessor?: unknown } | undefined;
			if (a.subject && fix?.predecessor) {
				const predecessor = parseSubject(fix.predecessor);
				if (created?.origin === "external") {
					const registration = created.registration as
						| { operationId?: unknown; inputDigest?: unknown; intent?: unknown; localIntent?: unknown }
						| undefined;
					const proof = registrations.find((r) => r.reference.operationId === registration?.operationId);
					const local = parseObservationInput(registration?.localIntent);
					if (
						!predecessor.ok ||
						predecessor.value.kind !== "git" ||
						!proof ||
						!local.ok ||
						local.value.operation !== "register-external-fix" ||
						!same(proof.proof.intent, registration?.intent) ||
						sha(canonicalJson(registration?.intent)) !== registration?.inputDigest ||
						!same(proof.proof.intent, { ...local.value, workspace: undefined }) ||
						!same(created.fix, proof.proof.intent.fix) ||
						!same(created.fixes, { attempt: predecessor.value.attempt, revision: predecessor.value.head }) ||
						!same(a.request, proof.proof.intent.request) ||
						!same(proof.proof.intent.source, source) ||
						!input.evidence.some((e) => same(e.subject, proof.reference.subject) && e.issues.length === 0) ||
						!a.agentEvidence.some((e) => e.type === "artifact" && same(e.subject, proof.reference.subject)) ||
						proof.reference.subject.startCommit !== predecessor.value.head ||
						proof.reference.subject.reviewBase !== predecessor.value.reviewBase
					)
						input.issues.push(
							issue(
								"fix-lineage-invalid",
								"external fix lacks exact source registration and local intent/subject bindings",
								a.id,
							),
						);
					else fixes.push({ subject: proof.reference.subject, predecessor: predecessor.value });
					continue;
				}
				const ended = a.agentEvidence.findIndex((e) => e.type === "ended");
				const execution = ended < 0 ? [] : a.agentEvidence.slice(0, ended);
				const original = parseSubject(execution.findLast((e) => e.type === "artifact")?.subject);
				const retry = created?.retry as { predecessor?: string; grant?: unknown } | undefined;
				const authorized = input.decisions.find(
					(x) =>
						x.action === "authorize-retry" &&
						x.mode === "fix" &&
						same({ attempt: x.subject.attempt, id: x.id, digest: decisionDigest(x) }, retry?.grant) &&
						same(x.subject, fix.predecessor),
				);
				const consumed = verifiedProjection.retryGrants.find(
					(g) => same(g.reference, retry?.grant) && g.consumedBy === a.id && g.issues.length === 0,
				);
				if (
					!predecessor.ok ||
					predecessor.value.kind !== "git" ||
					!authorized ||
					authorized.action !== "authorize-retry" ||
					!consumed ||
					retry?.predecessor !== predecessor.value.attempt ||
					!same(created?.fix, authorized.fix) ||
					!same(created?.fixes, { attempt: predecessor.value.attempt, revision: predecessor.value.head }) ||
					a.request.id === null ||
					a.request.id !== authorized.request.id ||
					!original.ok ||
					original.value.kind !== "git" ||
					original.value.startCommit !== authorized.startCommit ||
					original.value.reviewBase !== authorized.reviewBase
				)
					input.issues.push(
						issue(
							"fix-lineage-invalid",
							"created fix lacks exact consumed grant, lineage, request or base bindings",
							a.id,
						),
					);
				else fixes.push({ subject: original.value, predecessor: predecessor.value });
			}
		}
		input.observations = await observeIntegration({
			source,
			root,
			destinationRef,
			subjects: [...subjects.values()],
			fixes,
			decisions: input.decisions,
			run,
		});
		input.issues.push(...input.observations.flatMap((o) => o.issues));
		for (const decision of activeDecisions(input.decisions).active)
			if (decision.action === "not-integrated") {
				const observation = input.observations.find((o) => same(o.subject, decision.subject));
				if (!observation) continue;
				const proof = await checkNoIntegration({
					source,
					decision,
					decisions: input.decisions,
					subject: decision.subject,
					root,
					recordsRoot,
					trackerDir: join(recordsRoot, "tasks"),
					destinationRef,
					observation,
					run,
				});
				input.noIntegration.push({
					reference: { attempt: decision.subject.attempt, id: decision.id, digest: decisionDigest(decision) },
					issues: proof.ok ? [] : proof.issues,
				});
			}
	} catch {
		input.issues.push(issue("integration-unavailable", "Git destination or branch inventory unavailable"));
	}
	return input;
}

/** Every locally known source plus source-note histories discovered in the requested projects. */
export async function readResolutions(
	store: AttemptStore,
	d: ResolveDeps,
	known: Resolution[] = [],
): Promise<Resolution[]> {
	const resolutions = new Map(known.map((r) => [`${r.source.kind}:${r.source.project}:${r.source.ref}`, r]));
	for (const a of store.attempts) {
		if (!a.ok) continue;
		const item = a.events.find((e) => e.type === "created")?.item as { source?: unknown } | undefined;
		let project = a.summary.project;
		if (project === null) {
			try {
				project = prefixOf(a.summary.ref);
			} catch {
				project = "unknown";
			}
		}
		const source = { kind: typeof item?.source === "string" ? item.source : "tasks", project, ref: a.summary.ref };
		const key = `${source.kind}:${source.project}:${source.ref}`;
		if (!resolutions.has(key))
			resolutions.set(key, projectResolution(await readResolution(source, { ...d, action: null })));
	}
	return [...resolutions.values()];
}
