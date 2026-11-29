import type { ChildProcess } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PiEvent, PiSession, raceDeadline } from "../src/runtime/index.ts";
import { dollarStopArmed, modelMismatch, readUsage, runSession, stopUnprompted } from "../src/runtime/index.ts";
import type { Exit } from "../src/scopes.ts";
import { fakeSession as startFake } from "./helpers/fake-pi.ts";
import { tmpDir } from "./helpers/tmp.ts";
const owned: PiSession[] = [];
function fakeSession(script: object): PiSession {
	const s = startFake(script);
	owned.push(s);
	return s;
}
afterEach(async () => {
	await Promise.all(
		owned.splice(0).map(async (s) => {
			await s.running.stop().catch(() => {});
			await s.running.done.catch(() => {});
		}),
	);
	vi.useRealTimers();
});

function finalSession(
	final: { success: boolean; data?: object; error?: string },
	options: {
		hangText?: boolean;
		cleanupFailure?: boolean;
		exitAfterTurn?: boolean;
		stopFailure?: boolean;
		hangRun?: boolean;
		textEvents?: boolean;
	} = {},
): PiSession {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		stdin,
		stdout,
		stderr,
		exitCode: null as number | null,
		signalCode: null,
	});
	let end: (e: Exit) => void = () => {};
	let fail: (e: Error) => void = () => {};
	const done = new Promise<Exit>((r, j) => {
		end = r;
		fail = j;
	});
	const timers: ReturnType<typeof setTimeout>[] = [];
	const finish = () => {
		if (child.exitCode !== null) return;
		for (const timer of timers) clearTimeout(timer);
		child.exitCode = 0;
		child.emit("exit", 0, null);
		stdout.end();
		stderr.end();
		if (options.cleanupFailure) fail(new Error("scope-ended append failed"));
		else end({ code: 0, signal: null, timedOut: false, stopped: false });
	};
	const send = (rec: object) => {
		if (child.exitCode === null) stdout.write(`${JSON.stringify(rec)}\n`);
	};
	let calls = 0;
	stdin.on("end", finish);
	stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().trim().split("\n")) {
			const cmd = JSON.parse(line) as { id: string; type: string };
			if (cmd.type === "prompt") {
				if (options.textEvents)
					send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Once" } });
				send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
				timers.push(
					setTimeout(() => {
						send({ type: "turn_end", message: { role: "assistant", stopReason: "stop" }, toolResults: [] });
						if (!options.hangRun) {
							send({ type: "agent_settled", aborted: false });
							if (options.textEvents)
								send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } });
						}
					}, 10),
				);
			} else if (cmd.type === "get_session_stats") {
				calls++;
				send({
					id: cmd.id,
					type: "response",
					command: cmd.type,
					...(calls === 1 ? { success: true, data: { tokens: { total: 10 }, cost: 0.9 } } : final),
				});
				if (calls === 1 && options.exitAfterTurn) queueMicrotask(finish);
			} else if (cmd.type === "get_last_assistant_text" && options.hangText) {
				// Keep cleanup pending past the test's wall ceiling.
			} else send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { text: "done" } });
		}
	});
	const s = PiSession.attach({
		unit: "u",
		child: child as unknown as ChildProcess,
		done,
		stop: async () => {
			finish();
			if (options.stopFailure) throw new Error("scope stop failed");
		},
	});
	owned.push(s);
	return s;
}

const roomy = { tokens: 1e9, usd: 1e9, usdEnforced: true, wallMs: 20_000 };

