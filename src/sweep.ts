import type { Refusal } from "./adapters/tasks/eligibility.ts";
import type { AdmissionView } from "./admission/index.ts";
import type { AttemptStore } from "./attempts.ts";
import type { Kind, SourcePolicy } from "./config.ts";
import type { RequestRead } from "./request.ts";
import { type Issue, portable } from "./resolution-schema.ts";
import { type Resolution, type RetryAssessment, classifyRetryReasons } from "./resolution.ts";

export type ReasonClass = "filter" | "refusal" | "unknown" | "info";
export interface Reason {
	class: ReasonClass;
	check: string;
	detail: string;
}
export type Decision = "candidate" | "not-selected" | "refused" | "unknown";
export interface KindFilter {
	name: string;
	process: string;
	size: string;
}
export interface TaskFacts {
	id: string;
	title: string;
	status: string;
	process?: string;
	size?: string;
	complexity?: string;
	/** Set only while the deferral is not yet due, as tasks reports it. */
	deferredUntil: string | null;
	needs: string[];
	claim: { live: boolean; session: string; owner: string } | null;
	park: { session: string; next_step: string; waiting_on: string; reason?: string } | null;
	dependencies: { id: string; status: string | null; resolved: boolean }[];
	/** Attempt ids named by `band: attempt <id>` notes on the task. */
	attemptNotes: string[];
}
export interface OptedIn {
	kind: Kind;
	id: string;
	facts: TaskFacts | null;
	factsError?: string;
	request: RequestRead | null;
	resolution: Resolution | null;
}
export interface ProjectSnapshot {
	prefix: string;
	root: string;
	openCount: number | null;
	/** By kind name; null when that ready call failed. */
	ready: Record<string, string[] | null>;
	haltIds: string[] | null;
	/** A confirmed project refusal (flows opt-in, trial). */
	projectRefusal: Refusal | null;
	/** Set when the project checks could not be read: unknown, never a refusal. */
	projectCheckError: string | null;
	optedIn: OptedIn[];
	policy: SourcePolicy;
	errors: string[];
}
export interface TaskDecision {
	project: string;
	ref: string;
	title: string | null;
	action: string;
	decision: Decision;
	reasons: Reason[];
	request_id: string | null;
	not_performed: string[];
	retry: RetryAssessment | null;
	observations: Resolution["observations"];
	attempts: {
		id: string;
		subject: Resolution["attempts"][number]["subject"];
		judgment: string;
		integration: string;
		ended: string | null;
		countsReview: boolean | "unknown";
		agentVerdict: string | null;
	}[];
}

export const NOT_PERFORMED = ["just --summary", "just --dry-run gate", "preflight", "claim"];
/** A document kind has no gate to inspect; its input is frozen only by a run. */
export const DOCUMENT_NOT_PERFORMED = ["preflight", "input freeze", "claim"];
const WITHIN_COMPLEXITY = ["low", "mid"];
function publicIssue(i: Issue): Issue {
	try {
		portable(i);
		return i;
	} catch {
		return { ...i, detail: "local evidence details omitted; inspect this attempt on its owning host" };
	}
}

function selection(o: OptedIn, f: TaskFacts, add: (r: Reason) => void): void {
	if (f.status === "idea") add({ class: "filter", check: "status", detail: "idea" });
	for (const [field, want] of [
		["process", o.kind.process],
		["size", o.kind.size],
	] as const) {
		const have = f[field];
		if (have === undefined) add({ class: "unknown", check: field, detail: "unassessed" });
		else if (have !== want)
			add({ class: "filter", check: field, detail: `${have}; kind ${o.kind.name} takes ${want}` });
	}
	if (f.complexity === undefined) add({ class: "unknown", check: "complexity", detail: "unassessed" });
	else if (!WITHIN_COMPLEXITY.includes(f.complexity))
		add({ class: "filter", check: "complexity", detail: `${f.complexity}, above mid` });
}

