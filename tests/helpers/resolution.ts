import type { Decision, IntegrationObservation } from "../../src/decision.ts";
import type { Subject } from "../../src/frozen-subject.ts";
import type { ResolutionInput } from "../../src/resolution/index.ts";

export const ATTEMPT = "01K0000000000000000000000A";
export const NEXT_ATTEMPT = "01K0000000000000000000000B";
export const HASH = "a".repeat(64);
export const COMMIT = "b".repeat(40);

export function subjectFixture(overrides: Partial<Subject> = {}): Subject {
	return {
		kind: "git",
		attempt: ATTEMPT,
		repository: "repo:fixture",
		startCommit: COMMIT,
		reviewBase: COMMIT,
		head: "c".repeat(40),
		tree: "d".repeat(40),
		patchDigest: HASH,
		dirtyDigest: null,
		manifestDigest: HASH,
		...overrides,
	} as Subject;
}

export function decisionFixture<A extends Decision["action"]>(action: A): Decision & { action: A } {
	const base = {
		schema: 1 as const,
		id: `decision-${action}`,
		at: "2026-10-25T12:00:00Z",
		source: { kind: "tasks", project: "tst", ref: "tst-abcdef" },
		request: { id: `req-${HASH}`, reason: null },
		subject: subjectFixture(),
		actor: { kind: "human" as const, name: "operator" },
		recorder: { kind: "agent" as const, harness: "fixture", model: null, session: null },
		authorityRef: "instruction:fixture",
		reason: "Scoped operator instruction",
		replaces: null,
		expectedDecisionIds: [],
	};
	const destination = { repository: "repo:fixture", ref: "refs/heads/main", commit: COMMIT };
	const constraints = {
		kind: "code-xs",
		kindDigest: HASH,
		workerModel: "fixture/worker",
		reviewerModel: "fixture/reviewer",
		tools: ["read"],
		budget: { tokens: 100 },
		reviewBudget: { tokens: 100 },
		checksWallSeconds: 60,
		reviewMode: "passing",
	};
	const extra: Record<Decision["action"], object> = {
		accept: { dispositions: [] },
		"request-changes": { dispositions: [] },
		defer: {},
		"acknowledge-no-artifact": {
			subject: { kind: "no-artifact", attempt: ATTEMPT, terminalDigest: HASH, reason: "No output captured" },
		},
		supersede: { replacement: subjectFixture({ attempt: NEXT_ATTEMPT }) },
		"not-integrated": { destination, sourceState: "todo", scopeExamined: ["refs/heads/main"] },
		"map-integration": {
			destination,
			landingCommits: [COMMIT],
			before: COMMIT,
			after: COMMIT,
			landingSubject: subjectFixture(),
			landingAcceptanceId: null,
		},
		"continue-after-integration": {
			history: [{ subject: subjectFixture(), observationDigest: HASH }],
			previousRequestId: `req-${"e".repeat(64)}`,
			newRequestId: `req-${HASH}`,
			reopenAuthorityRef: "instruction:reopen",
		},
		"retract-reconciliation": { decisionId: "mapping-A" },
		"evidence-unavailable": {
			missing: ["manifest:missing"],
			recoveryTried: ["Checked retained copies"],
			affectedOperations: ["retry"],
			owner: "operator",
		},
		"authorize-retry": {
			mode: "fresh",
			startCommit: COMMIT,
			reviewBase: COMMIT,
			constraints,
			continuationId: null,
			comparisonSubjects: [],
			fix: null,
		},
		"revoke-retry": { grant: { attempt: ATTEMPT, id: "retry-A", digest: HASH } },
	};
	return { ...base, action, ...extra[action] } as Decision & { action: A };
}

