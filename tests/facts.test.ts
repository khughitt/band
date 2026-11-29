import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bandEnv } from "../src/environment.ts";
import { type FactEntry, checkFacts, harnessFactsReader, piVersion } from "../src/facts.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { tmpDir } from "./helpers/tmp.ts";

const entry = (fact: string, value: unknown, over: Partial<FactEntry> = {}): FactEntry => ({
	fact,
	harness: "pi",
	type: Array.isArray(value) ? "set" : "boolean",
	status: "probed",
	value,
	version: "1.1.0",
	...over,
});
const facts: Record<string, FactEntry> = {
	"headless-controls": entry("headless-controls", ["abort", "fork", "prompt", "session-id", "steer"]),
	"usage-reported": entry("usage-reported", ["cost", "tokens"]),
	"mcp-stdio": entry("mcp-stdio", true),
};
const reader =
	(over: Record<string, FactEntry | null> = {}) =>
	async (f: string) =>
		f in over ? over[f] : (facts[f] ?? null);

describe("checkFacts", () => {
	it("passes when every required fact is probed for the installed version", async () => {
		const r = await checkFacts("1.1.0", false, reader());
		expect(r.ok && r.checked.map((e) => e.fact)).toEqual(["headless-controls", "usage-reported"]);
	});
	it("refuses a fact recorded for another version", async () => {
		const r = await checkFacts("1.2.0", false, reader());
		expect(r).toMatchObject({ ok: false, detail: "headless-controls: recorded for 1.1.0, installed 1.2.0" });
	});
	it("refuses an unknown status, a missing fact, and a set lacking a member", async () => {
		expect(
			await checkFacts(
				"1.1.0",
				false,
				reader({ "usage-reported": entry("usage-reported", ["tokens"], { status: "unknown" }) }),
			),
		).toMatchObject({ ok: false, detail: "usage-reported: status unknown" });
		expect(await checkFacts("1.1.0", false, reader({ "headless-controls": null }))).toMatchObject({
			ok: false,
			detail: "headless-controls: missing",
		});
		expect(
			await checkFacts("1.1.0", false, reader({ "usage-reported": entry("usage-reported", ["tokens"]) })),
		).toMatchObject({ ok: false, detail: "usage-reported: lacks cost" });
	});
	it("requires mcp-stdio only when MCP is granted", async () => {
		const r = await checkFacts("1.1.0", true, reader({ "mcp-stdio": null }));
		expect(r).toMatchObject({ ok: false, detail: "mcp-stdio: missing" });
	});
	it("refuses a fact entry with a different name", async () => {
		expect(
			await checkFacts("1.1.0", false, reader({ "headless-controls": entry("usage-reported", ["prompt", "abort"]) })),
		).toMatchObject({ ok: false, detail: "headless-controls: fact identity mismatch" });
	});
	it("refuses a fact entry from a different harness", async () => {
		expect(
			await checkFacts(
				"1.1.0",
				false,
				reader({ "headless-controls": entry("headless-controls", ["prompt", "abort"], { harness: "other" }) }),
			),
		).toMatchObject({ ok: false, detail: "headless-controls: harness other" });
	});
	it("refuses a fact entry with the wrong type", async () => {
		expect(
			await checkFacts(
				"1.1.0",
				false,
				reader({ "headless-controls": entry("headless-controls", ["prompt", "abort"], { type: "boolean" }) }),
			),
		).toMatchObject({ ok: false, detail: "headless-controls: type boolean" });
	});
});

describe("piVersion", () => {
	it("reads the version pi prints", async () => {
		expect(await piVersion(FAKE_PI, bandEnv(process.env))).toEqual({ ok: true, version: "1.1.0" });
	});
	it("refuses when pi fails", async () => {
		const r = await piVersion("/bin/false", bandEnv(process.env));
		expect(r.ok).toBe(false);
	});
});

