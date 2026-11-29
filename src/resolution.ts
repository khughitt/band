import { createHash } from "node:crypto";
import { confirmedStartEvents } from "./admission/claim.ts";
import { type AttemptStore, type AttemptSummary, isDocumentAttempt } from "./attempts.ts";
import { BUDGET_DIMS, type Budget, type Kind, type RouteBinding, type SourcePolicy } from "./config.ts";
import type { BandEvent } from "./events.ts";
import { computeRetryGrant } from "./grant.ts";
import { canonicalJson } from "./request.ts";
import type { Finding, Unverified } from "./review.ts";
import { type UnreviewedDraft, projectRounds } from "./revision/projection/index.ts";
import type { ReviewFact } from "./sweep.ts";
import type { TaskDetail, TaskNote } from "./tasks-cli.ts";

export type SourceId = { kind: string; project: string; ref: string };
export type RequestBinding = { id: string; reason: null } | { id: null; reason: string };
export type Actor =
	| { kind: "human"; name: string }
	| { kind: "agent"; harness: string; model: string | null; session: string | null };
export type Subject =
	| {
			kind: "git";
			attempt: string;
			repository: string;
			startCommit: string;
			reviewBase: string;
			head: string;
			tree: string;
			patchDigest: string;
			dirtyDigest: string | null;
			manifestDigest: string;
	  }
	| { kind: "no-artifact"; attempt: string; terminalDigest: string; reason: string }
	| { kind: "external"; attempt: string; reference: string; revision: string; digest: string }
	| { kind: "document"; attempt: string; format: string; inputDigest: string; digest: string };
export type UnknownSubject = { kind: "unknown"; attempt: string };
export type CodeSubject = Extract<Subject, { kind: "git" }>;
/** A sealed attempt-owned document and the frozen input it was made from (spec §7). */
export type DocumentSubject = Extract<Subject, { kind: "document" }>;
export type DecisionRef = { attempt: string; id: string; digest: string };
export type NoteCursor = { count: number; digest: string };
export type Issue = { check: string; detail: string; attempt: string | null };
export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };
export type NoteClassification = {
	index: number;
	kind: "resolution" | "resolution-attachment" | "execution" | "other" | "invalid";
	decisionId: string | null;
	orphan: boolean;
	issues: Issue[];
};
export type RetryConstraints = {
	kind: string;
	kindDigest: string;
	workerModel: string;
	reviewerModel: string;
	tools: string[];
	budget: Budget;
	reviewBudget: Budget;
	checksWallSeconds: number;
	reviewMode: "passing" | "any-change";
	reviewRoute?: RouteBinding;
};
export type FixDetails = {
	predecessor: Subject;
	fixer: Actor;
	findingIds: string[];
	unverifiedIds: string[];
	instructions: string;
	cost: {
		tokens: number | null;
		catalogUsd: number | null;
		wallSeconds: number | null;
		humanMinutes: number | null;
		provenance: string;
	} | null;
};
type ObservationCommand = {
	schema: 1;
	id: string;
	at: string;
	source: SourceId;
	request: RequestBinding;
	actor: Actor;
	recorder: Actor;
	authorityRef: string;
	expectedDecisionIds: string[];
};
export type RegistrationIntent = ObservationCommand & {
	operation: "register-external-fix";
	subject: CodeSubject;
	fixer: Actor;
	fix: FixDetails;
	reviewBase: string;
};
export type CaptureIntent = ObservationCommand & {
	operation: "capture-artifact";
	attempt: string;
	startCommit: string;
	reviewBase: string;
};
export type ObservationIntent = RegistrationIntent | CaptureIntent;
export type ObservationInput = ObservationIntent & { workspace: string };
export type RegistrationRef = { operationId: string; inputDigest: string; subject: CodeSubject };
export type ArtifactManifest = { schema: 1; subject: CodeSubject; paths: string[]; retainedRefs: string[] };
export type RegistrationProof = {
	schema: 1;
	intent: RegistrationIntent;
	subject: CodeSubject;
	manifest: ArtifactManifest;
};
type Destination = { repository: string; ref: string; commit: string };
type Disposition = { findingId: string; outcome: "fixed" | "deferred" | "waived"; evidence: string[]; reason: string };
type DecisionBase = {
	schema: 1;
	id: string;
	at: string;
	source: SourceId;
	request: RequestBinding;
	actor: Actor;
	recorder: Actor;
	authorityRef: string;
	reason: string;
	replaces: string | null;
	expectedDecisionIds: string[];
};
export type Decision = DecisionBase &
	(
		| { action: "accept" | "request-changes"; subject: Subject; dispositions: Disposition[] }
		| { action: "defer"; subject: Subject }
		| { action: "acknowledge-no-artifact"; subject: Extract<Subject, { kind: "no-artifact" }> }
		| { action: "supersede"; subject: Subject; replacement: Subject }
		| {
				action: "not-integrated";
				subject: Subject;
				destination: Destination;
				sourceState: string;
				scopeExamined: string[];
		  }
		| {
				action: "map-integration";
				subject: Subject;
				destination: Destination;
				landingCommits: string[];
				before: string;
				after: string;
				landingSubject: Subject;
				landingAcceptanceId: string | null;
		  }
		| {
				action: "continue-after-integration";
				subject: Subject;
				history: { subject: Subject; observationDigest: string }[];
				previousRequestId: string;
				newRequestId: string;
				reopenAuthorityRef: string;
		  }
		| { action: "retract-reconciliation"; subject: Subject; decisionId: string }
		| {
				action: "evidence-unavailable";
				subject: Subject | UnknownSubject;
				missing: string[];
				recoveryTried: string[];
				affectedOperations: string[];
				owner: string;
		  }
		| {
				action: "authorize-retry";
				subject: Subject;
				mode: "fresh" | "fix";
				startCommit: string;
				reviewBase: string;
				constraints: RetryConstraints;
				continuationId: string | null;
				comparisonSubjects: Subject[];
				fix: FixDetails | null;
		  }
		| { action: "revoke-retry"; subject: Subject; grant: DecisionRef }
	);
export type IntegrationObservation = {
	attempt: string;
	subject: Subject | null;
	destination: { repository: string; ref: string; commit: string } | null;
	landingCommits: string[];
	before: string | null;
	after: string | null;
	state:
		| "observed-ancestry"
		| "confirmed-mapping"
		| "included-via-fix"
		| "not-observed"
		| "unknown"
		| "stale"
		| "not-applicable";
	evidence: string[];
	creditedAttempt: string | null;
	issues: Issue[];
};
export type FrozenEvidence = {
	subject: Subject;
	paths: string[];
	findings: { id: string; finding: Finding }[];
	unverified: { id: string; item: Unverified }[];
	reviewBound: boolean;
	checks: { code: number | null; signal: string | null; timedOut: boolean; stopped: boolean; failed: boolean }[];
	issues: Issue[];
};
export type ResolutionInput = {
	executionPrefixes: { attempt: string; bytes: number; digest: string }[];
	source: SourceId;
	task: TaskDetail | null;
	request: RequestBinding;
	store: AttemptStore;
	decisions: Decision[];
	observations: IntegrationObservation[];
	noIntegration: { reference: DecisionRef; issues: Issue[] }[];
	evidence: FrozenEvidence[];
	noteClasses: NoteClassification[];
	issues: Issue[];
};
export type AttemptResolution = {
	id: string;
	subject: Subject | null;
	selectedRound?: 1 | 2 | null;
	unreviewed?: UnreviewedDraft[];
	agentEvidence: BandEvent[];
	request: RequestBinding;
	touched: boolean | "unknown";
	judgment: "pending" | "accepted" | "request-changes" | "acknowledged" | "conflict";
	supersededBy: Subject | null;
	integration: IntegrationObservation;
	ended: string | null;
	countsReview: boolean | "unknown";
	issues: Issue[];
};
export type RetryState = {
	grant: Decision;
	reference: DecisionRef;
	confirmed: boolean;
	consumedBy: string | null;
	revoked: boolean;
	usable: boolean;
	issues: Issue[];
};
export type Resolution = {
	observations: IntegrationObservation[];
	source: SourceId;
	decisions: Decision[];
	noIntegration: { reference: DecisionRef; issues: Issue[] }[];
	evidence: FrozenEvidence[];
	attempts: AttemptResolution[];
	issues: Issue[];
	retryGrants: RetryState[];
	notesSince: {
		state: "known" | "unknown";
		count: number | null;
		notes: TaskNote[];
		classifications: NoteClassification[];
		otherCount: number | null;
	};
};

type Validator = (value: unknown, path: string) => void;
type Data = Record<string, unknown>;
const invalid = (path: string, expected: string): never => {
	throw new Error(`${path}: ${expected}`);
};
const string: Validator = (v, p) => {
	if (typeof v !== "string" || !v.trim()) invalid(p, "expected nonempty string");
};
const matches =
	(pattern: RegExp, label: string): Validator =>
	(v, p) => {
		string(v, p);
		if (!pattern.test(v as string)) invalid(p, label);
	};