describe("assistant update diagnostics", () => {
	const T0 = "2026-10-29T00:00:00.000Z";
	const T1 = "2026-10-29T00:00:01.000Z";
	const T2 = "2026-10-29T00:00:02.000Z";
	const good = { success: true, data: { tokens: { total: 10 }, cost: 0.9 } };
	function capture(s: PiSession) {
		let emit: (e: PiEvent) => void = () => {};
		const onEvent = s.onEvent.bind(s);
		s.onEvent = (fn) => {
			emit = fn;
			fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "before prompt" } });
			return onEvent(fn);
		};
		return (e: PiEvent) => emit(e);
	}
	const text = (delta: unknown): PiEvent => ({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta },
	});

	it("keeps fixed content-free buckets, role-filtered lifecycle and receipt times", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		const s = finalSession(good);
		const emit = capture(s);
		const prompt = s.prompt.bind(s);
		s.prompt = (brief) => {
			vi.setSystemTime(T1);
			emit({ type: "turn_start", credential: "RAW_DIAGNOSTIC_SENTINEL" });
			emit({ type: "turn_start" });
			for (const role of ["assistant", "user", "toolResult"])
				emit({ type: "message_start", message: { role, content: "RAW_DIAGNOSTIC_SENTINEL" } });
			emit({ type: "message_end", message: { role: "assistant" } });
			for (const type of [
				"start",
				"text_start",
				"text_end",
				"thinking_start",
				"thinking_delta",
				"thinking_end",
				"toolcall_start",
				"toolcall_delta",
				"toolcall_end",
				"unexpected",
			])
				emit({ type: "message_update", assistantMessageEvent: { type, delta: "RAW_DIAGNOSTIC_SENTINEL" } });
			emit(text("RAW_DIAGNOSTIC_SENTINEL"));
			emit(text(""));
			emit(text(12));
			emit({ type: "message_update", assistantMessageEvent: null });
			emit({ type: "message_update", assistantMessageEvent: [] });
			vi.setSystemTime(T2);
			emit(text("second"));
			return prompt(brief);
		};
		const r = await runSession(s, "b", roomy, { graceMs: 100 });
		const d = r.assistantUpdates;
		expect(d).toMatchObject({ promptedAt: T0, activeEndedAt: T2, observationEndedAt: T2, haltedAt: null });
		expect(d?.active.nonemptyText).toEqual({ count: 2, firstAt: T1, lastAt: T2 });
		expect(Object.fromEntries(Object.entries(d?.active ?? {}).map(([k, v]) => [k, v.count]))).toEqual({
			start: 1,
			nonemptyText: 2,
			textOther: 4,
			thinking: 3,
			toolcall: 3,
			other: 3,
			turnStart: 2,
			assistantMessageStart: 1,
			assistantMessageEnd: 1,
			turnEnd: 1,
		});
		expect(
			Object.values(d?.afterHalt ?? {}).every((v) => v.count === 0 && v.firstAt === null && v.lastAt === null),
		).toBe(true);
		expect(JSON.stringify(d)).not.toContain("RAW_DIAGNOSTIC_SENTINEL");
		const snapshot = JSON.stringify(d);
		emit(text("after removal"));
		expect(JSON.stringify(d)).toBe(snapshot);
	});

	it("captures synchronous halt flush and terminal receipts without giving them text-proof credit", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		const s = finalSession(good, { textEvents: true, hangRun: true });
		const emit = capture(s);
		const stop = s.running.stop;
		s.running.stop = async () => {
			vi.setSystemTime(T2);
			emit(text("halt flush"));
			emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
			emit({ type: "turn_end", message: { role: "assistant", stopReason: "aborted" } });
			emit({ type: "agent_settled", aborted: true });
			return stop();
		};
		const ac = new AbortController();
		let proofs = 0;
		const r = await runSession(s, "b", roomy, {
			graceMs: 100,
			signal: ac.signal,
			onTextDelta: () => {
				proofs++;
				ac.abort();
			},
		});
		expect(r.stop).toBe("cancelled");
		expect(proofs).toBe(1);
		expect(r.assistantUpdates).toMatchObject({
			haltedAt: T0,
			activeEndedAt: T0,
			observationEndedAt: T2,
			active: { nonemptyText: { count: 1 } },
			afterHalt: {
				nonemptyText: { count: 1, firstAt: T2, lastAt: T2 },
				assistantMessageEnd: { count: 1 },
				turnEnd: { count: 1 },
			},
		});
		expect(r.usageComplete).toBe(false);
		expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
	});

	it("ignores the settled gap but captures an effective late-meter halt while attached", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		const s = finalSession(good);
		const emit = capture(s);
		const abort = s.abort.bind(s);
		s.abort = () => {
			vi.setSystemTime(T2);
			emit(text("after halt"));
			return abort();
		};
		const onEvent = s.onEvent.bind(s);
		s.onEvent = (fn) =>
			onEvent((e) => {
				if (e.type === "agent_settled") vi.setSystemTime(T1);
				fn(e);
				if (e.type === "agent_settled") emit(text("settled gap"));
			});
		const r = await runSession(s, "b", { ...roomy, tokens: 5 }, { graceMs: 100 });
		expect(r.stop).toBe("limit:tokens");
		expect(r.assistantUpdates).toMatchObject({
			activeEndedAt: T1,
			haltedAt: T1,
			active: { nonemptyText: { count: 0 } },
			afterHalt: { nonemptyText: { count: 1 } },
		});
	});

	it("does not reattach when final metering halts after removal", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		const s = finalSession({ success: true, data: { tokens: { total: 200 }, cost: 0.9 } });
		const emit = capture(s);
		const stats = s.stats.bind(s);
		let calls = 0;
		s.stats = () => {
			if (++calls === 2) vi.setSystemTime(T2);
			return stats();
		};
		const abort = s.abort.bind(s);
		s.abort = () => {
			emit(text("after removal"));
			return abort();
		};
		const r = await runSession(s, "b", { ...roomy, tokens: 100 }, { graceMs: 100 });
		expect(r.assistantUpdates).toMatchObject({ activeEndedAt: T0, observationEndedAt: T0, haltedAt: T2 });
		expect(r.assistantUpdates?.afterHalt.nonemptyText.count).toBe(0);
	});

	it("returns prompted zero updates and fills end timestamps on refusal", async () => {
		const s = finalSession(good);
		s.prompt = async () => ({ type: "response", command: "prompt", success: false, error: "refused" });
		const r = await runSession(s, "b", roomy, { graceMs: 100 });
		expect(r.assistantUpdates).toMatchObject({
			promptedAt: expect.any(String),
			activeEndedAt: expect.any(String),
			observationEndedAt: expect.any(String),
			active: { nonemptyText: { count: 0, firstAt: null, lastAt: null } },
		});
	});
});

