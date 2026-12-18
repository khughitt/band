import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { reviewable } from "../src/change-attempt.ts";
import { EventLog } from "../src/events.ts";
import { tryLock } from "../src/lock.ts";
import { recoverAll } from "../src/recovery.ts";
import type { Exit, Running } from "../src/scopes.ts";
import { plainSpawner } from "../src/scopes.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { events, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

// These regressions exercise failed orchestration boundaries while retaining real children and tasks state.
describe("reviewable", () => {
	const ok: Exit = { code: 0, signal: null, timedOut: false, stopped: false };
	const settled = {
		workerStop: "settled",
		checks: ok,
		aborted: false,
		changeError: false,
		treeChanged: false,
	} as const;
	type Case = { what: string; over: Partial<Parameters<typeof reviewable>[0]>; passing: boolean; anyChange: boolean };
	// docs/attempts.md#checks-and-review: what differs from a settled worker whose checks passed, and each mode's call.
	it.each<Case>([
		{ what: "nothing", over: {}, passing: true, anyChange: true },
		{ what: "a token-limit stop", over: { workerStop: "limit:tokens" }, passing: false, anyChange: true },
		{ what: "a cancel or abort", over: { aborted: true }, passing: false, anyChange: false },
		{
			what: "a cancel or abort after failed checks",
			over: { aborted: true, checks: { ...ok, code: 1 } },
			passing: false,
			anyChange: false,
		},
		{ what: "an unreadable change", over: { changeError: true }, passing: false, anyChange: false },
		{
			what: "an unreadable change after a token-limit stop",
			over: { changeError: true, workerStop: "limit:tokens" },
			passing: false,
			anyChange: false,
		},
		{ what: "a tree the checks changed", over: { treeChanged: true }, passing: false, anyChange: false },
		{
			what: "a tree failing checks changed",
			over: { treeChanged: true, checks: { ...ok, code: 1 } },
			passing: false,
			anyChange: false,
		},
		{ what: "checks exit 1", over: { checks: { ...ok, code: 1 } }, passing: false, anyChange: true },
		{
			what: "checks killed by a signal",
			over: { checks: { ...ok, code: null, signal: "SIGTERM" } },
			passing: false,
			anyChange: true,
		},
		{
			what: "checks at their ceiling",
			over: { checks: { ...ok, code: null, timedOut: true, stopped: true } },
			passing: false,
			anyChange: true,
		},
		{
			what: "checks stopped",
			over: { checks: { ...ok, code: null, stopped: true } },
			passing: false,
			anyChange: false,
		},
		{
			what: "checks that failed to start",
			over: { checks: { ...ok, code: null, error: "spawn failed" } },
			passing: false,
			anyChange: false,
		},
		{
			what: "checks whose stop failed",
			over: { checks: { ...ok, stopError: "stop failed" } },
			passing: false,
			anyChange: false,
		},
		{
			what: "checks that left processes",
			over: { checks: { ...ok, leftover: "survivor" } },
			passing: false,
			anyChange: false,
		},
	])("with $what: passing $passing, any-change $anyChange", ({ over, passing, anyChange }) => {
		expect(reviewable({ ...settled, ...over, mode: "passing" })).toBe(passing);
		expect(reviewable({ ...settled, ...over, mode: "any-change" })).toBe(anyChange);
	});
});

