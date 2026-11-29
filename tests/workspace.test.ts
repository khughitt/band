import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureArtifact } from "../src/adapters/tasks/change.ts";
import {
	createWorkspace,
	defaultBranch,
	resolveAttemptBases,
	setupAndBaseline,
} from "../src/adapters/tasks/workspace.ts";
import { createAttempt } from "../src/attempts.ts";
import { runChecks } from "../src/checks.ts";
import { workEnv, writeTasksShim } from "../src/environment.ts";
import { reviewPrompt } from "../src/review.ts";
import { type Spawner, plainSpawner } from "../src/scopes.ts";
import { type Run, runCommand } from "../src/tasks-cli.ts";
import { NEXT_ATTEMPT, decisionFixture, subjectFixture } from "./helpers/resolution.ts";
import { TASKS_BIN, type TestProject, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("workspace", () => {
	it("branches from a given base instead of the default branch's tip", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		const old = (await run("git", ["-C", p.root, "rev-parse", "main~1"], p.root)).out.trim();
		const r = await createFreshWorkspace(p.root, "tst-base", "01J0000000000000000000BASE", run, old);
		if (!r.ok) throw new Error(r.detail);
		expect(r.ws.branchPoint).toBe(old);
		expect(r.ws.reviewBase).toBe(old);
		expect((await run("git", ["-C", r.ws.path, "rev-parse", "HEAD"], r.ws.path)).out.trim()).toBe(old);
	});

	it("adds a locked worktree on a band branch from the default branch", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		expect(await defaultBranch(p.root, run)).toBe("main");
		const r = await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null);
		if (!r.ok) throw new Error(r.detail);
		expect(r.ws).toMatchObject({
			name: "band-stvwxyz0",
			branch: "band/tst-abc-stvwxyz0",
			defaultBranch: "main",
		});
		expect(existsSync(join(p.root, ".worktrees", "band-stvwxyz0"))).toBe(true);
		const list = await run("git", ["-C", p.root, "worktree", "list", "--porcelain"], p.root);
		expect(list.out).toContain(`locked on WORK_ROOT storage (host: ${hostname()})`);
	});
	it("refuses a worktree or branch that already exists, overwriting nothing (Review Focus 4)", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null);
		const again = await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null);
		expect(again).toMatchObject({ ok: false, step: "worktree" });
		expect(!again.ok && again.detail).toMatch(/already exists/);
	});
	it("runs setup when defined, then the baseline gate, each in its own scope", async () => {
		const p = await makeProject({
			justfile: "setup:\n\techo set\ngate:\n\techo gate\n",
		});
		const run = runCommand(p.env);
		const r = await createFreshWorkspace(p.root, "tst-a", "01J0000000000000000000000S", run, null);
		if (!r.ok) throw new Error(r.detail);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		expect(await setupAndBaseline(a, r.ws, plainSpawner, env, 30_000, runCommand(env))).toEqual({ ok: true });
		expect(
			a.log
				.read()
				.events.filter((e) => e.type === "scope")
				.map((e) => e.role),
		).toEqual(["setup", "baseline"]);
		a.lock.release();
	});
	it.each([
		{ timedOut: true },
		{ leftover: "scope still active" },
		{ stopped: true },
		{ stopError: "stop refused" },
		{ error: "spawn failed" },
	])("fails a zero-code step with adverse completion flags: %j", async (extra) => {
		const p = await makeProject();
		const ws = await workspace(p);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		const stub: Spawner = (spec) => ({
			unit: spec.unit,
			child: {} as never,
			done: Promise.resolve({ code: 0, signal: null, timedOut: false, stopped: false, ...extra }),
			stop: async () => {},
		});
		try {
			expect(await setupAndBaseline(a, ws, stub, env, 30_000, runCommand(env))).toMatchObject({
				ok: false,
				step: "baseline",
			});
		} finally {
			a.lock.release();
		}
	});
	it("reports a failing baseline with its log", async () => {
		const p = await makeProject({ justfile: "gate:\n\techo broken; exit 1\n" });
		const run = runCommand(p.env);
		const r = await createFreshWorkspace(p.root, "tst-b", "01J0000000000000000000000B", run, null);
		if (!r.ok) throw new Error(r.detail);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		const res = await setupAndBaseline(a, r.ws, plainSpawner, env, 30_000, runCommand(env));
		expect(res).toMatchObject({ ok: false, step: "baseline" });
		a.lock.release();
	});
});