const identifier = matches(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "expected portable identifier");
const attemptId = matches(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "expected canonical attempt ULID");
const digest = matches(/^[a-f0-9]{64}$/, "expected SHA-256 digest");
const commit = matches(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/, "expected full Git object id");
const requestId = matches(/^req-[a-f0-9]{64}$/, "expected request id");
const format = matches(/^[a-z][a-z0-9-]*\/[1-9][0-9]*$/, "expected versioned document format");
const nullable =
	(check: Validator): Validator =>
	(v, p) => {
		if (v !== null) check(v, p);
	};
const array =
	(check: Validator): Validator =>
	(v, p) => {
		if (!Array.isArray(v)) invalid(p, "expected array");
		for (const [n, x] of (v as unknown[]).entries()) check(x, `${p}[${n}]`);
	};
const oneOf =
	(...values: unknown[]): Validator =>
	(v, p) => {
		if (!values.includes(v)) invalid(p, "unexpected value");
	};
const quantity: Validator = (v, p) => {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0) invalid(p, "expected finite nonnegative number");
};
const positive: Validator = (v, p) => {
	quantity(v, p);
	if (!(Number(v) > 0)) invalid(p, "expected positive ceiling");
};
function object(v: unknown, p: string): Data {
	if (
		v === null ||
		typeof v !== "object" ||
		Array.isArray(v) ||
		(Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
	)
		invalid(p, "expected JSON object");
	return v as Data;
}
function fields(v: unknown, p: string, checks: Record<string, Validator>): Data {
	const d = object(v, p);
	if (Object.keys(d).some((key) => !Object.hasOwn(checks, key))) invalid(p, "unknown field");
	for (const [key, check] of Object.entries(checks)) check(d[key], `${p}.${key}`);
	return d;
}
const actor: Validator = (v, p) => {
	const d = object(v, p);
	if (d.kind === "human") fields(d, p, { kind: oneOf("human"), name: string });
	else fields(d, p, { kind: oneOf("agent"), harness: identifier, model: nullable(string), session: nullable(string) });
};
const source: Validator = (v, p) => {
	fields(v, p, { kind: identifier, project: identifier, ref: string });
};
const request: Validator = (v, p) => {
	const d = fields(v, p, { id: nullable(requestId), reason: nullable(string) });
	if ((d.id === null) === (d.reason === null)) invalid(p, "require id or explicit missing-id reason");
};
function subject(v: unknown, p: string, unknown = false): void {
	const d = object(v, p);
	if (unknown && d.kind === "unknown") fields(d, p, { kind: oneOf("unknown"), attempt: attemptId });
	else if (d.kind === "git")
		fields(d, p, {
			kind: oneOf("git"),
			attempt: attemptId,
			repository: string,
			startCommit: commit,
			reviewBase: commit,
			head: commit,
			tree: commit,
			patchDigest: digest,
			dirtyDigest: nullable(digest),
			manifestDigest: digest,
		});
	else if (d.kind === "no-artifact")
		fields(d, p, { kind: oneOf("no-artifact"), attempt: attemptId, terminalDigest: digest, reason: string });
	else if (d.kind === "document")
		fields(d, p, { kind: oneOf("document"), attempt: attemptId, format, inputDigest: digest, digest });
	else fields(d, p, { kind: oneOf("external"), attempt: attemptId, reference: string, revision: string, digest });
}
const destination: Validator = (v, p) => {
	fields(v, p, { repository: string, ref: string, commit });
};
const validateReference: Validator = (v, p) => {
	fields(v, p, { attempt: attemptId, id: identifier, digest });
};
const budget: Validator = (v, p) => {
	const d = object(v, p);
	for (const [key, value] of Object.entries(d)) {
		if (!["usd", "tokens", "wallSeconds"].includes(key)) invalid(p, "unknown budget dimension");
		positive(value, `${p}.${key}`);
	}
};
const constraints: Validator = (v, p) => {
	fields(v, p, {
		kind: identifier,
		kindDigest: digest,
		workerModel: string,
		reviewerModel: string,
		tools: array(string),
		budget,
		reviewBudget: budget,
		checksWallSeconds: positive,
		reviewMode: oneOf("passing", "any-change"),
		reviewRoute: (route, path) => {
			if (Object.hasOwn(object(v, p), "reviewRoute")) fields(route, path, { name: identifier, digest });
		},
	});
};
const fix: Validator = (v, p) => {
	fields(v, p, {
		predecessor: subject,
		fixer: actor,
		findingIds: array(identifier),
		unverifiedIds: array(identifier),
		instructions: string,
		cost: nullable((cost, path) => {
			fields(cost, path, {
				tokens: nullable(quantity),
				catalogUsd: nullable(quantity),
				wallSeconds: nullable(quantity),
				humanMinutes: nullable(quantity),
				provenance: string,
			});
		}),
	});
};
const disposition: Validator = (v, p) => {
	fields(v, p, {
		findingId: identifier,
		outcome: oneOf("fixed", "deferred", "waived"),
		evidence: array(string),
		reason: string,
	});
};
const timestamp: Validator = (v, p) => {
	string(v, p);
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(v as string)) invalid(p, "expected UTC timestamp");
	const date = new Date(v as string);
	if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== (v as string).slice(0, 19))
		invalid(p, "invalid UTC date");
};

/** Local locator is parsed separately and never included in portable registration intent. */
export function parseObservationIntent(value: unknown): Result<ObservationIntent> {
	try {
		portable(value);
		const d = object(value, "observation");
		const common = {
			schema: oneOf(1),
			id: identifier,
			at: timestamp,
			source,
			request,
			actor,
			recorder: actor,
			authorityRef: string,
			expectedDecisionIds: array(identifier),
		};
		if (d.operation === "register-external-fix")
			fields(d, "observation", {
				...common,
				operation: oneOf("register-external-fix"),
				subject,
				fixer: actor,
				fix,
				reviewBase: commit,
			});
		else
			fields(d, "observation", {
				...common,
				operation: oneOf("capture-artifact"),
				attempt: attemptId,
				startCommit: commit,
				reviewBase: commit,
			});
		const intent = d as ObservationIntent;
		if (intent.expectedDecisionIds.some((id, n, ids) => n > 0 && ids[n - 1] >= id))
			throw new Error("expected decisions must be sorted and unique");
		if (
			intent.operation === "register-external-fix" &&
			(intent.subject.kind !== "git" ||
				intent.subject.dirtyDigest !== null ||
				!same(intent.fix.predecessor, intent.subject) ||
				!same(intent.fix.fixer, intent.fixer) ||
				intent.reviewBase !== intent.subject.reviewBase)
		)
			throw new Error("external fix requires exact clean predecessor, fixer and inherited review base");
		return { ok: true, value: intent };
	} catch (error) {
		return {
			ok: false,
			issues: [{ check: "observation-input-invalid", detail: (error as Error).message, attempt: null }],
		};
	}
}