describe("text generation observations", () => {
	it("ignores text before prompt and after cancellation starts", async () => {
		const s = finalSession({ success: true }, { textEvents: true, hangRun: true });
		const original = s.onEvent.bind(s);
		let emit: (e: PiEvent) => void = () => {};
		s.onEvent = (fn) => {
			const off = original(fn);
			emit = fn;
			fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "early" } });
			return off;
		};
		const ac = new AbortController();
		let seen = 0;
		const result = await runSession(s, "b", roomy, {
			graceMs: 100,
			signal: ac.signal,
			onTextDelta: () => {
				seen++;
				ac.abort();
				emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stopping" } });
			},
		});
		expect(result.stop).toBe("cancelled");
		expect(seen).toBe(1);
	});
	it("observes text before prompt ACK but ignores a delta after settlement", async () => {
		const s = finalSession({ success: true, data: { tokens: { total: 10 }, cost: 0.9 } }, { textEvents: true });
		let seen = 0;
		const result = await runSession(s, "b", roomy, {
			graceMs: 100,
			onTextDelta: () => {
				seen++;
			},
		});
		expect(result.stop).toBe("settled");
		expect(seen).toBe(1);
	});
	it("delta callback failure owns cleanup", async () => {
		// This scripted peer would otherwise wait forever after its first streamed text.
		const peer = finalSession({ success: true }, { textEvents: true, hangRun: true });
		const ac = new AbortController();
		const failure = new Error("delta journal failed");
		await expect(
			runSession(peer, "b", roomy, {
				graceMs: 100,
				signal: ac.signal,
				onTextDelta: () => {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
		expect(peer.running.child.exitCode).toBe(0);
		expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
	});
	it("preserves delta callback and scope cleanup failures together", async () => {
		const s = finalSession({ success: true }, { textEvents: true, hangRun: true, cleanupFailure: true });
		let error: unknown;
		try {
			await runSession(s, "b", roomy, {
				graceMs: 100,
				onTextDelta: () => {
					throw new Error("delta journal failed");
				},
			});
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual([
			"delta journal failed",
			"scope-ended append failed",
		]);
	});
});

describe("readUsage", () => {
	it("accepts growing totals and a numeric cost", () => {
		expect(readUsage({ tokens: { total: 5 }, cost: 0.1 }, { tokens: 3, usd: 0 })).toEqual({
			ok: true,
			usage: { tokens: 5, usd: 0.1 },
		});
	});
	it("refuses a missing, negative or decreasing token total", () => {
		expect(readUsage({ tokens: {} }, null).ok).toBe(false);
		expect(readUsage({ tokens: { total: -1 } }, null).ok).toBe(false);
		expect(readUsage({ tokens: { total: 2 } }, { tokens: 3, usd: 0 }).ok).toBe(false);
	});
	it("marks a falling dollar total as unknown", () => {
		expect(readUsage({ tokens: { total: 5 }, cost: 0.01 }, { tokens: 3, usd: 0.9 })).toEqual({
			ok: true,
			usage: { tokens: 5, usd: null },
		});
	});
	it("keeps tokens but marks a bad cost as unknown", () => {
		expect(readUsage({ tokens: { total: 1 }, cost: Number.NaN }, null)).toEqual({
			ok: true,
			usage: { tokens: 1, usd: null },
		});
	});
});

describe("dollarStopArmed", () => {
	it("is false for a zero catalog cost or a subscription", () => {
		expect(dollarStopArmed({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, false)).toBe(false);
		expect(dollarStopArmed({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, true)).toBe(false);
		expect(dollarStopArmed({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, false)).toBe(true);
		expect(dollarStopArmed(undefined, false)).toBeNull();
	});
});

describe("unknown catalog pricing", () => {
	it.each([
		undefined,
		null,
		{},
		[],
		{ input: 0 },
		{ input: "0", output: 0, cacheRead: 0, cacheWrite: 0 },
		{ input: -1, output: 0, cacheRead: 0, cacheWrite: 0 },
		{ input: Number.NaN, output: 0, cacheRead: 0, cacheWrite: 0 },
		{ input: 0, output: Number.POSITIVE_INFINITY, cacheRead: 0, cacheWrite: 0 },
		{ input: 0, output: 0, cacheRead: -1, cacheWrite: 0 },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: "bad" },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: {} },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [null] },
		{
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			tiers: [{ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, inputTokensAbove: -1 }],
		},
		{
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			tiers: [{ input: 1, output: 0, cacheRead: Number.NaN, cacheWrite: 0, inputTokensAbove: 100 }],
		},
	])("refuses untrustworthy metadata %j", (cost) => {
		expect(dollarStopArmed(cost, false)).toBeNull();
		expect(dollarStopArmed(cost, true)).toBe(false);
	});
	it("arms the dollar stop for positive tier pricing even when the base catalog price is zero", () => {
		expect(
			dollarStopArmed(
				{
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					tiers: [{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 100 }],
				},
				false,
			),
		).toBe(true);
		expect(
			dollarStopArmed(
				{
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					tiers: [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 100 }],
				},
				false,
			),
		).toBe(false);
	});
});

describe("modelMismatch", () => {
	it("passes the granted model and names any other", () => {
		expect(modelMismatch({ provider: "zai", id: "glm-x" }, "zai/glm-x")).toBeNull();
		expect(modelMismatch({ provider: "zai", id: "glm-y" }, "zai/glm-x")).toBe(
			"pi selected zai/glm-y, the grant is zai/glm-x",
		);
		expect(modelMismatch(undefined, "zai/glm-x")).toBe("pi selected no model, the grant is zai/glm-x");
	});
	it("stopUnprompted ends the session as errored with the detail", async () => {
		const r = await stopUnprompted(fakeSession({ turns: [] }), "pi selected p/m, the grant is zai/glm-x");
		expect(r).toMatchObject({
			stop: "errored",
			detail: "pi selected p/m, the grant is zai/glm-x",
		});
	});
});

describe("final metering", () => {
	it.each([
		[
			"decreasing tokens",
			{ success: true, data: { tokens: { total: 9 }, cost: 0.9 } },
			"usage-unavailable",
			"token total fell from 10 to 9",
		],
		[
			"decreasing dollars",
			{ success: true, data: { tokens: { total: 10 }, cost: 0.8 } },
			"usage-unavailable",
			"cost unreadable",
		],
		["failed stats", { success: false, error: "no stats" }, "usage-unavailable", "stats call failed: no stats"],
		["missing tokens", { success: true, data: { cost: 0.9 } }, "usage-unavailable", "token total undefined"],
		["token ceiling", { success: true, data: { tokens: { total: 150 }, cost: 0.9 } }, "limit:tokens", undefined],
		["dollar ceiling", { success: true, data: { tokens: { total: 10 }, cost: 1.5 } }, "limit:usd", undefined],
	] as const)("validates and enforces %s in the final reading", async (_name, response, stop, detail) => {
		const r = await runSession(finalSession(response), "b", { ...roomy, tokens: 100, usd: 1 }, { graceMs: 100 });
		expect(r).toMatchObject({ stop, detail });
		if (stop === "limit:tokens") expect(r.overshoot).toEqual({ tokens: 50, usd: 0 });
		if (stop === "limit:usd") expect(r.overshoot).toEqual({ tokens: 0, usd: 0.5 });
	});
	it("keeps final dollars unknown after a fall when the dollar stop is not armed", async () => {
		const r = await runSession(
			finalSession({ success: true, data: { tokens: { total: 10 }, cost: 0.8 } }),
			"b",
			{ ...roomy, usdEnforced: false },
			{ graceMs: 100 },
		);
		expect(r).toMatchObject({ stop: "settled", usage: { tokens: 10, usd: null } });
	});
	it("retains settled after pi already exited with its last turn validated", async () => {
		const r = await runSession(finalSession({ success: true }, { exitAfterTurn: true }), "b", roomy, { graceMs: 100 });
		expect(r).toMatchObject({ stop: "settled", usage: { tokens: 10, usd: 0.9 } });
	});
	it("propagates scope cleanup failure and removes the cancel listener", async () => {
		const s = finalSession({ success: true, data: { tokens: { total: 10 }, cost: 0.9 } }, { cleanupFailure: true });
		const ac = new AbortController();
		await expect(runSession(s, "b", roomy, { graceMs: 100, signal: ac.signal })).rejects.toThrow(
			"scope-ended append failed",
		);
		expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
	});
	it("reaps pi and removes the cancel listener when usage logging throws", async () => {
		const s = fakeSession({ turns: [{ tokens: 1, cost: 0 }] });
		expect(await raceDeadline(s.state(), 1_000)).toMatchObject({ kind: "value", value: { success: true } });
		const ac = new AbortController();
		const failure = new Error("usage append failed");
		await expect(
			runSession(s, "b", roomy, {
				graceMs: 100,
				signal: ac.signal,
				onUsage: () => {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
		expect(s.running.child.exitCode !== null || s.running.child.signalCode !== null).toBe(true);
		expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
	});
	it("stops a hung mid-run session immediately when usage logging throws", async () => {
		const s = fakeSession({
			turns: [
				{ tokens: 1, cost: 0 },
				{ tokens: 1, cost: 0 },
			],
			hangAfterTurns: 1,
		});
		expect(await raceDeadline(s.state(), 1_000)).toMatchObject({ kind: "value", value: { success: true } });
		const failure = new Error("usage append failed mid-run");
		const result = await raceDeadline(
			runSession(s, "b", roomy, {
				graceMs: 100,
				onUsage: () => {
					throw failure;
				},
			}),
			700,
		);
		expect(result).toEqual({ kind: "rejected", error: "usage append failed mid-run" });
		expect(s.running.child.exitCode !== null || s.running.child.signalCode !== null).toBe(true);
	});
	it("preserves callback and independent cleanup failures together", async () => {
		const s = finalSession({ success: true }, { cleanupFailure: true });
		let failure: unknown;
		try {
			await runSession(s, "b", roomy, {
				graceMs: 100,
				onUsage: () => {
					throw new Error("usage append failed");
				},
			});
		} catch (e) {
			failure = e;
		}
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors.map((e: Error) => e.message)).toEqual([
			"usage append failed",
			"scope-ended append failed",
		]);
	});
	it("preserves callback failure when the immediate stop also fails", async () => {
		const s = finalSession({ success: true }, { stopFailure: true, hangRun: true });
		let failure: unknown;
		try {
			await runSession(s, "b", roomy, {
				graceMs: 100,
				onUsage: () => {
					throw new Error("usage append failed");
				},
			});
		} catch (e) {
			failure = e;
		}
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors.map((e: Error) => e.message)).toEqual([
			"usage append failed",
			"scope stop failed",
		]);
	});
	it("honours cancel before prompting", async () => {
		const ac = new AbortController();
		ac.abort();
		const r = await runSession(fakeSession({ turns: [] }), "b", roomy, { graceMs: 100, signal: ac.signal });
		expect(r.stop).toBe("cancelled");
	});
	it("can stop an unprompted session as cancelled", async () => {
		const r = await stopUnprompted(fakeSession({ turns: [] }), "cancelled before state", "cancelled");
		expect(r.stop).toBe("cancelled");
	});
});

describe("diagnostic halt ignores no-ops and direct exit", () => {
	it.each(["wall", "cancel", "direct"] as const)(
		"keeps a drained direct exit unhalted with %s during held cleanup",
		async (later) => {
			vi.useFakeTimers();
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const child = Object.assign(new EventEmitter(), {
				stdin,
				stdout,
				stderr,
				exitCode: null as number | null,
				signalCode: null,
			});
			const exit = { code: 9, signal: null, timedOut: false, stopped: false };
			let release: () => void = () => {};
			const done = new Promise<Exit>((resolve) => {
				release = () => resolve(exit);
			});
			const s = PiSession.attach({
				unit: "held-cleanup",
				child: child as unknown as ChildProcess,
				done,
				stop: async () => {},
			});
			stdin.on("data", (chunk: Buffer) => {
				const cmd = JSON.parse(chunk.toString()) as { id: string; type: string };
				stdout.write(
					`${JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } })}\n`,
				);
			});
			const ac = new AbortController();
			let returned = false;
			const result = runSession(s, "brief", { ...roomy, wallMs: 20 }, { graceMs: 100, signal: ac.signal });
			void result.then(
				() => {
					returned = true;
				},
				() => {
					returned = true;
				},
			);
			try {
				// Explicit barriers: actual exit and drained stdout, with scope completion still unresolved.
				child.exitCode = 9;
				child.emit("exit", 9, null);
				// Keep the drain pending: a stop here exercises the childExited guard.
				if (later === "wall") await vi.advanceTimersByTimeAsync(20);
				else if (later === "cancel") {
					ac.abort();
					await vi.advanceTimersByTimeAsync(0);
				}
				stdout.end();
				stderr.end();
				await s.drained;
				await vi.advanceTimersByTimeAsync(0);
				// After drain decides the outcome, later stops exercise the st.stop guard.
				if (later === "wall") ac.abort();
				else if (later === "cancel") await vi.advanceTimersByTimeAsync(20);
				expect(returned).toBe(false);
				release();
				await vi.runAllTimersAsync();
				expect(await result).toMatchObject({
					stop: "errored",
					exit: { code: 9 },
					assistantUpdates: {
						haltedAt: null,
						activeEndedAt: expect.any(String),
						observationEndedAt: expect.any(String),
						afterHalt: { nonemptyText: { count: 0 } },
					},
				});
				expect(Object.values((await result).assistantUpdates?.afterHalt ?? {})).toEqual(
					Array(10).fill({ count: 0, firstAt: null, lastAt: null }),
				);
			} finally {
				stdout.end();
				stderr.end();
				stdin.end();
				release();
				await vi.runAllTimersAsync();
				await result.catch(() => {});
				vi.useRealTimers();
			}
		},
	);
	it("preserves the first effective halt timestamp when cancel repeats a wall halt", async () => {
		vi.useFakeTimers();
		vi.setSystemTime("2026-10-29T00:00:00.000Z");
		const s = finalSession({ success: true }, { hangRun: true });
		const ac = new AbortController();
		const result = runSession(s, "b", { ...roomy, wallMs: 20 }, { graceMs: 100, signal: ac.signal });
		await vi.advanceTimersByTimeAsync(20);
		await vi.advanceTimersByTimeAsync(5);
		ac.abort();
		await vi.runAllTimersAsync();
		const r = await result;
		expect(r.stop).toBe("limit:wall");
		expect(r.assistantUpdates).toMatchObject({
			haltedAt: "2026-10-29T00:00:00.020Z",
			activeEndedAt: "2026-10-29T00:00:00.020Z",
		});
		expect(Object.values(r.assistantUpdates?.afterHalt ?? {})).toEqual(
			Array(10).fill({ count: 0, firstAt: null, lastAt: null }),
		);
	});
});

describe("runSession", () => {
	it("settles and returns the summary and usage", async () => {
		const s = fakeSession({
			turns: [
				{ tokens: 10, cost: 0.1 },
				{ tokens: 20, cost: 0.2 },
			],
			finalText: "done: added x",
		});
		const r = await runSession(s, "brief", roomy, { graceMs: 500 });
		expect(r.stop).toBe("settled");
		expect(r.usage).toEqual({ tokens: 30, usd: expect.closeTo(0.3, 5) });
		expect(r.summary).toBe("done: added x");
		expect(r.overshoot).toBeNull();
	});
	it("stops after the turn that reaches the token ceiling and records the overshoot", async () => {
		const s = fakeSession({
			turns: [
				{ tokens: 60, cost: 0 },
				{ tokens: 60, cost: 0 },
				{ tokens: 60, cost: 0 },
			],
		});
		const r = await runSession(s, "brief", { ...roomy, tokens: 100 }, { graceMs: 500 });
		expect(r.stop).toBe("limit:tokens");
		expect(r.overshoot).toEqual({ tokens: 20, usd: 0 });
	});
	it("stops at an armed dollar ceiling for worker and reviewer alike, and ignores one without a stop", async () => {
		const turns = [
			{ tokens: 1, cost: 0.6 },
			{ tokens: 1, cost: 0.6 },
		];
		expect((await runSession(fakeSession({ turns }), "b", { ...roomy, usd: 1 }, { graceMs: 500 })).stop).toBe(
			"limit:usd",
		);
		expect(
			(await runSession(fakeSession({ turns }), "b", { ...roomy, usd: 1, usdEnforced: false }, { graceMs: 500 })).stop,
		).toBe("settled");
	});
	it("stops a session with an armed dollar stop whose cost total falls", async () => {
		const turns = [
			{ tokens: 1, cost: 0.9 },
			{ tokens: 1, cost: 0 },
			{ tokens: 1, cost: 0 },
		];
		const r = await runSession(fakeSession({ turns, statsMode: "cost-decreasing" }), "b", roomy, { graceMs: 500 });
		expect(r).toMatchObject({
			stop: "usage-unavailable",
			detail: "cost unreadable",
		});
	});
	it("reports unavailable within its grace when pi never answers the final RPCs", async () => {
		const started = Date.now();
		const r = await runSession(
			fakeSession({
				turns: [{ tokens: 1, cost: 0 }],
				hangFinal: true,
				finalText: "x",
			}),
			"b",
			roomy,
			{ graceMs: 300 },
		);
		expect(r).toMatchObject({ stop: "usage-unavailable", detail: "stats did not answer within 300 ms" });
		expect(r.summary).toBeNull();
		expect(Date.now() - started).toBeLessThan(5_000);
	});
	it("diagnostic halt ignores no-ops and direct exit: wall after settlement", async () => {
		vi.useFakeTimers();
		vi.setSystemTime("2026-10-29T00:00:00.000Z");
		const result = runSession(
			finalSession({ success: true, data: { tokens: { total: 10 }, cost: 0.9 } }, { hangText: true }),
			"b",
			{ ...roomy, wallMs: 100 },
			{ graceMs: 200 },
		);
		await vi.runAllTimersAsync();
		const r = await result;
		expect(r.stop).toBe("settled");
		expect(r.assistantUpdates).toMatchObject({
			haltedAt: null,
			activeEndedAt: "2026-10-29T00:00:00.010Z",
			observationEndedAt: "2026-10-29T00:00:00.010Z",
		});
		expect(Object.values(r.assistantUpdates?.afterHalt ?? {})).toEqual(
			Array(10).fill({ count: 0, firstAt: null, lastAt: null }),
		);
	});
	it("stops a session whose per-turn stats never answer, without waiting for the wall clock", async () => {
		const turns = Array.from({ length: 20 }, () => ({ tokens: 1, cost: 0 }));
		const started = Date.now();
		const r = await runSession(fakeSession({ turns, statsMode: "silent" }), "b", roomy, { graceMs: 300 });
		expect(r).toMatchObject({
			stop: "usage-unavailable",
			detail: "stats did not answer within 300 ms",
		});
		expect(Date.now() - started).toBeLessThan(5_000);
	});
	it("keeps the highest cost as the floor, so a fall then a small rise is still unknown", async () => {
		const turns = [
			{ tokens: 1, cost: 0.9 },
			{ tokens: 1, cost: 0 },
			{ tokens: 1, cost: 0 },
		];
		const seen: (number | null)[] = [];
		const r = await runSession(
			fakeSession({ turns, statsMode: "cost-decreasing" }),
			"b",
			{ ...roomy, usdEnforced: false },
			{ graceMs: 300, onUsage: (u) => seen.push(u.usd) },
		);
		expect(seen).toEqual([0.9, null, null]);
		expect(r.usage?.usd).toBeNull();
	});
	it("honours a cancel that arrives while the final RPCs hang", async () => {
		const ac = new AbortController();
		const s = fakeSession({ turns: [{ tokens: 1, cost: 0 }], hangFinal: true });
		s.onEvent((e) => {
			if (e.type === "agent_settled") setTimeout(() => ac.abort(), 20);
		});
		const r = await runSession(s, "b", roomy, {
			graceMs: 10_000,
			signal: ac.signal,
		});
		expect(r.stop).toBe("cancelled");
		expect(r.exit.stopped).toBe(true);
	});
	it("applies the last turn's ceiling though its stats answer lands after the run settled", async () => {
		const r = await runSession(
			fakeSession({ turns: [{ tokens: 150, cost: 0 }] }),
			"b",
			{ ...roomy, tokens: 100 },
			{ graceMs: 500 },
		);
		expect(r).toMatchObject({
			stop: "limit:tokens",
			overshoot: { tokens: 50, usd: 0 },
		});
	});
	it("reports unavailable when pi exits on an attempted final stats request", async () => {
		const r = await runSession(
			fakeSession({
				turns: [{ tokens: 1, cost: 0 }],
				exitAfterLastStats: true,
			}),
			"b",
			roomy,
			{ graceMs: 300 },
		);
		expect(r).toMatchObject({ stop: "usage-unavailable", detail: "stats call failed: pi exited" });
	});
	it("reports usage-unavailable when pi exits at settling, before its last turn's stats", async () => {
		const r = await runSession(fakeSession({ turns: [{ tokens: 1, cost: 0 }], exitAtSettle: true }), "b", roomy, {
			graceMs: 300,
		});
		expect(r).toMatchObject({
			stop: "usage-unavailable",
			detail: "pi exited before the last turn's usage was read",
		});
	});
	it("judges pi's exit only after its stdout drained, so an agent_settled still in the pipe counts", async () => {
		// A stub process: 'exit' fires first, the settle record arrives after, as Node allows.
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let exit: (e: Exit) => void = () => {};
		const done = new Promise<Exit>((r) => {
			exit = (e) => {
				Object.assign(child, { exitCode: e.code, signalCode: e.signal });
				child.emit("exit", e.code, e.signal);
				r(e);
			};
		});
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const s = PiSession.attach({
			unit: "u",
			child,
			done,
			stop: async () => {},
		});
		stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n").filter(Boolean)) {
				const cmd = JSON.parse(line) as { id: string; type: string };
				if (cmd.type !== "prompt") continue;
				stdout.write(
					`${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`,
				);
				setTimeout(() => {
					exit({ code: 0, signal: null, timedOut: false, stopped: false });
					setTimeout(() => {
						stdout.write(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
						stdout.end();
					}, 30);
				}, 10);
			}
		});
		const r = await runSession(s, "b", roomy, { graceMs: 1_000 });
		expect(r.stop).toBe("usage-unavailable");
	});
	it("waits for a turn's metering that answers after settling and exit, and reports nothing after returning", async () => {
		// Request stats while pi is alive; its exit precedes agent_settled and the queued stats answer.
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let exit: (e: Exit) => void = () => {};
		const done = new Promise<Exit>((r) => {
			exit = (e) => {
				Object.assign(child, { exitCode: e.code, signalCode: e.signal });
				child.emit("exit", e.code, e.signal);
				r(e);
			};
		});
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const s = PiSession.attach({
			unit: "u",
			child,
			done,
			stop: async () => {},
		});
		const send = (rec: object) => stdout.write(`${JSON.stringify(rec)}\n`);
		stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n").filter(Boolean)) {
				const cmd = JSON.parse(line) as { id: string; type: string };
				if (cmd.type === "prompt") {
					send({
						id: cmd.id,
						type: "response",
						command: "prompt",
						success: true,
						data: { disposition: "started" },
					});
					send({
						type: "turn_end",
						message: { role: "assistant", stopReason: "stop" },
						toolResults: [],
					});
					send({ type: "agent_settled", aborted: false });
				}
				if (cmd.type === "get_session_stats") {
					exit({ code: 0, signal: null, timedOut: false, stopped: false });
					setTimeout(() => {
						send({
							id: cmd.id,
							type: "response",
							command: "get_session_stats",
							success: true,
							data: { tokens: { total: 150 }, cost: 0 },
						});
						stdout.end();
					}, 40);
				}
				if (cmd.type === "abort")
					send({
						id: cmd.id,
						type: "response",
						command: "abort",
						success: true,
					});
			}
		});
		const seen: number[] = [];
		const r = await runSession(
			s,
			"b",
			{ ...roomy, tokens: 100 },
			{ graceMs: 1_000, onUsage: (u) => seen.push(u.tokens) },
		);
		const atReturn = seen.length;
		expect(r).toMatchObject({
			stop: "limit:tokens",
			usage: { tokens: 150 },
			overshoot: { tokens: 50, usd: 0 },
		});
		await new Promise((res) => setTimeout(res, 100));
		expect(seen.length).toBe(atReturn);
	});
	it("waits for a turn's metering that pi never answers before exiting, and reports it unavailable", async () => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let exit: (e: Exit) => void = () => {};
		const done = new Promise<Exit>((r) => {
			exit = (e) => {
				Object.assign(child, { exitCode: e.code, signalCode: e.signal });
				child.emit("exit", e.code, e.signal);
				r(e);
			};
		});
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const s = PiSession.attach({
			unit: "u",
			child,
			done,
			stop: async () => {},
		});
		const send = (rec: object) => stdout.write(`${JSON.stringify(rec)}\n`);
		stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n").filter(Boolean)) {
				const cmd = JSON.parse(line) as { id: string; type: string };
				if (cmd.type === "prompt") {
					send({
						id: cmd.id,
						type: "response",
						command: "prompt",
						success: true,
						data: { disposition: "started" },
					});
					send({
						type: "turn_end",
						message: { role: "assistant", stopReason: "stop" },
						toolResults: [],
					});
					send({ type: "agent_settled", aborted: false });
				}
				// The stats request is never answered: pi exits and its stdout ends.
				if (cmd.type === "get_session_stats") {
					exit({ code: 0, signal: null, timedOut: false, stopped: false });
					stdout.end();
				}
			}
		});
		const r = await runSession(s, "b", roomy, { graceMs: 1_000 });
		expect(r).toMatchObject({
			stop: "usage-unavailable",
			detail: "pi exited before the last turn's usage was read",
		});
	});
	it("reports errored, not a metering gap, when pi dies mid-run with a stats call pending", async () => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let exit: (e: Exit) => void = () => {};
		const done = new Promise<Exit>((r) => {
			exit = (e) => {
				Object.assign(child, { exitCode: e.code, signalCode: e.signal });
				child.emit("exit", e.code, e.signal);
				r(e);
			};
		});
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const s = PiSession.attach({
			unit: "u",
			child,
			done,
			stop: async () => {},
		});
		const send = (rec: object) => stdout.write(`${JSON.stringify(rec)}\n`);
		stdin.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n").filter(Boolean)) {
				const cmd = JSON.parse(line) as { id: string; type: string };
				if (cmd.type === "prompt") {
					send({
						id: cmd.id,
						type: "response",
						command: "prompt",
						success: true,
						data: { disposition: "started" },
					});
					send({
						type: "turn_end",
						message: { role: "assistant", stopReason: "stop" },
						toolResults: [],
					});
				}
				if (cmd.type === "get_session_stats") {
					exit({ code: 1, signal: null, timedOut: false, stopped: false });
					stdout.end();
				}
			}
		});
		const r = await runSession(s, "b", roomy, { graceMs: 1_000 });
		expect(r.stop).toBe("errored");
	});
	it("stops with usage-unavailable when the token total cannot be read", async () => {
		const r = await runSession(
			fakeSession({
				turns: [{ tokens: 1, cost: 0 }],
				statsMode: "missing-total",
			}),
			"b",
			roomy,
			{ graceMs: 500 },
		);
		expect(r.stop).toBe("usage-unavailable");
	});
	it("stops a hung session at the wall-clock ceiling even when pi ignores abort", async () => {
		const s = fakeSession({
			turns: [
				{ tokens: 1, cost: 0 },
				{ tokens: 1, cost: 0 },
			],
			hangAfterTurns: 1,
			ignoreAbort: true,
		});
		const started = Date.now();
		const r = await runSession(s, "b", { ...roomy, wallMs: 400 }, { graceMs: 300 });
		expect(r.stop).toBe("limit:wall");
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(r.exit.stopped).toBe(true);
	});
	it("stops at once on cancel", async () => {
		const ac = new AbortController();
		const s = fakeSession({
			turns: [
				{ tokens: 1, cost: 0 },
				{ tokens: 1, cost: 0 },
			],
			hangAfterTurns: 1,
		});
		setTimeout(() => ac.abort(), 200);
		const r = await runSession(s, "b", roomy, {
			graceMs: 300,
			signal: ac.signal,
		});
		expect(r.stop).toBe("cancelled");
	});
	it("reports errored when pi exits before settling", async () => {
		const r = await runSession(
			fakeSession({
				turns: [
					{ tokens: 1, cost: 0 },
					{ tokens: 1, cost: 0 },
				],
				exitAfterTurns: 1,
			}),
			"b",
			roomy,
			{ graceMs: 300 },
		);
		expect(r.stop).toBe("errored");
		expect(r.exit.code).toBe(9);
	});
});

