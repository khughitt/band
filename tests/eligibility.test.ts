import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EligibilityInput, checkEligibility, projectChecks } from "../src/adapters/tasks/eligibility.ts";
import { bandEnv } from "../src/environment.ts";
import { type Run, readyFilter, runCommand } from "../src/tasks-cli.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const scratchDirs = new Set<string>();
afterEach(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
	scratchDirs.clear();
});

function trialDir(): string {
	const dir = tmpDir();
	scratchDirs.add(dir);
	return dir;
}

const policy = {
	projects: ["tst"],
	documentKinds: [],
	tools: [],
	unattended: false as const,
	ceilings: {},
	reviewCeilings: {},
	checksWallSeconds: 1,
	workers: [],
	reviewers: [],
	reviewRoutes: new Map(),
	projectEnv: {},
	providers: new Map(),
	admission: null,
	reviewCap: null,
};
const input = (p: TestProject, taskId: string, over: Partial<EligibilityInput> = {}): EligibilityInput => ({
	taskId,
	project: p.prefix,
	root: p.root,
	policy,
	defaultBranch: "main",
	base: null,
	tasks: p.tasks,
	run: runCommand(p.env),
	trialsDir: null,
	now: new Date("2026-10-14T00:00:00Z"),
	filter: readyFilter({ process: "direct", size: "xs" }),
	...over,
});

