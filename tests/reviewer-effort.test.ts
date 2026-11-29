import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { claimTask } from "../src/adapters/tasks/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { recoverAll } from "../src/recovery.ts";
import { traceWithNativeWriter } from "./helpers/resolution-run.ts";
import { events, clean, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

function installedHelper(): string | null {
	const path = join(homedir(), ".agents", "bin", "review-effort");
	try {
		lstatSync(path);
		return path;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function fixture(flags?: string[], p?: Awaited<ReturnType<typeof makeProject>>, attemptsRoot = tmpDir()) {
	const project = p ?? (await makeProject());
	const taskId = await addTask(project, "review", flags);
	const a = createAttempt(attemptsRoot, {});
	const env = {
		...project.env,
		TASKS_SESSION: `band:${a.id}`,
		TASKS_SESSION_PID: String(process.pid),
		TASKS_OWNER: "band",
	};
	try {
		expect(await claimTask(a, project.tasks.withEnv(env), taskId)).toMatchObject({ ok: true });
	} finally {
		a.lock.release();
	}
	const helper = join(a.dir, "fixture-helper");
	const lookup = async (
		overrides: { helper?: string; tasksBin?: string; signal?: AbortSignal; timeoutMs?: number } = {},
	) => {
		const { lookupReviewerEffort } = await import("../src/reviewer-effort/index.ts");
		return lookupReviewerEffort({
			a,
			taskId,
			helper,
			tasksBin: TASKS_BIN,
			model: "openrouter/fake-reviewer",
			root: project.root,
			worktree: project.root,
			env,
			...overrides,
		});
	};
	return { project, a, taskId, helper, lookup, env };
}

function executable(path: string, source: string) {
	writeFileSync(path, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
}

it.each([
	["assigned", "medium", true, null],
	["assigned", "high", true, null],
	["inactive", null, false, "policy inactive"],
	["excluded", null, true, "pre-activation review note"],
	["unsupported", null, false, "unsupported harness/model"],
] as const)("reads a valid %s response (arm %s, recorded %s)", async (status, arm, recorded, reason) => {
	const f = await fixture();
	const seen = join(f.a.dir, "argv");
	executable(
		f.helper,
		`require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
		console.log(${JSON.stringify(JSON.stringify({ status, assigned: arm, recorded, reason, policy: "trial-1", unit: "old-123abc" }))});`,
	);
	expect(await f.lookup()).toEqual({ ok: true, effortLookup: arm ? { status, arm } : { status } });
	expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual([
		f.taskId,
		"--harness",
		"pi",
		"--model",
		"openrouter/fake-reviewer",
	]);
});

it.each([
	["invalid JSON", "no JSON"],
	["missing fields", JSON.stringify({ status: "assigned", assigned: "medium" })],
	[
		"wrong arm",
		JSON.stringify({
			status: "assigned",
			assigned: "low",
			recorded: true,
			reason: null,
			policy: "trial-1",
			unit: "tst-123abc",
		}),
	],
	[
		"unrecorded",
		JSON.stringify({
			status: "assigned",
			assigned: "high",
			recorded: false,
			reason: null,
			policy: "trial-1",
			unit: "tst-123abc",
		}),
	],
	[
		"invalid unit",
		JSON.stringify({
			status: "assigned",
			assigned: "high",
			recorded: true,
			reason: null,
			policy: "trial-1",
			unit: "tst",
		}),
	],
	[
		"invalid policy",
		JSON.stringify({
			status: "assigned",
			assigned: "high",
			recorded: true,
			reason: null,
			policy: null,
			unit: "tst-123abc",
		}),
	],
	[
		"mixed outcomes",
		JSON.stringify({
			status: "unsupported",
			assigned: "medium",
			recorded: false,
			reason: "unsupported",
			policy: "trial-1",
			unit: "tst-123abc",
		}),
	],
])("refuses %s instead of guessing an arm", async (_label, output) => {
	const f = await fixture();
	executable(f.helper, `console.log(${JSON.stringify(output)});`);
	expect(await f.lookup()).toMatchObject({ ok: false, effortLookup: { status: "lookup-failed" } });
});

it("reports an unavailable helper and generic nonzero exit without a source-write failure", async () => {
	const f = await fixture();
	expect(await f.lookup()).toMatchObject({
		ok: false,
		effortLookup: { status: "lookup-failed" },
		reason: expect.stringContaining("ENOENT"),
	});
	const other = await fixture();
	executable(
		other.helper,
		"console.error('review-effort: tasks command failed; inspect tasks directly'); process.exit(2);",
	);
	expect(await other.lookup()).toMatchObject({
		ok: false,
		effortLookup: { status: "lookup-failed" },
		reason: expect.stringContaining("tasks command failed"),
	});
	expect(other.a.log.read().events.some((e) => e.type === "write-failed")).toBe(false);
});

it.each(["lost", "unreadable", "malformed", "ambiguous"] as const)(
	"does not retry a helper whose adapter encountered %s state",
	async (failure) => {
		const f = await fixture();
		const stable = await f.project.tasks.withEnv(f.env).showNoFetch(f.taskId);
		const calls = join(f.a.dir, "calls");
		const trusted = join(f.a.dir, "trusted");
		const shape = failure === "lost" ? { ...stable, claim: null } : stable;
		executable(
			trusted,
			String.raw`
const { appendFileSync } = require("node:fs");
const op = process.argv[2];
appendFileSync(${JSON.stringify(calls)}, op + "\n");
if (op === "show") {
	switch (${JSON.stringify(failure)}) {
		case "unreadable": console.error("read refused"); process.exit(1);
		case "malformed": console.log("{oops"); process.exit(0);
		default: console.log(${JSON.stringify(JSON.stringify(shape))}); process.exit(0);
	}
}
if (op === "note") {
	const r = require("node:child_process").spawnSync(${JSON.stringify(TASKS_BIN)}, process.argv.slice(2),
		{ env: ${JSON.stringify(f.env)}, stdio: "inherit" });
	if (r.status !== 0) process.exit(9);
	console.error("transport lost note reply");
	process.exit(1);
}
process.exit(9);
`,
		);
		executable(
			f.helper,
			`
const config = ${JSON.stringify(f.env)};
const env = { ...config, PATH: process.env.PATH };
require("node:child_process").spawnSync("tasks", ["note", process.argv[2],
	"effort: trial-1 — unit " + process.argv[2] + " — assigned medium", "--json"], { env, encoding: "utf8" });
console.error("review-effort: tasks command failed; inspect tasks directly");
process.exit(2);
`,
		);
		expect(await f.lookup({ tasksBin: trusted })).toMatchObject({
			ok: false,
			effortLookup: { status: "lookup-failed" },
			reason: expect.stringContaining("tasks command failed"),
		});
		const outcomes = f.a.log.read().events.filter((e) => e.type === "write-failed");
		if (failure === "ambiguous") {
			expect(readFileSync(calls, "utf8")).toBe("show\nnote\n");
			expect(
				(await f.project.tasks.showNoFetch(f.taskId)).task.notes.filter((n) => n.text.startsWith("effort:")),
			).toHaveLength(1);
			expect(outcomes).toEqual([]);
		} else {
			expect(readFileSync(calls, "utf8")).toBe("show\n");
			expect(outcomes).toEqual([
				expect.objectContaining({
					write: "note",
					ref: f.taskId,
					error: expect.stringMatching(/claim/),
				}),
			]);
			expect(outcomes[0].cause).toBe(failure === "lost" ? "claim-lost" : undefined);
		}
	},
);

it.each(["timeout", "cancelled"] as const)("reaps the blocked adapter and child on %s", async (why) => {
	const f = await fixture();
	const childPid = join(f.a.dir, "child-pid");
	const trusted = join(f.a.dir, "block-tasks");
	executable(
		trusted,
		`require("node:fs").writeFileSync(${JSON.stringify(childPid)}, String(process.pid)); setInterval(() => {}, 1000);`,
	);
	executable(
		f.helper,
		`require("node:child_process").spawnSync("tasks", ["show", process.argv[2], "--json"],
		{ env: { ...${JSON.stringify(f.env)}, PATH: process.env.PATH }, stdio: "inherit" });`,
	);
	const controller = new AbortController();
	let watcher: ReturnType<typeof setInterval> | undefined;
	if (why === "cancelled")
		watcher = setInterval(() => {
			if (existsSync(childPid)) controller.abort();
		}, 10);
	try {
		const r = await f.lookup({
			tasksBin: trusted,
			timeoutMs: why === "timeout" ? 1_000 : 4_000,
			signal: controller.signal,
		});
		expect(r).toMatchObject({
			ok: false,
			effortLookup: { status: "lookup-failed" },
			reason: expect.stringContaining(why === "timeout" ? "timed out" : why),
		});
		const pid = Number(readFileSync(childPid, "utf8"));
		await expect
			.poll(() => {
				try {
					return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.[0] === "Z";
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
					throw error;
				}
			})
			.toBe(true);
	} finally {
		clearInterval(watcher);
	}
});

const installed = installedHelper();
it.skipIf(installed === null)(
	"runs the installed helper on an ineligible synthetic route without fetching documents",
	async () => {
		const p = await makeProject();
		const { flags, sentinel } = externalPlan(p);
		const f = await fixture(flags, p);
		execFileSync(TASKS_BIN, ["show", f.taskId, "--json"], { env: p.env, cwd: p.root });
		resetProvider(sentinel);
		const result = await f.lookup({ helper: installed as string });
		expect(result).toMatchObject({
			ok: true,
			effortLookup: { status: expect.stringMatching(/^(inactive|unsupported)$/) },
		});
		expect(existsSync(sentinel)).toBe(false);
		expect((await p.tasks.showNoFetch(f.taskId)).task.notes.some((n) => n.text.startsWith("effort:"))).toBe(false);
	},
);

it.each([
	["medium", {}, "medium", true],
	["high", {}, "high", true],
	["medium", { omitThinking: true }, null, true],
	["medium", { reportThinking: null }, null, true],
	["medium", { reportThinking: "high" }, "high", false],
] as const)(
	"delivers assigned %s before first prompt with state override %j",
	async (arm, override, reported, prompted) => {
		const p = await makeProject();
		const id = await addTask(p, "code change");
		const promptMarker = join(p.env.HOME, "reviewed");
		const launched = join(p.env.HOME, "review-argv");
		const consulted = join(p.env.HOME, "consulted");
		const { deps, dir, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0.01 }],
			finalText: clean,
			promptMarker,
			...override,
		});
		const helper = join(dir, "effort");
		Object.assign(deps, { reviewEffort: helper });
		deps.env.FAKE_PI_RECORD = JSON.stringify({ "openrouter/fake-reviewer": launched });
		writeFileSync(policyPath, `${readFileSync(policyPath, "utf8")}FAKE_PI_RECORD = true\n`);
		executable(
			helper,
			`
const fs = require("node:fs");
if (fs.existsSync(${JSON.stringify(launched)}) || fs.existsSync(${JSON.stringify(promptMarker)})) process.exit(8);
fs.writeFileSync(${JSON.stringify(consulted)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ status: "assigned", assigned: ${JSON.stringify(arm)}, recorded: true,
	policy: "trial-1", unit: ${JSON.stringify(id)}, reason: null }));
`,
		);
		const result = await run(id, policyPath, deps);
		expect(result.ended).toBe("completed");
		expect(existsSync(consulted)).toBe(true);
		expect(JSON.parse(readFileSync(consulted, "utf8"))).toEqual([
			id,
			"--harness",
			"pi",
			"--model",
			"openrouter/fake-reviewer",
		]);
		const argv = JSON.parse(readFileSync(launched, "utf8")).argv as string[];
		expect(argv[argv.indexOf("--thinking") + 1]).toBe(arm);
		expect(existsSync(promptMarker)).toBe(prompted);
		const log = events(deps, result.attemptId);
		const review = log.find((e) => e.type === "review");
		expect(review).toMatchObject({ ok: prompted, effortLookup: { status: "assigned", arm } });
		const started = log.find((e) => e.type === "review-started");
		if (prompted) {
			expect(started).toMatchObject({ thinkingLevel: reported, sessionId: "fake-session" });
			expect(result.verdict?.outcome).toBe("passed");
		} else {
			expect(started).toBeUndefined();
			expect(review).toMatchObject({ reason: expect.stringMatching(/thinking.*high.*medium/) });
			expect(log.some((e) => e.type === "scope-ended" && String(e.unit).includes("-review-"))).toBe(true);
		}
	},
);

it.each(["inactive", "excluded", "unsupported", "failed", "skipped", "preparation"] as const)(
	"records the %s path through the normal controller",
	async (status) => {
		const p = await makeProject();
		const taskId = await addTask(p, "code change");
		const { deps, dir, policyPath } = setup(p, status === "skipped" ? { turns: [], finalText: "no edits" } : hello);
		const helper = join(dir, "effort");
		const marker = join(dir, "helper-ran");
		Object.assign(deps, { reviewEffort: helper });
		executable(
			helper,
			`
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");
${
	status === "failed"
		? 'console.error("review-effort: tasks command failed; inspect tasks directly"); process.exit(2);'
		: `console.log(JSON.stringify({status: ${JSON.stringify(status)}, assigned: null, unit: ${JSON.stringify(taskId)},
		recorded: false, policy: "trial-1", reason: "fixture"}));`
}
`,
		);
		if (status === "preparation") {
			// Admission loads the kind; the rubric file is opened only to prepare the review packet.
			const root = join(dir, "band");
			const { mkdirSync, copyFileSync } = await import("node:fs");
			mkdirSync(join(root, "kinds"), { recursive: true });
			copyFileSync(join(deps.bandRoot, "kinds/code-xs.toml"), join(root, "kinds/code-xs.toml"));
			deps.bandRoot = root;
		}
		const result = await run(taskId, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0 });
		const log = events(deps, result.attemptId);
		const review = log.find((e) => e.type === "review");
		const scope = log.find((e) => e.type === "scope" && e.role === "review");
		expect(existsSync(marker)).toBe(status !== "skipped" && status !== "preparation");
		if (status === "skipped") expect(review).toBeUndefined();
		else if (status === "failed" || status === "preparation") {
			expect(review).toMatchObject({
				ok: false,
				effortLookup: { status: status === "failed" ? "lookup-failed" : "not-attempted" },
			});
			expect(scope).toBeUndefined();
			expect(log.filter((e) => e.type === "reported").map((e) => e.write)).toEqual(["note", "note", "park"]);
		} else {
			expect(review).toMatchObject({ ok: true, effortLookup: { status } });
			expect(scope?.argv).toEqual(expect.arrayContaining(["--thinking", "high"]));
		}
	},
);

