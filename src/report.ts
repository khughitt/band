import { type DocumentLeft, documentInterruptedStep, documentLeft } from "./adapters/tasks/notes.ts";
import { isDocumentAttempt } from "./attempts.ts";
import type { Budget, Credential } from "./config.ts";
import type { BandEvent } from "./events.ts";
import type { DocumentSubject } from "./frozen-subject.ts";
import type { LimitMark } from "./limits.ts";
import type { LocalCheck, LocalEvidence } from "./local.ts";
import type { Resolution } from "./resolution/index.ts";
import {
	detectDocumentProcedure,
	projectRounds,
	readRevisionQuestion,
	uncommittedProposalFiles,
} from "./revision/projection/index.ts";
import type { AssistantUpdatePhase, Usage } from "./runtime/index.ts";
import { LEVELS, countLevels, storedLevel } from "./severity.ts";

const last = (events: BandEvent[], type: string) => events.filter((e) => e.type === type).at(-1);
const json = (v: unknown) => `\`${JSON.stringify(v ?? null)}\``;

const dollars = (usd: number | null | undefined) =>
	usd == null ? "US$ unknown" : `US$${usd} (catalog-price estimate, not billing)`;
/**
 * Older events carry no usageComplete and get no completeness claim either way. A false value means the totals are
 * what pi last reported, a lower bound; null means no prompt was sent.
 */
const usage = (u: Usage | null | undefined, ev?: { usageComplete?: unknown }) => {
	const complete = ev && "usageComplete" in ev ? ev.usageComplete : undefined;
	const qualifier =
		complete === false
			? " (reported lower bound; total unknown)"
			: complete === null
				? " (no prompt sent; no consumption evidence)"
				: complete === true
					? " (usage complete)"
					: "";
	return `tokens ${u?.tokens ?? "?"}${qualifier}; ${dollars(u?.usd)}`;
};
const credential = (role: string, c: Credential | undefined) =>
	!c
		? `- ${role} credential: not recorded`
		: "mode" in c
			? `- ${role} credential: none (unauthenticated local endpoint; no model key in the trajectory, and anything under the account can call the endpoint outside the meter)`
			: `- ${role} credential: held key in the trajectory (${c.env} from ${c.file})`;
const failed = (c: LocalCheck | null | undefined): c is Extract<LocalCheck, { ok: false }> => c?.ok === false;
/** A local role's pins, observations and charge provenance; nothing for a hosted role or an older event. */
function localLines(role: string, local: LocalEvidence | undefined): string[] {
	const before = local?.before;
	if (!before) return [];
	if (failed(before)) return [`- ${role} local check before the prompt: ${before.check}: ${before.detail}`];
	const s = before.snapshot;
	const after = local?.after;
	return [
		`- ${role} local qualification: ${json({ qualification: s.qualification, provider: s.provider, endpoint: s.endpoint, piVersion: s.piVersion })}`,
		`- ${role} local observation before the prompt: ${json(s.observed)}`,
		`- ${role} qualified server settings (owned launch evidence, not observable through the API): ${json(s.qualified.server)}`,
		failed(after)
			? `- ${role} local check after the session: ${after.check}: ${after.detail}`
			: after
				? `- ${role} local model API charges: zero (no-cloud local qualification; excludes electricity and hardware; does not establish complete token usage)`
				: `- ${role} local check after the session: not recorded`,
	];
}
const budget = (b: Budget | undefined) =>
	`tokens ${b?.tokens ?? "?"}; ${dollars(b?.usd)}; wall ${b?.wallSeconds ?? "?"} seconds`;