describe("checkEligibility", () => {
	const canTestPermissions = typeof process.getuid === "function" && process.getuid() !== 0;
	it.skipIf(!canTestPermissions).each(["guide", "trials"] as const)(
		"propagates an inaccessible ancestor of the %s configuration",
		async (configuration) => {
			const p = await makeProject();
			const parent = trialDir();
			const root = join(parent, "project");
			const trialsDir = join(parent, "trials");
			mkdirSync(root);
			mkdirSync(trialsDir);
			writeFileSync(join(root, "AGENTS.md"), "# Guide\n");
			chmodSync(parent, 0);
			try {
				await expect(
					projectChecks({
						...input(p, "tst-unused"),
						root: configuration === "guide" ? root : p.root,
						trialsDir: configuration === "trials" ? trialsDir : null,
					}),
				).rejects.toMatchObject({ code: "EACCES" });
			} finally {
				chmodSync(parent, 0o700);
			}
		},
	);
	it("allows missing guide and trial configurations", async () => {
		const p = await makeProject();
		rmSync(join(p.root, "AGENTS.md"));
		expect(await projectChecks({ ...input(p, "tst-unused"), trialsDir: join(p.root, "missing-trials") })).toBeNull();
	});
	it("refuses a flows project before evaluating its justfile", async () => {
		const p = await makeProject({ agents: "This project uses the `flow` skill for task work.\n" });
		const id = await addTask(p, "ok");
		const ran: string[] = [];
		const run: Run = async (cmd, args, cwd) => {
			ran.push(cmd);
			return runCommand(p.env)(cmd, args, cwd);
		};
		expect(await checkEligibility(input(p, id, { run }))).toMatchObject({ ok: false, check: "uses-flows" });
		expect(ran).not.toContain("just");
	});

	it("runs projectChecks without any command but tasks resolution", async () => {
		const p = await makeProject();
		expect(
			await projectChecks({
				project: p.prefix,
				root: p.root,
				policy,
				trialsDir: null,
				now: new Date(),
				tasks: p.tasks,
			}),
		).toBeNull();
		expect(
			await projectChecks({
				project: p.prefix,
				root: p.root,
				policy: { ...policy, projects: [] },
				trialsDir: null,
				now: new Date(),
				tasks: p.tasks,
			}),
		).toEqual({ check: "project-not-eligible", detail: p.prefix });
	});
	it("refuses an off-branch base even when a tag has the default branch's name", async () => {
		const p = await makeProject();
		const id = await addTask(p, "based");
		const git = (...a: string[]) => execFileSync("git", ["-C", p.root, ...a], { env: p.env, encoding: "utf8" }).trim();
		git("checkout", "-q", "-b", "side");
		git("commit", "-q", "--allow-empty", "-m", "feat: side");
		const side = git("rev-parse", "HEAD");
		git("checkout", "-q", "main");
		git("tag", "main", side);
		expect(await checkEligibility(input(p, id, { base: side }))).toMatchObject({
			ok: false,
			check: "base-not-on-default-branch",
		});
	});
	it("refuses a failed base ancestry check", async () => {
		const p = await makeProject();
		const id = await addTask(p, "based");
		const real = runCommand(p.env);
		const run: Run = (cmd, args, cwd) =>
			cmd === "git" && args.includes("merge-base")
				? Promise.resolve({ code: 128, out: "", err: "ancestry unavailable" })
				: real(cmd, args, cwd);
		expect(await checkEligibility(input(p, id, { base: "main", run }))).toMatchObject({
			ok: false,
			check: "base-ancestry-failed",
			detail: "git merge-base exited 128: ancestry unavailable",
		});
	});
	it("resolves a base on the default branch and refuses one that is off it, unresolvable, or option-like", async () => {
		const p = await makeProject();
		const id = await addTask(p, "based");
		const git = (...a: string[]) => execFileSync("git", ["-C", p.root, ...a], { env: p.env, encoding: "utf8" }).trim();
		const old = git("rev-parse", "main~1");
		expect(await checkEligibility(input(p, id, { base: "main~1" }))).toMatchObject({ ok: true, base: old });
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: true, base: null });
		git("checkout", "-q", "-b", "side");
		writeFileSync(join(p.root, "side.txt"), "x");
		git("add", "side.txt");
		git("commit", "-q", "-m", "feat: side");
		git("checkout", "-q", "main");
		expect(await checkEligibility(input(p, id, { base: "side" }))).toMatchObject({
			ok: false,
			check: "base-not-on-default-branch",
		});
		expect(await checkEligibility(input(p, id, { base: "no-such-rev" }))).toMatchObject({
			ok: false,
			check: "base-unresolved",
		});
		for (const bad of ["--output=/tmp/x", "-n"])
			expect(await checkEligibility(input(p, id, { base: bad }))).toMatchObject({
				ok: false,
				check: "base-unresolved",
			});
	});

	it("admits a ready xs direct low task", async () => {
		const p = await makeProject();
		const id = await addTask(p, "ok");
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: true, path: "ready" });
	});
	it("refuses a project outside the policy, a missing gate, flows opt-in, and host-budget", async () => {
		const p = await makeProject();
		const id = await addTask(p, "ok");
		expect(await checkEligibility(input(p, id, { policy: { ...policy, projects: [] } }))).toMatchObject({
			ok: false,
			check: "project-not-eligible",
		});
		const noGate = await makeProject({ justfile: "test:\n\techo t\n" });
		expect(await checkEligibility(input(noGate, await addTask(noGate, "x")))).toMatchObject({
			ok: false,
			check: "no-gate-recipe",
		});
		const flows = await makeProject({ agents: "This project uses the `flow` skill for task work.\n" });
		expect(await checkEligibility(input(flows, await addTask(flows, "x")))).toMatchObject({
			ok: false,
			check: "uses-flows",
		});
		const wrapped = await makeProject({ agents: "> This project uses the `flow`\n> skill for task work.\n" });
		expect(await checkEligibility(input(wrapped, await addTask(wrapped, "x")))).toMatchObject({
			ok: false,
			check: "uses-flows",
		});
		const hb = await makeProject({ justfile: "gate: test\ntest:\n\thost-budget run -- echo t\n" });
		expect(await checkEligibility(input(hb, await addTask(hb, "x")))).toMatchObject({
			ok: false,
			check: "gate-starts-own-scope",
		});
	});
	it("refuses a project in an active flows trial", async () => {
		const p = await makeProject();
		const trials = trialDir();
		writeFileSync(join(trials, "t.md"), "---\nid: t\nprojects: [tst, obs]\nenroll: 2026-10-05..2026-11-29\n---\n");
		expect(await checkEligibility(input(p, await addTask(p, "x"), { trialsDir: trials }))).toMatchObject({
			ok: false,
			check: "in-flows-trial",
		});
		expect(
			await checkEligibility(
				input(p, await addTask(p, "y"), { trialsDir: trials, now: new Date("2026-12-01T00:00:00Z") }),
			),
		).toMatchObject({ ok: true });
	});
	it("resolves quoted trial aliases to the current project identity", async () => {
		const p = await makeProject({ prefix: "old" });
		execFileSync(TASKS_BIN, ["rename", "old", "new"], { cwd: p.root, env: p.env });
		p.prefix = "new";
		const id = await addTask(p, "renamed project task");
		const trials = trialDir();
		writeFileSync(join(trials, "t.md"), '---\nid: t\nprojects: ["old"]\nenroll: 2026-10-05..2026-11-29\n---\n');
		expect(
			await checkEligibility(input(p, id, { policy: { ...policy, projects: ["new"] }, trialsDir: trials })),
		).toMatchObject({ ok: false, check: "in-flows-trial" });
	});
	it("refuses an active trial with an unresolved project member", async () => {
		const p = await makeProject();
		const id = await addTask(p, "ok");
		const trials = trialDir();
		writeFileSync(join(trials, "t.md"), "---\nid: t\nprojects: [gone]\nenroll: 2026-10-05..2026-11-29\n---\n");
		expect(await checkEligibility(input(p, id, { trialsDir: trials }))).toMatchObject({
			ok: false,
			check: "in-flows-trial",
		});
	});
	it("refuses a task that is not ready, naming it", async () => {
		const p = await makeProject();
		const id = await addTask(p, "big", ["--process", "direct", "--size", "m", "--complexity", "low"]);
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: false, check: "not-ready" });
	});
	it("requires current source readiness even for band-parked attempts", async () => {
		const p = await makeProject();
		const id = await addTask(p, "again");
		const band = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: "01JPRIOR", runnerPid: process.pid }) });
		await band.start(id);
		await band.park(id, "review", "user", "review");
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: false, check: "not-ready" });
		const other = await addTask(p, "theirs");
		const person = p.tasks.withEnv({
			...p.env,
			TASKS_SESSION: "person:1",
			TASKS_SESSION_PID: String(process.pid),
			TASKS_OWNER: "me",
		});
		await person.start(other);
		await person.park(other, "later", "user", "review");
		expect(await checkEligibility(input(p, other))).toMatchObject({ ok: false, check: "not-ready" });
	});
	it("refuses a re-attempt on a task that declares needs, which only tasks ready evaluates", async () => {
		const p = await makeProject();
		const config = join(p.root, "tasks", ".config.toml");
		writeFileSync(config, `${readFileSync(config, "utf8")}\n[needs.gpu]\nmeaning = "a test resource"\n`);
		const id = await addTask(p, "needs a gpu", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--need",
			"gpu",
		]);
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: true, path: "ready" });
		const band = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: "01JNEEDS", runnerPid: process.pid }) });
		await band.start(id);
		await band.park(id, "review", "user", "review");
		expect(await checkEligibility(input(p, id))).toMatchObject({
			ok: false,
			check: "not-ready",
			detail: `${id} is not currently ready`,
		});
	});
	it("refuses a re-attempt while any open halt task is shelved", async () => {
		const p = await makeProject();
		const id = await addTask(p, "again");
		const band = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: "01JSHELVED", runnerPid: process.pid }) });
		await band.start(id);
		await band.park(id, "review", "user", "review");
		const halt = await addTask(p, "shelved halt", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--tag",
			"halt",
		]);
		execFileSync(TASKS_BIN, ["shelve", halt, "when the active incident closes", "--defer", "30d"], {
			cwd: p.root,
			env: p.env,
		});
		expect(await checkEligibility(input(p, id))).toMatchObject({ ok: false, check: "not-ready" });
	});
	it("refuses a failed gate dry-run", async () => {
		const p = await makeProject();
		const id = await addTask(p, "ok");
		const runTasks = runCommand(p.env);
		const run: Run = (cmd, args, cwd) =>
			cmd === "just" && args[0] === "--dry-run"
				? Promise.resolve({ code: 2, out: "", err: "just: backtick evaluation failed" })
				: runTasks(cmd, args, cwd);
		expect(await checkEligibility(input(p, id, { run }))).toMatchObject({ ok: false, check: "gate-dry-run-failed" });
	});
});
