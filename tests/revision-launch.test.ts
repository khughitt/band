import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { revisionResumeMain } from "../src/commands/revision.ts";
import type { RunDeps } from "../src/run.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { tmpDir } from "./helpers/tmp.ts";

const ATTEMPT = "01JZ0000000000000000000000";
const HOLD = { id: "4f1c9a7e-0000-4000-8000-00000000abcd", expiresAt: Date.UTC(2026, 11, 9, 12) };

function context(launch: ReturnType<typeof recordingLauncher>) {
	const dir = tmpDir("band-resume-");
	const attemptsRoot = join(dir, "attempts");
	mkdirSync(attemptsRoot);
	const policyPath = join(dir, "policy.toml");
	writeFileSync(policyPath, "");
	return {
		policyPath,
		attemptsRoot,
		bandRoot: dir,
		env: { PATH: "", HOME: dir },
		signal: new AbortController().signal,
		runDeps: { launch } as unknown as RunDeps,
	};
}

describe("band resume under quiet-host launch admission", () => {
	it("withholds a held resume before reading the attempt", async () => {
		const launch = recordingLauncher(() => ({ state: "held", id: "x", holds: [HOLD] }));
		const r = await revisionResumeMain([ATTEMPT], context(launch));
		expect(r).toEqual({
			exitCode: 7,
			output: {
				attemptId: ATTEMPT,
				status: "held",
				detail: `quiet-host-held: ${HOLD.id} until 2026-12-09T12:00:00.000Z`,
			},
		});
		expect(launch.calls).toEqual([`enter x band resume ${ATTEMPT}`]);
	});

	it("refuses a resume Relay refuses", async () => {
		const launch = recordingLauncher((id) => ({ state: "refused", id, code: "BINDING_UNCONFIRMED" }));
		const r = await revisionResumeMain([ATTEMPT], context(launch));
		expect(r).toMatchObject({ exitCode: 2, output: { status: "refused", check: "quiet-host" } });
		expect(launch.calls).toHaveLength(1);
	});

	it("leaves an admitted launch however the resume ends, and reports it", async () => {
		const launch = recordingLauncher((id) => ({ state: "admitted", id }));
		const r = await revisionResumeMain([ATTEMPT], context(launch));
		const id = launch.calls[0].split(" ")[1];
		expect(r.exitCode).toBe(2);
		expect(r.output).toMatchObject({ status: "refused", launch: { id, state: "admitted", leave: "ended: left" } });
		expect(launch.calls).toEqual([`enter ${id} band resume ${ATTEMPT}`, `leave ${id}`]);
	});

	it("asks nothing of Relay for invalid input", async () => {
		const launch = recordingLauncher();
		expect((await revisionResumeMain(["nope"], context(launch))).exitCode).toBe(2);
		expect(launch.calls).toEqual([]);
	});
});