afterEach(() => vi.unstubAllEnvs());

function work(p: TestProject): Record<string, string> {
	const shimDir = tmpDir();
	writeTasksShim(shimDir, TASKS_BIN);
	return workEnv({ base: p.env, shimDir, ghConfigDir: tmpDir(), passthrough: {} });
}

async function git(run: Run, root: string, ...args: string[]) {
	const result = await run("git", ["-C", root, ...args], root);
	if (result.code !== 0) throw new Error(result.err);
	return result.out.trim();
}

async function workspace(p: TestProject) {
	const result = await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", runCommand(p.env), null);
	if (!result.ok) throw new Error(result.detail);
	return result.ws;
}

describe("workspace boundaries", () => {
	it("uses established main while the main checkout is on a feature branch", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		const point = await git(run, p.root, "rev-parse", "main");
		await git(run, p.root, "switch", "-c", "feature");
		await git(run, p.root, "commit", "--allow-empty", "-m", "feat: different tip");
		const ws = await workspace(p);
		expect(ws.defaultBranch).toBe("main");
		expect(ws.branchPoint).toBe(point);
		expect(await git(run, p.root, "rev-parse", `${ws.branch}^{commit}`)).toBe(point);
	});
	it("uses origin HEAD to choose a custom local default even when main and master exist", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		await git(run, p.root, "branch", "master");
		await git(run, p.root, "branch", "trunk");
		await git(run, p.root, "update-ref", "refs/remotes/origin/trunk", "HEAD");
		await git(run, p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
		expect(await defaultBranch(p.root, run)).toBe("trunk");
		expect((await workspace(p)).defaultBranch).toBe("trunk");
	});
	it("uses sole established master", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		await git(run, p.root, "branch", "-m", "master");
		expect(await defaultBranch(p.root, run)).toBe("master");
	});
	it.each(["ambiguous", "unknown", "detached", "missing-local"])(
		"refuses %s default branch without adding a worktree",
		async (scenario) => {
			const p = await makeProject();
			const run = runCommand(p.env);
			if (scenario === "ambiguous") await git(run, p.root, "branch", "master");
			if (scenario === "unknown") await git(run, p.root, "branch", "-m", "feature");
			if (scenario === "detached") await git(run, p.root, "checkout", "--detach");
			if (scenario === "missing-local") {
				await git(run, p.root, "update-ref", "refs/remotes/origin/trunk", "HEAD");
				await git(run, p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
			}
			await expect(defaultBranch(p.root, run)).rejects.toThrow(/default|detached|main|master/i);
			const result = await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null);
			expect(result).toMatchObject({ ok: false, step: "worktree" });
			expect(existsSync(join(p.root, ".worktrees", "band-stvwxyz0"))).toBe(false);
		},
	);
	it.each(["existing-branch", "origin-head", "branch-point"])("refuses failed %s Git probes", async (probe) => {
		const p = await makeProject();
		const real = runCommand(p.env);
		const run: Run = (cmd, args, cwd) => {
			const matches =
				probe === "existing-branch"
					? args.includes("refs/heads/band/tst-abc-stvwxyz0")
					: probe === "origin-head"
						? args.includes("refs/remotes/origin/HEAD")
						: args.includes("rev-parse");
			return matches ? Promise.resolve({ code: 128, out: "", err: "probe failed" }) : real(cmd, args, cwd);
		};
		expect(await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null)).toMatchObject({
			ok: false,
			step: "worktree",
			detail: expect.stringContaining("probe failed"),
		});
		expect(existsSync(join(p.root, ".worktrees", "band-stvwxyz0"))).toBe(false);
	});
	it("keeps the recorded branch point when main advances before worktree add", async () => {
		const p = await makeProject();
		const real = runCommand(p.env);
		const point = await git(real, p.root, "rev-parse", "main");
		const run: Run = async (cmd, args, cwd) => {
			if (args.includes("worktree") && args.includes("add"))
				await git(real, p.root, "commit", "--allow-empty", "-m", "feat: advance");
			return real(cmd, args, cwd);
		};
		const result = await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null);
		if (!result.ok) throw new Error(result.detail);
		expect(result.ws.branchPoint).toBe(point);
		expect(await git(real, p.root, "rev-parse", result.ws.branch)).toBe(point);
	});
	it("refuses a pre-existing branch without adding or overwriting it", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		await git(run, p.root, "branch", "band/tst-abc-stvwxyz0");
		const point = await git(run, p.root, "rev-parse", "band/tst-abc-stvwxyz0");
		expect(await createFreshWorkspace(p.root, "tst-abc", "01JABCDEFGHJKMNPQRSTVWXYZ0", run, null)).toMatchObject({
			ok: false,
			detail: expect.stringContaining("already exists"),
			submitted: false,
		});
		expect(await git(run, p.root, "rev-parse", "band/tst-abc-stvwxyz0")).toBe(point);
		expect(existsSync(join(p.root, ".worktrees", "band-stvwxyz0"))).toBe(false);
	});
	it("allows absent work-link but refuses errors from an installed executable", async () => {
		const absent = await makeProject();
		const p = await makeProject();
		vi.stubEnv("PATH", "");
		expect((await workspace(absent)).name).toBe("band-stvwxyz0");
		const bin = tmpDir();
		writeFileSync(join(bin, "work-link"), "#!/bin/sh\necho unavailable-storage >&2\nexit 17\n", { mode: 0o755 });
		vi.stubEnv("PATH", bin);
		const result = await createFreshWorkspace(
			p.root,
			"tst-abc",
			"01JABCDEFGHJKMNPQRSTVWXYZ0",
			runCommand({ ...p.env, PATH: `${bin}:${p.env.PATH}` }),
			null,
		);
		expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("unavailable-storage") });
		expect(existsSync(join(p.root, ".worktrees", "band-stvwxyz0"))).toBe(false);
	});
	it("rejects failed recipe discovery before any scope starts", async () => {
		const p = await makeProject({ justfile: "not valid justfile!\n" });
		const ws = await workspace(p);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		try {
			await expect(setupAndBaseline(a, ws, plainSpawner, env, 30_000, runCommand(env))).rejects.toThrow(
				/just --summary/,
			);
			expect(a.log.read().events.filter((e) => e.type === "scope")).toEqual([]);
		} finally {
			a.lock.release();
		}
	});
	it("propagates scope completion errors and does not proceed to baseline", async () => {
		const p = await makeProject({ justfile: "setup:\n\techo setup\ngate:\n\techo gate\n" });
		const ws = await workspace(p);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		const stub: Spawner = (spec) => ({
			unit: spec.unit,
			child: {} as never,
			done: Promise.reject(new Error("cleanup log failed")),
			stop: async () => {},
		});
		try {
			await expect(setupAndBaseline(a, ws, stub, env, 30_000, runCommand(env))).rejects.toThrow("cleanup log failed");
			expect(
				a.log
					.read()
					.events.filter((e) => e.type === "scope")
					.map((e) => e.role),
			).toEqual(["setup"]);
		} finally {
			a.lock.release();
		}
	});
	it("stops and reaps an actual cancelled setup before returning, without baseline", async () => {
		const p = await makeProject({ justfile: "setup:\n\tsleep 30\ngate:\n\techo gate\n" });
		const ws = await workspace(p);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		const controller = new AbortController();
		let child: ReturnType<Spawner>["child"] | undefined;
		const spawn: Spawner = (spec) => {
			const running = plainSpawner(spec);
			child = running.child;
			running.child.once("spawn", () => controller.abort());
			return running;
		};
		try {
			expect(await setupAndBaseline(a, ws, spawn, env, 30_000, runCommand(env), controller.signal)).toMatchObject({
				ok: false,
				step: "setup",
				exit: { stopped: true },
			});
			if (!child) throw new Error("setup did not start");
			expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
			expect(
				a.log
					.read()
					.events.filter((e) => e.type === "scope")
					.map((e) => e.role),
			).toEqual(["setup"]);
		} finally {
			a.lock.release();
		}
	});
	it("reports a setup failure and preserves its log, without baseline", async () => {
		const p = await makeProject({ justfile: "setup:\n\techo setup-failed; exit 1\ngate:\n\techo gate\n" });
		const ws = await workspace(p);
		const a = createAttempt(tmpDir(), {});
		const env = work(p);
		try {
			const result = await setupAndBaseline(a, ws, plainSpawner, env, 30_000, runCommand(env));
			expect(result).toMatchObject({ ok: false, step: "setup" });
			if (result.ok) throw new Error("expected setup failure");
			expect(readFileSync(result.logPath, "utf8")).toContain("setup-failed");
			expect(
				a.log
					.read()
					.events.filter((e) => e.type === "scope")
					.map((e) => e.role),
			).toEqual(["setup"]);
		} finally {
			a.lock.release();
		}
	});
});

