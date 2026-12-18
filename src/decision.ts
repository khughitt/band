/** The decision record's contract: the source, request, actor, retry and observation types that readers, writers and lower layers share. */
import type { Budget, RouteBinding } from "./config.ts";
import type { CodeSubject, Issue, Subject, UnknownSubject } from "./frozen-subject.ts";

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
