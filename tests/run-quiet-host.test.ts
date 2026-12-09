import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Admission } from "../src/quiet-host.ts";
import type { Spawner } from "../src/scopes.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

const HOLD = { id: "4f1c9a7e-0000-4000-8000-00000000abcd", expiresAt: Date.UTC(2026, 11, 9, 12) };

async function withLauncher(answer: (id: string) => Admission, prepare?: (policyPath: string) => void) {
	const p = await makeProject();
	const id = await addTask(p, "add hello");
	const { deps, policyPath } = setup(p, hello);
	prepare?.(policyPath);
	const launch = recordingLauncher(answer);
	const spawner: Spawner = (spec) => {
		launch.calls.push(`spawn ${spec.unit.split("-").at(-2)}`);
		return deps.spawner(spec);
	};
	const result = await run(id, policyPath, { ...deps, spawner, launch });
	return { result, calls: launch.calls, id };
}

describe("band run under quiet-host launch admission", () => {
	it("withholds a held launch: nothing starts, nothing is reserved, and it reports held", async () => {
		const { result, calls, id } = await withLauncher(() => ({ state: "held", id: "x", holds: [HOLD] }));
		expect(result, result.detail).toMatchObject({ ended: "held", exitCode: 6, attemptId: null });
		expect(result.detail).toBe(`quiet-host-held: ${HOLD.id} until 2026-12-09T12:00:00.000Z`);
		expect(result.launch).toBeUndefined();
		expect(calls).toEqual([`enter x band run ${id} --kind code-xs`]);
	});

	it("enters before the first process and leaves after the last, with one launch id", async () => {
		const { result, calls } = await withLauncher((id) => ({ state: "admitted", id }));
		expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0 });
		const launchId = calls[0].split(" ")[1];
		expect(calls[0]).toMatch(/^enter /);
		expect(calls.slice(1, -1).every((c) => c.startsWith("spawn "))).toBe(true);
		expect(calls.slice(1, -1)).toContain("spawn worker");
		expect(calls.at(-1)).toBe(`leave ${launchId}`);
		expect(result.launch).toEqual({ id: launchId, state: "admitted", leave: "ended: left" });
	});

	it("runs an unknown launch, says the hold state was unknown, and leaves it", async () => {
		const { result, calls } = await withLauncher((id) => ({
			state: "unknown",
			id,
			cause: "relay executable not found",
		}));
		expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0 });
		expect(calls).toContain("spawn worker");
		expect(result.launch).toMatchObject({
			state: "unknown",
			cause: "relay executable not found",
			leave: "ended: left",
		});
		expect(calls.at(-1)).toBe(`leave ${result.launch?.id}`);
	});

	it("refuses at start when Relay refuses the launch", async () => {
		const { result, calls } = await withLauncher((id) => ({ state: "refused", id, code: "CAPACITY" }));
		expect(result).toMatchObject({ ended: "refused-at-start", exitCode: 2, detail: "quiet-host: CAPACITY" });
		expect(calls).toHaveLength(1);
	});

	it("leaves an admitted launch whose attempt then refuses for want of capacity", async () => {
		const { result, calls } = await withLauncher(
			(id) => ({ state: "admitted", id }),
			(policy) =>
				writeFileSync(policy, readFileSync(policy, "utf8").replace("execution_cap = 10", "execution_cap = 0")),
		);
		expect(result, result.detail).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
		expect(calls.some((c) => c.startsWith("spawn "))).toBe(false);
		expect(calls).toEqual([expect.stringMatching(/^enter /), `leave ${result.launch?.id}`]);
		expect(result.launch).toMatchObject({ state: "admitted", leave: "ended: left" });
	});
});
