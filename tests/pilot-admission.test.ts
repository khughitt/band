import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	admitAttempt,
	admitTask,
	attemptReserve,
	expectedCharge,
	spentFrom,
	taskReserve,
} from "../scripts/pilot/admission.ts";
import {
	BASELINE,
	type Model,
	WORKERS,
	loadManifest,
	newManifest,
	order,
	saveManifest,
} from "../scripts/pilot/manifest.ts";
import { keyUsage } from "../scripts/pilot/openrouter.ts";
import { pilotLocations, portableJson } from "../scripts/pilot/paths.ts";
import { tmpDir } from "./helpers/tmp.ts";

const [W1, W2, W3, W4] = WORKERS;
const none = new Map<Model, number[]>();

describe("the Williams square", () => {
	it("puts each model first once per four rows and each ordered pair adjacent once", () => {
		const rows = [0, 1, 2, 3].map(order);
		expect(rows.map((r) => r[0])).toEqual([W1, W2, W3, W4]);
		const pairs = rows.flatMap((r) => [0, 1, 2].map((k) => `${r[k]}>${r[k + 1]}`));
		expect(new Set(pairs).size).toBe(12);
		expect(order(4)).toEqual(order(0));
	});
});

describe("manifest", () => {
	const locations = pilotLocations({}, { HOME: "/tmp/operator", XDG_STATE_HOME: "/tmp/state" });
	it("creates and atomically saves a loadable round-one manifest", () => {
		const path = join(tmpDir(), "manifest.json");
		const manifest = newManifest(42, new Date("2026-10-15T12:00:00Z"));
		expect(manifest).toEqual({
			round: 1,
			startedAt: "2026-10-15T12:00:00.000Z",
			seed: 42,
			approvedAt: null,
			keyUsageAtStart: null,
			candidates: [],
			tasks: [],
			attempts: [],
		});
		saveManifest(path, manifest, locations);
		expect(loadManifest(path, locations)).toEqual(manifest);
		expect(readFileSync(path, "utf8")).toContain('"round": 1');
	});

	it("rejects a round that is not a positive integer, or missing collections", () => {
		const path = join(tmpDir(), "manifest.json");
		for (const round of [0, 1.5, "2"]) {
			writeFileSync(path, portableJson({ ...newManifest(42, new Date()), round }, locations));
			expect(() => loadManifest(path, locations)).toThrow(`${path}: not a pilot manifest`);
		}
		writeFileSync(path, portableJson({ ...newManifest(42, new Date()), tasks: null }, locations));
		expect(() => loadManifest(path, locations)).toThrow(`${path}: not a pilot manifest`);
		writeFileSync(path, portableJson({ ...newManifest(42, new Date()), round: 2 }, locations));
		expect(loadManifest(path, locations).round).toBe(2);
	});
});

describe("reserves", () => {
	it("reserves 1.75 for a cheap attempt and 2.75 for the baseline", () => {
		expect(attemptReserve(W1)).toBe(1.75);
		expect(attemptReserve(BASELINE)).toBe(2.75);
	});
	it("expects 1.5 times the largest observed charge, else the reserve", () => {
		expect(expectedCharge(W1, none)).toBe(1.75);
		expect(expectedCharge(W1, new Map([[W1, [0.1, 0.2]]]))).toBeCloseTo(0.3);
	});
	it("takes the worst position of the task's own order", () => {
		// Nothing observed, baseline last: 3 × 1.75 + 2.75.
		expect(taskReserve([W1, W2, W3, BASELINE], none)).toBe(8);
		const seen = new Map<Model, number[]>([
			[W1, [0.1]],
			[W2, [0.1]],
			[W3, [0.1]],
			[W4, [0.5]],
		]);
		// Baseline last: 0.15 × 3 + 2.75 = 3.2; at position 3, 0.15 × 2 + 1.75 = 2.05.
		expect(taskReserve([W1, W2, W3, BASELINE], seen)).toBeCloseTo(3.2);
		// Baseline first: max(2.75, 0.75 + 1.75, 0.75 + 0.15 + 1.75, 0.75 + 0.3 + 1.75) = 2.8.
		expect(taskReserve([BASELINE, W1, W2, W3], seen)).toBeCloseTo(2.8);
	});
});

describe("admission", () => {
	it("admits a task only when the whole set fits under the cap with the margin", () => {
		expect(admitTask(6.5, [W1, W2, W3, BASELINE], none)).toMatchObject({ ok: true });
		expect(admitTask(6.51, [W1, W2, W3, BASELINE], none)).toMatchObject({ ok: false });
	});
	it("admits an attempt only when its reserve fits, refusing even a sub-cent excess", () => {
		expect(admitAttempt(11.75, BASELINE)).toMatchObject({ ok: true });
		expect(admitAttempt(11.754, BASELINE)).toMatchObject({ ok: false });
		expect(admitAttempt(11.76, BASELINE)).toMatchObject({ ok: false });
		expect(admitAttempt(12.75, W1)).toMatchObject({ ok: true });
		// Floating noise is not an excess: 0.1 + 0.2 spent is 0.30000000000000004.
		expect(admitAttempt(0.1 + 0.2 + 11.45, BASELINE)).toMatchObject({ ok: true });
	});
	it("takes the larger of the catalog tally and the key's usage", () => {
		expect(spentFrom(3.2, 3.5)).toBe(3.5);
		expect(spentFrom(3.2, null)).toBe(3.2);
	});
});

describe("keyUsage", () => {
	it("reads the key's usage and refuses failed or malformed answers", async () => {
		const ok = (async () => new Response(JSON.stringify({ data: { usage: 1.25, limit: 15 } }))) as typeof fetch;
		expect(await keyUsage("k", ok)).toBe(1.25);
		const denied = (async () => new Response("no", { status: 401 })) as typeof fetch;
		await expect(keyUsage("k", denied)).rejects.toThrow(/401/);
		const odd = (async () => new Response(JSON.stringify({ data: {} }))) as typeof fetch;
		await expect(keyUsage("k", odd)).rejects.toThrow(/usage/);
		const negative = (async () => new Response(JSON.stringify({ data: { usage: -1 } }))) as typeof fetch;
		await expect(keyUsage("k", negative)).rejects.toThrow(/usage/);
	});
});
