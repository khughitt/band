/** The decision record's contract: types, strict parsers, canonical digest, and correction-chain resolution shared by lower layers. */
import { createHash } from "node:crypto";
import type { Budget, RouteBinding } from "./config.ts";
import {
	type CodeSubject,
	type Issue,
	type Result,
	type Subject,
	type UnknownSubject,
	type Validator,
	attemptId,
	commit,
	digest,
	fields,
	invalid,
	issue,
	matches,
	nullable,
	object,
	oneOf,
	portable,
	string,
	subject,
} from "./frozen-subject.ts";
import { canonicalJson } from "./request.ts";

export type SourceId = { kind: string; project: string; ref: string };
export type RequestBinding = { id: string; reason: null } | { id: null; reason: string };
export type Actor =
	| { kind: "human"; name: string }
	| { kind: "agent"; harness: string; model: string | null; session: string | null };
export type DecisionRef = { attempt: string; id: string; digest: string };
export type NoteCursor = { count: number; digest: string };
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

export const identifier = matches(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "expected portable identifier");
const requestId = matches(/^req-[a-f0-9]{64}$/, "expected request id");
export const array =
	(check: Validator): Validator =>
	(v, p) => {
		if (!Array.isArray(v)) invalid(p, "expected array");
		for (const [n, x] of (v as unknown[]).entries()) check(x, `${p}[${n}]`);
	};
export const quantity: Validator = (v, p) => {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0) invalid(p, "expected finite nonnegative number");
};
export const positive: Validator = (v, p) => {
	quantity(v, p);
	if (!(Number(v) > 0)) invalid(p, "expected positive ceiling");
};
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
export const destination: Validator = (v, p) => {
	fields(v, p, { repository: string, ref: string, commit });
};
export const validateReference: Validator = (v, p) => {
	fields(v, p, { attempt: attemptId, id: identifier, digest });
};
export const budget: Validator = (v, p) => {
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

const hash = (v: unknown): string => createHash("sha256").update(canonicalJson(v), "utf8").digest("hex");
const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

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

export function decisionDigest(d: Decision): string {
	return hash(d);
}

export function decisionFamily(d: Decision): string {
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