/** docs/sweep.md#decisions: reasons from the task's metadata, then reconciled with tasks ready, which stays the arbiter. */
function readiness(p: ProjectSnapshot, o: OptedIn, f: TaskFacts, reasons: Reason[]): void {
	const own: Reason[] = [];
	const add = (r: Reason) => {
		own.push(r);
		reasons.push(r);
	};
	if (f.status === "doing" || f.status === "blocked") add({ class: "refusal", check: "status", detail: f.status });
	if (f.claim?.live) add({ class: "refusal", check: "live-claim", detail: `${f.claim.owner} (${f.claim.session})` });
	if (f.park) {
		const what = `${f.park.reason ?? "no reason"}: ${f.park.next_step}`;
		if (f.park.waiting_on === "user") add({ class: "refusal", check: "parked-on-user", detail: what });
		else reasons.push({ class: "info", check: "parked-on-agent", detail: what });
	}
	if (f.deferredUntil) add({ class: "refusal", check: "deferred", detail: `until ${f.deferredUntil}` });
	for (const d of f.dependencies) {
		if (!d.resolved) add({ class: "unknown", check: "dependency", detail: `${d.id}: reference not found` });
		else if (d.status === "moved")
			add({ class: "unknown", check: "dependency", detail: `${d.id} moved; the pointer is not followed` });
		else if (d.status !== "done" && d.status !== "dropped")
			add({ class: "refusal", check: "dependency", detail: `${d.id} ${d.status}` });
	}
	if (p.haltIds === null) add({ class: "unknown", check: "halt", detail: "halt tasks could not be listed" });
	else {
		const halts = p.haltIds.filter((h) => h !== f.id);
		if (halts.length) add({ class: "refusal", check: "halt", detail: `open halt task ${halts.join(", ")}` });
	}
	const ready = p.ready[o.kind.name];
	if (ready === null || ready === undefined) {
		reasons.push({ class: "unknown", check: "ready", detail: "tasks ready could not be read" });
		return;
	}
	const inReady = ready.includes(o.id);
	if (f.needs.length) {
		const detail = `declares ${f.needs.join(", ")}; tasks ready evaluates needs`;
		if (inReady) reasons.push({ class: "info", check: "needs", detail });
		else add({ class: "refusal", check: "needs", detail });
	}
	const refusing = own.filter((r) => r.class === "refusal");
	if (inReady && refusing.length) {
		for (const r of refusing) r.class = "unknown";
		reasons.push({
			class: "unknown",
			check: "ready-disagrees",
			detail: `tasks ready lists it despite ${refusing.map((r) => r.check).join(", ")}`,
		});
	} else if (!inReady && !refusing.length)
		reasons.push({
			class: "unknown",
			check: "ready-omitted",
			detail: "tasks ready omits it and its metadata shows no reason",
		});
}

