import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { messageOf, reportTerminalAttempt } from "../src/reporting.ts";
import { tmpDir } from "./helpers/tmp.ts";

function fixture() {
	const a = createAttempt(tmpDir(), {});
	const reportPath = join(tmpDir(), "report.md");
	return { a, reportPath, types: () => a.log.read().events.map((e) => e.type) };
}

describe("reportTerminalAttempt", () => {
	it("writes the task, sweeps, and leaves the final report naming the ending", async () => {
		const { a, reportPath, types } = fixture();
		const calls: string[] = [];
		try {
			const r = await reportTerminalAttempt({
				attempt: a,
				reportPath,
				ended: "completed",
				writeTask: async () => {
					calls.push("write");
				},
				stopUnits: async () => {
					calls.push("stop");
				},
			});
			expect(r).toEqual({ ok: true });
			expect(calls).toEqual(["write", "stop"]);
			expect(types()).toContain("state");
			expect(types()).not.toContain("error");
			expect(readFileSync(reportPath, "utf8")).toContain("completed");
		} finally {
			a.lock.release();
		}
	});

	it("sweeps after a failed task write and reports it unfinished with exit 4", async () => {
		const { a, reportPath, types } = fixture();
		let swept = false;
		try {
			const r = await reportTerminalAttempt({
				attempt: a,
				reportPath,
				ended: "completed",
				writeTask: async () => {
					throw new AggregateError([new Error("note refused"), new Error("log full")], "source write failed");
				},
				stopUnits: async () => {
					swept = true;
				},
			});
			expect(swept).toBe(true);
			expect(r).toEqual({ ok: false, exitCode: 4, detail: "source write failed: note refused; log full" });
			expect(types()).toContain("error");
			expect(readFileSync(reportPath, "utf8")).toContain("a write to the task failed");
		} finally {
			a.lock.release();
		}
	});

	it("records a failed unfinished-report rewrite in the detail instead of dropping it", async () => {
		const { a, reportPath } = fixture();
		try {
			const r = await reportTerminalAttempt({
				attempt: a,
				reportPath,
				ended: "completed",
				writeTask: async () => {},
				stopUnits: async () => {
					// The preliminary report exists; turning its path into a directory makes the rewrite fail.
					rmSync(reportPath);
					mkdirSync(reportPath);
					throw new Error("scope stop failed");
				},
			});
			expect(r.ok).toBe(false);
			if (r.ok) return;
			expect(r.exitCode).toBe(5);
			expect(r.detail).toMatch(/^scope stop failed; .*EISDIR/);
			expect(a.log.read().events.find((e) => e.type === "cleanup-failed")).toMatchObject({
				detail: "scope stop failed",
			});
		} finally {
			a.lock.release();
		}
	});
});

describe("messageOf", () => {
	it("names every cause of a nested AggregateError", () => {
		expect(
			messageOf(new AggregateError([new Error("a"), new AggregateError([new Error("b")], "inner")], "outer")),
		).toBe("outer: a; inner: b");
		expect(messageOf("plain")).toBe("plain");
	});
});
