import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { relayEnv } from "../src/environment.ts";
import { enterLaunch, leaveLaunch } from "../src/quiet-host.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** A fake `relay` that logs its argv and answers with a fixed stdout and exit code. */
function fakeRelay(stdout: string, code: number, stderr = ""): { bin: string; argv: () => string[] } {
	const dir = tmpDir("band-relay-");
	const bin = join(dir, "relay");
	const log = join(dir, "argv.json");
	writeFileSync(
		bin,
		`#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exit(${code});
`,
	);
	chmodSync(bin, 0o755);
	return { bin, argv: () => JSON.parse(readFileSync(log, "utf8")) };
}

const env = (dir = "") => ({ PATH: dir, HOME: tmpDir("band-home-") });
const hold = { id: "4f1c9a7e-0000-4000-8000-00000000abcd", expiresAt: 1_800_000_000_000 };

describe("enterLaunch", () => {
	it("passes the launch id, launcher pid and label, and reads an admitted reply", async () => {
		const dir = tmpDir("band-relay-");
		const bin = join(dir, "relay");
		writeFileSync(
			bin,
			`#!${process.execPath}
const a = process.argv.slice(2);
require("node:fs").writeFileSync(${JSON.stringify(join(dir, "argv.json"))}, JSON.stringify(a));
process.stdout.write(JSON.stringify({ state: "admitted", id: a[2] }) + "\\n");
`,
		);
		chmodSync(bin, 0o755);
		const a = await enterLaunch({ relayBin: bin, env: env(), pid: 4242 }, "band run tst-000001");
		expect(a).toMatchObject({ state: "admitted" });
		expect(JSON.parse(readFileSync(join(dir, "argv.json"), "utf8"))).toEqual([
			"quiet-host",
			"enter",
			a.id,
			"--pid",
			"4242",
			"--label",
			"band run tst-000001",
		]);
	});

	it("sends Relay a label within its limit: no control characters, at most 256 bytes, whole characters", async () => {
		const r = fakeRelay(JSON.stringify({ state: "unknown" }), 5);
		await enterLaunch(
			{ relayBin: r.bin, env: env(), pid: 1 },
			`band science-action resume /tmp/\u0007x/${"é".repeat(300)}`,
		);
		const label = r.argv()[6];
		expect(Buffer.byteLength(label)).toBeLessThanOrEqual(256);
		expect(label).toMatch(/^band science-action resume \/tmp\/x\/é+$/);
	});

	it("leaves a cancelled launch once when its fate is unknown", async () => {
		const dir = tmpDir("band-relay-");
		const bin = join(dir, "relay");
		writeFileSync(
			bin,
			`#!${process.execPath}
const a = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(join(dir, "calls"))}, a.slice(0, 3).join(" ") + "\\n");
if (a[1] === "enter") { process.stdout.write(JSON.stringify({ state: "cancelled", leave: "unknown" })); process.exit(4); }
process.stdout.write(JSON.stringify({ state: "ended", end: "left" }));
`,
		);
		chmodSync(bin, 0o755);
		const a = await enterLaunch({ relayBin: bin, env: env(), pid: 1 }, "x");
		expect(a.state).toBe("cancelled");
		expect(readFileSync(join(dir, "calls"), "utf8")).toBe(`quiet-host enter ${a.id}\nquiet-host leave ${a.id}\n`);
	});

	it("finds relay on PATH when no executable is given", async () => {
		const r = fakeRelay(JSON.stringify({ state: "held", holds: [hold] }), 3);
		const a = await enterLaunch({ relayBin: null, env: env(join(r.bin, "..")), pid: 1 }, "x");
		expect(a).toMatchObject({ state: "held", holds: [hold] });
	});

	it.each([
		["refused", { state: "refused", code: "CAPACITY" }, 1, { state: "refused", code: "CAPACITY" }],
		["ended", { state: "ended", end: "left" }, 1, { state: "refused", code: "ENDED:left" }],
		["cancelled", { state: "cancelled", leave: "not admitted" }, 4, { state: "cancelled" }],
		["unknown", { state: "unknown" }, 5, { state: "unknown", cause: "relay could not tell whether a hold is active" }],
	])("reads a %s reply", async (_name, reply, code, expected) => {
		const r = fakeRelay(JSON.stringify(reply), code);
		expect(await enterLaunch({ relayBin: r.bin, env: env(), pid: 1 }, "x")).toMatchObject(expected);
	});

	it("reads a missing relay as unknown", async () => {
		const a = await enterLaunch({ relayBin: null, env: env(tmpDir("band-empty-")), pid: 1 }, "x");
		expect(a).toMatchObject({ state: "unknown", cause: "relay executable not found" });
	});

	it("reads a relay without launch admission as unknown, naming its error", async () => {
		const r = fakeRelay("", 2, 'relay: unknown command "quiet-host"\n');
		const a = await enterLaunch({ relayBin: r.bin, env: env(), pid: 1 }, "x");
		expect(a).toMatchObject({ state: "unknown" });
		expect(a.state === "unknown" && a.cause).toBe(
			'relay quiet-host enter exited 2 without a reply: relay: unknown command "quiet-host"',
		);
	});

	it.each([
		["an exit that contradicts the state", JSON.stringify({ state: "held", holds: [hold] }), 0],
		["a held reply without holds", JSON.stringify({ state: "held", holds: [] }), 3],
		["an admitted reply for another id", JSON.stringify({ state: "admitted", id: "other" }), 0],
	])("never starts or withholds on %s: it is unknown", async (_name, out, code) => {
		const r = fakeRelay(out, code);
		expect(await enterLaunch({ relayBin: r.bin, env: env(), pid: 1 }, "x")).toMatchObject({ state: "unknown" });
	});
});

describe("leaveLaunch", () => {
	it.each([
		[{ state: "ended", end: "left" }, 0, "ended: left"],
		[{ state: "refused", code: "NOT_FOUND" }, 1, "not admitted"],
		[{ state: "refused", code: "INVALID_INPUT" }, 1, "refused: INVALID_INPUT"],
		[{ state: "unknown" }, 5, "unknown: relay quiet-host leave replied unknown with exit 5"],
	])("reports %j as %s", async (reply, code, expected) => {
		const r = fakeRelay(JSON.stringify(reply), code);
		expect(await leaveLaunch({ relayBin: r.bin, env: env(), pid: 1 }, "launch-id")).toBe(expected);
		expect(r.argv()).toEqual(["quiet-host", "leave", "launch-id"]);
	});

	it("reports a missing relay as unknown", async () => {
		expect(await leaveLaunch({ relayBin: null, env: env(tmpDir("band-empty-")), pid: 1 }, "x")).toBe(
			"unknown: relay executable not found",
		);
	});
});

describe("relayEnv", () => {
	it("keeps Relay's state-directory override and drops other variables", () => {
		expect(relayEnv({ PATH: "/bin", HOME: "/h", RELAY_STATE_DIR: "/s", SECRET: "x" })).toEqual({
			PATH: "/bin",
			HOME: "/h",
			RELAY_STATE_DIR: "/s",
		});
	});
});
