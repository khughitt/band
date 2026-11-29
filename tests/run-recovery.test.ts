import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { EventLog } from "../src/events.ts";
import { plainSpawner } from "../src/scopes.ts";
import { hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

const openLockedEvents = (root: string, id: string) => new EventLog(join(root, id, "events.jsonl")).read().events;

describe("startup recovery gate", () => {
	it.each(["cleanup still unverified", ""])(
		"blocks a new attempt after a landed park while recovery fails: %j",
		async (diagnostic) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(p, hello);
			const failing = {
				...deps,
				stopUnits: async () => {
					throw new Error(diagnostic);
				},
			};
			const first = await run(id, policyPath, failing);
			expect(first).toMatchObject({ ended: "unfinished", exitCode: 5 });
			const source = await p.tasks.showNoFetch(id);
			expect(source.claim).toBeNull();
			expect(source.park?.session).toBe(`band:${first.attemptId}`);
			const sourceBytes = readFileSync(join(p.root, "tasks", `${id}.md`), "utf8");
			const attempts = readdirSync(deps.attemptsRoot).sort();
			let launches = 0;
			const blocked = await run(id, policyPath, {
				...failing,
				spawner: (spec) => {
					launches++;
					return plainSpawner(spec);
				},
			});
			expect(blocked).toMatchObject({
				attemptId: null,
				ended: "unfinished",
				exitCode: 1,
				verdict: null,
				reportPath: null,
				recovered: [{ id: first.attemptId, case: null, ended: null, error: diagnostic }],
			});
			expect(blocked.detail).toContain(first.attemptId as string);
			if (diagnostic) expect(blocked.detail).toContain(diagnostic);
			expect(launches).toBe(0);
			expect(readdirSync(deps.attemptsRoot).sort()).toEqual(attempts);
			expect(readFileSync(join(p.root, "tasks", `${id}.md`), "utf8")).toBe(sourceBytes);
			const retry = await run(id, policyPath, deps);
			expect(retry).toMatchObject({
				ended: "refused-at-start",
				exitCode: 2,
				verdict: null,
				recovered: [{ id: first.attemptId, case: 1, ended: "interrupted" }],
			});
			expect(retry.attemptId).not.toBe(first.attemptId);
			expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
		},
	);
	it("names every failed recovery result without creating an attempt", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const beforeTask = (await p.tasks.showNoFetch(id)).task;
		const { deps, policyPath } = setup(p, hello);
		for (const earlier of ["bad-a", "bad-b"]) {
			const dir = join(deps.attemptsRoot, earlier);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "events.jsonl"), "not json\n");
		}
		const before = readdirSync(deps.attemptsRoot).sort();
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({ attemptId: null, ended: "unfinished", exitCode: 1 });
		expect(r.recovered).toHaveLength(2);
		for (const failed of r.recovered) {
			expect(r.detail).toContain(failed.id);
			expect(r.detail).toContain(failed.error as string);
		}
		expect(readdirSync(deps.attemptsRoot).sort()).toEqual(before);
		expect((await p.tasks.showNoFetch(id)).task).toEqual(beforeTask);
	});
	it("does not recover another item and refuses its unknown running reservation", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const earlier = createAttempt(deps.attemptsRoot, {
			item: { source: "tasks", ref: "tst-000001" },
			project: p.prefix,
			root: p.root,
		});
		try {
			const r = await run(id, policyPath, deps);
			expect(r).toMatchObject({
				ended: "refused-at-start",
				exitCode: 2,
				verdict: null,
				recovered: [],
			});
			expect(earlier.log.read().events.some((e) => e.type === "recovery-started" || e.type === "ended")).toBe(false);
		} finally {
			earlier.lock.release();
		}
	});
	it("recovers an interrupted local preflight refusal with a terminal no-artifact subject", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const earlier = createAttempt(deps.attemptsRoot, {
			project: p.prefix,
			root: p.root,
			item: { source: "tasks", ref: id },
			request: { id: null, idReason: "fixture" },
		});
		const check = { ok: false, check: "local-context", detail: "declared 32768 above loaded 16384" };
		earlier.log.append("preflight", { ...check, local: { worker: check, reviewer: null } });
		earlier.log.append("cleanup-failed", { detail: "fixture interrupted before ended" });
		earlier.lock.release();
		const r = await run(id, policyPath, deps);
		expect(r.recovered).toEqual([expect.objectContaining({ id: earlier.id, ended: "interrupted" })]);
		const terminal = openLockedEvents(deps.attemptsRoot, earlier.id).find((e) => e.type === "terminal-subject");
		expect(terminal?.subject).toMatchObject({ kind: "no-artifact", attempt: earlier.id });
	});
});