it("does not launch a scope when cancelled during recipe discovery", async () => {
	const p = await makeProject();
	const ws = await workspace(p);
	const a = createAttempt(tmpDir(), {});
	const env = work(p);
	const controller = new AbortController();
	const actual = runCommand(env);
	const run: Run = async (cmd, args, cwd) => {
		const result = await actual(cmd, args, cwd);
		controller.abort();
		return result;
	};
	try {
		expect(await setupAndBaseline(a, ws, plainSpawner, env, 30_000, run, controller.signal)).toMatchObject({
			ok: false,
			step: "baseline",
			exit: { stopped: true },
		});
		expect(a.log.read().events.filter((e) => e.type === "scope")).toEqual([]);
	} finally {
		a.lock.release();
	}
});

it("does not advance to baseline after a zero-code setup is cancelled at completion", async () => {
	const p = await makeProject({ justfile: "setup:\n\techo setup\ngate:\n\techo gate\n" });
	const ws = await workspace(p);
	const a = createAttempt(tmpDir(), {});
	const env = work(p);
	const controller = new AbortController();
	const spawn: Spawner = (spec) => {
		const running = plainSpawner(spec);
		running.done = running.done.then((exit) => {
			controller.abort();
			return exit;
		});
		return running;
	};
	try {
		expect(await setupAndBaseline(a, ws, spawn, env, 30_000, runCommand(env), controller.signal)).toMatchObject({
			ok: false,
			step: "setup",
			exit: { code: 0 },
		});
		expect(
			a.log
				.read()
				.events.filter((e) => e.type === "scope")
				.map((e) => e.role),
		).toEqual(["setup"]);
	} finally {
		a.lock.release();
	}
});