export function decideTask(
	p: ProjectSnapshot,
	o: OptedIn,
	capacity: ReviewFact,
	admission?: AdmissionView,
): TaskDecision {
	const reasons: Reason[] = [];
	const add = (r: Reason) => reasons.push(r);
	const f = o.facts;
	if (!f) add({ class: "unknown", check: "task-unreadable", detail: o.factsError ?? "tasks show failed" });
	else {
		selection(o, f, add);
		readiness(p, o, f, reasons);
		if (o.request && !o.request.ok) add({ class: "unknown", check: o.request.check, detail: o.request.detail });
	}
	let retry: RetryAssessment | null = null;
	if (!o.resolution)
		add({ class: "unknown", check: "resolution-unavailable", detail: "shared resolution could not be read" });
	else {
		const input = {
			resolution: o.resolution,
			request: o.request?.ok
				? ({ id: o.request.id, reason: null } as const)
				: ({ id: null, reason: "request unavailable" } as const),
			capacity,
			currentAttemptId: null,
			policy: p.policy,
			kind: o.kind,
		};
		const grants = o.resolution.retryGrants;
		const assessments = grants.length
			? grants.map((g) =>
					classifyRetryReasons({
						...input,
						constraints: g.grant.action === "authorize-retry" ? g.grant.constraints : null,
					}),
				)
			: [classifyRetryReasons({ ...input, constraints: null })];
		retry = {
			required: assessments[0].required,
			common: assessments[0].common.map(publicIssue),
			grants: grants.flatMap((g, n) =>
				assessments[n].grants
					.filter((x) => x.id === g.grant.id)
					.map((x) => ({ ...x, issues: x.issues.map(publicIssue) })),
			),
		};
		const eligible = retry.grants.some((g) => g.issues.length === 0);
		const unknown = (check: string) => /unavailable|unreadable|unknown|invalid|torn|conflict|stray/.test(check);
		for (const x of retry.common)
			add({
				class: unknown(x.check) ? "unknown" : "refusal",
				check: x.check,
				detail: x.attempt ? `${x.attempt}: ${x.detail}` : x.detail,
			});
		for (const g of retry.grants)
			for (const x of g.issues)
				add({
					class: eligible ? "info" : unknown(x.check) ? "unknown" : "refusal",
					check: x.check,
					detail: `${g.id}: ${x.detail}`,
				});
		if (retry.required && !eligible && retry.common.length === 0)
			add({ class: "refusal", check: "retry-authorization-required", detail: "no eligible single-use retry grant" });
		for (const x of o.resolution.issues.filter((x) => x.check === "accepted-awaiting-integration"))
			add({ class: "info", check: x.check, detail: x.attempt ? `${x.attempt}: ${x.detail}` : x.detail });
		if (o.resolution.attempts.length && o.resolution.notesSince.state === "unknown")
			add({ class: "info", check: "note-history-unknown", detail: "last-attempt note cursor unavailable" });
		else if (o.resolution.notesSince.count)
			add({
				class: "info",
				check: "notes-since-last-attempt",
				detail: `${o.resolution.notesSince.count} appended notes; ${o.resolution.notesSince.otherCount} non-resolution notes`,
			});
	}
	if (admission?.status === "observed") {
		if (admission.execution.headroom <= 0)
			add({ class: "refusal", check: "admission-execution-cap", detail: "No supervised execution slot is available." });
		if (
			admission.reservations.some(
				(r) => r.source.project === p.prefix && r.source.ref === o.id && (r.executionHeld || r.reviewHeld),
			) ||
			admission.artifactReviews.some((r) => r.source === o.id && (r.executionHeld || r.reviewHeld))
		)
			add({ class: "refusal", check: "admission-item-held", detail: "Inspect the existing reservation." });
	} else if (admission && admission.check !== "admission-unconfigured")
		add({ class: "unknown", check: admission.check, detail: admission.nextAction });
	if (o.kind.deliverable === "document" && !p.policy.documentKinds.includes(o.kind.name))
		add({ class: "refusal", check: "kind-not-granted", detail: o.kind.name });
	if (p.projectRefusal) add({ class: "refusal", ...p.projectRefusal });
	if (p.projectCheckError) add({ class: "unknown", check: "project-checks-unreadable", detail: p.projectCheckError });
	const has = (c: ReasonClass) => reasons.some((r) => r.class === c);
	const decision: Decision = has("filter")
		? "not-selected"
		: has("refusal")
			? "refused"
			: has("unknown")
				? "unknown"
				: "candidate";
	return {
		project: p.prefix,
		ref: o.id,
		title: f?.title ?? null,
		action: o.kind.name,
		decision,
		reasons,
		request_id: o.request?.ok ? o.request.id : null,
		not_performed:
			decision !== "candidate" ? [] : o.kind.deliverable === "document" ? DOCUMENT_NOT_PERFORMED : NOT_PERFORMED,
		retry,
		observations: o.resolution?.observations.map((o) => ({ ...o, issues: o.issues.map(publicIssue) })) ?? [],
		attempts:
			o.resolution?.attempts.map((a) => ({
				id: a.id,
				subject: a.subject,
				judgment: a.judgment,
				integration: a.integration.state,
				ended: a.ended,
				countsReview: a.countsReview,
				agentVerdict:
					typeof a.agentEvidence.find((e) => e.type === "verdict")?.outcome === "string"
						? String(a.agentEvidence.find((e) => e.type === "verdict")?.outcome)
						: null,
			})) ?? [],
	};
}