describe("attempt boundaries", () => {
	it.each(["kind", "policy", "fact", "eligibility"])(
		"refuses a thrown %s check before source mutation",
		async (check) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const beforeTask = (await p.tasks.showNoFetch(id)).task;
			const { deps, policyPath } = setup(p, hello);
			if (check === "kind") deps.bandRoot = tmpDir();
			if (check === "policy") writeFileSync(policyPath, "not toml [");
			if (check === "fact")
				deps.readFact = async () => {
					throw new Error("metadata lookup failed");
				};
			if (check === "eligibility")
				execFileSync("git", ["checkout", "--detach", "--quiet"], { cwd: p.root, env: p.env });
			const r = await run(id, policyPath, deps);
			expect(r).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
			expect((await p.tasks.showNoFetch(id)).task).toEqual(beforeTask);
		},
	);
	it("keeps an uncertain successful claim unfinished and unlocks it for recovery", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const start = TasksCli.prototype.fencedStart;
		const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementationOnce(async function (
			this: TasksCli,
			...args
		) {
			const receipt = await start.apply(this, args);
			expect(receipt.outcome).toBe("committed");
			vi.spyOn(this, "showNoFetch").mockImplementationOnce(async () => {
				throw Error("source claim is unreadable");
			});
			return receipt;
		});
		const r = await run(id, policyPath, deps);
		spy.mockRestore();
		expect(r).toMatchObject({ ended: "unfinished" });
		expect(r.detail).toContain("source claim is unreadable");
		expect(events(deps, r.attemptId).some((e) => e.type === "ended")).toBe(false);
		const lock = tryLock(join(deps.attemptsRoot, r.attemptId as string, "lock"));
		expect(lock).not.toBeNull();
		lock?.release();
		expect((await p.tasks.showNoFetch(id)).claim?.session).toBe(`band:${r.attemptId}`);
		expect(
			(await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }))[0],
		).toMatchObject({ ended: "report-failed" });
	});
	it.each([
		{ code: 1 },
		{ signal: "SIGTERM" },
		{ timedOut: true },
		{ stopped: true },
		{ error: "spawn failed" },
		{ stopError: "stop failed" },
		{ leftover: "survivor" },
	])("skips review after adverse check completion %j", async (adverse) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		deps.spawner = (spec) => {
			const r = plainSpawner(spec);
			if (spec.unit.includes("-checks-")) r.done = r.done.then((exit) => ({ ...exit, ...adverse }));
			return r;
		};
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(events(deps, r.attemptId).some((e) => e.type === "scope" && e.role === "review")).toBe(false);
	});
	it.each([
		{ adverse: { code: 1 }, reviewed: true, reason: "checks failed (exit 1)" },
		{ adverse: { signal: "SIGTERM" }, reviewed: true, reason: "checks failed (signal SIGTERM)" },
		{ adverse: { timedOut: true, stopped: true }, reviewed: true, reason: "checks reached their ceiling" },
		{ adverse: { stopped: true }, reviewed: false, reason: "checks failed (stopped)" },
		{ adverse: { error: "spawn failed" }, reviewed: false, reason: "checks failed (error: spawn failed)" },
		{ adverse: { stopError: "stop failed" }, reviewed: false, reason: "checks failed (stop failed: stop failed)" },
		{ adverse: { leftover: "survivor" }, reviewed: false, reason: "checks failed (processes left running: survivor)" },
	])("under any-change, review after adverse check completion %j", async ({ adverse, reviewed, reason }) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		deps.spawner = (spec) => {
			const r = plainSpawner(spec);
			if (spec.unit.includes("-checks-")) r.done = r.done.then((exit) => ({ ...exit, ...adverse }));
			return r;
		};
		const r = await run(id, policyPath, deps, undefined, { review: "any-change" });
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons.some((x) => x.startsWith(reason))).toBe(true);
		expect(events(deps, r.attemptId).some((e) => e.type === "scope" && e.role === "review")).toBe(reviewed);
	});
	it("reaps the unprompted worker on runtime-started logging failure and sweeps before unlocking", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		let worker: Running | undefined;
		deps.spawner = (spec) => {
			const r = plainSpawner(spec);
			if (spec.unit.includes("-worker-")) worker = r;
			return r;
		};
		deps.stopUnits = async () => {
			expect(worker?.child.exitCode !== null || worker?.child.signalCode !== null).toBe(true);
			throw new Error("independent sweep failed");
		};
		const append = EventLog.prototype.append;
		const spy = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, type, fields) {
			if (type === "runtime-started") throw new Error("runtime record failed");
			return append.call(this, type, fields);
		});
		try {
			const r = await run(id, policyPath, deps);
			expect(r).toMatchObject({ ended: "unfinished", exitCode: 1 });
			expect(r.detail).toContain("runtime record failed");
			expect(r.detail).toContain("independent sweep failed");
			expect(worker?.child.pid).toBeGreaterThan(0);
			expect(() => process.kill(worker?.child.pid as number, 0)).toThrow();
			expect(events(deps, r.attemptId).some((e) => e.type === "ended")).toBe(false);
			const lock = tryLock(join(deps.attemptsRoot, r.attemptId as string, "lock"));
			expect(lock).not.toBeNull();
			lock?.release();
		} finally {
			spy.mockRestore();
			await worker?.stop();
			await worker?.done.catch(() => {});
		}
	});
	it("records worktree failure evidence before rendering its report", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		// Inject after validated admission so this exercises actual workspace failure.
		const append = EventLog.prototype.append;
		const spy = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, type, fields) {
			const result = append.call(this, type, fields);
			if (type === "workspace-intent") writeFileSync(join(p.root, ".worktrees"), "blocked");
			return result;
		});
		try {
			const r = await run(id, policyPath, deps);
			expect(r, r.detail).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
			const report = readFileSync(r.reportPath as string, "utf8");
			expect(report).toContain("worktree");
			expect(report).toMatch(/ENOTDIR|EEXIST|not a directory|File exists/);
			expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
			expect((await p.tasks.showNoFetch(id)).park?.reason).toBe("environment");
		} finally {
			spy.mockRestore();
		}
	});
});