/** Render a fixed schema, never arbitrary fields copied into a historical journal. */
function assistantUpdateLines(value: unknown): string[] {
	if (value === undefined) return ["- assistant updates: not recorded (unknown)"];
	if (value === null) return ["- assistant updates: no prompt sent"];
	const unreadable = ["- assistant updates: unreadable diagnostic summary"];
	const record = (v: unknown): Record<string, unknown> | null =>
		typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	const utc = (v: unknown): v is string =>
		typeof v === "string" && v.length <= 27 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
	const d = record(value);
	if (
		!d ||
		!utc(d.promptedAt) ||
		!utc(d.activeEndedAt) ||
		!utc(d.observationEndedAt) ||
		(d.haltedAt !== null && !utc(d.haltedAt))
	)
		return unreadable;
	const keys: (keyof AssistantUpdatePhase)[] = [
		"start",
		"nonemptyText",
		"textOther",
		"thinking",
		"toolcall",
		"other",
		"turnStart",
		"assistantMessageStart",
		"assistantMessageEnd",
		"turnEnd",
	];
	const lines = [
		"",
		"### Assistant update diagnostics",
		"",
		"Lifecycle receipts are not timed-text proof or backend token counts.",
		"",
		`- promptedAt: ${d.promptedAt}`,
		`- activeEndedAt: ${d.activeEndedAt}`,
		`- haltedAt: ${d.haltedAt ?? "null"}`,
		`- observationEndedAt: ${d.observationEndedAt}`,
	];
	for (const [name, label] of [
		["active", "Active"],
		["afterHalt", "After halt"],
	]) {
		const phase = record(d[name]);
		if (!phase) return unreadable;
		lines.push(
			"",
			`### ${label}`,
			"",
			"| Metric | Count | First receipt (UTC) | Last receipt (UTC) |",
			"| --- | --- | --- | --- |",
		);
		for (const key of keys) {
			const m = record(phase[key]);
			if (
				!m ||
				typeof m.count !== "number" ||
				!Number.isSafeInteger(m.count) ||
				m.count < 0 ||
				(m.count === 0 ? m.firstAt !== null || m.lastAt !== null : !utc(m.firstAt) || !utc(m.lastAt))
			)
				return unreadable;
			lines.push(`| ${key} | ${m.count} | ${m.firstAt ?? "null"} | ${m.lastAt ?? "null"} |`);
		}
	}
	return lines;
}
// `usdEnforced` records whether band stops the session at its dollar ceiling, a stop in band's own process (docs/policy.md#limits).
const dollarStop = (event: BandEvent | undefined) =>
	event?.usdEnforced === true ? "stops at the ceiling" : event?.usdEnforced === false ? "metered, no stop" : "unknown";
const limitMarks = (pre: { ok?: boolean; limits?: LimitMark[] } | undefined) =>
	pre?.limits
		? [
				"- limit marks (enforced only where the worker cannot reach around the enforcement point):",
				...pre.limits.map((l) => `  - ${l.limit}: ${l.mark}, ${l.reason}`),
			]
		: [pre?.ok === false ? "- limit marks: none (refused at preflight)" : "- limit marks: not recorded"];

type ReviewEvent = BandEvent & {
	findings?: { severity: string; file: string; line: number | null; summary: string; fix: string }[];
	unverified?: { requirement: string; evidence: string }[];
};

/** Findings by level and the unverified items, for a review that parsed. Older records keep the old labels. */
function reviewDetail(review: ReviewEvent | undefined): string[] {
	if (!review?.findings) return [];
	const findings = review.findings.map((f) => ({ ...f, level: storedLevel(f.severity) }));
	const n = countLevels(findings.map((f) => f.level));
	const unverified = review.unverified ?? [];
	return [
		`- findings: ${LEVELS.map((l) => `${l} ${n[l]}`).join(", ")}`,
		...findings.map((f) => `  - ${f.level} ${f.file}:${f.line ?? "-"} \u2014 ${f.summary} (fix: ${f.fix})`),
		unverified.length
			? [
					"- unverified:",
					...unverified.map((u) => `  - ${JSON.stringify(u.requirement)} \u2014 evidence: ${u.evidence}`),
				].join("\n")
			: "- unverified: none",
	];
}

type Operations = Record<"set" | "note" | "depend" | "create" | "drop", number>;
const OPERATIONS: (keyof Operations)[] = ["set", "note", "depend", "create", "drop"];

/** The attempt's id as its events or the caller name it; a document's park and paths are written with it. */
function attemptIdOf(events: BandEvent[], given: string | undefined): string {
	if (given) return given;
	const subject = (last(events, "artifact") as { subject?: { attempt?: string } } | undefined)?.subject;
	if (subject?.attempt) return subject.attempt;
	const session = last(events, "claimed")?.session;
	return typeof session === "string" && session.startsWith("band:") ? session.slice("band:".length) : "?";
}