it.each(["pre-note", "after-note", "unreadable", "blocked"] as const)(
	"honors a %s claim refusal through reporting and recovery",
	async (boundary) => {
		const p = await makeProject();
		const taskId = await addTask(p, "code change");
		const { deps, dir, policyPath } = setup(p, hello);
		const helper = join(dir, "effort");
		const tasks = join(dir, "trusted-tasks");
		const landed = join(dir, "effort-landed");
		const effort = `effort: trial-1 — unit ${taskId} — assigned medium`;
		const stopUnits = vi.fn(async () => []);
		traceWithNativeWriter(tasks);
		Object.assign(deps, { reviewEffort: helper, tasksBin: tasks, stopUnits });
		executable(
			helper,
			`
const env = ${JSON.stringify(p.env)};
env.PATH = process.env.PATH;
env.TASKS_SESSION = process.env.TASKS_SESSION;
env.TASKS_SESSION_PID = process.env.TASKS_SESSION_PID;
env.TASKS_OWNER = process.env.TASKS_OWNER;
const r = require("node:child_process").spawnSync("tasks", ["note", process.argv[2], ${JSON.stringify(effort)}, "--json"],
	{ env, encoding: "utf8", timeout: ${boundary === "blocked" ? 800 : "undefined"}, killSignal: "SIGKILL" });
if (r.status !== 0) {
	console.error("review-effort: tasks command failed; inspect tasks directly");
	process.exit(2);
}
console.log(JSON.stringify({ status: "assigned", assigned: "medium", recorded: true, policy: "trial-1", unit: process.argv[2], reason: null }));
`,
		);
		executable(
			tasks,
			`
const fs = require("node:fs");
const args = process.argv.slice(2);
const [command, target, text] = args;
const env = ${JSON.stringify(p.env)};
for (const key of ["TASKS_FORMAT", "TASKS_SESSION", "TASKS_SESSION_PID", "TASKS_OWNER"])
	if (process.env[key] !== undefined) env[key] = process.env[key];
const boundary = ${JSON.stringify(boundary)};
if (command === "show" && args.includes("--json") && boundary === "blocked") {
	setInterval(() => {}, 1000);
	return;
}
if (command === "show" && args.includes("--json") && boundary === "unreadable") {
	console.error("claim store unreadable");
	process.exit(1);
}
const r = require("node:child_process").spawnSync(${JSON.stringify(TASKS_BIN)}, args, {env, encoding: "utf8"});
process.stderr.write(r.stderr);
if (command === "note" && text === ${JSON.stringify(effort)} && r.status === 0) fs.writeFileSync(${JSON.stringify(landed)}, "landed");
if (r.status === 0 && command === "show" && ((args.includes("--json") && boundary === "pre-note") || fs.existsSync(${JSON.stringify(landed)}))) {
	const result = JSON.parse(r.stdout);
	result.claim = { session: "person:foreign", live: true, owner: "person" };
	console.log(JSON.stringify(result));
} else process.stdout.write(r.stdout);
process.exitCode = r.status ?? 1;
`,
		);
		const result = await run(taskId, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "unfinished", exitCode: 4 });
		expect(stopUnits).toHaveBeenCalledTimes(1);
		const log = events(deps, result.attemptId);
		expect(log.find((e) => e.type === "review")).toMatchObject({
			ok: false,
			effortLookup: boundary === "after-note" ? { status: "assigned", arm: "medium" } : { status: "lookup-failed" },
		});
		expect(log.some((e) => e.type === "ended" || (e.type === "scope" && e.role === "review"))).toBe(false);
		expect(log.filter((e) => e.type === "reported").map((e) => e.write)).toEqual(
			boundary === "after-note" ? ["note", "note"] : ["note"],
		);
		const failures = log.filter((e) => e.type === "write-failed");
		expect(failures).toEqual([
			expect.objectContaining({ ref: taskId, write: "note", error: expect.stringContaining("claim") }),
		]);
		expect(failures[0].cause).toBe(boundary === "unreadable" || boundary === "blocked" ? undefined : "claim-lost");
		const state = await p.tasks.showNoFetch(taskId);
		expect(state.task.notes.filter((n) => n.text.startsWith("effort:"))).toHaveLength(
			boundary === "after-note" ? 1 : 0,
		);
		expect(state.park).toBeNull();
		expect((await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits }))[0]).toMatchObject({
			case: boundary === "unreadable" || boundary === "blocked" ? 2 : 4,
			ended: "report-failed",
		});
		if (boundary === "pre-note" || boundary === "after-note") expect(await p.tasks.showNoFetch(taskId)).toEqual(state);
	},
);

