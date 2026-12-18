import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readRequest } from "../../src/adapters/tasks/request.ts";
import { publishSourceDecision, readSourceDecisions } from "../../src/adapters/tasks/resolution.ts";
import { initAdmission } from "../../src/admission/index.ts";
import { openLocked } from "../../src/attempts.ts";
import { loadKind, loadPolicy } from "../../src/config.ts";
import type { Decision, RetryConstraints } from "../../src/decision.ts";
import { EventLog } from "../../src/events.ts";
import type { FactEntry } from "../../src/facts.ts";
import type { CodeSubject } from "../../src/frozen-subject.ts";
import { type Overrides, kindDigest } from "../../src/grant.ts";
import { recordRetryDecision, tryItemLock } from "../../src/resolution-store.ts";
import { activeDecisions } from "../../src/resolution.ts";
import { type RunDeps, bandRun } from "../../src/run.ts";
import { plainSpawner } from "../../src/scopes.ts";
import { FAKE_PI } from "./fake-pi.ts";
import { recordingLauncher } from "./launch.ts";
import { fixtureLore } from "./lore.ts";
import { decisionFixture } from "./resolution.ts";
import { TASKS_BIN, type TestProject } from "./tasks-project.ts";
import { tmpDir } from "./tmp.ts";

export const facts = async (fact: string): Promise<FactEntry | null> =>
	({
		"headless-controls": {
			fact,
			harness: "pi",
			type: "set",
			status: "probed",
			value: ["prompt", "abort"],
			version: "1.1.0",
		},
		"usage-reported": {
			fact,
			harness: "pi",
			type: "set",
			status: "probed",
			value: ["tokens", "cost"],
			version: "1.1.0",
		},
	})[fact] ?? null;

export const clean = '```band-review\n{"findings":[],"unverified":[],"verdict":"fine"}\n```';

export const hello = {
	turns: [{ tokens: 10, cost: 0.01 }],
	edits: [{ path: "hello.txt", content: "hi\n" }],
	commit: "feat: add hello",
	finalText: "added hello.txt",
};

export function neutralReviewEffort(path: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		`#!${process.execPath}
console.log(JSON.stringify({ status: "inactive", assigned: null, recorded: false,
	policy: "fixture-1", unit: process.argv[2], reason: "policy inactive" }));
`,
		{ mode: 0o700 },
	);
	return path;
}

export function setReviewCap(policy: string, cap: number) {
	writeFileSync(policy, readFileSync(policy, "utf8").replace(/review_cap = \d+/, `review_cap = ${cap}`));
}

export function pinFixtureAdmission(policyPath: string, attempts: string) {
	const configDraft = loadPolicy(policyPath, { bootstrap: true }).tasks.admission;
	if (!configDraft) throw Error("missing fixture admission configuration");
	const initialized = initAdmission(configDraft, policyPath, attempts, {
		attempts: [],
		history: { record: "empty fixture", digest: "0".repeat(64) },
		reviewIds: [],
	});
	if (!initialized.ok) throw Error(initialized.detail);
	writeFileSync(
		policyPath,
		readFileSync(policyPath, "utf8").replace(
			"[sources.tasks.dispatch.admission]",
			`[sources.tasks.dispatch.admission]\nnamespace = "${initialized.value}"`,
		),
	);
}