/** What a change attempt asks of the person next: the retained worktree or frozen subject. */
function changeNextAction(
	ws: boolean,
	ended: string,
	verdict: { outcome?: string } | undefined,
	recovery: string | undefined,
): string {
	return ended.startsWith("unfinished")
		? `finish recovery of the unfinished attempt, then ${ws ? "inspect the retained work" : "consider a new attempt"}`
		: ws && (ended === "interrupted" || (!verdict && (recovery || ended === "report-failed")))
			? "inspect the retained worktree, then decide whether to keep or discard the work"
			: !ws || !verdict
				? "resolve the recorded failure, then consider a new attempt"
				: verdict.outcome === "passed"
					? "inspect the frozen subject and record a source judgment; integration and source closure need separate authority"
					: "inspect the findings and frozen subject, then record a source judgment; retry needs explicit authorization";
}

/** What a document attempt asks of the person next: the proposal, never a worktree (spec §7). */
function documentNextAction(
	events: BandEvent[],
	id: string,
	ended: string,
	verdict: { outcome?: string } | undefined,
	recovery: string | undefined,
): string {
	const projected = projectRounds(events, id === "?" ? "" : id);
	const kept = projected.ok ? projected.selectedSubject !== null : last(events, "artifact") !== undefined;
	const md = projected.ok && projected.selected?.artifact ? projected.selected.artifact.mdPath : "proposal.md";
	const proposal = `attempt:${id}/${md}`;
	if (ended === "waiting") {
		const q = id !== "?" ? readRevisionQuestion(events, id) : null;
		return q
			? `answer clarification question ${q.questionId} via ${q.questionRoute}, then run band resume ${id} (or band cancel ${id})`
			: `answer the open clarification question, then run band resume ${id} (or band cancel ${id})`;
	}
	if (ended.startsWith("unfinished"))
		return `finish recovery of the unfinished attempt, then ${kept ? "read the retained proposal" : "consider a new request"}`;
	if (kept && (ended === "interrupted" || (!verdict && (recovery || ended === "report-failed"))))
		return `read the retained proposal ${proposal}, then judge or discard it`;
	if (!kept || !verdict) return "resolve the recorded failure, then consider a new request";
	return verdict.outcome === "passed"
		? `read the proposal ${proposal} and record a source judgment; applying its operations is your own act`
		: `inspect the findings and the proposal ${proposal}, then record a source judgment; a new try is a new request`;
}

