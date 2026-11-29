import { afterEach, describe, expect, it } from "vitest";
import { bandEnv } from "../src/environment.ts";
import { PiSession, isTextDelta, lfRecords, piArgv, raceDeadline, withinMs } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { fakeSession } from "./helpers/fake-pi.ts";

const sessions: PiSession[] = [];
afterEach(async () => {
	const results = await Promise.allSettled(
		sessions.splice(0).map(async (s) => {
			s.closeInput();
			await s.running.stop();
			await s.running.done;
		}),
	);
	const failures = results.filter((r) => r.status === "rejected");
	if (failures.length)
		throw new AggregateError(
			failures.map((r) => r.reason),
			"fake pi cleanup failed",
		);
});

describe("isTextDelta", () => {
	it("accepts only actual nonempty assistant text deltas", () => {
		expect(isTextDelta({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Once" } })).toBe(
			true,
		);
		for (const event of [
			{ type: "turn_end", assistantMessageEvent: { type: "text_delta", delta: "Once" } },
			...["text_start", "toolcall_delta", "thinking_delta"].map((type) => ({
				type: "message_update",
				assistantMessageEvent: { type, delta: "Once" },
			})),
			...["", null, 3, undefined].map((delta) => ({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta },
			})),
			...[null, [], "text_delta", undefined].map((assistantMessageEvent) => ({
				type: "message_update",
				assistantMessageEvent,
			})),
		])
			expect(isTextDelta(event)).toBe(false);
	});
});

describe("lfRecords", () => {
	it("splits on LF only, keeps U+2028 inside a record, strips CR", () => {
		const got: string[] = [];
		const feed = lfRecords((l) => got.push(l));
		feed(Buffer.from('{"a":"x\u2028y"}\r\n{"b"'));
		feed(Buffer.from(":1}\n"));
		expect(got).toEqual(['{"a":"x\u2028y"}', '{"b":1}']);
	});
	it("keeps a multi-byte character split across chunks intact", () => {
		const got: string[] = [];
		const feed = lfRecords((l) => got.push(l));
		const bytes = Buffer.from('{"t":"é"}\n');
		feed(bytes.subarray(0, 7));
		feed(bytes.subarray(7));
		expect(got).toEqual(['{"t":"é"}']);
	});
});

describe("PiSession against the fake", () => {
	it.each([
		"not json",
		"null",
		"3",
		"true",
		"[]",
		"{}",
		'{"type":3}',
		'{"type":"response","id":"band-1"}',
		'{"type":"response","id":"band-1","command":"get_state","success":"yes"}',
	])("rejects pending and subsequent work on malformed RPC %s", async (frame) => {
		const s = fakeSession({ turns: [], protocolFrame: frame, protocolAt: "startup" });
		sessions.push(s);
		expect(await raceDeadline(s.state(), 500)).toMatchObject({
			kind: "rejected",
			error: expect.stringContaining("pi protocol failed"),
		});
		await expect(s.stats()).rejects.toThrow("pi protocol failed");
	});
	it("correlates responses by id and streams events", async () => {
		const s = fakeSession({ turns: [{ tokens: 10, cost: 0.01 }] });
		sessions.push(s);
		const seen: string[] = [];
		s.onEvent((e) => seen.push(e.type));
		const r = await s.prompt("hi");
		expect(r).toMatchObject({
			id: "band-1",
			success: true,
			data: { disposition: "started" },
		});
		await new Promise<void>((res) => {
			const off = s.onEvent((e) => {
				if (e.type === "agent_settled") {
					off();
					res();
				}
			});
		});
		const st = await s.stats();
		expect(st.data?.tokens?.total).toBe(10);
		expect(seen).toContain("turn_end");
		s.closeInput();
		expect((await s.running.done).code).toBe(0);
	});
	it("rejects new commands as soon as pi exits", async () => {
		const s = fakeSession({
			turns: [{ tokens: 1, cost: 0 }],
			exitAfterTurns: 1,
			ignoreAbort: true,
		});
		sessions.push(s);
		await s.prompt("go");
		const exit = new Promise<void>((resolve) => s.running.child.once("exit", resolve));
		await exit;
		await expect(s.command({ type: "get_state" })).rejects.toThrow(/pi exited/);
	});
	it("rejects a pending command when spawning pi fails", async () => {
		const s = PiSession.start(plainSpawner, {
			unit: "missing-pi",
			argv: ["/no/such/pi"],
			env: bandEnv(process.env),
			cwd: "/",
			output: "pipe",
		});
		sessions.push(s);
		await expect(raceDeadline(s.command({ type: "get_state" }), 500)).resolves.toMatchObject({
			kind: "rejected",
		});
	});
	it("attaches to a run whose stdout has already ended", async () => {
		const running = plainSpawner({
			unit: "finished-pi",
			argv: ["true"],
			env: bandEnv(process.env),
			cwd: "/",
			output: "pipe",
		});
		const stdoutClosed = new Promise<void>((resolve) => running.child.stdout?.once("close", resolve));
		await new Promise<void>((resolve) => running.child.once("exit", () => resolve()));
		await stdoutClosed;
		const s = PiSession.attach(running);
		sessions.push(s);
		expect(await raceDeadline(s.drained, 100)).toMatchObject({ kind: "value" });
		await expect(s.command({ type: "get_state" })).rejects.toThrow(/pi exited/);
	});
	it("rejects a command when pi closes stdin asynchronously", async () => {
		const s = PiSession.start(plainSpawner, {
			unit: "closed-pi-stdin",
			argv: ["sh", "-c", `exec 0<&-; printf '{"type":"stdin-closed"}\\n'; sleep 10`],
			env: bandEnv(process.env),
			cwd: "/",
			output: "pipe",
		});
		sessions.push(s);
		const stdinClosed = new Promise<void>((resolve) => {
			const off = s.onEvent((e) => {
				if (e.type === "stdin-closed") {
					off();
					resolve();
				}
			});
		});
		const stdinError = new Promise<Error>((resolve) => s.running.child.stdin?.once("error", resolve));
		await stdinClosed;
		const command = s.command({ type: "get_state" });
		const outcome = raceDeadline(command, 500);
		const error = await stdinError;
		expect(await outcome).toMatchObject({ kind: "rejected", error: expect.stringMatching(/EPIPE/) });
		expect(error.message).toMatch(/EPIPE/);
	});
	it("rejects a command written after closeInput closes stdin", async () => {
		const s = PiSession.start(plainSpawner, {
			unit: "closed-pi-input",
			argv: ["/bin/sleep", "10"],
			env: bandEnv(process.env),
			cwd: "/",
			output: "pipe",
		});
		sessions.push(s);
		await new Promise<void>((resolve, reject) => {
			s.running.child.once("spawn", resolve);
			s.running.child.once("error", reject);
		});
		const inputFinished = new Promise<void>((resolve) => s.running.child.stdin?.once("finish", resolve));
		s.closeInput();
		expect(await raceDeadline(inputFinished, 500)).toMatchObject({ kind: "value" });
		expect(s.running.child.stdin?.closed).toBe(true);
		const command = s.command({ type: "get_state" });
		const outcome = await raceDeadline(command, 500);
		expect(outcome).toMatchObject({ kind: "rejected", error: expect.stringMatching(/stdin.*closed/i) });
	});
});

describe("raceDeadline", () => {
	it("tells a value, a timeout and a rejection apart", async () => {
		expect(await raceDeadline(Promise.resolve(1), 100)).toEqual({
			kind: "value",
			value: 1,
		});
		expect(await raceDeadline(new Promise(() => {}), 30)).toEqual({
			kind: "timeout",
		});
		expect(await raceDeadline(Promise.reject(new Error("pi exited: x")), 100)).toEqual({
			kind: "rejected",
			error: "pi exited: x",
		});
	});
});

describe("withinMs", () => {
	it("resolves the value in time, and null after the deadline or on rejection", async () => {
		expect(await withinMs(Promise.resolve(3), 100)).toBe(3);
		expect(await withinMs(new Promise(() => {}), 50)).toBeNull();
		expect(await withinMs(Promise.reject(new Error("x")), 50)).toBeNull();
	});
});

describe("piArgv", () => {
	it("passes the grant's model, tools and the fixed flags", () => {
		expect(
			piArgv({
				pi: "pi",
				provider: "zai",
				model: "glm-x",
				thinking: "medium",
				tools: ["read", "bash"],
				sessionDir: "/s",
				extra: ["--no-context-files"],
			}),
		).toEqual([
			"pi",
			"--mode",
			"rpc",
			"--provider",
			"zai",
			"--model",
			"glm-x",
			"--thinking",
			"medium",
			"--tools",
			"read,bash",
			"--session-dir",
			"/s",
			"--no-approve",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-context-files",
		]);
	});

	it("passes --no-tools instead of an empty --tools for an empty tool list", () => {
		const argv = piArgv({
			pi: "pi",
			provider: "zai",
			model: "glm-x",
			thinking: "medium",
			tools: [],
			sessionDir: "/s",
			extra: ["--no-mcp"],
		});
		expect(argv).toContain("--no-tools");
		expect(argv).not.toContain("--tools");
		expect(argv).toEqual([
			"pi",
			"--mode",
			"rpc",
			"--provider",
			"zai",
			"--model",
			"glm-x",
			"--thinking",
			"medium",
			"--no-tools",
			"--session-dir",
			"/s",
			"--no-approve",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-mcp",
		]);
	});
});
