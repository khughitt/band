import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import { tryLock } from "../src/lock.ts";
import { recoverAll } from "../src/recovery.ts";
import * as resolver from "../src/resolution/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { traceWithNativeWriter } from "./helpers/resolution-run.ts";
import { events, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

describe("settled completion", () => {
	it.each([
		{ code: 9 },
		{ signal: "SIGTERM" },
		{ timedOut: true },
		{ error: "runtime exit failed" },
		{ stopError: "manager stop failed" },
		{ leftover: "unknown child" },
	])("rejects a settled worker with adverse scope completion %j", async (adverse) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		deps.spawner = (spec) => {
			const r = plainSpawner(spec);
			if (spec.unit.includes("-worker-")) r.done = r.done.then((exit) => ({ ...exit, ...adverse }));
			return r;
		};
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({ ended: "runtime-failed", verdict: { outcome: "not-passed" } });
		expect(r.verdict?.reasons).toContain("worker stopped: errored");
		const ev = events(deps, r.attemptId);
		expect(ev.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
		if ("stopError" in adverse || "leftover" in adverse)
			expect(ev.some((e) => e.type === "scope" && e.role === "checks")).toBe(false);
		expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({ stop: "errored", exit: adverse });
	});
	it.each(["owned", "unreadable"])(
		"keeps a lost native start receipt unresolved with %s source ownership",
		async (mode) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath, dir } = setup(p, hello);
			const start = TasksCli.prototype.fencedStart;
			const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementationOnce(async function (
				this: TasksCli,
				...args
			) {
				const receipt = await start.apply(this, args);
				expect(receipt.outcome).toBe("committed");
				return { outcome: "unknown" };
			});
			const r = await run(id, policyPath, deps);
			spy.mockRestore();
			expect(r).toMatchObject({ ended: "unfinished", exitCode: 1 });
			expect(r.detail).toContain("claim publication unknown");
			expect((await p.tasks.showNoFetch(id)).claim?.session).toBe(`band:${r.attemptId}`);
			expect(events(deps, r.attemptId).some((e) => e.type === "ended" || e.type === "claim-refused")).toBe(false);
			const recover = () =>
				recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] });
			if (mode === "unreadable") {
				const unreadable = vi.spyOn(TasksCli.prototype, "showNoFetch").mockRejectedValue(Error("source unavailable"));
				try {
					const [failed] = await recover();
					expect(failed.error).toContain("source unavailable");
					expect(failed.settlement).toMatchObject({ executionHeld: false, reviewHeld: true });
					const journal = join(dir, "admission/journal.jsonl");
					const bytes = readFileSync(journal);
					expect((await recover())[0].error).toContain("source unavailable");
					expect(readFileSync(journal)).toEqual(bytes);
				} finally {
					unreadable.mockRestore();
				}
			}
			const [result] = await recover();
			expect(result.settlement).toMatchObject({ reviewHeld: true });
			expect((await p.tasks.showNoFetch(id)).claim?.session).toBe(`band:${r.attemptId}`);
		},
	);
});

describe("diagnostic failure retention", () => {
	it.each(["write-failed", "cleanup-failed", "pending-report"])(
		"retains the actual source refusal and independent %s logging failure",
		async (type) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath, dir } = setup(p, hello);
			const wrapper = join(dir, "tasks");
			writeFileSync(
				wrapper,
				`#!/bin/sh
if [ "$1" = park ]; then
 if [ '${type}' = pending-report ]; then report='${deps.attemptsRoot}'/"\${TASKS_SESSION#band:}"/attempt-report.md; mv "$report" "$report.saved"; mkdir "$report"; fi
 echo 'park refused' >&2; exit 1
fi
exec '${TASKS_BIN}' "$@"
`,
				{ mode: 0o755 },
			);
			traceWithNativeWriter(wrapper);
			deps.stopUnits = async () => {
				throw new Error("independent sweep failed");
			};
			const append = EventLog.prototype.append;
			const spy = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, event, fields) {
				if (event === type) throw new Error(`${type} record failed`);
				return append.call(this, event, fields);
			});
			try {
				const r = await run(id, policyPath, { ...deps, tasksBin: wrapper });
				expect(r).toMatchObject({ ended: "unfinished", exitCode: 4 });
				expect(r.detail).toContain("park refused");
				expect(r.detail).toContain("independent sweep failed");
				if (type === "pending-report") expect(r.detail).toContain("EISDIR");
				else expect(r.detail).toContain(`${type} record failed`);
				expect(
					readFileSync(type === "pending-report" ? `${r.reportPath}.saved` : (r.reportPath as string), "utf8"),
				).toContain("unfinished");
				if (type !== "pending-report") expect(readFileSync(r.reportPath as string, "utf8")).toContain("park refused");

				expect(events(deps, r.attemptId).some((e) => e.type === "ended")).toBe(false);
			} finally {
				spy.mockRestore();
			}
		},
	);
});

describe("preclaim diagnostic failure", () => {
	it.each(["ended", "cleanup-failed"])(
		"returns refusal and releases its lock when the %s record cannot be written",
		async (type) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const beforeTask = (await p.tasks.showNoFetch(id)).task;
			const { deps, policyPath } = setup(p, hello);
			if (type === "cleanup-failed")
				deps.stopUnits = async () => {
					throw new Error("cleanup unavailable");
				};
			const append = EventLog.prototype.append;
			const spy = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, event, fields) {
				if (event === type) throw new Error(`${type} log unavailable`);
				return append.call(this, event, fields);
			});
			try {
				deps.readFact = async () => null;
				const r = await run(id, policyPath, deps);
				expect(r).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
				expect(r.detail).toContain(`${type} log unavailable`);
				expect((await p.tasks.showNoFetch(id)).task).toEqual(beforeTask);
				const lock = tryLock(join(deps.attemptsRoot, r.attemptId as string, "lock"));
				expect(lock).not.toBeNull();
				lock?.release();
			} finally {
				spy.mockRestore();
			}
		},
	);
});

