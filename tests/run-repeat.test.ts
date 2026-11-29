import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { plainSpawner } from "../src/scopes.ts";
import { events, handback, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";

describe("repeat attempts", () => {
	it("reports a throwing tree-eligibility guide check before setup and releases the claim", async () => {
		const p = await makeProject({ justfile: "setup:\n\ttouch setup-ran\ngate:\n\techo gate-ok\n" });
		const safe = execFileSync("git", ["-C", p.root, "rev-parse", "main"], { encoding: "utf8" }).trim();
		execFileSync("git", ["-C", p.root, "rm", "-q", "AGENTS.md"]);
		mkdirSync(join(p.root, "AGENTS.md"));
		writeFileSync(join(p.root, "AGENTS.md", "guide.md"), "# invalid guide path\n");
		execFileSync("git", ["-C", p.root, "add", "AGENTS.md"]);
		execFileSync("git", ["-C", p.root, "commit", "-q", "-m", "chore: invalid guide"]);
		const variant = execFileSync("git", ["-C", p.root, "rev-parse", "main"], { encoding: "utf8" }).trim();
		execFileSync("git", ["-C", p.root, "rm", "-qr", "AGENTS.md"]);
		execFileSync("git", ["-C", p.root, "checkout", "-q", safe, "--", "AGENTS.md"]);
		execFileSync("git", ["-C", p.root, "commit", "-q", "-m", "chore: restore guide"]);
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps, undefined, { base: variant });
		expect(r).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "baseline")).toMatchObject({
			ok: false,
			step: "tree-eligibility",
			detail: expect.stringContaining("EISDIR"),
		});
		expect(ev.some((e) => e.type === "scope" && (e.role === "setup" || e.role === "baseline"))).toBe(false);
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("EISDIR");
		const task = await p.tasks.showNoFetch(id);
		expect(task.claim).toBeNull();
		expect(task.park?.reason).toBe("environment");
		expect(
			task.task.notes.some((n) => n.text.includes("workspace failed at tree-eligibility") && n.text.includes("EISDIR")),
		).toBe(true);
	});
	it("reports cancellation during a throwing tree-eligibility query and preserves its diagnostic", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const controller = new AbortController();
		deps.spawner = (spec) => {
			if (spec.cwd.includes("/.worktrees/") && spec.argv.at(-1) === "--summary") {
				controller.abort();
				throw new Error("tree query unavailable");
			}
			return plainSpawner(spec);
		};
		const r = await run(id, policyPath, deps, controller.signal);
		expect(r).toMatchObject({ ended: "cancelled", exitCode: 130 });
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "baseline")).toMatchObject({
			ok: false,
			step: "tree-eligibility",
			detail: "tree query unavailable",
		});
		expect(ev.some((e) => e.type === "scope" && (e.role === "setup" || e.role === "baseline"))).toBe(false);
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("tree query unavailable");
		const task = await p.tasks.showNoFetch(id);
		expect(task.claim).toBeNull();
		expect(task.park?.reason).toBe("session");
		expect(task.task.notes.some((n) => n.text.includes("cancelled") && n.text.includes("tree-eligibility"))).toBe(true);
	});
	it("ends workspace-failed at tree-eligibility when the base's gate is unsafe, before setup or baseline run", async () => {
		const p = await makeProject({ justfile: "setup:\n\ttouch setup-ran\ngate:\n\thost-budget run -- echo t\n" });
		// Today's gate is safe; the base keeps the unsafe one.
		const unsafe = execFileSync("git", ["-C", p.root, "rev-parse", "main"], { encoding: "utf8" }).trim();
		writeFileSync(join(p.root, "justfile"), "setup:\n\ttouch setup-ran\ngate:\n\techo gate-ok\n");
		execFileSync("git", ["-C", p.root, "commit", "-q", "-am", "fix: safe gate"]);
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps, undefined, { base: unsafe });
		expect(r).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "baseline")).toMatchObject({
			ok: false,
			step: "tree-eligibility",
			check: "gate-starts-own-scope",
		});
		expect(ev.some((e) => e.type === "scope" && e.role === "setup")).toBe(false);
		expect(ev.some((e) => e.type === "scope" && e.role === "baseline")).toBe(false);
		const ws = ev.find((e) => e.type === "workspace");
		if (typeof ws?.path !== "string") throw new Error("missing workspace path");
		expect(existsSync(join(ws.path, "setup-ran"))).toBe(false);
		const notes = (await p.tasks.showNoFetch(id)).task.notes.map((n) => n.text);
		expect(notes.some((t) => t.includes("workspace failed at tree-eligibility: gate-starts-own-scope"))).toBe(true);
	}, 60_000);
	it("ends workspace-failed at tree-eligibility for a base whose guide opts into flows or that has no gate", async () => {
		for (const [file, content, check] of [
			["AGENTS.md", "This project uses the `flow` skill for task work.\n", "uses-flows"],
			["justfile", "test:\n\techo t\n", "no-gate-recipe"],
		] as const) {
			const p = await makeProject();
			const safe = execFileSync("git", ["-C", p.root, "rev-parse", "main"], { encoding: "utf8" }).trim();
			writeFileSync(join(p.root, file), content);
			execFileSync("git", ["-C", p.root, "commit", "-q", "-am", "chore: base variant"]);
			const variant = execFileSync("git", ["-C", p.root, "rev-parse", "main"], { encoding: "utf8" }).trim();
			// Restore the safe tree at the tip, so eligibility on the main checkout passes.
			execFileSync("git", ["-C", p.root, "checkout", "-q", safe, "--", file]);
			execFileSync("git", ["-C", p.root, "commit", "-q", "-am", "chore: restore"]);
			const id = await addTask(p, "Add hello.txt");
			const { deps, policyPath } = setup(p, hello);
			const r = await run(id, policyPath, deps, undefined, { base: variant });
			expect(r).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
			const ev = events(deps, r.attemptId);
			expect(ev.find((e) => e.type === "baseline")).toMatchObject({
				ok: false,
				step: "tree-eligibility",
				check,
			});
			expect(ev.some((e) => e.type === "scope" && (e.role === "setup" || e.role === "baseline"))).toBe(false);
		}
	}, 90_000);
	it("branches a first attempt from --base and refuses an unrelated item base off the default branch", async () => {
		const p = await makeProject({ justfile: "gate:\n\techo old-baseline-gate\n" });
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = twoWorkers(p);
		const r1 = await run(id, policyPath, deps);
		expect(r1).toMatchObject({ ended: "completed" });
		const point = events(deps, r1.attemptId).find((e) => e.type === "workspace")?.branchPoint;
		if (typeof point !== "string") throw new Error("missing branch point");
		// Both gates pass, but their output identifies which source actually ran.
		writeFileSync(join(p.root, "justfile"), "gate:\n\techo tip-baseline-gate\n");
		execFileSync("git", ["-C", p.root, "commit", "-q", "-am", "chore: moves main"], { env: p.env });
		const secondItem = await addTask(p, "Add hello to another item");
		const r2 = await run(secondItem, policyPath, deps, undefined, { model: "openrouter/fake-other", base: point });
		expect(r2).toMatchObject({ ended: "completed" });
		expect(events(deps, r2.attemptId).find((e) => e.type === "workspace")).toMatchObject({ branchPoint: point });
		expect(events(deps, r2.attemptId).find((e) => e.type === "created")).toMatchObject({
			request: { overrides: { base: point } },
		});

		const baseline = readFileSync(join(deps.attemptsRoot, r2.attemptId as string, "logs", "baseline.log"), "utf8");
		expect(baseline).toContain("old-baseline-gate");
		expect(baseline).not.toContain("tip-baseline-gate");
		const report = readFileSync(r2.reportPath as string, "utf8");
		expect(report).toContain(`"base":"${point}"`);
		expect(report).toContain(`"branchPoint":"${point}"`);

		const before = (await p.tasks.showNoFetch(id)).task.notes.length;
		execFileSync("git", ["-C", p.root, "branch", "off", "main"], { env: p.env });
		execFileSync("git", ["-C", p.root, "checkout", "-q", "off"], { env: p.env });
		execFileSync("git", ["-C", p.root, "commit", "-q", "--allow-empty", "-m", "chore: off"], { env: p.env });
		execFileSync("git", ["-C", p.root, "checkout", "-q", "main"], { env: p.env });
		const thirdItem = await addTask(p, "Third independent item");
		const r3 = await run(thirdItem, policyPath, deps, undefined, { model: "openrouter/fake-other", base: "off" });
		expect(r3).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
		expect(r3.detail).toMatch(/^base-not-on-default-branch: /);
		expect((await p.tasks.showNoFetch(id)).task.notes.length).toBe(before);
	}, 60_000);

	/** A second granted worker of another family than the first, for a second model's attempt. */
	function twoWorkers(p: TestProject) {
		const s = setup(p, hello);
		const other = join(s.dir, "other.json");
		writeFileSync(other, JSON.stringify({ ...hello, edits: [{ path: "hello.txt", content: "hello\n" }] }));
		writeFileSync(
			s.policyPath,
			`${readFileSync(s.policyPath, "utf8")}[[sources.tasks.workers]]
id = "openrouter/fake-other"
family = "fake/c"
credential = { env = "FAKE_KEY", file = "${join(s.dir, "key")}" }
`,
		);
		const scripts = JSON.parse(s.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
		s.deps.env = { ...s.deps.env, FAKE_PI_SCRIPTS: JSON.stringify({ ...scripts, "openrouter/fake-other": other }) };
		return s;
	}
	const bandBranches = (p: TestProject) =>
		execFileSync("git", ["-C", p.root, "branch", "--list", "band/*", "--format=%(refname:short)"], {
			encoding: "utf8",
		})
			.trim()
			.split("\n");

	it("a changed model and source handback do not authorize a second touched attempt", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = twoWorkers(p);
		const first = await run(id, policyPath, deps);
		expect(first, first.detail).toMatchObject({ ended: "completed" });
		handback(p, id);
		const second = await run(id, policyPath, deps, undefined, { model: "openrouter/fake-other" });
		expect(second.detail).toContain("retry-authorization-required");
		expect(events(deps, second.attemptId).some((e) => e.type === "claiming")).toBe(false);
		expect(bandBranches(p)).toHaveLength(1);
	});

	it("refuses a re-attempt once a person has taken and parked the task, until they return it to todo", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = twoWorkers(p);
		expect(await run(id, policyPath, deps)).toMatchObject({ ended: "completed" });
		const person = { ...p.env, TASKS_SESSION: "person:1", TASKS_OWNER: "someone" };
		const tasks = (...args: string[]) => execFileSync(TASKS_BIN, args, { cwd: p.root, env: person });
		tasks("start", id);
		tasks("park", id, "look later", "--waiting-on", "user");
		const notReady = "retry-authorization-required";
		expect(await run(id, policyPath, deps)).toMatchObject({
			ended: "refused-at-start",
			detail: expect.stringContaining(notReady),
		});
		// A status edit alone keeps the person's park, which keeps the task out of ready.
		tasks("edit", id, "--status", "todo");
		expect(await run(id, policyPath, deps)).toMatchObject({
			ended: "refused-at-start",
			detail: expect.stringContaining(notReady),
		});
		tasks("start", id);
		tasks("edit", id, "--status", "todo");
		const r = await run(id, policyPath, deps, undefined, { model: "openrouter/fake-other" });
		expect(r).toMatchObject({ ended: "refused-at-start", detail: expect.stringContaining(notReady) });
	}, 60_000);
});
