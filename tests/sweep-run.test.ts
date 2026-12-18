import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { shQuote, which } from "../src/environment.ts";
import { EventLog } from "../src/events.ts";
import { readResolutions } from "../src/resolution/index.ts";
import { SweepUsageError, runSweep } from "../src/sweep-run.ts";
import { reviewCapacity } from "../src/sweep.ts";
import { NoFetchUnsupported, runCommand } from "../src/tasks-cli.ts";
import { inputFixture } from "./helpers/resolution.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const OPT = ["--process", "direct", "--size", "xs", "--complexity", "low", "--tag", "band-code-xs"];

function policyFile(prefixes: string[]): string {
	const path = join(tmpDir(), "policy.toml");
	writeFileSync(
		path,
		readFileSync("policy.example.toml", "utf8").replace(
			'projects = ["mind6"]',
			`projects = ${JSON.stringify(prefixes)}`,
		),
	);
	return path;
}
const deps = (p: TestProject, over: Partial<Parameters<typeof runSweep>[1]> = {}) => ({
	env: p.env,
	tasksBin: TASKS_BIN,
	bandRoot: resolve("."),
	attemptsRoot: join(tmpDir(), "attempts"),
	trialsDir: null,
	now: () => new Date("2026-10-15T12:00:00Z"),
	...over,
});
function digestTree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
		}
	};
	if (existsSync(root)) walk(root);
	return out;
}
/** A `tasks` wrapper that logs each argv, and `just`/`pi` stand-ins that leave a sentinel. */
function tracedBins(): { bin: string; log: string; sentinel: string; path: string } {
	const dir = tmpDir();
	const log = join(dir, "tasks.log");
	const sentinel = join(dir, "ran");
	const bin = join(dir, "tasks");
	writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${TASKS_BIN}' "$@"\n`);
	for (const tool of ["just", "pi"]) writeFileSync(join(dir, tool), `#!/bin/sh\ntouch '${sentinel}'\nexit 1\n`);
	for (const name of ["tasks", "just", "pi"]) chmodSync(join(dir, name), 0o755);
	return { bin, log, sentinel, path: dir };
}