export function setup(
	p: TestProject,
	worker: object,
	reviewer: object = { turns: [{ tokens: 5, cost: 0.01 }], finalText: clean },
) {
	const config = join(p.records, "tasks", ".config.toml");
	const configText = readFileSync(config, "utf8");
	if (!configText.includes("commit = true")) {
		writeFileSync(
			config,
			configText.includes("[git]")
				? configText.replace(/commit = false/, "commit = true")
				: `${configText}\n[git]\ncommit = true\n`,
		);

		execFileSync("git", ["add", "--", "tasks"], { cwd: p.records, env: p.env });
		execFileSync("git", ["commit", "--only", "-qm", "fixture: enable Tasks publication", "--", "tasks"], {
			cwd: p.records,
			env: p.env,
		});
	}
	appendFileSync(join(p.root, ".git", "info", "exclude"), "\n/.worktrees/\n");
	const dir = tmpDir();
	const w = join(dir, "worker.json");
	const r = join(dir, "reviewer.json");
	writeFileSync(w, JSON.stringify(worker));
	writeFileSync(r, JSON.stringify(reviewer));
	const key = join(dir, "key");
	writeFileSync(key, "k\n");
	const policyPath = join(p.env.XDG_CONFIG_HOME, "band", "policy.toml");
	mkdirSync(dirname(policyPath), { recursive: true });
	writeFileSync(
		policyPath,
		`[sources.tasks]
projects = ["${p.prefix}"]
tools = ["read", "bash", "edit", "write", "grep", "find", "ls"]
unattended = false
[sources.tasks.ceilings]
usd = 5.0
tokens = 1000000
wall_seconds = 60
[sources.tasks.review_ceilings]
usd = 5.0
tokens = 500000
wall_seconds = 60
[sources.tasks.checks]
wall_seconds = 60
[[sources.tasks.workers]]
id = "openrouter/fake-worker"
family = "fake/a"
credential = { env = "FAKE_KEY", file = "${key}" }
[[sources.tasks.reviewers]]
id = "openrouter/fake-reviewer"
family = "fake/b"
credential = { env = "FAKE_KEY", file = "${key}" }
[sources.tasks.dispatch]
review_cap = 10
[sources.tasks.dispatch.admission]
state_root = "${dir}"
execution_cap = 10
interactive_reserve = 0
[sources.tasks.project_env.${p.prefix}]
FAKE_PI_SCRIPTS = true
`,
	);
	const attempts = join(dir, "attempts");
	mkdirSync(attempts);
	pinFixtureAdmission(policyPath, attempts);
	const globalInstructions = join(dir, "AGENTS.md");
	writeFileSync(globalInstructions, "# global\n");
	const deps: RunDeps = {
		env: {
			...p.env,
			XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
			DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
			FAKE_PI_SCRIPTS: JSON.stringify({ "openrouter/fake-worker": w, "openrouter/fake-reviewer": r }),
		},
		spawner: plainSpawner,
		pi: FAKE_PI,
		tasksBin: TASKS_BIN,
		reviewEffort: neutralReviewEffort(join(dir, "review-effort")),
		readFact: facts,
		attemptsRoot: join(dir, "attempts"),
		// Production's grace: a cold fake pi on a loaded host can take over 500 ms to answer its state.
		graceMs: 10_000,
		profile: async () => "profile: test",
		globalInstructions,
		loreSource: fixtureLore(p.env, globalInstructions),
		trialsDir: null,
		launch: recordingLauncher(),
		bandRoot: resolve("."),
		stopUnits: async () => [],
	};
	return { deps, policyPath, dir };
}

export const run = (
	taskId: string,
	policyPath: string,
	deps: RunDeps,
	signal = new AbortController().signal,
	overrides: Overrides = {},
) =>
	bandRun(
		{
			taskId,
			kind: "code-xs",
			policyPath,
			overrides: { model: "openrouter/fake-worker", ...overrides },
			signal,
		},
		deps,
	);

export const events = (deps: RunDeps, id: string | null) =>
	new EventLog(join(deps.attemptsRoot, id as string, "events.jsonl")).read().events;

export const whenExists = async (path: string, timeoutMs = 20_000) => {
	const until = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (Date.now() > until) throw new Error(`${path} never appeared`);
		await new Promise((r) => setTimeout(r, 50));
	}
};

export function handback(p: TestProject, id: string) {
	const env = {
		...p.env,
		TASKS_SESSION: "person:retry",
		TASKS_SESSION_PID: String(process.pid),
		TASKS_OWNER: "operator",
	};
	for (const args of [
		["start", id],
		["edit", id, "--status", "todo"],
	])
		execFileSync(TASKS_BIN, args, { cwd: p.root, env });
}

