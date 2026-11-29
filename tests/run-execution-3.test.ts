import { describe, expect, it } from "vitest";
import { recoverAll } from "../src/recovery.ts";
import { scopeSpawner, stopAttemptUnits, userManagerAvailable } from "../src/scopes.ts";
import { events, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

describe("bandRun", () => {
	it("keeps the attempt unfinished when the final unit sweep fails, and recovery then ends it", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, {
			...deps,
			stopUnits: async () => {
				throw new Error("systemctl list-units: exit 1");
			},
		});
		expect(r).toMatchObject({ exitCode: 5, ended: "unfinished" });
		expect(events(deps, r.attemptId).some((e) => e.type === "ended")).toBe(false);
		const rec = await recoverAll(deps.attemptsRoot, {
			env: deps.env,
			tasksBin: TASKS_BIN,
			stopUnits: async () => [],
		});
		expect(rec[0]).toMatchObject({
			id: r.attemptId,
			case: 1,
			ended: "interrupted",
		});
		expect((await p.tasks.showNoFetch(id)).park?.reason).toBe("review");
	});
	it.skipIf(!userManagerAvailable(process.env))("runs end to end with real systemd scopes", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, {
			...deps,
			spawner: scopeSpawner,
			stopUnits: stopAttemptUnits,
		});
		expect(r, r.detail).toMatchObject({
			ended: "completed",
			verdict: { outcome: "passed" },
		});
	});
});

describe("limited worker with any-change", () => {
	const limited = { ...hello, turns: [{ tokens: 10, cost: 0.01, stopReason: "length" }] };
	const attemptWith = async (worker: object, overrides = {}) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, worker);
		const r = await run(id, policyPath, deps, undefined, overrides);
		const ev = events(deps, r.attemptId);
		return { r, reviewed: ev.some((e) => e.type === "scope" && e.role === "review"), ev };
	};
	it("reviews an eligible changed artifact under any-change yet returns not-passed", async () => {
		const { r, reviewed, ev } = await attemptWith(limited, { review: "any-change" });
		expect(r).toMatchObject({ ended: "limit", verdict: { outcome: "not-passed" } });
		expect(r.verdict?.reasons).toContain("worker stopped: limit:output");
		expect(reviewed).toBe(true);
		expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({
			stop: "limit:output",
			usageComplete: true,
			assistantStopReason: "length",
		});
	});
	it("runs checks but skips review in the default passing mode", async () => {
		const { r, reviewed, ev } = await attemptWith(limited);
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(reviewed).toBe(false);
		expect(ev.some((e) => e.type === "checks")).toBe(true);
	});
	it("is incomplete when an output-limited worker left no change", async () => {
		const { r } = await attemptWith({ turns: [{ tokens: 10, cost: 0.01, stopReason: "length" }], finalText: "" });
		expect(r).toMatchObject({ ended: "limit", verdict: { outcome: "incomplete" } });
	});
});