describe("prompt acknowledgement deadline", () => {
	it("stops and reaps a scripted child that never acknowledges its prompt", async () => {
		const s = fakeSession({ turns: [], hangPrompt: true });
		const started = Date.now();
		const result = await runSession(s, "brief", { ...roomy, wallMs: 3_000 }, { graceMs: 150 });
		expect(result).toMatchObject({
			stop: "errored",
			detail: "prompt did not answer within 150 ms",
			exit: { stopped: true },
		});
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(s.running.child.exitCode !== null || s.running.child.signalCode !== null).toBe(true);
	});
});

describe("protocol failure cleanup", () => {
	it.each(["startup", "prompt"])(
		"stops and reaps malformed RPC at %s without waiting for a pending call",
		async (protocolAt) => {
			const s = fakeSession({ turns: [], protocolFrame: "null", protocolAt });
			if (protocolAt === "startup")
				await new Promise<void>((resolve) => s.running.child.stdout?.once("data", () => resolve()));
			const r = await raceDeadline(
				runSession(s, "go", { tokens: 100, usd: 1, usdEnforced: true, wallMs: 5000 }, { graceMs: 500 }),
				3000,
			);
			expect(r).toMatchObject({
				kind: "value",
				value: { stop: "errored", detail: expect.stringContaining("pi protocol failed"), exit: { stopped: true } },
			});
			expect(s.running.child.exitCode !== null || s.running.child.signalCode !== null).toBe(true);
			await expect(s.stats()).rejects.toThrow("pi protocol failed");
		},
	);
});

