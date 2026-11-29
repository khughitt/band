import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type BaselineDeps,
	draw,
	exclusion,
	hostPointersInto,
	parsePool,
	rng,
	scratchBaseline,
} from "../scripts/pilot/select.ts";
import { bandEnv } from "../src/environment.ts";
import { type Spawner, plainSpawner } from "../src/scopes.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const row = (id: string, project: string, complexity = "low") => ({
	id,
	title: id,
	complexity,
	project,
	root: `/r/${project}`,
	needs: [],
});

describe("parsePool", () => {
	it("keeps id, title, complexity and needs, and attaches the project root", () => {
		const json = JSON.stringify({
			tasks: [
				{ id: "a-1", title: "T", complexity: "low" },
				{ id: "b-2", title: "U", complexity: "mid", needs: ["quiet"] },
			],
		});
		expect(parsePool(json, { a: "/a", b: "/b" })).toEqual([
			{ id: "a-1", title: "T", complexity: "low", project: "a", root: "/a", needs: [] },
			{ id: "b-2", title: "U", complexity: "mid", project: "b", root: "/b", needs: ["quiet"] },
		]);
	});
	it("refuses a row whose project root is unknown", () => {
		expect(() => parsePool(JSON.stringify({ tasks: [{ id: "z-1", title: "T", complexity: "low" }] }), {})).toThrow(/z/);
	});
});

describe("draw", () => {
	it("is repeatable for a seed, puts mid tasks first, and takes at most two per project", () => {
		const rows = [
			row("a-1", "a"),
			row("a-2", "a"),
			row("a-3", "a"),
			row("b-1", "b"),
			row("c-1", "c", "mid"),
			row("d-1", "d"),
		];
		const one = draw(rows, 7, 5);
		expect(draw(rows, 7, 5)).toEqual(one);
		expect(one[0].id).toBe("c-1");
		expect(one.filter((r) => r.project === "a")).toHaveLength(2);
		expect(one).toHaveLength(5);
		expect(rng(1)()).not.toBe(rng(2)());
	});
});

describe("exclusion", () => {
	it("names needs, band's own tasks (including legacy crew), a non-personal profile, and an unsafe tree", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const d = {
			run: runCommand(p.env),
			tasks: p.tasks,
			trialsDir: null,
			now: new Date(),
			profile: async () => "personal",
		};
		const base = { id, title: "x", complexity: "low", project: p.prefix, root: p.root, needs: [] as string[] };
		expect(await exclusion(base, d)).toBeNull();
		expect(await exclusion({ ...base, needs: ["quiet"] }, d)).toBe("declares needs");
		expect(await exclusion({ ...base, project: "band" }, d)).toBe("band task");
		expect(await exclusion({ ...base, project: "crew" }, d)).toBe("crew task");
		expect(await exclusion(base, { ...d, profile: async () => "work" })).toBe("profile work");
		const hb = await makeProject({ justfile: "gate:\n\thost-budget run -- echo t\n" });
		expect(await exclusion({ ...base, root: hb.root }, d)).toBe("gate-starts-own-scope");
	});
});