it("creates a fix from its predecessor while retaining the original review base", async () => {
	const p = await makeProject();
	const run = runCommand(p.env);
	const reviewBase = await git(run, p.root, "rev-parse", "main");
	await git(run, p.root, "switch", "-c", "predecessor");
	writeFileSync(join(p.root, "inherited.txt"), "defect\n");
	await git(run, p.root, "add", "inherited.txt");
	await git(run, p.root, "commit", "-m", "feat: predecessor");
	const startCommit = await git(run, p.root, "rev-parse", "HEAD");
	const before = await git(run, p.root, "status", "--porcelain", "--untracked-files=no");
	const result = await createWorkspace(p.root, "tst-fix", "01J0000000000000000000FIX0", run, {
		startCommit,
		reviewBase,
	});
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.detail);
	expect(result.ws).toMatchObject({ branchPoint: startCommit, reviewBase });
	expect(await git(run, result.ws.path, "rev-parse", "HEAD")).toBe(startCommit);
	expect(readFileSync(join(result.ws.path, "inherited.txt"), "utf8")).toBe("defect\n");
	expect(await git(run, p.root, "rev-parse", "HEAD")).toBe(startCommit);
	expect(await git(run, p.root, "status", "--porcelain", "--untracked-files=no")).toBe(before);
});

async function fixFixture() {
	const p = await makeProject({ justfile: "gate:\n\tcat inherited.txt\n" });
	const run = runCommand(p.env);
	const reviewBase = await git(run, p.root, "rev-parse", "HEAD");
	await git(run, p.root, "switch", "-c", "predecessor");
	writeFileSync(join(p.root, "inherited.txt"), "inherited defect\n");
	await git(run, p.root, "add", "inherited.txt");
	await git(run, p.root, "commit", "-m", "feat: predecessor");
	const head = await git(run, p.root, "rev-parse", "HEAD");
	const tree = await git(run, p.root, "rev-parse", "HEAD^{tree}");
	const subject = subjectFixture({ head, tree, reviewBase, startCommit: reviewBase });
	const d = {
		...decisionFixture("authorize-retry"),
		subject,
		mode: "fix" as const,
		startCommit: head,
		reviewBase,
		fix: {
			predecessor: subject,
			fixer: { kind: "human" as const, name: "operator" },
			findingIds: ["finding-original"],
			unverifiedIds: ["unverified-original"],
			instructions: "Repair",
			cost: null,
		},
	};
	return { p, run, d };
}