describe("terminal stop evidence", () => {
	it("settles a stop-ended session with complete usage and its final reason", async () => {
		const r = await runSession(fakeSession({ turns: [{ tokens: 10, cost: 0 }], finalText: "done" }), "b", roomy, {
			graceMs: 500,
		});
		expect(r).toMatchObject({ stop: "settled", usageComplete: true, assistantStopReason: "stop" });
	});

	describe("aborted zero is incomplete", () => {
		it("keeps a preceding confirmed total as a lower bound", async () => {
			const s = fakeSession({
				turns: [
					{ tokens: 50, cost: 0 },
					{ tokens: 0, cost: 0, stopReason: "aborted" },
				],
				aborted: true,
			});
			const r = await runSession(s, "b", roomy, { graceMs: 500 });
			expect(r).toMatchObject({
				stop: "errored",
				usage: { tokens: 50, usd: 0 },
				usageComplete: false,
				assistantStopReason: "aborted",
			});
		});
		it("keeps a first aborted zero as an observed zero, not a complete one", async () => {
			const s = fakeSession({ turns: [{ tokens: 0, cost: 0, stopReason: "aborted" }], aborted: true });
			const r = await runSession(s, "b", roomy, { graceMs: 500 });
			expect(r).toMatchObject({ stop: "errored", usage: { tokens: 0, usd: 0 }, usageComplete: false });
		});
		it("marks a cancelled session's confirmed total incomplete", async () => {
			const ac = new AbortController();
			const s = fakeSession({
				turns: [
					{ tokens: 50, cost: 0 },
					{ tokens: 1, cost: 0 },
				],
				hangAfterTurns: 1,
			});
			// Cancel once the first turn's total is confirmed, so the lower bound is deterministic.
			const r = await runSession(s, "b", roomy, { graceMs: 300, signal: ac.signal, onUsage: () => ac.abort() });
			expect(r).toMatchObject({ stop: "cancelled", usage: { tokens: 50, usd: 0 }, usageComplete: false });
		});
		it("marks a wall stop during generation incomplete", async () => {
			const s = fakeSession({
				turns: [
					{ tokens: 5, cost: 0 },
					{ tokens: 1, cost: 0 },
				],
				hangAfterTurns: 1,
				ignoreAbort: true,
			});
			const r = await runSession(s, "b", { ...roomy, wallMs: 400 }, { graceMs: 300 });
			expect(r).toMatchObject({ stop: "limit:wall", usageComplete: false });
		});
		it("marks unreadable usage incomplete", async () => {
			const s = fakeSession({ turns: [{ tokens: 5, cost: 0 }], statsMode: "missing-total" });
			const r = await runSession(s, "b", roomy, { graceMs: 300 });
			expect(r).toMatchObject({ stop: "usage-unavailable", usageComplete: false });
		});
	});

	describe("length is a distinct stop", () => {
		it.each([
			["empty", ""],
			["nonempty", "wrote half the file"],
		])("classifies a final length turn with %s output as limit:output with complete usage", async (_n, text) => {
			const s = fakeSession({ turns: [{ tokens: 10, cost: 0, stopReason: "length", text }], finalText: text });
			const r = await runSession(s, "b", roomy, { graceMs: 500 });
			expect(r).toMatchObject({
				stop: "limit:output",
				usage: { tokens: 10, usd: 0 },
				usageComplete: true,
				assistantStopReason: "length",
			});
			expect(r.exit.stopped).toBe(false);
		});
	});

	describe("only final length decides", () => {
		it("settles a session whose earlier length turn is followed by a final stop", async () => {
			const s = fakeSession({
				turns: [
					{ tokens: 10, cost: 0, stopReason: "length" },
					{ tokens: 10, cost: 0 },
				],
			});
			const r = await runSession(s, "b", roomy, { graceMs: 500 });
			expect(r).toMatchObject({ stop: "settled", usageComplete: true, assistantStopReason: "stop" });
		});
		it("keeps a token limit decided before a final length", async () => {
			const s = fakeSession({ turns: [{ tokens: 60, cost: 0, stopReason: "length" }] });
			const r = await runSession(s, "b", { ...roomy, tokens: 50 }, { graceMs: 500 });
			expect(r.stop).toBe("limit:tokens");
		});
		it("keeps a cancellation racing a length turn cancelled", async () => {
			const ac = new AbortController();
			const s = fakeSession({ turns: [{ tokens: 10, cost: 0, stopReason: "length" }] });
			s.onEvent((e) => {
				if (e.type === "turn_end") ac.abort();
			});
			const r = await runSession(s, "b", roomy, { graceMs: 500, signal: ac.signal });
			expect(r).toMatchObject({ stop: "cancelled", usageComplete: false });
		});
		it.each(["error", "aborted"])(
			"does not settle a session with an earlier %s turn, even when pi retried it",
			async (reason) => {
				const s = fakeSession({
					turns: [
						{ tokens: 10, cost: 0, stopReason: reason },
						{ tokens: 10, cost: 0 },
					],
				});
				const r = await runSession(s, "b", roomy, { graceMs: 500 });
				expect(r).toMatchObject({ stop: "errored", usageComplete: false, assistantStopReason: "stop" });
				expect(r.detail).toContain(reason);
			},
		);
		it("does not settle an error turn behind a misleading settled event", async () => {
			const s = fakeSession({ turns: [{ tokens: 10, cost: 0, stopReason: "error" }] });
			const r = await runSession(s, "b", roomy, { graceMs: 500 });
			expect(r).toMatchObject({ stop: "errored", usageComplete: false, assistantStopReason: "error" });
		});
	});

	it("reports unprompted evidence as unavailable", async () => {
		const r = await stopUnprompted(fakeSession({ turns: [] }), "qualification drift");
		expect(r).toMatchObject({ usage: null, usageComplete: null, assistantStopReason: null, assistantUpdates: null });
	});

	it("never prompts a fake whose prompt marker is set unless a prompt arrives", async () => {
		const marker = join(tmpDir(), "prompted");
		await stopUnprompted(fakeSession({ turns: [], promptMarker: marker }), "x");
		expect(existsSync(marker)).toBe(false);
		const prompted = join(tmpDir(), "prompted");
		await runSession(fakeSession({ turns: [{ tokens: 1, cost: 0 }], promptMarker: prompted }), "b", roomy, {
			graceMs: 500,
		});
		expect(existsSync(prompted)).toBe(true);
	});
});