describe("preclaim credential restriction", () => {
	it.each(["workers", "reviewers"])(
		"rejects protected %s credential names without mutating the source",
		async (role) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const beforeTask = (await p.tasks.showNoFetch(id)).task;
			const { deps, policyPath } = setup(p, hello);
			const text = readFileSync(policyPath, "utf8");
			const split = text.indexOf(`[[sources.tasks.${role}]]`);
			writeFileSync(
				policyPath,
				text.slice(0, split) + text.slice(split).replace('env = "FAKE_KEY"', 'env = "TASKS_SESSION"'),
			);
			const r = await run(id, policyPath, deps);
			expect(r).toMatchObject({ attemptId: null, ended: "refused-at-start", exitCode: 2 });
			expect(r.detail).toContain("credential.env");
			expect((await p.tasks.showNoFetch(id)).task).toEqual(beforeTask);
		},
	);
});

it("renders the admission snapshot and reads current source authority once for settlement", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Report snapshot provenance");
	const { deps, policyPath, dir } = setup(p, hello);
	let workerStarted = false;
	const reads: { phase: string; ms: number }[] = [];
	const original = resolver.readResolution;
	const observed = vi.spyOn(resolver, "readResolution").mockImplementation(async (...args) => {
		const phase = workerStarted ? "after-worker" : "admission";
		const start = performance.now();
		try {
			return await original(...args);
		} finally {
			reads.push({ phase, ms: Math.round(performance.now() - start) });
		}
	});
	deps.spawner = (spec) => {
		if (spec.unit.includes("-worker-")) workerStarted = true;
		return plainSpawner(spec);
	};
	try {
		const result = await run(id, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "completed", verdict: { outcome: "passed" } });
		console.log(`TASK10_REPORT_READ_COST ${JSON.stringify(reads)}`);
		expect(reads.filter((r) => r.phase === "admission")).toHaveLength(3);
		expect(reads.filter((r) => r.phase === "after-worker")).toHaveLength(1);
		const report = readFileSync(result.reportPath as string, "utf8");
		expect(report).toContain("Resolution observed at admission");
		expect(report).toContain(`attempt ${result.attemptId}: agent verdict: passed`);
		expect(report).toContain("source judgment: pending");
		expect(report).toContain("use band resolve inspect for current resolution");
	} finally {
		observed.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"reconciles and settles an unlogged landed review park (decision answered before recovery: %s)",
	async (answeredBeforeRecovery) => {
		const p = await makeProject();
		const supportsDecision = /^\s*--decision-kind\s+</m.test(
			execFileSync(TASKS_BIN, ["help", "park"], { env: p.env, encoding: "utf8" }),
		);
		if (answeredBeforeRecovery && !supportsDecision) return;
		const id = await addTask(p, "Reconcile landed review park");
		const { deps, policyPath, dir } = setup(p, hello);
		const append = EventLog.prototype.append;
		const crash = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, event, fields) {
			if (event === "reported" && (fields as { write?: string })?.write === "park") {
				throw new Error("interrupted before logging park receipt");
			}
			return append.call(this, event, fields);
		});
		try {
			const r = await run(id, policyPath, deps);
			crash.mockRestore();
			expect(r).toMatchObject({ ended: "unfinished" });
			const landed = await p.tasks.showNoFetch(id);
			expect(landed.claim).toBeNull();
			expect(landed.park).toMatchObject({
				session: `band:${r.attemptId}`,
				waiting_on: "user",
				reason: "review",
			});
			if (supportsDecision) {
				expect(landed.park?.decision_id).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
				);
				expect(landed.decisions?.map((d) => ({ id: d.id, state: d.state }))).toEqual([
					{ id: landed.park?.decision_id, state: "open" },
				]);
				if (answeredBeforeRecovery) {
					execFileSync(
						TASKS_BIN,
						["decision", "answer", id, landed.park?.decision_id as string, "--reply", "Reviewed", "--by", "operator"],
						{ cwd: p.root, env: { ...p.env, TASKS_SESSION: "person:1", TASKS_OWNER: "operator" } },
					);
					expect((await p.tasks.showNoFetch(id)).park).toMatchObject({
						session: `band:${r.attemptId}`,
						waiting_on: "agent",
						reason: "review",
					});
				}
			}
			const [recovered] = await recoverAll(deps.attemptsRoot, {
				env: deps.env,
				tasksBin: TASKS_BIN,
				stopUnits: async () => [],
			});
			expect(recovered).toMatchObject({
				id: r.attemptId,
				case: 1,
				ended: "interrupted",
				settlement: { executionHeld: false, reviewHeld: false },
			});
			const ev = events(deps, r.attemptId);
			const parkIntent = ev.find((e) => e.type === "source-write-intent" && e.kind === "park");
			expect(ev.find((e) => e.type === "reported" && e.write === "park")).toMatchObject({
				write: "park",
				ref: id,
				reconciled: true,
				reason: "review",
				ordinal: parkIntent?.ordinal,
			});
		} finally {
			crash.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