describe("scratchBaseline", () => {
	const deps = (p: TestProject, extra: Record<string, string> = {}): BaselineDeps => ({
		run: runCommand({ ...bandEnv(p.env), ...extra }),
		spawner: plainSpawner,
		env: { ...bandEnv(p.env), ...extra },
		wallMs: 60_000,
		// A directory that does not exist yet, as on a fresh installation.
		logDir: join(tmpDir(), "fresh", "baselines"),
		home: tmpDir(),
		harvest: async () => ({ ok: true, detail: "harvested" }),
	});
	const worktrees = (p: TestProject) =>
		execFileSync("git", ["-C", p.root, "worktree", "list", "--porcelain"], { encoding: "utf8" });

	it("runs setup and the gate in the work environment it is given, then removes the clean scratch worktree", async () => {
		const p = await makeProject({ justfile: 'setup:\n\techo set\ngate:\n\ttest "$PILOT_FLAG" = on\n' });
		expect(await scratchBaseline(p.root, "tst-1", deps(p, { PILOT_FLAG: "on" }))).toEqual({
			ok: true,
			detail: "gate passed",
			retained: null,
		});
		expect(worktrees(p)).not.toContain("pilot-baseline");
		expect(await scratchBaseline(p.root, "tst-2", deps(p))).toMatchObject({ ok: false, retained: null });
	});
	it("baselines the default branch when a same-named tag has a different gate", async () => {
		const p = await makeProject({ justfile: "gate:\n\techo tag-gate-passed\n" });
		const git = (...args: string[]) => execFileSync("git", ["-C", p.root, ...args], { env: p.env });
		git("tag", "main");
		writeFileSync(join(p.root, "justfile"), "gate:\n\techo default-branch-gate\n\texit 1\n");
		git("add", "justfile");
		git("commit", "-qm", "test: make default branch gate fail");
		const d = deps(p);
		const result = await scratchBaseline(p.root, "tst-ref", d);
		expect(result).toMatchObject({ ok: false, retained: null });
		const log = readFileSync(join(d.logDir, "tst-ref-gate.log"), "utf8");
		expect(log).toContain("default-branch-gate");
		expect(log).not.toContain("tag-gate-passed");
		expect(worktrees(p)).not.toContain("pilot-baseline");
	});
	it("keeps a scratch worktree the gate left dirty, still locked, and names it", async () => {
		const p = await makeProject({ justfile: "gate:\n\ttouch stray-output.txt\n" });
		const r = await scratchBaseline(p.root, "tst-3", deps(p));
		expect(r.ok).toBe(true);
		expect(r.retained).toBe(join(p.root, ".worktrees", "pilot-baseline-tst-3"));
		expect(r.detail).toMatch(/kept/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-3\n(.*\n)*locked/);
	});
	it("stops before creating anything when work-link fails", async () => {
		const p = await makeProject();
		const bin = tmpDir();
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "work-link"), "#!/bin/sh\necho storage missing >&2\nexit 1\n");
		chmodSync(join(bin, "work-link"), 0o755);
		const r = await scratchBaseline(p.root, "tst-4", deps(p, { PATH: `${bin}:${process.env.PATH}` }));
		expect(r).toMatchObject({ ok: false, retained: null });
		expect(r.detail).toMatch(/work-link.*storage missing/);
		expect(worktrees(p)).not.toContain("pilot-baseline");
	});
	it("keeps the locked worktree and names the unit when a step's processes could not be ended", async () => {
		const p = await makeProject();
		const leaky: Spawner = (spec) => {
			const r = plainSpawner(spec);
			return { ...r, done: r.done.then((e) => ({ ...e, leftover: "pid 4242 survived" })) };
		};
		const r = await scratchBaseline(p.root, "tst-6", { ...deps(p), spawner: leaky });
		expect(r).toMatchObject({ ok: false, retained: join(p.root, ".worktrees", "pilot-baseline-tst-6") });
		expect(r.detail).toMatch(/band-pilot-tst-6-summary-.*pid 4242 survived/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-6\n(.*\n)*locked/);
	});
	it("keeps the tree when timings cannot be harvested, and writes the ignored-file inventory", async () => {
		const p = await makeProject({ justfile: "gate:\n\techo gate\n" });
		const d = { ...deps(p), harvest: async () => ({ ok: false, detail: "tt-report exited 1" }) };
		const r = await scratchBaseline(p.root, "tst-7", d);
		expect(r).toMatchObject({ ok: true, retained: join(p.root, ".worktrees", "pilot-baseline-tst-7") });
		expect(r.detail).toMatch(/tt-report exited 1/);
		expect(existsSync(join(d.logDir, "tst-7-ignored.txt"))).toBe(true);
	});
	it("keeps the tree when a host pointer resolves into it", async () => {
		const home = tmpDir();
		mkdirSync(join(home, ".local", "bin"), { recursive: true });
		const p = await makeProject({ justfile: 'gate:\n\tln -s "$PWD/justfile" "$PILOT_TEST_HOME/.local/bin/pointer"\n' });
		const r = await scratchBaseline(p.root, "tst-8", { ...deps(p, { PILOT_TEST_HOME: home }), home });
		expect(r.retained).toBe(join(p.root, ".worktrees", "pilot-baseline-tst-8"));
		expect(r.detail).toMatch(/host pointer.*pointer/);
		expect(hostPointersInto(realpathSync(r.retained as string), home)).toEqual([
			join(home, ".local", "bin", "pointer"),
		]);
	});
	it("fails a step that outlives its ceiling and stops it", async () => {
		const p = await makeProject({ justfile: "gate:\n\tsleep 30\n" });
		const r = await scratchBaseline(p.root, "tst-5", { ...deps(p), wallMs: 500 });
		expect(r).toMatchObject({ ok: false });
		expect(r.detail).toMatch(/gate/);
	});
	it("fails a cancelled gate and stops its scope", async () => {
		const p = await makeProject({ justfile: "gate:\n\tsleep 30\n" });
		const controller = new AbortController();
		const spawner: Spawner = (spec) => {
			const running = plainSpawner(spec);
			if (spec.argv.includes("gate")) controller.abort();
			return running;
		};
		const r = await scratchBaseline(p.root, "tst-cancel", { ...deps(p), spawner, signal: controller.signal });
		expect(r).toMatchObject({ ok: false, retained: null });
		expect(r.detail).toMatch(/gate:.*"stopped":true/);
	});
	it("keeps the locked tree when a scope stop failed", async () => {
		const p = await makeProject();
		const spawner: Spawner = (spec) => {
			const running = plainSpawner(spec);
			return { ...running, done: running.done.then((e) => ({ ...e, stopError: "manager unavailable" })) };
		};
		const r = await scratchBaseline(p.root, "tst-stop", { ...deps(p), spawner });
		expect(r).toMatchObject({ ok: false, retained: join(p.root, ".worktrees", "pilot-baseline-tst-stop") });
		expect(r.detail).toMatch(/band-pilot-tst-stop-summary-.*manager unavailable/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-stop\n(.*\n)*locked/);
	});
	it("relocks a retained tree if plain removal fails", async () => {
		const p = await makeProject();
		const d = deps(p);
		const run: BaselineDeps["run"] = (cmd, args, cwd) =>
			args.includes("remove") ? Promise.resolve({ code: 1, out: "", err: "removal refused" }) : d.run(cmd, args, cwd);
		const r = await scratchBaseline(p.root, "tst-remove", { ...d, run });
		expect(r.retained).toBe(join(p.root, ".worktrees", "pilot-baseline-tst-remove"));
		expect(r.detail).toMatch(/removal refused/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-remove\n(.*\n)*locked/);
	});
	it("keeps the locked tree when timing harvest throws", async () => {
		const p = await makeProject();
		const harvest = async () => {
			throw new Error("cannot start tt-report");
		};
		const r = await scratchBaseline(p.root, "tst-harvest", { ...deps(p), harvest });
		expect(r.retained).toBe(join(p.root, ".worktrees", "pilot-baseline-tst-harvest"));
		expect(r.detail).toMatch(/cannot start tt-report/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-harvest\n(.*\n)*locked/);
	});
	it("retains the locked tree when a host pointer cannot be resolved safely", async () => {
		const p = await makeProject();
		const home = tmpDir();
		mkdirSync(join(home, "bin"));
		symlinkSync("loop", join(home, "bin", "loop"));
		const r = await scratchBaseline(p.root, "tst-pointer-error", { ...deps(p), home });
		expect(r.retained).toBe(join(p.root, ".worktrees", "pilot-baseline-tst-pointer-error"));
		expect(r.detail).toMatch(/ELOOP/);
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-pointer-error\n(.*\n)*locked/);
	});
	it("inventories ignored output created by the gate before removing the tree", async () => {
		const p = await makeProject({ justfile: "gate:\n\ttouch generated.log\n" });
		writeFileSync(join(p.root, ".gitignore"), "*.log\n");
		execFileSync("git", ["-C", p.root, "add", ".gitignore"]);
		execFileSync("git", ["-C", p.root, "commit", "-qm", "chore: ignore logs"]);
		const d = deps(p);
		expect(await scratchBaseline(p.root, "tst-ignored", d)).toMatchObject({ ok: true, retained: null });
		expect(readFileSync(join(d.logDir, "tst-ignored-ignored.txt"), "utf8")).toBe("generated.log\n");
	});
	it("keeps ignored files that predate setup and gate", async () => {
		const p = await makeProject();
		writeFileSync(join(p.root, ".gitignore"), "*.log\n");
		execFileSync("git", ["-C", p.root, "add", ".gitignore"]);
		execFileSync("git", ["-C", p.root, "commit", "-qm", "chore: ignore logs"]);
		const d = deps(p);
		const path = join(p.root, ".worktrees", "pilot-baseline-tst-predates");
		const run: BaselineDeps["run"] = async (cmd, args, cwd) => {
			const result = await d.run(cmd, args, cwd);
			if (args.includes("add") && result.code === 0) writeFileSync(join(path, "prior.log"), "keep me");
			return result;
		};
		const r = await scratchBaseline(p.root, "tst-predates", { ...d, run });
		expect(r.retained).toBe(path);
		expect(r.detail).toMatch(/ignored files existed before/);
		expect(readFileSync(join(path, "prior.log"), "utf8")).toBe("keep me");
		expect(worktrees(p)).toMatch(/pilot-baseline-tst-predates\n(.*\n)*locked/);
	});
});