export function inputFixture(): ResolutionInput {
	const subject = subjectFixture();
	return {
		executionPrefixes: [],
		source: { kind: "tasks", project: "tst", ref: "tst-abcdef" },
		request: { id: `req-${HASH}`, reason: null },
		task: {
			task: {
				id: "tst-abcdef",
				title: "Fixture",
				body: "",
				status: "todo",
				updated: "2026-10-25T12:00:00Z",
				notes: [],
			},
			claim: null,
			park: null,
			deferred: null,
			depends_on: [],
			files: [],
		},
		store: {
			storeError: null,
			attempts: [
				{
					ok: true,
					summary: {
						id: ATTEMPT,
						ref: "tst-abcdef",
						project: "tst",
						kind: "code-xs",
						requestId: `req-${HASH}`,
						claiming: true,
						claimed: true,
						claimRefused: false,
						reported: true,
						ended: "completed",
						verdict: "passed",
						branch: "band/fixture",
						branchPoint: COMMIT,
						tornTail: false,
					},
					events: [
						{
							type: "created",
							at: "2026-10-25T12:00:00Z",
							item: { source: "tasks", ref: "tst-abcdef" },
							noteCursor: { count: 0, digest: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" },
						},
						{
							type: "artifact",
							at: "2026-10-25T12:01:00Z",
							subject,
							manifestPath: "/local/manifest.json",
							retainedRefs: [],
						},
						{ type: "verdict", at: "2026-10-25T12:02:00Z", outcome: "passed" },
					],
				},
			],
		},
		decisions: [],
		observations: [],
		noIntegration: [],
		evidence: [],
		noteClasses: [],
		issues: [],
	};
}

/** Uses the existing private registry, allowlisted environment and containment-checked Git repository. */
export async function integrationFixture() {
	const { makeProject } = await import("./tasks-project.ts");
	const { execFileSync } = await import("node:child_process");
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { runCommand } = await import("../../src/tasks-cli.ts");
	const p = await makeProject();
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: p.root, env: p.env, encoding: "utf8", stdio: "pipe" }).trim();
	if (git("rev-parse", "--show-toplevel") !== p.root || git("rev-parse", "--absolute-git-dir") !== join(p.root, ".git"))
		throw new Error("fixture git escaped its project");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(p.root, path)), { recursive: true });
		writeFileSync(join(p.root, path), text);
	};
	const commit = (path: string, text: string) => {
		write(path, text);
		git("add", "-A");
		git("commit", "-qm", "test: change");
		return git("rev-parse", "HEAD");
	};
	const subject = (attempt = ATTEMPT, base = git("rev-parse", "HEAD^")): Extract<Subject, { kind: "git" }> =>
		({
			...subjectFixture(),
			kind: "git",
			attempt,
			repository: "tst",
			startCommit: base,
			reviewBase: base,
			head: git("rev-parse", "HEAD"),
			tree: git("rev-parse", "HEAD^{tree}"),
		}) as Extract<Subject, { kind: "git" }>;
	return { ...p, git, write, commit, subject, run: runCommand(p.env) };
}

export function observationFixture(
	attempt = ATTEMPT,
	state: IntegrationObservation["state"] = "observed-ancestry",
): IntegrationObservation {
	return {
		attempt,
		subject: subjectFixture({ attempt }),
		destination: { repository: "repo:fixture", ref: "refs/heads/main", commit: COMMIT },
		landingCommits: ["c".repeat(40)],
		before: state === "confirmed-mapping" || state === "included-via-fix" ? COMMIT : null,
		after: "c".repeat(40),
		state,
		evidence: [],
		creditedAttempt: state === "included-via-fix" ? NEXT_ATTEMPT : null,
		issues: [],
	};
}

export const retryKind: import("../../src/config.ts").ChangeKind = {
	name: "code-xs",
	source: "tasks",
	deliverable: "change",
	process: "direct",
	size: "xs",
	flow: { procedure: "single-pass/1", producer: "worker" },
	team: {
		worker: {
			model: { provider: "fixture", model: "worker", thinking: "off" },
			budget: { usd: 1, tokens: 100, wallSeconds: 60 },
		},
	},
	context: [],
	tools: ["read"],
	consult: "never",
	review: {
		models: ["fixture/reviewer"],
		budget: { usd: 1, tokens: 100, wallSeconds: 60 },
		rubric: "rubrics/code-review.md",
	},
	checks: { wallSeconds: 60 },
	required: ["budget.tokens", "budget.wallSeconds"],
};
export const retryPolicy: import("../../src/config.ts").SourcePolicy = {
	projects: ["tst"],
	documentKinds: [],
	tools: ["read"],
	unattended: false,
	ceilings: { usd: 1, tokens: 100, wallSeconds: 60 },
	reviewCeilings: { usd: 1, tokens: 100, wallSeconds: 60 },
	admission: null,
	reviewCap: 2,
	checksWallSeconds: 60,
	workers: [
		{
			id: "fixture/worker",
			family: "worker",
			credential: { env: "FAKE", file: "fake" },
			subscription: false,
			provider: null,
			local: null,
		},
		{
			id: "fixture/other",
			family: "worker",
			credential: { env: "FAKE", file: "fake" },
			subscription: false,
			provider: null,
			local: null,
		},
	],
	reviewers: [
		{
			id: "fixture/reviewer",
			family: "reviewer",
			credential: { env: "FAKE", file: "fake" },
			subscription: false,
			provider: null,
			local: null,
		},
	],
	reviewRoutes: new Map(),
	projectEnv: {},
	providers: new Map(),
};