it("preserves a pre-existing linked adapter target", async () => {
	const f = await fixture();
	const outside = join(f.project.root, "outside");
	mkdirSync(outside);
	const target = join(outside, "tasks");
	writeFileSync(target, "keep these bytes");
	symlinkSync(outside, join(f.a.dir, "effort-bin"));
	executable(
		f.helper,
		`console.log(JSON.stringify({status:"inactive",policy:"trial-1",unit:process.argv[2],recorded:false,assigned:null,reason:"inactive"}));`,
	);
	expect(await f.lookup()).toMatchObject({ ok: false, effortLookup: { status: "not-attempted" } });
	expect(readFileSync(target, "utf8")).toBe("keep these bytes");
});

it.each(["helper", "tasks executable"] as const)("refuses a %s resolving inside the worker tree", async (which) => {
	const f = await fixture();
	const target = join(f.project.root, "mutable-tool");
	const link = join(f.a.dir, "tool-link");
	executable(
		target,
		`console.log(JSON.stringify({status:"inactive",policy:"trial-1",unit:process.argv[2],recorded:false,assigned:null,reason:"inactive"}));`,
	);
	symlinkSync(target, link);
	executable(
		f.helper,
		`console.log(JSON.stringify({status:"inactive",policy:"trial-1",unit:process.argv[2],recorded:false,assigned:null,reason:"inactive"}));`,
	);
	const overrides = which === "helper" ? { helper: link } : { tasksBin: link };
	expect(await f.lookup(overrides)).toMatchObject({ ok: false, effortLookup: { status: "not-attempted" } });
});