export async function authorize(
	p: TestProject,
	id: string,
	deps: RunDeps,
	attemptId: string,
	options: {
		mode?: "fresh" | "fix";
		kind?: string;
		comparison?: boolean;
		grantId?: string;
		reviewMode?: "passing" | "any-change";
		route?: Pick<RetryConstraints, "reviewRoute" | "reviewerModel" | "reviewBudget">;
	} = {},
) {
	const source = { kind: "tasks", project: p.prefix, ref: id };
	const item = tryItemLock(deps.attemptsRoot, source);
	if (!item) throw new Error("fixture item locked");
	const old = openLocked(deps.attemptsRoot, attemptId);
	if (!old) throw new Error("fixture predecessor locked");
	try {
		const subject = old.log.read().events.findLast((e) => e.type === "artifact")?.subject as CodeSubject;
		if (!subject) throw new Error("fixture needs captured artifact");
		const kind = loadKind(join(deps.bandRoot, "kinds", `${options.kind ?? "code-xs"}.toml`));
		const request = await readRequest(p.tasks, await p.tasks.showNoFetch(id), kind.name);
		if (!request.ok) throw new Error("fixture request unbound");
		const common = { source, subject, request: { id: request.id, reason: null } };
		const expected = async () =>
			activeDecisions((await readSourceDecisions(p.tasks, source)).decisions)
				.active.map((d) => d.id)
				.sort();
		const publish = async (d: Decision) => {
			if ((await readSourceDecisions(p.tasks, source)).decisions.some((old) => old.id === d.id)) return;
			d.expectedDecisionIds = await expected();
			const result = await publishSourceDecision(p.tasks, d, async () => ({ ok: true, value: null }));
			if (!result.ok) throw new Error(JSON.stringify(result.issues));
		};
		if (!options.comparison)
			await publish({ ...decisionFixture("request-changes"), ...common, id: `reject-${attemptId}` });
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", p.root, ...args], { env: p.env, encoding: "utf8", stdio: "pipe" }).trim();
		git("-C", p.records, "add", "tasks");
		git("-C", p.records, "commit", "-qm", "test: source handback", "--allow-empty");
		const base = git("rev-parse", "refs/heads/main");
		await publish({
			...decisionFixture("not-integrated"),
			...common,
			id: `negative-${attemptId}`,
			destination: { repository: p.prefix, ref: "refs/heads/main", commit: base },
		});
		const grant: Extract<Decision, { action: "authorize-retry" }> = {
			...decisionFixture("authorize-retry"),
			...common,
			id: options.grantId ?? `retry-${attemptId}`,
			expectedDecisionIds: await expected(),
			mode: options.mode ?? "fresh",
			startCommit: options.mode === "fix" ? subject.head : base,
			reviewBase: options.mode === "fix" ? subject.reviewBase : base,
			constraints: {
				kind: kind.name,
				kindDigest: kindDigest(kind),
				workerModel: "openrouter/fake-worker",
				reviewerModel: "openrouter/fake-reviewer",
				tools: ["read", "bash"],
				budget: { usd: 1, tokens: 1234, wallSeconds: 40 },
				reviewBudget: { usd: 1, tokens: 567, wallSeconds: 30 },
				checksWallSeconds: 20,
				reviewMode: options.reviewMode ?? "any-change",
				...options.route,
			},
			comparisonSubjects: options.comparison ? [subject] : [],
			fix:
				options.mode === "fix"
					? {
							predecessor: subject,
							fixer: { kind: "human", name: "operator" },
							findingIds: [],
							unverifiedIds: [],
							instructions: "Repair the complete output",
							cost: null,
						}
					: null,
		};
		const result = await recordRetryDecision(old, p.tasks, grant, async () => ({ ok: true, value: null }));
		if (!result.ok) throw new Error(JSON.stringify(result.issues));
		git("-C", p.records, "add", "tasks");
		git("-C", p.records, "commit", "-qm", "test: retry authority", "--allow-empty");
		return grant;
	} finally {
		old.lock.release();
		item.release();
	}
}