describe("runSweep", () => {
	it("scans a repeated project only once", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", [...OPT, "--tag", "band-curation-proposal"]);
		await addTask(p, "other");
		const { report } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [p.prefix, p.prefix] }, deps(p));
		expect(report.snapshot.projects).toEqual([p.prefix]);
		expect(report.projects).toMatchObject([{ prefix: p.prefix, not_opted_in: 1 }]);
		expect(report.decisions.map((d) => [d.ref, d.action])).toEqual([
			[id, "code-xs"],
			[id, "curation-proposal"],
		]);
	});
	it("discovers task kinds by their declared source", async () => {
		const p = await makeProject();
		const dir = join(p.root, "kinds");
		mkdirSync(dir);
		writeFileSync(join(dir, "other.toml"), readFileSync("kinds/artifact-review.toml"));
		writeFileSync(join(dir, "renamed.toml"), readFileSync("kinds/code-xs.toml"));
		const { report, exitCode } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			deps(p, { bandRoot: p.root }),
		);
		expect(exitCode).toBe(0);
		expect(report.snapshot.kinds).toEqual(["code-xs"]);
	});
	it("reports an unknown count when a tag list fails and keeps other kinds' decisions", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", OPT);
		const bin = join(p.env.HOME, "tasks");
		writeFileSync(
			bin,
			`#!/bin/sh\ncase "$*" in "list --project tst --tag band-curation-proposal") echo 'tag list failed' >&2; exit 1;; esac\nexec '${TASKS_BIN}' "$@"\n`,
			{ mode: 0o755 },
		);
		const { report, exitCode } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			deps(p, { tasksBin: bin }),
		);
		expect(exitCode).toBe(1);
		expect(report.projects[0].errors.join(" ")).toContain("tag list failed");
		expect(report.projects[0].not_opted_in).toBeNull();
		expect(report.decisions.map((row) => row.ref)).toEqual([id]);
	});
	it("reports a failed open-task list as a project error and still decides tagged tasks", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", OPT);
		const bin = join(p.env.HOME, "tasks");
		writeFileSync(
			bin,
			`#!/bin/sh
case "$*" in "list --project ${p.prefix}") echo 'open list failed' >&2; exit 1;; esac
exec ${shQuote(TASKS_BIN)} "$@"
`,
			{ mode: 0o755 },
		);
		const { report, exitCode } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			deps(p, { tasksBin: bin }),
		);
		expect(exitCode).toBe(1);
		expect(report.projects).toMatchObject([
			{ prefix: p.prefix, not_opted_in: null, errors: [expect.stringMatching(/^tasks list: .*open list failed$/)] },
		]);
		expect(report.decisions).toMatchObject([{ ref: id, decision: "candidate" }]);
	});
	it("refuses a task with a live claim held by another session", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", OPT);
		const owner = p.tasks.withEnv({
			...p.env,
			TASKS_SESSION: "person:sweep-claim",
			TASKS_SESSION_PID: String(process.pid),
			TASKS_OWNER: "other-session",
		});
		await owner.start(id);
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p));
		expect(exitCode).toBe(0);
		expect(report.decisions).toMatchObject([
			{
				ref: id,
				decision: "refused",
				reasons: expect.arrayContaining([
					{ class: "refusal", check: "live-claim", detail: "other-session (person:sweep-claim)" },
				]),
			},
		]);
	});
	it("reports an unreadable task found only in attempt history", async () => {
		const p = await makeProject();
		const id = await addTask(p, "previous attempt");
		const d = deps(p);
		const attemptDir = join(d.attemptsRoot, "01A");
		mkdirSync(attemptDir, { recursive: true });
		const log = new EventLog(join(attemptDir, "events.jsonl"));
		log.append("created", { item: { source: "tasks", ref: id }, project: p.prefix, kind: "code-xs", request: {} });
		const bin = join(p.env.HOME, "tasks");
		writeFileSync(
			bin,
			`#!/bin/sh
case "$*" in "show --no-fetch ${id}") echo 'history task unreadable' >&2; exit 1;; esac
exec ${shQuote(TASKS_BIN)} "$@"
`,
			{ mode: 0o755 },
		);
		const { report, exitCode } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			{ ...d, tasksBin: bin },
		);
		expect(exitCode).toBe(1);
		expect(report.decisions).toEqual([]);
		expect(report.errors).toEqual([{ scope: `task ${id}`, detail: "registered source records could not be read" }]);
	});
	it("reports an unreadable Git destination once across kinds", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", [...OPT, "--tag", "band-curation-proposal"]);
		execFileSync("git", ["branch", "-m", "topic"], { cwd: p.root, env: p.env });
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p));
		expect(report.errors).toEqual([{ scope: `task ${id}`, detail: expect.stringMatching(/Git destination/) }]);
		expect(exitCode).toBe(1);
	});
	it("retains the first kind's Git read error when the next kind succeeds", async () => {
		const p = await makeProject();
		const id = await addTask(p, "opted", [...OPT, "--tag", "band-curation-proposal"]);
		const bin = join(p.env.HOME, "bin");
		mkdirSync(bin);
		const marker = shQuote(join(bin, "failed-once"));
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh
case " $* " in
  *" for-each-ref "*) if [ ! -e ${marker} ]; then touch ${marker}; exit 1; fi ;;
esac
exec ${shQuote(which("git", p.env.PATH))} "$@"
`,
			{ mode: 0o755 },
		);
		const { report, exitCode } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			deps(p, { env: { ...p.env, PATH: `${bin}:${p.env.PATH}` } }),
		);
		const gitIssues = report.decisions.map((d) => d.reasons.some((r) => r.check === "integration-unavailable"));
		expect(gitIssues).toEqual([true, false]);
		expect(report.errors).toEqual([{ scope: `task ${id}`, detail: expect.stringMatching(/Git destination/) }]);
		expect(exitCode).toBe(1);
	});
	it("reports a candidate with its request id and counts the rest", async () => {
		const p = await makeProject();
		const a = await addTask(p, "opted", OPT);
		await addTask(p, "plain");
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p));
		expect(exitCode).toBe(0);
		expect(report.decisions).toMatchObject([
			{ ref: a, decision: "candidate", request_id: expect.stringMatching(/^req-/) },
		]);
		expect(report.projects[0]).toMatchObject({ prefix: p.prefix, not_opted_in: 1 });
		expect(report.review).toMatchObject({ cap: 1, outstanding: 0, headroom: 1 });
	});
	it("refuses a named project outside the policy", async () => {
		const p = await makeProject();
		await expect(runSweep({ policyPath: policyFile([p.prefix]), projects: ["nope"] }, deps(p))).rejects.toBeInstanceOf(
			SweepUsageError,
		);
	});
	it("reports an unregistered policy project and still decides the others (exit 1)", async () => {
		const p = await makeProject();
		await addTask(p, "opted", OPT);
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix, "zzz"]), projects: [] }, deps(p));
		expect(exitCode).toBe(1);
		expect(report.projects.find((x) => x.prefix === "zzz")?.errors[0]).toMatch(/not registered/);
		expect(report.decisions).toHaveLength(1);
	});
	it("writes nothing, takes no lock and runs no just, pi or tasks write", async () => {
		const p = await makeProject();
		const a = await addTask(p, "opted", OPT);
		const attemptsRoot = join(tmpDir(), "attempts");
		mkdirSync(join(attemptsRoot, "01A"), { recursive: true });
		const log = new EventLog(join(attemptsRoot, "01A", "events.jsonl"));
		log.append("created", { item: { source: "tasks", ref: a }, project: p.prefix, kind: "code-xs", request: {} });
		log.append("claiming", { ref: a });
		const t = tracedBins();
		const roots = [p.root, attemptsRoot, p.env.XDG_STATE_HOME as string];
		const before = roots.map(digestTree);
		const { report } = await runSweep(
			{ policyPath: policyFile([p.prefix]), projects: [] },
			deps(p, {
				tasksBin: t.bin,
				attemptsRoot,
				env: { ...p.env, PATH: `${t.path}:${p.env.PATH}` },
			}),
		);
		expect(report.decisions[0]).toMatchObject({ decision: "refused" });
		expect(roots.map(digestTree)).toEqual(before);
		expect(existsSync(join(attemptsRoot, "01A", "lock"))).toBe(false);
		expect(existsSync(t.sentinel)).toBe(false);
		const calls = readFileSync(t.log, "utf8").trim().split("\n");
		for (const call of calls) {
			const sub = call.split(" ")[0];
			expect(["projects", "list", "ready", "show", "doc", "resolve", "--version"]).toContain(sub);
			if (sub === "show" || sub === "doc") expect(call).toContain("--no-fetch");
		}
	});
	it("runs no document provider for external links", async () => {
		const p = await makeProject();
		const dir = tmpDir();
		const calls = join(dir, "calls");
		const provider = join(dir, "provider");
		writeFileSync(
			provider,
			`#!/bin/sh\necho call >> '${calls}'\nprintf '{"id":"%s","body":"# B\\\\n## Task 1: x\\\\n"}' "$1"\n`,
		);
		chmodSync(provider, 0o755);
		mkdirSync(join(p.env.XDG_CONFIG_HOME as string, "tasks"), { recursive: true });
		writeFileSync(join(p.env.XDG_CONFIG_HOME as string, "tasks", "config.toml"), `[docs.schemes]\nx = "${provider}"\n`);
		await addTask(p, "spec", [...OPT, "--spec", "x:s1"]);
		await addTask(p, "stepped", [...OPT, "--plan", "x:p1", "--step", "Task 1: x"]);
		await addTask(p, "plan", [...OPT, "--plan", "x:p2"]);
		const before = readFileSync(calls, "utf8");
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p));
		expect(readFileSync(calls, "utf8")).toBe(before);
		expect(exitCode).toBe(0); // an external link is normal output, not a failed read
		for (const d of report.decisions) {
			expect(d.request_id).toBeNull();
			expect(d.reasons.map((r) => r.check)).toContain("request-input-external");
		}
	});
	it("stops when tasks has no no-fetch read, even with nothing to read", async () => {
		const p = await makeProject();
		const bin = join(tmpDir(), "tasks");
		writeFileSync(
			bin,
			`#!/bin/sh\nfor a; do [ "$a" = --no-fetch ] && { echo "error: unexpected argument '--no-fetch' found" >&2; exit 2; }; done\nexec '${TASKS_BIN}' "$@"\n`,
		);
		chmodSync(bin, 0o755);
		await expect(
			runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p, { tasksBin: bin })),
		).rejects.toBeInstanceOf(NoFetchUnsupported);
	});
	it("exits 1 when a local linked document cannot be read", async () => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs", "specs"), { recursive: true });
		writeFileSync(join(p.root, "docs", "specs", "s.md"), "# S\n");
		await addTask(p, "opted", [...OPT, "--spec", "docs/specs/s.md"]);
		rmSync(join(p.root, "docs", "specs", "s.md"));
		const { report, exitCode } = await runSweep({ policyPath: policyFile([p.prefix]), projects: [] }, deps(p));
		expect(exitCode).toBe(1);
		expect(report.decisions[0]).toMatchObject({ decision: "unknown", request_id: null });
	});
	it("reads review capacity from the registered root, not a stale worktree", async () => {
		const p = await makeProject();
		const a = await addTask(p, "reopened", OPT);
		const t = (...args: string[]) =>
			execFileSync(TASKS_BIN, args, { cwd: p.root, env: { ...p.env, TASKS_SESSION: "sweep-test" }, encoding: "utf8" });
		const git = (...args: string[]) => execFileSync("git", ["-C", p.root, ...args], { env: p.env });
		t("start", a);
		t("done", a, "first pass");
		git("add", "-A");
		git("commit", "-q", "-m", "chore: done");
		const stale = join(tmpDir(), "stale");
		git("worktree", "add", "-q", "--detach", stale);
		t("edit", a, "--status", "todo"); // reopened in the main checkout only
		const summary = {
			id: "01A",
			ref: a,
			project: p.prefix,
			kind: "code-xs",
			requestId: null,
			claiming: true,
			claimed: true,
			claimRefused: false,
			reported: true,
			ended: "completed",
			verdict: "passed" as const,
			branch: null,
			branchPoint: null,
			tornTail: false,
		};
		const resolutions = await readResolutions(
			{ attempts: [{ ok: true, summary, events: [] }], storeError: null },
			{
				tasksBin: TASKS_BIN,
				env: p.env,
				callerCwd: stale,
				attemptsRoot: join(tmpDir(), "attempts"),
				run: runCommand(p.env),
				action: null,
			},
		);
		expect(resolutions[0].source.ref).toBe(a);
		expect(resolutions[0].issues.some((x) => x.check === "source-unavailable")).toBe(false);
	});
});