export interface ReviewFact {
	cap: number | null;
	outstanding: number;
	lower_bound: boolean;
	attempts: string[];
	uncertain: string[];
	headroom: number | null;
}

/** Source judgments settle ended slots; running or unavailable effects never disappear. */
export function reviewCapacity(i: {
	resolutions: Resolution[];
	storeIssues: Issue[];
	cap: number | null;
	held?: string[];
	admission?: AdmissionView;
}): ReviewFact {
	const attempts = new Set<string>(i.held);
	const uncertain = new Set<string>();
	let lowerBound =
		i.storeIssues.length > 0 || (i.admission?.status === "unknown" && i.admission.check !== "admission-unconfigured");
	if (i.admission?.status === "observed") {
		for (const r of i.admission.reservations) if (r.reviewHeld) attempts.add(r.ref.attempt);
		for (const r of i.admission.artifactReviews) if (r.reviewHeld) attempts.add(r.attempt);
	}
	for (const x of i.storeIssues) if (x.attempt) uncertain.add(x.attempt);
	for (const r of i.resolutions) {
		if (
			r.issues.some((x) =>
				[
					"source-unavailable",
					"source-unsupported",
					"attempt-store-unreadable",
					"source-changed",
					"resolution-invalid",
					"decision-invalid",
					"decision-conflict",
				].includes(x.check),
			)
		)
			lowerBound = true;
		for (const a of r.attempts) {
			if (a.countsReview === true) attempts.add(a.id);
			if (a.countsReview === "unknown") uncertain.add(a.id);
		}
	}
	lowerBound ||= uncertain.size > 0;
	return {
		cap: i.cap,
		outstanding: attempts.size,
		lower_bound: lowerBound,
		attempts: [...attempts].sort(),
		uncertain: [...uncertain].sort(),
		headroom: i.cap === null || lowerBound ? null : i.cap - attempts.size,
	};
}

export interface SnapshotMeta {
	at: string;
	band_commit: string | null;
	tasks_version: string | null;
	policy_digest: string;
	attempts_root: string;
	kinds: string[];
	projects: string[];
}
export interface SweepReport {
	admission?: AdmissionView;
	snapshot: SnapshotMeta;
	review: ReviewFact;
	projects: { prefix: string; root: string; not_opted_in: number | null; errors: string[] }[];
	decisions: TaskDecision[];
	errors: { scope: string; detail: string }[];
}

export function buildReport(i: {
	admission?: AdmissionView;
	meta: SnapshotMeta;
	projects: ProjectSnapshot[];
	store: AttemptStore;
	resolutions: Resolution[];
	cap: number | null;
	errors: { scope: string; detail: string }[];
}): SweepReport {
	const errors = [...i.errors];
	if (i.store.storeError) errors.push({ scope: "attempts", detail: i.store.storeError });
	for (const a of i.store.attempts) if (!a.ok) errors.push({ scope: `attempt:${a.id}`, detail: a.error });
	const review = reviewCapacity({
		resolutions: i.resolutions,
		storeIssues: errors
			.filter((e) => e.scope === "attempts" || e.scope.startsWith("attempt:"))
			.map((e) => ({
				check: "read-error",
				detail: e.detail,
				attempt: e.scope.startsWith("attempt:") ? e.scope.slice(8) : null,
			})),
		cap: i.cap,
		admission: i.admission,
	});
	return {
		...(i.admission ? { admission: i.admission } : {}),
		snapshot: i.meta,
		review,
		projects: i.projects.map((p) => ({
			prefix: p.prefix,
			root: p.root,
			not_opted_in: p.openCount === null ? null : p.openCount - new Set(p.optedIn.map((o) => o.id)).size,
			errors: p.errors,
		})),
		decisions: i.projects.flatMap((p) => p.optedIn.map((o) => decideTask(p, o, review, i.admission))),
		errors,
	};
}

export function exitStatus(r: SweepReport): 0 | 1 {
	return r.errors.length > 0 || r.projects.some((p) => p.errors.length > 0) ? 1 : 0;
}