describe("harnessFactsReader", () => {
	it("runs harness-facts get <fact> pi and parses its JSON", async () => {
		const bin = join(tmpDir(), "harness-facts");
		writeFileSync(
			bin,
			'#!/bin/sh\nprintf \'%s\\n\' \'{"fact":"headless-controls","harness":"pi","type":"set","status":"probed","value":["prompt","abort"],"version":"1.1.0"}\'\n',
		);
		chmodSync(bin, 0o755);
		const read = harnessFactsReader(bin, bandEnv(process.env));
		expect(await read("headless-controls")).toMatchObject({
			fact: "headless-controls",
			harness: "pi",
			value: ["prompt", "abort"],
		});
	});
	it("keeps malformed fact output visible", async () => {
		const bin = join(tmpDir(), "harness-facts");
		writeFileSync(bin, "#!/bin/sh\nprintf 'not-json\\n'\n");
		chmodSync(bin, 0o755);
		await expect(harnessFactsReader(bin, bandEnv(process.env))("headless-controls")).rejects.toThrow("invalid JSON");
	});
	it("keeps lookup diagnostics visible when harness-facts exits nonzero", async () => {
		const bin = join(tmpDir(), "harness-facts");
		writeFileSync(bin, "#!/bin/sh\nprintf 'undeclared fact\\n' >&2\nexit 2\n");
		chmodSync(bin, 0o755);
		await expect(harnessFactsReader(bin, bandEnv(process.env))("headless-controls")).rejects.toThrow(
			"exit 2: undeclared fact",
		);
	});
	it("kills and reaps a facts command after its deadline", async () => {
		const dir = tmpDir();
		const bin = join(dir, "harness-facts");
		const pidFile = join(dir, "pid");
		writeFileSync(
			bin,
			`#!/usr/bin/env node\nconst { writeFileSync } = require("node:fs");\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
		);
		chmodSync(bin, 0o755);
		const pending = harnessFactsReader(bin, { ...bandEnv(process.env), FACTS_TEST_PID: pidFile })("headless-controls");
		const safetyKill = setTimeout(() => {
			try {
				process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
			} catch {}
		}, 12_000);
		try {
			await expect(pending).rejects.toThrow("timed out after 10000 ms");
			const pid = Number(readFileSync(pidFile, "utf8"));
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			clearTimeout(safetyKill);
			await pending.catch(() => undefined);
		}
	}, 15_000);
	it("kills descendants holding inherited pipes and completes at the deadline", async () => {
		const dir = tmpDir();
		const bin = join(dir, "harness-facts");
		const parentFile = join(dir, "parent-pid");
		const childFile = join(dir, "child-pid");
		writeFileSync(
			bin,
			`#!/usr/bin/env node\nconst { writeFileSync } = require("node:fs");\nconst { spawn } = require("node:child_process");\nwriteFileSync(${JSON.stringify(parentFile)}, String(process.pid));\nspawn(process.execPath, ["-e", ${JSON.stringify(`const { writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(childFile)}, String(process.pid)); setInterval(() => {}, 1000);`)}], { stdio: "inherit" });\nsetInterval(() => {}, 1000);\n`,
		);
		chmodSync(bin, 0o755);
		const pending = harnessFactsReader(bin, bandEnv(process.env))("headless-controls");
		let safetyKilled = false;
		const safetyKill = setTimeout(() => {
			safetyKilled = true;
			for (const file of [parentFile, childFile]) {
				try {
					process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
				} catch {}
			}
		}, 13_000);
		const started = Date.now();
		try {
			await expect(pending).rejects.toThrow("timed out after 10000 ms");
			expect(Date.now() - started).toBeLessThan(12_500);
			expect(safetyKilled).toBe(false);
			const parentPid = Number(readFileSync(parentFile, "utf8"));
			const childPid = Number(readFileSync(childFile, "utf8"));
			expect(() => process.kill(parentPid, 0)).toThrow();
			let childState = "";
			try {
				childState = execFileSync("ps", ["-o", "stat=", "-p", String(childPid)], { encoding: "utf8" }).trim();
			} catch {}
			expect(childState === "" || childState.startsWith("Z")).toBe(true);
		} finally {
			clearTimeout(safetyKill);
			for (const file of [parentFile, childFile]) {
				try {
					process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
				} catch {}
			}
			await pending.catch(() => undefined);
		}
	}, 16_000);
});