/** Portable decisions may contain prose, but never a local locator hidden in that prose. */
export function portable(v: unknown, seen = new Set<object>()): void {
	if (typeof v === "string") {
		const absolute = /(?:^|[\s"'`(<=>])(?:\/|[A-Za-z]:[/\\]|[A-Za-z0-9_.-]+:\/(?!\/))/i;
		const home = /(?:^|[\s"'`(<=>])(?:~[A-Za-z0-9_-]*|\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*))[/\\]/;
		const unsafe = /file:\/|\\|(?:^|[\s"'`(<=>\/])\.\.(?:\/|$)/i;
		if (
			absolute.test(v) ||
			home.test(v) ||
			unsafe.test(v) ||
			[...v].some((c) => c.charCodeAt(0) < 32 && !"\t\n\r".includes(c))
		)
			invalid("decision", "host locator or unsafe path in portable string");
	} else if (v !== null && typeof v === "object") {
		if (seen.has(v)) invalid("decision", "cyclic JSON data");
		seen.add(v);
		for (const value of Object.values(v)) portable(value, seen);
		seen.delete(v);
	}
}

export function parseDecision(value: unknown): Result<Decision> {
	try {
		portable(value);
		const d = object(value, "decision");
		const base: Record<string, Validator> = {
			schema: oneOf(1),
			id: identifier,
			at: timestamp,
			source,
			request,
			subject: (v, p) => subject(v, p, d.action === "evidence-unavailable"),
			actor,
			recorder: actor,
			authorityRef: string,
			reason: string,
			replaces: nullable(identifier),
			expectedDecisionIds: array(identifier),
			action: string,
		};
		const variants: Record<string, Record<string, Validator>> = {
			accept: { dispositions: array(disposition) },
			"request-changes": { dispositions: array(disposition) },
			defer: {},
			"acknowledge-no-artifact": {},
			supersede: { replacement: subject },
			"not-integrated": { destination, sourceState: string, scopeExamined: array(string) },
			"map-integration": {
				destination,
				landingCommits: array(commit),
				before: commit,
				after: commit,
				landingSubject: subject,
				landingAcceptanceId: nullable(identifier),
			},
			"continue-after-integration": {
				history: array((v, p) => {
					fields(v, p, { subject, observationDigest: digest });
				}),
				previousRequestId: requestId,
				newRequestId: requestId,
				reopenAuthorityRef: string,
			},
			"retract-reconciliation": { decisionId: identifier },
			"evidence-unavailable": {
				missing: array(string),
				recoveryTried: array(string),
				affectedOperations: array(string),
				owner: string,
			},
			"authorize-retry": {
				mode: oneOf("fresh", "fix"),
				startCommit: commit,
				reviewBase: commit,
				constraints,
				continuationId: nullable(identifier),
				comparisonSubjects: array(subject),
				fix: nullable(fix),
			},
			"revoke-retry": { grant: validateReference },
		};
		if (typeof d.action !== "string" || !Object.hasOwn(variants, d.action))
			invalid("decision.action", "unknown action");
		fields(d, "decision", { ...base, ...variants[d.action as string] });
		const decision = d as Decision;
		if (decision.expectedDecisionIds.some((id, n, ids) => n > 0 && ids[n - 1] >= id))
			invalid("decision.expectedDecisionIds", "expected sorted unique ids");
		if (
			(decision.action === "accept" || decision.action === "request-changes") &&
			decision.subject.kind === "no-artifact"
		)
			invalid("decision.subject", "artifact judgment requires an artifact");
		if (decision.action === "acknowledge-no-artifact" && decision.subject.kind !== "no-artifact")
			invalid("decision.subject", "acknowledgment requires no-artifact");
		// Supersession and integration reconciliation assume Git or another attempt of the same request (spec §7).
		const document = (...subjects: Subject[]) => subjects.some((s) => s.kind === "document");
		if (
			(decision.action === "supersede" && document(decision.subject, decision.replacement)) ||
			(decision.action === "not-integrated" && document(decision.subject)) ||
			(decision.action === "map-integration" && document(decision.subject, decision.landingSubject)) ||
			(decision.action === "continue-after-integration" &&
				document(decision.subject, ...decision.history.map((h) => h.subject)))
		)
			invalid("decision.subject", `${decision.action} does not apply to a document`);
		if (decision.action === "authorize-retry") {
			if (decision.replaces !== null) invalid("decision.replaces", "retry grants cannot replace another decision");
			if (
				(decision.mode === "fresh" && (decision.fix !== null || decision.startCommit !== decision.reviewBase)) ||
				(decision.mode === "fix" && decision.fix === null)
			)
				invalid("decision.fix", "mode and fix/base bindings disagree");
		}
		return { ok: true, value: decision };
	} catch (error) {
		return { ok: false, issues: [{ check: "decision-invalid", detail: (error as Error).message, attempt: null }] };
	}
}

const hash = (v: unknown): string => createHash("sha256").update(canonicalJson(v), "utf8").digest("hex");
const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
export function decisionDigest(d: Decision): string {
	return hash(d);
}

/** The caller supplies original log bytes ending exactly at the real execution terminal event. */
export function terminalSubject(
	attempt: string,
	prefix: Buffer,
	reason: string,
): Result<Extract<Subject, { kind: "no-artifact" }>> {
	try {
		attemptId(attempt, "terminal.attempt");
		string(reason, "terminal.reason");
		if (prefix.length === 0 || prefix.at(-1) !== 10) throw new Error("terminal prefix must end with a complete event");
		const events = prefix
			.toString("utf8")
			.slice(0, -1)
			.split("\n")
			.map((line) => JSON.parse(line));
		if (events.some((e) => !e || typeof e.type !== "string" || typeof e.at !== "string"))
			throw new Error("invalid execution event");
		if (events.at(-1)?.type !== "ended" || events.slice(0, -1).some((e) => e.type === "ended"))
			throw new Error("prefix must end at the execution's first ended event");
		return {
			ok: true,
			value: {
				kind: "no-artifact",
				attempt,
				terminalDigest: createHash("sha256").update(prefix).digest("hex"),
				reason,
			},
		};
	} catch (error) {
		return {
			ok: false,
			issues: [{ check: "terminal-evidence-unavailable", detail: (error as Error).message, attempt }],
		};
	}
}

const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({ check, detail, attempt });

export function touched(
	s: Pick<AttemptSummary, "id" | "claiming" | "claimed" | "claimRefused" | "reported" | "ended">,
	task: TaskDetail | null,
): boolean | "unknown" {
	if (s.claimed || s.reported) return true;
	if (!s.claiming || s.claimRefused) return false;
	if (s.ended === null) return true;
	if (task?.park?.session === `band:${s.id}`) return true;
	const prefix = `band: attempt ${s.id}`;
	if (
		task?.task.notes.some((n) =>
			[" started — ", " interrupted ", " — verdict ", " — workspace failed at ", " — cancelled during "].some(
				(suffix) => n.text.startsWith(prefix + suffix),
			),
		)
	)
		return true;
	return "unknown";
}

function decisionFamily(d: Decision): string {
	if (["accept", "request-changes", "defer", "acknowledge-no-artifact"].includes(d.action)) return "judgment";
	if (["not-integrated", "map-integration", "continue-after-integration", "retract-reconciliation"].includes(d.action))
		return "reconciliation";
	return d.action;
}

/** Corrections form explicit chains; neither list position nor timestamp selects a winner. */
export function activeDecisions(decisions: Decision[]): {
	active: Decision[];
	issues: Issue[];
	conflicts: Set<string>;
} {
	const byId = new Map<string, Decision>();
	const invalidIds = new Set<string>();
	const issues: Issue[] = [];
	const conflicts = new Set<string>();
	const reject = (d: Decision, detail: string) => {
		invalidIds.add(d.id);
		conflicts.add(d.subject.attempt);
		issues.push(issue("decision-conflict", `${d.id}: ${detail}`, d.subject.attempt));
	};
	for (const d of decisions) {
		const previous = byId.get(d.id);
		if (previous && !same(d, previous)) {
			reject(previous, "different payloads share this id");
			reject(d, "different payloads share this id");
		} else byId.set(d.id, d);
	}
	const children = new Map<string, Decision[]>();
	for (const d of byId.values()) {
		if (d.replaces === null) continue;
		const previous = byId.get(d.replaces);
		if (
			!previous ||
			previous.id === d.id ||
			!same(previous.subject, d.subject) ||
			decisionFamily(previous) !== decisionFamily(d)
		) {
			reject(d, "correction needs an existing distinct decision for the same subject and decision family");
			continue;
		}
		children.set(previous.id, [...(children.get(previous.id) ?? []), d]);
		const seen = new Set<string>([d.id]);
		let cursor: Decision | undefined = previous;
		while (cursor) {
			if (seen.has(cursor.id)) {
				for (const id of seen) {
					const member = byId.get(id);
					if (member) reject(member, "correction cycle");
				}
				break;
			}
			seen.add(cursor.id);
			cursor = cursor.replaces === null ? undefined : byId.get(cursor.replaces);
		}
	}
	for (const [id, replacements] of children) {
		if (replacements.length < 2) continue;
		const previous = byId.get(id);
		if (previous) reject(previous, "competing corrections");
		for (const d of replacements) reject(d, "competing corrections");
	}
	const replaced = new Set(
		[...byId.values()].filter((d) => !invalidIds.has(d.id) && d.replaces !== null).map((d) => d.replaces),
	);
	return { active: [...byId.values()].filter((d) => !invalidIds.has(d.id) && !replaced.has(d.id)), issues, conflicts };
}

/** Classifies one predecessor's local retry records, shared by projection and store readers. */
export function retryState(grant: Extract<Decision, { action: "authorize-retry" }>, events: BandEvent[]): RetryState {
	const reference: DecisionRef = { attempt: grant.subject.attempt, id: grant.id, digest: decisionDigest(grant) };
	const issues: Issue[] = [];
	const add = (detail: string) => issues.push(issue("retry-evidence-invalid", detail, reference.attempt));
	let authorized = false;
	let confirmed = false;
	let revoked = false;
	const consumers = new Set<string>();
	for (const e of events) {
		if (e.type === "retry-authorized" || e.type === "retry-revoked") {
			const parsed = parseDecision(e.decision);
			const action = e.type === "retry-authorized" ? "authorize-retry" : "revoke-retry";
			if (!parsed.ok || parsed.value.action !== action || e.digest !== decisionDigest(parsed.value)) {
				add(`${e.type}: invalid decision or digest`);
				continue;
			}
			const d = parsed.value;
			if (d.subject.attempt !== reference.attempt || !same(d.source, grant.source)) {
				add(`${e.type}: predecessor/source mismatch`);
				continue;
			}
			if (d.action === "authorize-retry" && d.id === grant.id) {
				if (same(d, grant)) authorized = true;
				else add("conflicting authoritative grant payload");
			} else if (d.action === "revoke-retry" && d.grant.id === reference.id) {
				if (!same(d.subject, grant.subject)) {
					add("revocation subject mismatch");
					continue;
				}
				if (same(d.grant, reference)) revoked = true;
				else add("revocation reference mismatch");
			}
		} else if (e.type === "retry-published" || e.type === "retry-consumed") {
			const ref = e.type === "retry-published" ? e.reference : e.grant;
			try {
				portable(ref);
				validateReference(ref, "reference");
			} catch {
				add(`${e.type}: malformed reference`);
				continue;
			}
			const r = ref as DecisionRef;
			if (r.id !== reference.id) continue;
			if (!same(r, reference)) {
				add(`${e.type}: reference mismatch`);
				continue;
			}
			if (e.type === "retry-published") {
				if (authorized) confirmed = true;
				else add("publication precedes authoritative authorization");
			} else {
				try {
					attemptId(e.replacement, "replacement");
					consumers.add(e.replacement as string);
				} catch {
					add("retry-consumed: invalid replacement");
				}
			}
		}
	}
	if (!authorized) add("authoritative retry authorization unavailable");
	if (!confirmed)
		issues.push(
			issue("retry-publication-unconfirmed", "matching local publication confirmation unavailable", reference.attempt),
		);
	if (consumers.size > 1) add("grant has conflicting consumption bindings");
	return {
		grant,
		reference,
		confirmed: authorized && confirmed,
		consumedBy: consumers.size === 1 ? [...consumers][0] : null,
		revoked,
		usable: authorized && confirmed && !revoked && consumers.size === 0 && issues.length === 0,
		issues,
	};
}

function notesSince(i: ResolutionInput, events: BandEvent[], issues: Issue[]): Resolution["notesSince"] {
	const unknown: Resolution["notesSince"] = {
		state: "unknown",
		count: null,
		notes: [],
		classifications: [],
		otherCount: null,
	};
	const cursor = events.find((e) => e.type === "created")?.noteCursor;
	if (i.task && cursor !== undefined) {
		try {
			const c = fields(cursor, "noteCursor", { count: quantity, digest });
			const count = c.count as number;
			const notes = i.task.task.notes;
			if (Number.isSafeInteger(count) && count <= notes.length && hash(notes.slice(0, count)) === c.digest) {
				const appended = notes.slice(count);
				const classifications = i.noteClasses.filter((n) => n.index >= count && n.index < notes.length);
				const passive = new Set(
					classifications
						.filter((n) => n.kind === "resolution" || n.kind === "resolution-attachment")
						.map((n) => n.index),
				);
				return {
					state: "known",
					count: appended.length,
					notes: appended,
					classifications,
					otherCount: appended.length - passive.size,
				};
			}
		} catch {
			/* Invalid cursors are evidence gaps, never an empty append set. */
		}
	}
	issues.push(issue("note-history-unknown", "latest attempt lacks a verifiable source-note prefix"));
	return unknown;
}

/** An explicit loss retraction is usable only while every declared restoration proof still verifies. */
export function verifyEvidenceRestoration(
	loss: Extract<Decision, { action: "evidence-unavailable" }>,
	retraction: Extract<Decision, { action: "retract-reconciliation" }>,
	i: ResolutionInput,
): Result<null> {
	const fail = (detail: string): Result<null> => ({
		ok: false,
		issues: [issue("restoration-unverified", detail, loss.subject.attempt)],
	});
	const active = activeDecisions(i.decisions);
	if (active.issues.length || !active.active.some((d) => same(d, loss)))
		return fail("loss decision is corrected or conflicting");
	if (
		retraction.decisionId !== loss.id ||
		!same(loss.source, i.source) ||
		!same(retraction.source, loss.source) ||
		retraction.subject.attempt !== loss.subject.attempt ||
		(loss.subject.kind !== "unknown" && !same(retraction.subject, loss.subject))
	)
		return fail("restoration must bind the exact loss and recovered attempt subject");
	if (
		i.store.storeError ||
		i.issues.some((x) => x.check !== "publication-incomplete") ||
		i.evidence.some((e) => e.issues.length)
	)
		return fail("current evidence is incomplete or conflicting");
	const reads = i.store.attempts.filter(
		(a) => !a.ok || (a.summary.project === i.source.project && a.summary.ref === i.source.ref),
	);
	if (
		reads.some(
			(a) =>
				!a.ok ||
				a.summary.tornTail ||
				(a.events.some((e) => e.type === "workspace-intent") &&
					!a.events.some((e) => e.type === "workspace-result" && e.ok === true)),
		)
	)
		return fail("current execution or workspace effects are unresolved");
	const own = reads.find((a) => a.ok && a.summary.id === loss.subject.attempt);
	if (
		!own?.ok ||
		own.summary.ended === null ||
		!i.evidence.some((e) => same(e.subject, retraction.subject) && e.issues.length === 0)
	)
		return fail("exact recovered subject evidence is required");
	const created = own.events.filter((e) => e.type === "created");
	const c = created[0];
	const request = c?.request as { id?: unknown; idReason?: unknown } | undefined;
	const item = c?.item as { source?: unknown; ref?: unknown } | undefined;
	if (
		created.length !== 1 ||
		c.project !== i.source.project ||
		item?.source !== i.source.kind ||
		item?.ref !== i.source.ref ||
		request?.id !== retraction.request.id ||
		(request?.id === null && request.idReason !== retraction.request.reason) ||
		(loss.request.id !== null && !same(loss.request, retraction.request))
	)
		return fail("recovered source/request identity differs");
	if (
		!loss.missing.length ||
		!loss.affectedOperations.length ||
		loss.affectedOperations.some((op) => !["resolution", "retry", "admission"].includes(op))
	)
		return fail("restoration covers only declared resolution, retry and admission evidence");
	const grants = i.decisions.filter(
		(d): d is Extract<Decision, { action: "authorize-retry" }> => d.action === "authorize-retry",
	);
	const states = grants.map((grant) => {
		const read = reads.find((a) => a.ok && a.summary.id === grant.subject.attempt);
		return retryState(grant, read?.ok ? read.events : []);
	});
	for (const state of states) {
		if (state.issues.length || !state.confirmed) return fail("retry authority is incomplete");
		if (state.consumedBy === null) continue;
		const replacement = reads.find((a) => a.ok && a.summary.id === state.consumedBy);
		const created = replacement?.ok ? replacement.events.filter((e) => e.type === "created") : [];
		const c = created[0];
		const request = c?.request as { id?: unknown } | undefined;
		if (
			(loss.missing.includes(`retry-consumption:${state.reference.id}:${state.reference.digest}`) &&
				(!replacement?.ok || replacement.summary.ended === null)) ||
			created.length !== 1 ||
			!same(c.retry, { predecessor: state.reference.attempt, grant: state.reference }) ||
			request?.id === null ||
			request?.id !== state.grant.request.id ||
			c.project !== i.source.project ||
			!same(c.item && { source: (c.item as { source?: unknown }).source, ref: (c.item as { ref?: unknown }).ref }, {
				source: i.source.kind,
				ref: i.source.ref,
			})
		)
			return fail("consumed grant lacks its exact reciprocal replacement");
	}
	let logBound = false;
	for (const reference of loss.missing) {
		const log = reference.match(/^execution-log:([0-7][0-9A-HJKMNP-TV-Z]{25}):([1-9][0-9]*):([a-f0-9]{64})$/);
		if (log) {
			const bytes = Number(log[2]);
			if (
				log[1] !== own.summary.id ||
				!Number.isSafeInteger(bytes) ||
				!i.executionPrefixes.some((p) => p.attempt === log[1] && p.bytes === bytes && p.digest === log[3])
			)
				return fail("declared execution prefix was not restored exactly");
			logBound = true;
			continue;
		}
		if (retraction.subject.kind === "git" && reference === `artifact:${retraction.subject.manifestDigest}`) continue;
		if (retraction.subject.kind === "document" && reference === `document:${retraction.subject.digest}`) continue;
		const use = reference.match(/^retry-consumption:([^:]+):([a-f0-9]{64})$/);
		if (
			use &&
			states.some(
				(s) =>
					s.reference.attempt === own.summary.id &&
					s.reference.id === use[1] &&
					s.reference.digest === use[2] &&
					s.consumedBy !== null,
			)
		)
			continue;
		return fail("missing reference is unsupported or its exact proof is unavailable");
	}
	if (loss.subject.kind === "unknown" && !logBound)
		return fail("unknown loss needs exact recovered execution-prefix evidence");
	return { ok: true, value: null };
}

export function projectResolution(i: ResolutionInput): Resolution {
	const issues: Issue[] = [...i.issues, ...i.noteClasses.flatMap((n) => n.issues)];
	if (i.store.storeError) issues.push(issue("attempt-store-unreadable", i.store.storeError));
	const relevant = i.decisions.filter((d) => same(d.source, i.source));
	const history = activeDecisions(relevant);
	issues.push(...history.issues);
	const supersessions = history.active.filter(
		(d): d is Extract<Decision, { action: "supersede" }> => d.action === "supersede",
	);
	const reads = i.store.attempts.filter((a) => {
		if (!a.ok) return true; // Unreadable logs cannot safely be attributed to another source.
		if ((a.summary.project !== null && a.summary.project !== i.source.project) || a.summary.ref !== i.source.ref)
			return false;
		const item = a.events.find((e) => e.type === "created")?.item as { source?: string } | undefined;
		return item?.source === undefined ? i.source.kind === "tasks" : item.source === i.source.kind;
	});
	const byId = new Map(reads.map((a) => [a.ok ? a.summary.id : a.id, a]));
	const ids = new Set(byId.keys());
	for (const d of relevant) ids.add(d.subject.attempt);
	if (i.task?.park?.session.startsWith("band:")) ids.add(i.task.park.session.slice(5));
	for (const d of supersessions) ids.add(d.replacement.attempt);
	for (const read of reads)
		if (read.ok)
			for (const e of read.events) {
				if (e.type === "retry-consumed" && typeof e.replacement === "string") ids.add(e.replacement);
				if (
					e.type === "created" &&
					e.retry &&
					typeof e.retry === "object" &&
					"predecessor" in e.retry &&
					typeof e.retry.predecessor === "string"
				)
					ids.add(e.retry.predecessor);
			}
	for (const n of i.task?.task.notes ?? []) {
		const m = n.text.match(/^band: attempt (\S+)/);
		if (m) ids.add(m[1]);
	}
	const attempts: AttemptResolution[] = [...ids].sort().map((id) => {
		const read = byId.get(id);
		const ownIssues = history.issues.filter((x) => x.attempt === id);
		const events = read?.ok ? read.events : [];
		const local = read?.ok ? read.summary : null;
		const decisions = history.active.filter((d) => d.subject.attempt === id);
		if (!read?.ok)
			ownIssues.push(
				issue(
					"attempt-evidence-unavailable",
					read && !read.ok ? read.error : "attempt named by source has no local execution log",
					id,
				),
			);
		if (local?.project === null)
			ownIssues.push(issue("attempt-source-unknown", "historical execution has no project binding", id));
		if (local?.tornTail) ownIssues.push(issue("attempt-evidence-torn", "execution log has an incomplete tail", id));
		for (const d of decisions)
			if (
				d.action === "evidence-unavailable" &&
				!history.active.some(
					(r) =>
						r.action === "retract-reconciliation" && r.decisionId === d.id && verifyEvidenceRestoration(d, r, i).ok,
				)
			)
				ownIssues.push(issue("evidence-unavailable", `${d.owner}: ${d.missing.join(", ")}`, id));
		let frozen: Subject | null = null;
		let selectedRound: 1 | 2 | null | undefined;
		let unreviewed: UnreviewedDraft[] | undefined;
		const docAttempt = isDocumentAttempt(events);
		if (docAttempt) {
			const rounds = projectRounds(events, id, { tornTail: Boolean(local?.tornTail) });
			if (!rounds.ok) {
				if (rounds.check !== "attempt-evidence-torn") ownIssues.push(issue(rounds.check, rounds.detail, id));
				if (rounds.procedure === "single-pass/1" && rounds.check === "review-evidence-invalid") {
					const artifacts = events.filter((e) => e.type === "artifact");
					if (
						artifacts.length === 1 &&
						artifacts[0].path === "proposal.json" &&
						artifacts[0].inputPath === "input.json"
					) {
						const parsed = parseSubject(artifacts[0].subject);
						if (parsed.ok && parsed.value.kind === "document" && parsed.value.attempt === id) frozen = parsed.value;
					}
				}
			} else {
				selectedRound = rounds.selected?.round ?? null;
				unreviewed = rounds.unreviewed;
				if (rounds.selectedSubject) {
					frozen = rounds.selectedSubject;
				} else {
					const terminal = events.filter((e) => e.type === "terminal-subject").at(-1);
					if (terminal) {
						try {
							portable(terminal.subject);
							subject(terminal.subject, "terminal-subject");
							const parsed = terminal.subject as Subject;
							if (parsed.attempt !== id || parsed.kind !== "no-artifact")
								throw new Error("invalid document terminal subject");
							frozen = parsed;
						} catch {
							ownIssues.push(issue("subject-invalid", "invalid captured terminal subject", id));
						}
					}
				}
			}
		} else {
			const artifact = events.filter((e) => e.type === "artifact" || e.type === "terminal-subject").at(-1);
			if (artifact) {
				try {
					portable(artifact.subject);
					subject(artifact.subject, "artifact.subject");
					frozen = artifact.subject as Subject;
					if (frozen.attempt !== id) {
						frozen = null;
						throw new Error("artifact belongs to another attempt");
					}
				} catch {
					ownIssues.push(issue("subject-invalid", "invalid captured artifact subject", id));
				}
			}
		}
		if (!frozen && !docAttempt) {
			const candidates = [
				...decisions
					.filter((d) => d.action !== "authorize-retry" && d.action !== "revoke-retry" && d.subject.kind !== "unknown")
					.map((d) => d.subject as Subject),
				...supersessions.filter((d) => d.replacement.attempt === id).map((d) => d.replacement),
			];
			const distinct = new Map(candidates.map((s) => [canonicalJson(s), s]));
			if (distinct.size === 1) frozen = [...distinct.values()][0];
			else if (distinct.size > 1)
				ownIssues.push(
					issue("subject-conflict", "source decisions name different frozen revisions without a captured subject", id),
				);
		}
		if (!frozen)
			ownIssues.push(issue("subject-unavailable", "no complete artifact or terminal subject is available", id));
		const matching = decisions.filter((d) => frozen !== null && same(d.subject, frozen));
		const judgments = matching.filter((d) => decisionFamily(d) === "judgment" && d.action !== "defer");
		const values = new Set<AttemptResolution["judgment"]>(
			judgments.map((d) =>
				d.action === "accept"
					? "accepted"
					: d.action === "acknowledge-no-artifact"
						? "acknowledged"
						: "request-changes",
			),
		);
		const judgment: AttemptResolution["judgment"] =
			history.conflicts.has(id) || values.size > 1 ? "conflict" : values.size === 1 ? [...values][0] : "pending";
		if (values.size > 1)
			ownIssues.push(issue("judgment-conflict", "unrelated judgments disagree; explicit correction required", id));
		for (const d of decisions)
			if (decisionFamily(d) === "judgment" && frozen && !same(d.subject, frozen))
				ownIssues.push(issue("judgment-stale", `${d.id} binds another revision`, id));
		const observed = i.observations.filter((o) => o.attempt === id && frozen !== null && same(o.subject, frozen));
		const unavailable: IntegrationObservation = {
			attempt: id,
			subject: frozen,
			destination: null,
			landingCommits: [],
			before: null,
			after: null,
			state:
				frozen?.kind === "external" || frozen?.kind === "no-artifact" || frozen?.kind === "document"
					? "not-applicable"
					: "unknown",
			evidence: [],
			creditedAttempt: null,
			issues: [],
		};
		let integration = observed[0] ?? unavailable;
		if (observed.some((o) => !same(o, integration)))
			integration = {
				...unavailable,
				state: "unknown",
				issues: [issue("integration-conflict", "conflicting integration observations", id)],
			};
		if (["observed-ancestry", "confirmed-mapping", "included-via-fix"].includes(integration.state)) {
			try {
				if (
					frozen?.kind !== "git" ||
					!integration.destination ||
					integration.destination.repository !== frozen.repository ||
					integration.issues.length
				)
					throw new Error("integration: missing or conflicting subject/destination proof");
				destination(integration.destination, "integration.destination");
				const ref = integration.destination.ref;
				if (
					!ref.startsWith("refs/") ||
					ref.endsWith(".") ||
					[...ref].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
					ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock")) ||
					/\.\.|@\{|[ ~^:?*[\]\\]/.test(ref)
				)
					invalid("integration.destination.ref", "expected full named Git ref");
				commit(integration.after, "integration.after");
				array(commit)(integration.landingCommits, "integration.landingCommits");
				if (!integration.landingCommits.length)
					invalid("integration.landingCommits", "expected nonempty immutable landing objects");
				if (integration.state === "observed-ancestry") nullable(commit)(integration.before, "integration.before");
				else commit(integration.before, "integration.before");
				if (integration.state === "included-via-fix") {
					attemptId(integration.creditedAttempt, "integration.creditedAttempt");
					if (integration.creditedAttempt === id) invalid("integration.creditedAttempt", "fix must be another attempt");
				}
			} catch (error) {
				integration = {
					...unavailable,
					state: "unknown",
					issues: [
						issue(
							"integration-unavailable",
							`positive integration observation has invalid immutable landing proof: ${(error as Error).message}`,
							id,
						),
					],
				};
			}
		}

		ownIssues.push(...integration.issues);
		return {
			id,
			subject: frozen,
			...(docAttempt ? { selectedRound: selectedRound ?? null, unreviewed: unreviewed ?? [] } : {}),
			agentEvidence: events,
			request: local?.requestId
				? { id: local.requestId, reason: null }
				: { id: null, reason: "historical request unavailable" },
			touched: local ? touched(local, i.task) : "unknown",
			judgment,
			supersededBy: null,
			integration,
			ended: local?.ended ?? null,
			countsReview: "unknown",
			issues: ownIssues,
		};
	});
	const attemptMap = new Map(attempts.map((a) => [a.id, a]));
	const edges = new Map<string, string[]>();
	for (const d of supersessions)
		edges.set(d.subject.attempt, [...(edges.get(d.subject.attempt) ?? []), d.replacement.attempt]);
	const integrated = (a: AttemptResolution): boolean =>
		a.integration.state === "observed-ancestry" ||
		a.integration.state === "confirmed-mapping" ||
		a.integration.state === "included-via-fix";
	for (const d of supersessions) {
		const a = attemptMap.get(d.subject.attempt);
		const replacement = attemptMap.get(d.replacement.attempt);
		if (!a) continue;
		const seen = new Set([a.id]);
		const pending = [...(edges.get(a.id) ?? [])];
		let cycle = false;
		while (pending.length) {
			const id = pending.pop() as string;
			if (seen.has(id)) {
				cycle = true;
				break;
			}
			seen.add(id);
			pending.push(...(edges.get(id) ?? []));
		}
		const creditedFix =
			a.integration.state === "included-via-fix" && a.integration.creditedAttempt === d.replacement.attempt;
		const ownRead = byId.get(a.id);
		const knownRunning = ownRead?.ok && a.ended === null;
		const foreignSource = [d.subject.attempt, d.replacement.attempt].some(
			(id) =>
				i.store.attempts.some((read) => read.ok && read.summary.id === id && !byId.has(id)) ||
				i.decisions.some((decision) => decision.subject.attempt === id && !same(decision.source, i.source)),
		);
		if (
			knownRunning ||
			foreignSource ||
			(integrated(a) && !creditedFix) ||
			!same(a.subject, d.subject) ||
			!replacement ||
			!same(replacement.subject, d.replacement) ||
			(edges.get(a.id)?.length ?? 0) !== 1 ||
			cycle ||
			history.conflicts.has(a.id)
		)
			a.issues.push(
				issue(
					"supersession-invalid",
					`${d.id}: running/integrated loser, missing or mismatched source/subject, conflict or cycle`,
					a.id,
				),
			);
		else a.supersededBy = d.replacement;
	}
	for (const a of attempts) {
		if (a.touched === false) a.countsReview = false;
		else if (a.touched === "unknown") a.countsReview = "unknown";
		else if (a.ended === null) a.countsReview = true;
		else if (a.supersededBy || a.judgment === "request-changes" || a.judgment === "acknowledged")
			a.countsReview = false;
		else if (a.judgment === "accepted") {
			const closed = i.task?.task.status === "done" || i.task?.task.status === "dropped";
			a.countsReview = !(integrated(a) || closed);
			if (a.countsReview)
				a.issues.push(
					issue("accepted-awaiting-integration", "accepted output on an open source retains review capacity", a.id),
				);
		} else a.countsReview = true;
	}
	const retryGrants = relevant
		.filter((d): d is Extract<Decision, { action: "authorize-retry" }> => d.action === "authorize-retry")
		.filter((d, n, all) => all.findIndex((x) => x.id === d.id) === n)
		.map((d) => {
			const a = attemptMap.get(d.subject.attempt);
			const state = retryState(d, a?.agentEvidence ?? []);
			if (
				!a?.subject ||
				a.issues.some((x) =>
					["evidence-unavailable", "attempt-evidence-torn", "decision-conflict", "subject-invalid"].includes(x.check),
				)
			)
				state.issues.push(
					issue("retry-evidence-unavailable", "predecessor evidence incomplete or conflicting", d.subject.attempt),
				);
			state.usable &&= state.issues.length === 0;
			return state;
		});
	// Attempts sort by creation id; missing newest evidence must not expose an older cursor.
	const noteState = notesSince(i, attempts.at(-1)?.agentEvidence ?? [], issues);
	issues.push(...attempts.flatMap((a) => a.issues), ...retryGrants.flatMap((g) => g.issues));
	return {
		source: i.source,
		observations: i.observations,
		decisions: relevant,
		noIntegration: i.noIntegration,
		evidence: i.evidence,
		attempts,
		issues: [...new Map(issues.map((x) => [canonicalJson(x), x])).values()],
		retryGrants,
		notesSince: noteState,
	};
}

const reconciliationRetracted = (decisions: Decision[], target: Decision) =>
	decisions.some(
		(d) => d.action === "retract-reconciliation" && d.decisionId === target.id && same(d.subject, target.subject),
	);
const integrationPositive = (o: IntegrationObservation) =>
	["observed-ancestry", "confirmed-mapping", "included-via-fix"].includes(o.state);

export function observationDigest(o: IntegrationObservation): string {
	return createHash("sha256")
		.update(
			canonicalJson({
				attempt: o.attempt,
				subject: o.subject,
				state: o.state,
				destination: o.destination ? { repository: o.destination.repository, ref: o.destination.ref } : null,
				landingCommits: o.landingCommits,
				before: o.before,
				after: o.after,
				evidence: o.evidence,
				creditedAttempt: o.creditedAttempt,
			}),
		)
		.digest("hex");
}
export function validateContinuation(i: {
	source: SourceId;
	request: RequestBinding;
	continuationId: string;
	decisions: Decision[];
	subjects: Subject[];
	requests: { subject: Subject; request: RequestBinding }[];
	observations: IntegrationObservation[];
}): Result<null> {
	try {
		const history = activeDecisions(i.decisions.filter((d) => same(d.source, i.source)));
		const selected = history.active.filter((d) => d.id === i.continuationId);
		if (selected.length !== 1 || selected[0].action !== "continue-after-integration")
			throw new Error("continuation is missing, corrected, retracted or conflicting");
		const d = selected[0];
		if (
			reconciliationRetracted(
				i.decisions.filter((record) => same(record.source, i.source)),
				d,
			)
		)
			throw new Error("continuation binding was invalidated by a source retraction; use a new explicit binding");
		const parsed = parseDecision(d);
		if (!parsed.ok) throw new Error("continuation is malformed or lacks recorded reopen instruction");
		if (
			i.request.id === null ||
			i.request.id !== d.newRequestId ||
			d.request.id !== i.request.id ||
			d.previousRequestId === d.newRequestId
		)
			throw new Error("continuation needs the current distinct non-null scoped request");
		if (!d.reopenAuthorityRef.trim() || !d.authorityRef.trim() || !d.reason.trim())
			throw new Error("continuation needs a recorded source-owned reopen/scoping instruction");
		const subjects = new Map<string, Subject>();
		for (const s of i.subjects) {
			if (subjects.has(canonicalJson(s))) throw new Error("historical subject inventory is duplicated");
			subjects.set(canonicalJson(s), s);
		}
		if (!subjects.has(canonicalJson(d.subject))) throw new Error("primary historical subject is missing");
		const integrated: IntegrationObservation[] = [];
		for (const s of i.subjects) {
			if (history.conflicts.has(s.attempt)) throw new Error("historical source decisions conflict");
			const observed = i.observations.filter((o) => same(o.subject, s));
			if (observed.length !== 1 || !same(observed[0].subject, s))
				throw new Error("current exact observation is missing or conflicting");
			const o = observed[0];
			if (o.state === "unknown" || o.state === "stale" || o.issues.length)
				throw new Error("historical integration is unknown or stale");
			if (!integrationPositive(o)) continue;
			if (
				s.kind !== "git" ||
				!o.destination ||
				o.destination.repository !== s.repository ||
				o.destination.repository !== i.source.project ||
				!o.destination.ref.startsWith("refs/") ||
				!o.landingCommits.length ||
				!o.after
			)
				throw new Error("historical integration proof is incomplete");
			commit(o.destination.commit, "destination.commit");
			for (const id of o.landingCommits) commit(id, "landingCommit");
			commit(o.after, "after");
			if (o.creditedAttempt !== null && !i.subjects.some((subject) => subject.attempt === o.creditedAttempt))
				throw new Error("credited fix is missing from historical inventory");
			const binding = i.requests.filter((r) => same(r.subject, s));
			if (binding.length !== 1 || binding[0].request.id === null || binding[0].request.id === i.request.id)
				throw new Error("historical request binding is unavailable, conflicting or repeats current work");
			if (same(s, d.subject) && binding[0].request.id !== d.previousRequestId)
				throw new Error("continuation previous request differs from primary subject request");
			const acknowledged = d.history.filter((h) => same(h.subject, s));
			if (acknowledged.length !== 1 || acknowledged[0].observationDigest !== observationDigest(o))
				throw new Error("continuation does not cover every current historical integration proof");
			integrated.push(o);
		}
		if (!integrated.some((o) => same(o.subject, d.subject)) || integrated.length !== d.history.length)
			throw new Error("continuation history contains absent or unobserved integrations");
		for (const o of integrated)
			if (
				o.creditedAttempt !== null &&
				!integrated.some((credit) => credit.attempt === o.creditedAttempt && credit.state !== "included-via-fix")
			)
				throw new Error("credited fix integration is unavailable");
		return { ok: true, value: null };
	} catch (error) {
		return { ok: false, issues: [issue("continuation-invalid", (error as Error).message)] };
	}
}

export type RetryAssessment = { required: boolean; common: Issue[]; grants: { id: string; issues: Issue[] }[] };

/** Selection adds no history/policy decisions of its own. */
export function checkRetry(
	assessment: RetryAssessment,
	resolution: Resolution,
	grantId: string | undefined,
): Result<Decision | null> {
	if (assessment.common.length) return { ok: false, issues: assessment.common };
	if (grantId === undefined)
		return assessment.required
			? { ok: false, issues: [issue("retry-selection-required", "name an explicit retry authorization")] }
			: { ok: true, value: null };
	const selected = assessment.grants.find((g) => g.id === grantId);
	const state = resolution.retryGrants.find((g) => g.grant.id === grantId);
	if (!selected || !state)
		return { ok: false, issues: [issue("retry-selection-unknown", `unknown retry authorization ${grantId}`)] };
	return selected.issues.length ? { ok: false, issues: selected.issues } : { ok: true, value: state.grant };
}

/** The route and caps come from the original successful admission, never the current alias alone. */
export function retryReviewIssue(constraints: RetryConstraints, events: readonly BandEvent[]): string | null {
	const created = events.find((event) => event.type === "created");
	const request = created?.request as { overrides?: { reviewRoute?: unknown } } | undefined;
	const preflights = events.filter((event) => event.type === "preflight" && event.ok === true);
	const preflight = preflights[0];
	const route = constraints.reviewRoute;
	if (
		!route &&
		!preflight?.reviewRoute &&
		!preflight?.requestedReviewRoute &&
		request?.overrides?.reviewRoute === undefined
	)
		return null;
	if (!route || preflights.length !== 1) return "retry must preserve the predecessor's verified review route";

	try {
		const stamp = fields(preflight.reviewRoute, "route", {
			name: identifier,
			digest,
			harness: oneOf("pi", "claude-code"),
			model: string,
			funding: oneOf("metered", "included-only"),
			recipeSha256: digest,
			qualificationSha256: digest,
		});
		if (route.name !== stamp.name || route.digest !== stamp.digest || constraints.reviewerModel !== stamp.model)
			return "retry must preserve the predecessor's review route pin and model";
		const grant = object(preflight.grant, "grant");
		if (object(grant.reviewer, "grant.reviewer").id !== stamp.model)
			return "predecessor review model evidence conflicts";
		if (stamp.harness === "claude-code") {
			if (stamp.funding !== "included-only") return "predecessor review funding conflicts";
			fields(grant.funding, "grant.funding", { sessions: oneOf(1), maxAdditionalUsd: oneOf(0) });
		} else if (stamp.funding !== "metered") return "predecessor review funding conflicts";
		for (const name of ["budget", "reviewBudget"] as const) {
			budget(grant[name], name);
			const caps = grant[name] as Budget;
			for (const dim of BUDGET_DIMS) {
				const want = constraints[name][dim];
				if (want !== undefined && (caps[dim] === undefined || want > (caps[dim] as number)))
					return `retry widens the predecessor's ${name}.${dim}`;
			}
		}
		positive(grant.checksWallSeconds, "grant.checksWallSeconds");
		if (constraints.checksWallSeconds > (grant.checksWallSeconds as number))
			return "retry widens the predecessor's checks wall ceiling";
	} catch {
		return "retry requires the predecessor's verified route and budget evidence";
	}
	return null;
}

/** One reason owner for sweep and admission; selecting/consuming a grant is deliberately separate. */
type RetryInput = {
	resolution: Resolution;
	request: RequestBinding;
	constraints: RetryConstraints | null;
	capacity: ReviewFact;
	currentAttemptId: string | null;
	policy: SourcePolicy;
	kind: Kind | null;
};
export function classifyRetryReasons(i: RetryInput): RetryAssessment {
	return retryReasons(i, null);
}

function retryReasons(i: RetryInput, claimed: { id: string; grant: DecisionRef | null } | null): RetryAssessment {
	const r = i.resolution;
	// The caller may exclude only its continuously locked, verified pre-claim attempt.
	const attempts = r.attempts.filter(
		(a) =>
			a.id !== claimed?.id &&
			!(
				a.id === i.currentAttemptId &&
				a.touched === false &&
				!a.agentEvidence.some((e) =>
					["claiming", "claimed", "reported", "workspace-intent", "workspace"].includes(e.type),
				)
			),
	);
	const historical = r.observations.filter((o) => attempts.some((a) => a.id === o.attempt));
	const required = attempts.some((a) => a.touched !== false);
	const common: Issue[] = [];
	common.push(...historical.flatMap((o) => o.issues));
	const grantIssues = new Set(r.retryGrants.flatMap((g) => g.issues).map(canonicalJson));
	for (const x of r.issues) {
		if (
			["note-history-unknown", "accepted-awaiting-integration", "judgment-stale"].includes(x.check) ||
			grantIssues.has(canonicalJson(x))
		)
			continue;
		if (x.attempt && !attempts.some((a) => a.id === x.attempt)) continue;
		if (x.attempt && attempts.find((a) => a.id === x.attempt)?.touched === false && x.check === "subject-unavailable")
			continue;
		common.push(x);
	}
	for (const a of attempts) {
		if (a.ended === null && !a.issues.some((x) => x.check === "attempt-evidence-unavailable"))
			common.push(issue("unfinished-attempt", "execution is running or awaiting recovery", a.id));
		const intent = a.agentEvidence.find((e) => e.type === "workspace-intent");
		const result = a.agentEvidence.find((e) => e.type === "workspace-result");
		if (intent && (!result || result.ok !== true))
			common.push(issue("workspace-effects-unknown", "workspace creation outcome needs verified reconciliation", a.id));
		if (a.touched === false) continue;
		const evidence = r.evidence.filter((e) => same(e.subject, a.subject));
		if (evidence.length !== 1 || evidence[0].issues.length)
			common.push(issue("frozen-evidence-unavailable", "exact verified frozen evidence required", a.id));
		if (a.touched === "unknown")
			common.push(issue("attempt-effects-unknown", "claim/effect history is incomplete", a.id));
		if (a.integration.state === "unknown" || a.integration.state === "stale")
			common.push(issue("integration-unavailable", "current integration evidence is unavailable or stale", a.id));
		if (a.subject?.kind === "git" && a.integration.state === "not-observed") {
			const active = activeDecisions(r.decisions).active;
			const negatives = active.filter(
				(d) => d.action === "not-integrated" && same(d.subject, a.subject) && !reconciliationRetracted(active, d),
			);
			const proofs = negatives.filter((d) =>
				r.noIntegration.some(
					(p) => same(p.reference, { attempt: a.id, id: d.id, digest: decisionDigest(d) }) && p.issues.length === 0,
				),
			);
			if (proofs.length !== 1)
				common.push(
					issue("no-integration-required", "current exact source-authorized no-integration proof required", a.id),
				);
		}
	}
	if (required && i.request.id === null) common.push(issue("retry-request-unbound", i.request.reason));
	if (i.capacity.lower_bound) common.push(issue("review-capacity-unknown", "review backlog is a lower bound"));
	else if (i.capacity.cap !== null && (i.capacity.headroom === null || i.capacity.headroom < (claimed ? 0 : 1)))
		common.push(issue("review-capacity", "no review capacity for another attempt"));
	if (attempts.some((a) => a.touched === true) && r.retryGrants.length === 0)
		common.push(issue("retry-authorization-required", "touched history needs an explicit single-use grant"));
	if (r.retryGrants.length === 0)
		for (const a of attempts) {
			if (a.touched === true && !a.supersededBy && ["pending", "conflict"].includes(a.judgment))
				common.push(
					issue("prior-request-unresolved", "pending historical candidate has no comparison exception", a.id),
				);
			if (historical.some((o) => o.attempt === a.id && integrationPositive(o)))
				common.push(issue("integration-observed", "integrated work needs explicit new-request continuation", a.id));
		}
	const grants = r.retryGrants.map((state) => {
		const d = state.grant;
		const issues = [...state.issues];
		const add = (check: string, detail: string) => issues.push(issue(check, detail, d.subject.attempt));
		if (d.action !== "authorize-retry") {
			add("retry-action-invalid", "expected authorization");
			return { id: d.id, issues };
		}
		const predecessor = attempts.find((a) => a.id === d.subject.attempt);
		if (!predecessor || !same(predecessor.subject, d.subject) || !same(d.source, r.source))
			add("retry-binding-mismatch", "grant does not bind the exact known predecessor/source");
		if (predecessor) {
			const conflict = retryReviewIssue(d.constraints, predecessor.agentEvidence);
			if (conflict) add("retry-constraints-changed", conflict);
		}
		if (i.request.id === null || d.request.id === null)
			add("retry-request-unbound", "retry requires non-null current and grant request ids");
		else if (d.request.id !== i.request.id) add("retry-request-changed", "grant belongs to another request");
		if (i.constraints === null) add("retry-constraints-unavailable", "no retry request constraints supplied");
		else if (!same(d.constraints, i.constraints))
			add("retry-constraints-changed", "requested constraints differ from the recorded grant");
		const policy = computeRetryGrant(i.kind, d.constraints, i.policy, r.source.project);
		if (!policy.ok) add(policy.check, policy.detail);
		if (!state.confirmed) add("retry-publication-unconfirmed", "grant publication is not confirmed");
		if (state.consumedBy !== null && !(claimed?.id === state.consumedBy && same(claimed.grant, state.reference)))
			add("retry-consumed", `grant already consumed by ${state.consumedBy}`);
		if (state.revoked) add("retry-revoked", "grant has been revoked");
		const pending = attempts.filter(
			(a) => a.touched !== false && !a.supersededBy && ["pending", "conflict"].includes(a.judgment),
		);
		for (const a of pending)
			if (!d.comparisonSubjects.some((s) => same(s, a.subject)))
				add("prior-request-unresolved", `${a.id}: pending candidate requires explicit comparison permission`);
		if (d.comparisonSubjects.some((s) => !pending.some((a) => same(a.subject, s))))
			add("retry-comparison-stale", "comparison exception names a missing or no longer pending subject");
		if (historical.some(integrationPositive)) {
			if (!d.continuationId) add("integration-observed", "integrated history needs explicit new-request continuation");
			else {
				const continuation = validateContinuation({
					source: r.source,
					request: i.request,
					continuationId: d.continuationId,
					decisions: r.decisions,
					subjects: r.evidence.map((e) => e.subject),
					requests: r.evidence.flatMap((e) => {
						const a = attempts.find((a) => a.id === e.subject.attempt);
						return a ? [{ subject: e.subject, request: a.request }] : [];
					}),
					observations: historical,
				});
				if (!continuation.ok) issues.push(...continuation.issues);
			}
		} else if (d.continuationId !== null) add("continuation-invalid", "continuation has no current integrated history");
		return { id: d.id, issues: [...new Map(issues.map((x) => [canonicalJson(x), x])).values()] };
	});
	return { required, common: [...new Map(common.map((x) => [canonicalJson(x), x])).values()], grants };
}

/** Checks a concrete preclaim → claimed transition before evaluating fresh history and the occupied reservation. */
export function checkClaimedAdmission(i: {
	before: Resolution;
	after: Resolution;
	attemptId: string;
	grant: DecisionRef | null;
	request: RequestBinding;
	capacity: ReviewFact;
	policy: SourcePolicy;
	kind: Kind;
}): Result<Decision | null> {
	const fail = (detail: string): Result<Decision | null> => ({
		ok: false,
		issues: [issue("claim-admission-changed", detail, i.attemptId)],
	});
	const before = i.before.attempts.find((a) => a.id === i.attemptId);
	const after = i.after.attempts.find((a) => a.id === i.attemptId);
	if (
		!same(i.before.source, i.after.source) ||
		!before ||
		!after ||
		before.touched !== false ||
		after.touched !== true ||
		after.ended !== null ||
		before.agentEvidence.some((e) => ["claiming", "claimed", "workspace-intent", "workspace"].includes(e.type))
	)
		return fail("unexpected current attempt transition");
	const created = after.agentEvidence.filter((e) => e.type === "created");
	const item = created[0]?.item as { source?: unknown; ref?: unknown } | undefined;
	const request = created[0]?.request as { id?: unknown; idReason?: unknown } | undefined;
	if (
		created.length !== 1 ||
		!same(
			created[0],
			before.agentEvidence.find((e) => e.type === "created"),
		) ||
		!same(after.request, before.request) ||
		request?.id !== i.request.id ||
		(i.request.id === null && request?.idReason !== i.request.reason) ||
		created[0].project !== i.after.source.project ||
		item?.source !== i.after.source.kind ||
		item?.ref !== i.after.source.ref ||
		after.agentEvidence.filter((e) => e.type === "claiming").length !== 1 ||
		after.agentEvidence.filter((e) => e.type === "claimed" && e.session === `band:${i.attemptId}`).length !== 1 ||
		after.agentEvidence.some((e) => ["claim-refused", "reported", "workspace-intent", "workspace"].includes(e.type))
	)
		return fail("own claim/request binding differs");
	if (
		!same(after.agentEvidence.slice(0, before.agentEvidence.length), before.agentEvidence) ||
		!confirmedStartEvents(after.agentEvidence.slice(before.agentEvidence.length), i.attemptId, i.after.source.ref)
	)
		return fail("unexpected own execution events");
	for (const old of i.before.attempts.filter((a) => a.id !== i.attemptId)) {
		const now = i.after.attempts.find((a) => a.id === old.id);
		if (!now || !same(now.agentEvidence.slice(0, old.agentEvidence.length), old.agentEvidence))
			return fail("historical execution evidence changed");
		const appended = now.agentEvidence.slice(old.agentEvidence.length);
		if (
			old.id === i.grant?.attempt
				? appended.length !== 1 ||
					appended[0].type !== "retry-consumed" ||
					!same(appended[0].grant, i.grant) ||
					appended[0].replacement !== i.attemptId
				: appended.length !== 0
		)
			return fail("unexpected historical execution append");
	}
	if (!same(i.before.decisions, i.after.decisions) || !same(i.before.evidence, i.after.evidence))
		return fail("historical decisions or evidence changed");
	const history = (r: Resolution) =>
		r.attempts
			.filter((a) => a.id !== i.attemptId)
			.map((a) => ({
				id: a.id,
				subject: a.subject,
				request: a.request,
				touched: a.touched,
				judgment: a.judgment,
				supersededBy: a.supersededBy,
				ended: a.ended,
			}));
	if (!same(history(i.before), history(i.after))) return fail("historical attempts changed");
	if (i.before.retryGrants.length !== i.after.retryGrants.length) return fail("retry authority changed");
	for (const old of i.before.retryGrants) {
		const now = i.after.retryGrants.find((g) => same(g.reference, old.reference));
		if (
			!now ||
			!same(now.grant, old.grant) ||
			now.confirmed !== old.confirmed ||
			now.revoked !== old.revoked ||
			!same(now.issues, old.issues)
		)
			return fail("retry authority changed");
		if (same(old.reference, i.grant)) {
			if (
				!old.usable ||
				old.consumedBy !== null ||
				now.consumedBy !== i.attemptId ||
				!same(created[0].retry, { predecessor: old.reference.attempt, grant: i.grant })
			)
				return fail("exact consumption transition missing");
		} else if (now.consumedBy !== old.consumedBy || now.usable !== old.usable) return fail("another grant changed");
	}
	const selected = i.after.retryGrants.find((g) => same(g.reference, i.grant));
	if (i.grant ? !selected : created[0].retry !== undefined) return fail("current retry reference differs");
	if (after.countsReview !== true || !i.capacity.attempts.includes(i.attemptId))
		return fail("own running reservation missing");
	const constraints = selected?.grant.action === "authorize-retry" ? selected.grant.constraints : null;
	return checkRetry(
		retryReasons(
			{
				resolution: i.after,
				request: i.request,
				constraints,
				capacity: i.capacity,
				currentAttemptId: null,
				policy: i.policy,
				kind: i.kind,
			},
			{ id: i.attemptId, grant: i.grant },
		),
		i.after,
		i.grant?.id,
	);
}

export function parseSubject(value: unknown): Result<Subject> {
	try {
		portable(value);
		subject(value, "subject");
		return { ok: true, value: value as Subject };
	} catch {
		return { ok: false, issues: [issue("subject-invalid", "invalid frozen subject")] };
	}
}