/** The Proposal section: both digests, the files, a line per frozen record and the validation problems (spec §7). */
function proposalLines(events: BandEvent[], id: string, verdict: unknown, attemptDir?: string): string[] {
	const input = last(events, "input") as { digest?: string; revisions?: Record<string, string> } | undefined;
	const projected = projectRounds(events, id === "?" ? "" : id);
	const validation = projected.ok
		? (projected.selected?.validation ?? projected.latestValidation ?? undefined)
		: (last(events, "validation") as
				| {
						problems?: { record: string | null; path: string; detail: string }[];
						records?: { id: string; verdict: string; operations: Operations }[];
				  }
				| undefined);
	const latestValidation = projected.ok ? projected.latestValidation : undefined;
	const subject = projected.ok
		? (projected.selectedSubject ?? undefined)
		: (last(events, "artifact") as { subject?: DocumentSubject } | undefined)?.subject;
	const selectedArtifact = projected.ok ? (projected.selected?.artifact ?? null) : null;
	const recheck = (last(events, "input-recheck")?.records ?? {}) as Record<string, string>;
	const revisions = input?.revisions ?? {};
	const proposed = validation?.records ?? [];
	const tail = (r: string) => `frozen revision ${revisions[r] ?? "not recorded"}; recheck ${recheck[r] ?? "not read"}`;
	const problems = (latestValidation ?? validation)?.problems ?? [];
	const left: DocumentLeft | null = verdict ? null : documentLeft(events, id === "?" ? "" : id);
	const leftovers = attemptDir ? uncommittedProposalFiles(attemptDir, events, id === "?" ? "" : id) : [];
	const reservedEv = last(events, "reserved") as { deadlineMs?: unknown } | undefined;
	const questionEv =
		id !== "?" && detectDocumentProcedure(events) === "document-revision/1" ? readRevisionQuestion(events, id) : null;
	const deadlineMs =
		typeof reservedEv?.deadlineMs === "number" ? reservedEv.deadlineMs : (questionEv?.deadlineMs ?? null);
	const revisionExtras =
		projected.ok && projected.procedure === "document-revision/1"
			? [
					...(deadlineMs !== null
						? [
								`- revision deadline: ${new Date(deadlineMs).toISOString()} (${deadlineMs} ms); cancel command: band cancel ${id}`,
							]
						: []),
					...(questionEv
						? [
								`- clarification question: ${questionEv.questionId} via ${questionEv.questionRoute} (cutoff ${new Date(Math.min(questionEv.deadlineMs, questionEv.asked.expiresAt)).toISOString()}; resume: band resume ${id}; cancel: band cancel ${id})`,
							]
						: []),
					...projected.rounds
						.filter((r) => r.artifact)
						.map(
							(r) =>
								`- round ${r.round}: ${r.artifact?.jsonPath}, sha256 ${r.artifact?.subject.digest}; rendered as ${r.artifact?.mdPath}; review ${r.reviewState}`,
						),
					...projected.unreviewed.map(
						(u) =>
							`- unreviewed draft: round ${u.round}, ${u.jsonPath}, sha256 ${u.subject.digest} (${u.reviewState}${u.reason ? `: ${u.reason}` : ""})`,
					),
					...(projected.laterInterruption ? [`- later interruption: ${projected.laterInterruption.detail}`] : []),
					...events
						.filter((e) => e.type === "cleanup-uncertain")
						.map(
							(e) =>
								`- unresolved external cleanup: ${String(e.target ?? "unknown")} (${String(e.questionId ?? "unknown")}): ${String(e.error ?? "unconfirmed")}`,
						),
				]
			: [];
	return [
		"## Proposal",
		"",
		`- input: input.json, sha256 ${input?.digest ?? "not recorded"}`,
		subject
			? `- proposal: ${selectedArtifact?.jsonPath ?? "proposal.json"}, sha256 ${subject.digest}; rendered as ${selectedArtifact?.mdPath ?? "proposal.md"}`
			: "- proposal: none recorded",
		...revisionExtras,
		...(leftovers.length ? [`- uncommitted leftover files (ignored for judgment): ${leftovers.join(", ")}`] : []),
		...proposed.map(
			(r) =>
				`- record ${r.id}: verdict ${r.verdict}; operations ${OPERATIONS.map((o) => `${o} ${r.operations[o]}`).join(", ")}; ${tail(r.id)}`,
		),
		...Object.keys(revisions)
			.filter((r) => !proposed.some((p) => p.id === r))
			.map((r) => `- record ${r}: no proposal entry; ${tail(r)}`),
		!validation && !latestValidation
			? "- validation: not recorded"
			: problems.length
				? [
						"- validation problems:",
						...problems.map((p) => `  - ${p.record ?? "proposal"} ${p.path}: ${p.detail}`),
					].join("\n")
				: "- validation problems: none",
		...(left ? [`- without a verdict: ${documentInterruptedStep(id, left, events)}`] : []),
		"",
	];
}

