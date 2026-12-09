import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { developmentMain } from "../src/commands/development.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { tmpDir } from "./helpers/tmp.ts";

const HOLD = { id: "4f1c9a7e-0000-4000-8000-00000000abcd", expiresAt: Date.UTC(2026, 11, 9, 12) };

function invoke(launch: ReturnType<typeof recordingLauncher>, args?: string[]) {
	const root = tmpDir("band-dev-");
	const written: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk, ...rest) => {
		written.push(String(chunk));
		const done = rest.find((r) => typeof r === "function") as ((e?: Error) => void) | undefined;
		done?.();
		return true;
	});
	const run = args ?? [
		"run",
		"--autonomy",
		join(root, "missing-autonomy"),
		"--repository",
		join(root, "repo"),
		"--base",
		"a".repeat(40),
		"--deadline",
		"5",
	];
	return developmentMain(run, { XDG_STATE_HOME: join(root, "state"), HOME: root, PATH: "" }, launch).then((code) => ({
		code,
		out: JSON.parse(written.join("")),
	}));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("band development run under quiet-host launch admission", () => {
	it("withholds a held run with exit 7 before any attempt", async () => {
		const launch = recordingLauncher(() => ({ state: "held", id: "x", holds: [HOLD] }));
		const { code, out } = await invoke(launch);
		expect(code).toBe(7);
		expect(out).toMatchObject({
			reason: "held",
			attemptId: null,
			detail: `quiet-host-held: ${HOLD.id} until 2026-12-09T12:00:00.000Z`,
		});
		expect(launch.calls).toHaveLength(1);
		expect(launch.calls[0]).toMatch(/^enter x band development run /);
	});

	it("refuses a run Relay refuses", async () => {
		const launch = recordingLauncher((id) => ({ state: "refused", id, code: "CAPACITY" }));
		const { code, out } = await invoke(launch);
		expect(code).toBe(2);
		expect(out).toMatchObject({ reason: "refused", detail: "quiet-host: CAPACITY" });
	});

	it("leaves an admitted launch whatever the run's end, and reports it", async () => {
		const launch = recordingLauncher((id) => ({ state: "admitted", id }));
		const { out } = await invoke(launch);
		const id = launch.calls[0].split(" ")[1];
		expect(launch.calls).toEqual([expect.stringMatching(/^enter /), `leave ${id}`]);
		expect(out.launch).toEqual({ id, state: "admitted", leave: "ended: left" });
	});

	it("asks nothing of Relay for invalid input or the read-only commands", async () => {
		const launch = recordingLauncher();
		expect((await invoke(launch, ["run", "--autonomy", "relative"])).code).toBe(2);
		expect((await invoke(launch, ["inspect", "01JZ0000000000000000000000"])).code).not.toBe(7);
		expect(launch.calls).toEqual([]);
	});
});
