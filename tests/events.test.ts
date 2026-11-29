import { appendFileSync, readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import { tmpDir } from "./helpers/tmp.ts";

const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

describe("EventLog", () => {
	it("keeps the execution prefix intact while durably appending retry records after ended", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		log.append("created");
		log.append("ended", { reason: "completed" });
		const prefix = readFileSync(log.path);
		log.append("retry-authorized", { decision: { id: "retry-A" }, digest: "a".repeat(64) });
		log.append("retry-published", { reference: { id: "retry-A" } });
		expect(readFileSync(log.path).subarray(0, prefix.length)).toEqual(prefix);
		expect(new EventLog(log.path).read().events.map((e) => e.type)).toEqual([
			"created",
			"ended",
			"retry-authorized",
			"retry-published",
		]);
	});
	it("appends one JSON line per event with type and at first", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		log.append("created", { item: { ref: "tst-1" } });
		log.append("state", { state: "working" });
		const lines = readFileSync(log.path, "utf8").trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(Object.keys(JSON.parse(lines[0]))).toEqual(["type", "at", "item"]);
		expect(log.read().events.map((e) => e.type)).toEqual(["created", "state"]);
	});
	it("refuses fields that would overwrite type or at", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		expect(() => log.append("x", { type: "y" })).toThrow(/reserved/);
	});
	it("finishes short writes before returning", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		const writeSync = fs.writeSync;
		let writes = 0;
		const spy = vi.spyOn(fs, "writeSync").mockImplementation((fd, data, offset) => {
			writes++;
			const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array);
			const start = typeof offset === "number" ? offset : 0;
			return writeSync(fd, bytes.subarray(start, start + 3));
		});
		syncBuiltinESMExports();
		try {
			const event = log.append("created", { item: { ref: "tst-1" } });
			expect(writes).toBeGreaterThan(1);
			expect(readFileSync(log.path, "utf8")).toBe(`${JSON.stringify(event)}\n`);
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});
	it("fails if a write makes no progress", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		const spy = vi.spyOn(fs, "writeSync").mockReturnValue(0);
		syncBuiltinESMExports();
		try {
			expect(() => log.append("created")).toThrow(/write.*progress/i);
			expect(readFileSync(log.path, "utf8")).toBe("");
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});
	it("drops a torn last line and says so", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		log.append("created");
		appendFileSync(log.path, '{"type":"sta');
		const { events, tornTail } = log.read();
		expect(events.map((e) => e.type)).toEqual(["created"]);
		expect(tornTail).toBe(true);
	});
	it("refuses to append onto a torn tail, and appends cleanly once it is repaired", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		log.append("created");
		appendFileSync(log.path, '{"type":"sta');
		expect(() => log.append("state")).toThrow(/torn last line/);
		expect(log.repairTornTail()).toBe('{"type":"sta');
		expect(log.repairTornTail()).toBeNull();
		log.append("state", { state: "working" });
		expect(log.read()).toEqual({
			events: [expect.objectContaining({ type: "created" }), expect.objectContaining({ type: "state" })],
			tornTail: false,
		});
	});
	it("fails on a corrupt complete line", () => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		appendFileSync(log.path, "not json\n");
		expect(() => log.read()).toThrow(/events.jsonl:1: not a JSON event/);
	});
	it.each([
		["null", "null"],
		["array", "[]"],
		["missing type", '{"at":"2026-10-14T00:00:00.000Z"}'],
		["missing at", '{"type":"created"}'],
		["wrong type", '{"type":1,"at":"2026-10-14T00:00:00.000Z"}'],
		["wrong at", '{"type":"created","at":1}'],
	])("rejects a complete %s record", (_shape, json) => {
		const log = new EventLog(join(tmpDir(), "events.jsonl"));
		appendFileSync(log.path, `${json}\n`);
		expect(() => log.read()).toThrow(/events.jsonl:1: not a JSON event/);
	});
	it("reads a missing file as no events", () => {
		expect(new EventLog(join(tmpDir(), "none.jsonl")).read()).toEqual({
			events: [],
			tornTail: false,
		});
	});
});