describe("explicit attempt bases", () => {
	it("resolves fresh default and explicit ancestor to equal immutable bases", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		const tip = await git(run, p.root, "rev-parse", "main");
		const old = await git(run, p.root, "rev-parse", "main~1");
		expect(await resolveAttemptBases(p.root, null, null, run)).toEqual({
			ok: true,
			value: { startCommit: tip, reviewBase: tip },
		});
		expect(await resolveAttemptBases(p.root, null, "main~1", run)).toEqual({
			ok: true,
			value: { startCommit: old, reviewBase: old },
		});
		expect((await resolveAttemptBases(p.root, null, "--help", run)).ok).toBe(false);
	});
	it("inherits the original review base through two off-default fixes, reading without mutation", async () => {
		const { p, run, d } = await fixFixture();
		const commands: string[][] = [];
		const read: Run = (cmd, args, cwd) => {
			commands.push(args);
			return run(cmd, args, cwd);
		};
		expect(await resolveAttemptBases(p.root, d, null, read)).toEqual({
			ok: true,
			value: { startCommit: d.startCommit, reviewBase: d.reviewBase },
		});
		const first = await createWorkspace(p.root, "tst-fix", "01J0000000000000000000FIX1", run, {
			startCommit: d.startCommit,
			reviewBase: d.reviewBase,
		});
		if (!first.ok) throw new Error(first.detail);
		writeFileSync(join(first.ws.path, "repair.txt"), "repair\n");
		await git(run, first.ws.path, "add", "repair.txt");
		await git(run, first.ws.path, "commit", "-m", "fix: repair");
		const head = await git(run, first.ws.path, "rev-parse", "HEAD");
		const tree = await git(run, first.ws.path, "rev-parse", "HEAD^{tree}");
		const predecessor = subjectFixture({
			attempt: NEXT_ATTEMPT,
			startCommit: d.startCommit,
			reviewBase: d.reviewBase,
			head,
			tree,
		});
		const next = { ...d, subject: predecessor, startCommit: head, fix: { ...d.fix, predecessor } };
		expect(await resolveAttemptBases(p.root, next, null, read)).toEqual({
			ok: true,
			value: { startCommit: head, reviewBase: d.reviewBase },
		});
		expect((await resolveAttemptBases(p.root, null, d.startCommit, read)).ok).toBe(false);
		expect(
			commands.every(
				(args) =>
					!args.some((v) =>
						["commit", "cherry-pick", "rebase", "merge", "update-ref", "checkout", "switch"].includes(v),
					),
			),
		).toBe(true);
		expect(await git(run, p.root, "rev-parse", "HEAD")).toBe(d.startCommit);
	});
	it.each([
		"dirty",
		"different-head",
		"tree",
		"review-base",
		"metadata",
		"requested-base",
		"mutable-base",
		"mode",
		"action",
	])("refuses %s predecessor/base facts", async (scenario) => {
		const { p, run, d } = await fixFixture();
		if (scenario === "dirty") d.subject = { ...d.subject, dirtyDigest: "a".repeat(64) } as typeof d.subject;
		if (scenario === "different-head") {
			await git(run, p.root, "commit", "--allow-empty", "-m", "chore: same tree");
			d.startCommit = await git(run, p.root, "rev-parse", "HEAD");
		}
		if (scenario === "tree")
			d.subject = {
				...d.subject,
				tree: await git(run, p.root, "rev-parse", `${d.reviewBase}^{tree}`),
			} as typeof d.subject;
		if (scenario === "review-base") d.reviewBase = d.startCommit;
		if (scenario === "metadata") d.fix = { ...d.fix, predecessor: subjectFixture() };
		if (scenario === "mutable-base") d.startCommit = "predecessor";
		if (scenario === "mode") d.mode = "other" as "fix";
		if (scenario !== "metadata") d.fix = { ...d.fix, predecessor: d.subject };
		const candidate = scenario === "action" ? decisionFixture("accept") : d;
		expect(
			(await resolveAttemptBases(p.root, candidate, scenario === "requested-base" ? d.reviewBase : null, run)).ok,
		).toBe(false);
	});
});

async function createFreshWorkspace(root: string, task: string, attempt: string, run: Run, base: string | null) {
	const r = await resolveAttemptBases(root, null, base, run);
	if (!r.ok) return { ok: false as const, step: "worktree" as const, detail: r.issues.map((i) => i.detail).join("; ") };
	return createWorkspace(root, task, attempt, run, r.value);
}