it("records an unresolved pre-note claim read if the controller deadline wins", async () => {
	const f = await fixture();
	const bin = join(f.a.dir, "held-tasks");
	const marker = join(f.a.dir, "pre-note-read-entered");
	executable(
		bin,
		`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "entered"); setInterval(() => {}, 1000);`,
	);
	executable(
		f.helper,
		`
const env = ${JSON.stringify(f.env)};
env.PATH = process.env.PATH;
require("node:child_process").spawnSync("tasks", ["note", process.argv[2],
	"effort: trial-1 — unit " + process.argv[2] + " — assigned medium", "--json"], { env, stdio: "inherit" });
`,
	);
	expect(await f.lookup({ tasksBin: bin, timeoutMs: 1_200 })).toMatchObject({
		ok: false,
		effortLookup: { status: "lookup-failed" },
	});
	expect(existsSync(marker)).toBe(true);
	const failure = f.a.log.read().events.filter((e) => e.type === "write-failed");
	expect(failure).toEqual([
		expect.objectContaining({ write: "note", ref: f.taskId, error: expect.stringContaining("claim") }),
	]);
	expect(failure[0]).not.toHaveProperty("cause");
});

it("refuses a private PATH entry containing a path separator before any helper call", async () => {
	const p = await makeProject();
	const { flags, sentinel } = externalPlan(p);
	const f = await fixture(flags, p, join(tmpDir(), "state:split"));
	execFileSync(TASKS_BIN, ["show", f.taskId, "--json"], { env: p.env, cwd: p.root });
	resetProvider(sentinel);
	const invoked = join(f.a.dir, "invoked");
	executable(
		f.helper,
		`
require("node:fs").writeFileSync(${JSON.stringify(invoked)}, "ran");
const env = ${JSON.stringify(f.env)};
env.PATH = process.env.PATH;
const r = require("node:child_process").spawnSync("tasks", ["show", process.argv[2], "--json"], { env });
if (r.status !== 0) process.exit(2);
console.log(JSON.stringify({status:"inactive",policy:"trial-1",unit:process.argv[2],recorded:false,assigned:null,reason:"inactive"}));
`,
	);
	const result = await f.lookup();
	expect(result).toMatchObject({
		ok: false,
		effortLookup: { status: "not-attempted" },
		reason: expect.stringContaining("PATH"),
	});
	expect(existsSync(invoked)).toBe(false);
	expect(existsSync(sentinel)).toBe(false);
});
