import { describe, expect, it } from "vitest";
import { scienceActionMain } from "../src/commands/science-action.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { tmpDir } from "./helpers/tmp.ts";

const HOLD = { id: "4f1c9a7e-0000-4000-8000-00000000abcd", expiresAt: Date.UTC(2026, 11, 9, 12) };

describe("band science-action under quiet-host launch admission", () => {
	it("withholds a held operation before touching the conversation", async () => {
		const launch = recordingLauncher(() => ({ state: "held", id: "x", holds: [HOLD] }));
		const dir = tmpDir("band-science-");
		expect(await scienceActionMain(["resume", dir], launch)).toEqual({
			state: "held",
			detail: `quiet-host-held: ${HOLD.id} until 2026-12-09T12:00:00.000Z`,
		});
		expect(launch.calls).toEqual([`enter x band science-action resume ${dir}`]);
	});

	it("refuses an operation Relay refuses", async () => {
		const launch = recordingLauncher((id) => ({ state: "refused", id, code: "CAPACITY" }));
		expect(await scienceActionMain(["resume", tmpDir("band-science-")], launch)).toEqual({
			state: "refused",
			check: "quiet-host",
			detail: "CAPACITY",
		});
		expect(launch.calls).toHaveLength(1);
	});

	it("leaves an admitted launch when the operation fails", async () => {
		const launch = recordingLauncher((id) => ({ state: "admitted", id }));
		await expect(scienceActionMain(["resume", tmpDir("band-science-")], launch)).rejects.toThrow();
		const id = launch.calls[0].split(" ")[1];
		expect(launch.calls.at(-1)).toBe(`leave ${id}`);
		expect(launch.calls).toHaveLength(2);
	});
});