it("reports partial creation as unknown ownership and inventories the branch after a failed add", async () => {
	const p = await makeProject();
	const real = runCommand(p.env);
	const bases = await resolveAttemptBases(p.root, null, null, real);
	if (!bases.ok) throw new Error("missing bases");
	const run: Run = async (cmd, args, cwd) => {
		const result = await real(cmd, args, cwd);
		return args.includes("worktree") && args.includes("add")
			? { ...result, code: 1, err: "interrupted after creation" }
			: result;
	};
	const result = await createWorkspace(p.root, "tst-partial", "01J000000000000000PARTIAL", run, bases.value);
	expect(result).toMatchObject({
		ok: false,
		inventory: { pathExists: true, branchExists: true, created: null, locked: false },
	});
	expect(await git(real, p.root, "rev-parse", "band/tst-partial-0partial")).toBe(bases.value.startCommit);
});

it("reports its successful add when locking fails, without adopting pre-existing resources", async () => {
	const p = await makeProject();
	const real = runCommand(p.env);
	const bases = await resolveAttemptBases(p.root, null, null, real);
	if (!bases.ok) throw new Error("missing bases");
	const run: Run = (cmd, args, cwd) =>
		args.includes("worktree") && args.includes("lock")
			? Promise.resolve({ code: 1, out: "", err: "lock failed" })
			: real(cmd, args, cwd);
	expect(await createWorkspace(p.root, "tst-lock", "01J000000000000000000LOCK", run, bases.value)).toMatchObject({
		ok: false,
		inventory: { pathExists: true, branchExists: true, created: true, locked: null },
	});
});

it("baselines the predecessor then checks and reviews the whole resulting fix tree", async () => {
	const { p, run, d } = await fixFixture();
	const result = await createWorkspace(p.root, "tst-baseline", "01J0000000000000000BASEFIX", run, {
		startCommit: d.startCommit,
		reviewBase: d.reviewBase,
	});
	if (!result.ok) throw new Error(result.detail);
	const ws = result.ws;
	const a = createAttempt(tmpDir(), {});
	const env = work(p);
	try {
		expect(await setupAndBaseline(a, ws, plainSpawner, env, 30_000, runCommand(env))).toEqual({ ok: true });
		expect(readFileSync(join(a.dir, "logs", "baseline.log"), "utf8")).toContain("inherited defect");
		writeFileSync(join(ws.path, "repair.txt"), "repair effort\n");
		await git(run, ws.path, "add", "repair.txt");
		await git(run, ws.path, "commit", "-m", "fix: repair");
		const checks = await runChecks(a, plainSpawner, ws.path, env, 30_000);
		expect(checks.exit.code).toBe(0);
		expect(readFileSync(checks.logPath, "utf8")).toContain("inherited defect");
		const packet = await captureArtifact({
			a,
			ws,
			source: { kind: "tasks", project: "tst", ref: "tst-baseline" },
			startCommit: ws.branchPoint,
			reviewBase: ws.reviewBase,
			run,
		});
		if (!packet.ok) throw new Error(packet.issues.map((i) => i.detail).join("; "));
		expect(packet.value.change.paths).toEqual(["inherited.txt", "repair.txt"]);
		const prompt = reviewPrompt({
			subject: packet.value.subject,
			agentsMd: null,
			goal: "fix",
			acceptance: [],
			diff: packet.value.change.diff,
			diffShape: packet.value.change.diffShape,
			checkLog: readFileSync(checks.logPath, "utf8"),
			rubric: "R",
			status: { worker: "settled", checks: "exit 0", uncommitted: false },
		});
		expect(prompt).toContain("+inherited defect");
		expect(prompt).toContain("+repair effort");
		expect(await git(run, p.root, "rev-parse", "HEAD")).toBe(d.startCommit);
	} finally {
		a.lock.release();
	}
});

it("uses a fresh retry's exact authorized default-branch commit and refuses conflicting bases", async () => {
	const p = await makeProject();
	const run = runCommand(p.env);
	const point = await git(run, p.root, "rev-parse", "main~1");
	const d = { ...decisionFixture("authorize-retry"), startCommit: point, reviewBase: point };
	expect(await resolveAttemptBases(p.root, d, null, run)).toEqual({
		ok: true,
		value: { startCommit: point, reviewBase: point },
	});
	expect(
		(await resolveAttemptBases(p.root, { ...d, reviewBase: await git(run, p.root, "rev-parse", "main") }, null, run))
			.ok,
	).toBe(false);
	expect(
		(await resolveAttemptBases(p.root, { ...d, startCommit: "f".repeat(40), reviewBase: "f".repeat(40) }, null, run))
			.ok,
	).toBe(false);
});