/** attempt-report.md (docs/attempts.md#park-and-report). Observations for the person come first. */
export function renderReport(
	events: BandEvent[],
	o: {
		userFileChanges: string[];
		recovery?: string;
		ended?: string;
		resolution?: Resolution;
		sourceStatus?: string | null;
		attemptId?: string;
		attemptDir?: string;
	},
): string {
	const created = last(events, "created") as
		| {
				item?: {
					source?: string;
					ref?: string;
					version?: string | { updated?: string; blob?: string | null };
				};
				kind?: string;
				fix?: unknown;
				retry?: unknown;
				request?: unknown;
				policyDigest?: string;
		  }
		| undefined;
	const v = created?.item?.version;
	const version =
		typeof v === "object" && v !== null ? `updated ${v.updated ?? "?"}, blob ${v.blob ?? "none"}` : (v ?? "?");
	const pre = last(events, "preflight") as
		| {
				grant?: {
					worker?: { id?: string; credential?: Credential };
					reviewer?: { id?: string; credential?: Credential };
					narrowings?: string[];
					budget?: Budget;
					reviewBudget?: Budget;
				};
				piVersion?: string;
				policyDigest?: string;
				limits?: LimitMark[];
				ok?: boolean;
				check?: string;
				detail?: string;
		  }
		| undefined;
	const rt = last(events, "runtime-ended") as
		| {
				stop?: string;
				usage?: Usage | null;
				overshoot?: unknown;
				summary?: string;
				detail?: string;
				exit?: unknown;
				usageComplete?: boolean | null;
				assistantStopReason?: string | null;
				assistantUpdates?: unknown;
				local?: LocalEvidence;
		  }
		| undefined;
	const ended = o.ended ?? (last(events, "ended") as { reason?: string } | undefined)?.reason ?? "unfinished";
	const document = isDocumentAttempt(events);
	const id = document ? attemptIdOf(events, o.attemptId) : undefined;
	const projected = id ? projectRounds(events, id === "?" ? "" : id) : undefined;
	const checks = last(events, "checks");
	type ReportReview = ReviewEvent & {
		usage?: Usage | null;
		overshoot?: unknown;
		usageComplete?: boolean | null;
		local?: LocalEvidence;
	};
	const latestReview = last(events, "review") as ReportReview | undefined;
	const review = (projected?.ok && projected.selected?.review ? projected.selected.review : latestReview) as
		| ReportReview
		| undefined;
	const runtime = last(events, "runtime-started");
	const context = last(events, "runtime-context");
	const selection = last(events, "worker-context");
	const selectionFailure = last(events, "worker-context-failed");
	const reviewer = (
		projected?.ok && projected.selected?.reviewStarted
			? projected.selected.reviewStarted
			: last(events, "review-started")
	) as BandEvent | undefined;
	const intent = last(events, "review-submit-intent");
	const route = (review?.reviewRoute ?? intent?.reviewRoute ?? last(events, "preflight")?.reviewRoute) as
		| { name: string; harness: string; model: string; funding: string }
		| undefined;
	const routed = route
		? [
				`- reviewer route: ${route.name}`,
				`- reviewer harness: ${route.harness}`,
				`- reviewer model requested: ${route.model}`,
				`- reviewer model observed: ${String(review?.observedModel ?? "unknown")}`,
				`- reviewer effort lookup: ${review?.effortLookup ? json(review.effortLookup) : "unknown"}`,
				`- reviewer effort requested: ${String(review?.requestedEffort ?? intent?.requestedEffort ?? "unknown")}`,
				`- reviewer effort observed: ${String(review?.observedEffort ?? "unknown")}`,
				`- reviewer native session: ${String(review?.nativeRef ?? "unknown")}`,
				`- reviewer funding: ${route.funding}; ${json(review?.reviewFunding ?? intent?.reviewFunding)}`,
				`- reviewer packet: ${json(review?.packet ?? intent?.packet)}`,
				`- reviewer measures: ${json(review?.measures)}`,
				`- reviewer possibly consumed sessions: ${String(review?.sessionPossiblyConsumed ?? (intent ? 1 : 0))}`,
				`- reviewer cancellation requested: ${String(review?.cancelRequested ?? "unknown")}`,
				`- reviewer cancellation acknowledged: ${String(review?.cancelAcknowledged ?? "unknown")}`,
				`- reviewer exit: ${json(review?.exit)}`,
			]
		: null;
	const reviewerArgv = events.findLast((e) => e.type === "scope" && e.role === "review")?.argv;
	const thinkingArg = Array.isArray(reviewerArgv) ? reviewerArgv.indexOf("--thinking") : -1;
	const requestedThinking = thinkingArg >= 0 && Array.isArray(reviewerArgv) ? reviewerArgv[thinkingArg + 1] : undefined;
	const reportedThinking = reviewer?.thinkingLevel;
	const verdict = last(events, "verdict") as { outcome?: string; reasons?: string[]; judges?: string[] } | undefined;
	const ws = last(events, "workspace");
	// The snapshot taken after the checks, when there is one, is the tree the verdict judged.
	const change = (last(events, "change-after-review") ??
		last(events, "change-after-checks") ??
		last(events, "change")) as { diffStat?: string; touchesTasks?: boolean } | undefined;
	const ran = [...new Set(events.filter((e) => e.type === "state").map((e) => String(e.state)))];

	const next = id
		? documentNextAction(events, id, ended, verdict, o.recovery)
		: changeNextAction(ws !== undefined, ended, verdict, o.recovery);
	const diagnostics = events.filter((event) =>
		["baseline", "write-failed", "cleanup-failed", "error"].includes(event.type),
	);
	const lines = [
		`# band attempt report: ${created?.item?.ref ?? "?"}`,
		"",
		"## Next action",
		"",
		`- user: ${next}`,
		"- a passing agent verdict grants no merge, retry, source closure or deletion authority",
		"",
		...(o.resolution
			? [
					"## Resolution observed at admission",
					"",
					"- source judgments, waivers, retry use, supersession, integration and source status below were observed at admission; the current attempt agent verdict comes from its final execution events",
					"",
					`- source status: ${o.sourceStatus ?? "unknown"}`,
					"- source judgments and waivers are supervised assertions; band does not authenticate consent",
					"- accepted work retains review capacity until observed integration or source closure; those facts remain separate",
					...o.resolution.attempts.map(
						(a) =>
							`- attempt ${a.id}: agent verdict: ${(a.id === o.attemptId ? verdict?.outcome : last(a.agentEvidence, "verdict")?.outcome) ?? "none"}; source judgment: ${a.judgment}; superseded by: ${json(a.supersededBy)}; integration: ${a.integration.state}; unresolved: ${a.countsReview !== false || a.issues.length > 0}`,
					),
					`- historical integration: ${json(o.resolution.observations.map(({ subject, state, creditedAttempt }) => ({ subject, state, creditedAttempt })))}`,
					`- waivers: ${json(o.resolution.decisions.flatMap((d) => (d.action === "accept" || d.action === "request-changes" ? d.dispositions.filter((p) => p.outcome === "waived").map((p) => ({ decision: d.id, authorityRef: d.authorityRef, disposition: p })) : [])))}`,
					`- retry permission and use: ${json(o.resolution.retryGrants.map((g) => ({ reference: g.reference, confirmed: g.confirmed, consumedBy: g.consumedBy, revoked: g.revoked, usable: g.usable })))}`,
					"- this snapshot does not update earlier reports or scores; use band resolve inspect for current resolution",
					"",
				]
			: []),
		"## Changed during the attempt (for your judgment; not attributed to the worker)",
		"",
		o.userFileChanges.length ? o.userFileChanges.map((p) => `- ${p}`).join("\n") : "- none",
		"",
		"## Item",
		"",
		`- source ${created?.item?.source ?? "?"}, ref ${created?.item?.ref ?? "?"}, version ${version}; kind ${created?.kind ?? "?"}`,
		"",
		"## Request, grant and limits",
		"",
		`- request ${json(created?.request)} (dollar values: catalog-price estimates, not billing)`,
		`- policy digest ${created?.policyDigest ?? pre?.policyDigest ?? "unknown"}`,
		`- grant ${json(pre?.grant)} (dollar values: catalog-price estimates, not billing)`,
		pre?.ok === false
			? `- refused at preflight: ${pre.check}: ${pre.detail}`
			: `- worker ${pre?.grant?.worker?.id ?? "?"}, reviewer ${pre?.grant?.reviewer?.id ?? "?"}; pi ${pre?.piVersion ?? "?"}`,
		`- worker budget: ${budget(pre?.grant?.budget)}`,
		`- reviewer budget: ${budget(pre?.grant?.reviewBudget)}`,
		`- narrowings: ${(pre?.grant?.narrowings ?? []).join("; ") || "none"}`,
		route
			? `- worker dollars: ${dollarStop(runtime)}; reviewer funding: ${route.funding}`
			: `- worker dollars: ${dollarStop(runtime)}; reviewer dollars: ${dollarStop(reviewer)}`,
		...limitMarks(pre),
		"- metered after each turn with a stop: one turn can exceed a ceiling",
		credential("worker", pre?.grant?.worker?.credential),
		...(route?.harness === "claude-code"
			? ["- reviewer credential: native plan sign-in"]
			: [credential("reviewer", pre?.grant?.reviewer?.credential)]),
		"",
		"## Runtime and context",
		"",
		`- runtime: ${runtime ? json({ runtime: runtime.runtime, piVersion: runtime.piVersion, model: runtime.model, thinkingLevel: runtime.thinkingLevel, sessionId: runtime.sessionId, sessionFile: runtime.sessionFile }) : "did not run"}`,
		...(selection ? [`- worker selection: ${selection.path}, SHA-256 ${selection.sha256}`] : []),
		...(selectionFailure ? [`- worker selection refused: ${selectionFailure.detail}`] : []),
		`- copied context files: ${runtime ? json(runtime.contextFiles) : "not recorded"}`,
		`- context files: ${context?.status === "recorded" ? json(context.files) : `${context?.status ?? "not recorded"}${context?.detail ? `: ${context.detail}` : ""}`}`,
		document
			? "- reviewer context files: disabled; rubric, goal, acceptance, frozen input, proposal and band's observations supplied in its prompt"
			: "- reviewer context files: disabled; project guide, goal, acceptance, diff, checks and rubric supplied in its prompt",
		"",
		...(created?.fix
			? [
					"## Fix provenance",
					"",
					`- fix protocol and reported fixer cost: ${json(created.fix)}`,
					`- retry binding: ${json(created.retry)}`,
					"- original score remains with the predecessor; current worker and reviewer usage are recorded separately below",
					"",
				]
			: []),
		"## Worker",
		"",
		`- stopped: ${rt?.stop ?? "did not run"}; ${usage(rt?.usage, rt)}; overshoot ${json(rt?.overshoot)} (dollar values: catalog-price estimates, not billing)`,
		...(rt?.assistantStopReason ? [`- last assistant stop reason: ${rt.assistantStopReason}`] : []),
		...localLines("worker", rt?.local),
		`- summary: ${rt?.summary ?? "(none)"}`,
		`- detail: ${rt?.detail ?? "(none)"}; exit ${json(rt?.exit)}`,
		...assistantUpdateLines(rt?.assistantUpdates),
		"",
		"## Checks and review",
		"",
		`- checks: ${checks ? json({ exit: checks.exit, log: checks.logPath }) : "not run"}`,
		`- review: ${review ? json({ ok: review.ok, verdict: review.verdict, reason: review.reason }) : "not run"}`,
		...(latestReview && latestReview !== review
			? [
					`- latest review event: ${json({ round: latestReview.round, ok: latestReview.ok, verdict: latestReview.verdict, reason: latestReview.reason })}`,
				]
			: []),
		...(routed ??
			(review || reviewer || reviewerArgv
				? [
						`- reviewer effort lookup: ${review?.effortLookup ? json(review.effortLookup) : "unknown"}`,
						`- Pi requested thinking: ${requestedThinking ?? "unknown"}`,
						`- Pi reported thinking: ${reportedThinking === undefined ? "unknown" : String(reportedThinking)}`,
						"- provider effort: unknown",
						`- reviewer Pi session: ${reviewer?.sessionId ?? review?.sessionId ?? "unknown"}`,
					]
				: [])),
		`- frozen artifact: ${json(projected?.ok && projected.selected?.artifact ? events.find((e) => e.type === "artifact" && e.path === projected.selected?.artifact?.jsonPath) : last(events, "artifact"))}`,
		`- terminal subject: ${json(last(events, "terminal-subject")?.subject)}`,
		`- unavailable artifact evidence: ${json(last(events, "artifact-unavailable")?.issues)}`,
		`- checks subject: ${json(checks?.subject)}`,
		`- review subject: ${json(review?.subject)}`,
		...(last(events, "review-coverage")?.stale === true
			? ["- review coverage stale: the current subject differs from the reviewed subject"]
			: []),
		"- source acceptance is separate from the agent review and band verdict",
		`- finding references: ${json(review?.findingRefs)}; unverified references: ${json(review?.unverifiedRefs)}`,
		...reviewDetail(review),
		`- reviewer usage: ${usage(review?.usage, review)}; overshoot ${json(review?.overshoot)} (dollar values: catalog-price estimates, not billing)`,
		...localLines("reviewer", review?.local),
		"",
		"## Phase evidence",
		"",
		diagnostics.length ? diagnostics.map((event) => `- ${event.type}: ${json(event)}`).join("\n") : "- none",
		"",
		"## Verdict",
		"",
		`- ${verdict?.outcome ?? "none"}${verdict?.reasons?.length ? `: ${verdict.reasons.join("; ")}` : ""}`,
		`- judges: ${(verdict?.judges ?? []).join(", ") || "none"}`,
		"",
		...(id
			? proposalLines(events, id, verdict, o.attemptDir)
			: [
					"## Change",
					"",
					`- workspace creation: ${json(last(events, "workspace-result"))}`,
					`- worktree ${ws ? json({ path: ws.path, branch: ws.branch, branchPoint: ws.branchPoint, reviewBase: ws.reviewBase }) : "none"}`,
					change?.touchesTasks ? "- the diff touches tasks/: a breach of the brief" : "",
					"```text",
					change?.diffStat ?? "",
					"```",
					"",
				]),
		"## Steps that ran",
		"",
		`- ${ran.join(" → ") || "none"}; end: ${ended}`,
		"",
	];
	if (o.recovery) lines.push("", "## Recovery", "", `- ${o.recovery}`);
	return `${lines.filter((l) => l !== undefined).join("\n")}\n`;
}