describe("band sweep CLI", () => {
	it("reads a relative trial policy while keeping the registered project", async () => {
		const p = await makeProject();
		const path = policyFile([p.prefix]);
		const r = spawnSync(resolve("bin/band"), ["sweep", "--policy", "policy.toml"], {
			cwd: dirname(path),
			env: p.env,
			encoding: "utf8",
		});
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(JSON.parse(r.stdout).projects.map((row: { prefix: string }) => row.prefix)).toEqual([p.prefix]);
	});
	it("reports the missing trial policy path", async () => {
		const p = await makeProject();
		const path = join(p.root, "absent.toml");
		const r = spawnSync(resolve("bin/band"), ["sweep", "--policy", path], { env: p.env, encoding: "utf8" });
		expect(r.status).toBe(2);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain(path);
	});
	it("rejects the sweep policy option on run", async () => {
		const p = await makeProject();
		const r = spawnSync(resolve("bin/band"), ["run", "tst-012abc", "--policy", policyFile([p.prefix])], {
			env: p.env,
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/Unknown option '--policy'/);
	});
	it.each([
		["missing tasks executable", null, "tasks is not on PATH"],
		["registry failure", 'echo "registry unavailable" >&2; exit 1', "registry unavailable"],
		[
			"unexpected probe answer",
			'if [ "$1" = projects ]; then echo \'{"projects":[]}\'; else echo "{}"; fi',
			"expected an invalid_id",
		],
		[
			"unsupported flag",
			'if [ "$1" = projects ]; then echo \'{"projects":[]}\'; else echo "unexpected argument --no-fetch" >&2; exit 2; fi',
			"no --no-fetch read",
		],
	])("exits 2 without a report on %s", async (_name, script, message) => {
		const p = await makeProject();
		const binDir = join(p.env.HOME, "bin");
		mkdirSync(binDir);
		if (script) writeFileSync(join(binDir, "tasks"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		const config = join(p.env.XDG_CONFIG_HOME, "band");
		mkdirSync(config);
		writeFileSync(join(config, "policy.toml"), readFileSync(policyFile([p.prefix])));
		const r = spawnSync(process.execPath, [resolve("src/cli.ts"), "sweep"], {
			env: { ...p.env, PATH: binDir },
			encoding: "utf8",
		});
		expect(r.stderr).toContain(message);
		expect(r.stdout).toBe("");
		expect(r.status).toBe(2);
	});
	it("exits 2 without a policy and for a project outside it", async () => {
		const { env } = await makeProject();
		expect(spawnSync(resolve("bin/band"), ["sweep"], { env, encoding: "utf8" }).status).toBe(2);
		mkdirSync(join(env.XDG_CONFIG_HOME, "band"));
		writeFileSync(join(env.XDG_CONFIG_HOME, "band", "policy.toml"), readFileSync(policyFile(["tst"])));
		const r = spawnSync(resolve("bin/band"), ["sweep", "--project", "nope"], { env, encoding: "utf8" });
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/nope/);
	});
	it("prints one JSON report and exits 0 for a readable project", async () => {
		const p = await makeProject();
		await addTask(p, "opted", OPT);
		mkdirSync(join(p.env.XDG_CONFIG_HOME as string, "band"), { recursive: true });
		writeFileSync(join(p.env.XDG_CONFIG_HOME as string, "band", "policy.toml"), readFileSync(policyFile([p.prefix])));
		const r = spawnSync(resolve("bin/band"), ["sweep"], {
			env: p.env,
			encoding: "utf8",
		});
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(JSON.parse(r.stdout).decisions[0].decision).toBe("candidate");
	});
});

it("unsupported source kinds make capacity unknown instead of silently treating them as tasks", async () => {
	const p = await makeProject();
	const input = inputFixture();
	const a = input.store.attempts[0];
	if (!a.ok) throw new Error("fixture log unavailable");
	a.events[0].item = { source: "science", ref: a.summary.ref };
	const r = await readResolutions(input.store, {
		attemptsRoot: join(tmpDir(), "attempts"),
		tasksBin: TASKS_BIN,
		callerCwd: p.root,
		env: p.env,
		run: runCommand(p.env),
		action: null,
	});
	expect(r[0].source.kind).toBe("science");
	expect(reviewCapacity({ resolutions: r, storeIssues: [], cap: 2 })).toMatchObject({
		lower_bound: true,
		headroom: null,
	});
});
