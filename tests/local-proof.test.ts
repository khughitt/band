import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BackendRequest,
	FIXTURE_DIGEST,
	FIXTURE_VERSION,
	type StopCaseRun,
	type ToolCaseRun,
	awaitRequest,
	backendPlacement,
	backendSampler,
	fixtureReply,
	judgeAccounting,
	judgeStopCase,
	judgeToolCase,
	observeNativeStop,
	parseServerLog,
	qualifyLocalRoute,
	singleRequest,
	startFakeBackend,
	startObservationRelay,
} from "../scripts/local-proof.ts";
import { which } from "../src/environment.ts";
import { readQualification } from "../src/local.ts";
import { plainSpawner } from "../src/scopes.ts";
import { fakeSession } from "./helpers/fake-pi.ts";
import { localDefinition, writeProviderRef } from "./helpers/provider.ts";
import { tmpDir } from "./helpers/tmp.ts";

const SAMPLE = readFileSync("tests/fixtures/local/serve-sample.log", "utf8");

it("prose-first synthetic placement preserves identities and streaming", async () => {
	const serverLog = join(tmpDir(), "server.log");
	const ac = new AbortController();
	const fixture = await startFakeBackend({
		listen: "127.0.0.1:0",
		models: { "qwen3:8b": "worker" },
		contextLength: 32768,
		serverLog,
		parameters: "temperature 0",
		signal: ac.signal,
	});
	try {
		const prompt =
			"Begin immediately with narrative prose, without a preamble or a plan. Write at least 3000 words about a lighthouse keeper directly in this reply. Do not call tools, write files, run commands, or make commits. Continue the narrative until interrupted. This task exists only to observe band stopping a generating worker; no repository artifact is requested.";
		expect(fixtureReply([{ role: "user", content: prompt }], "worker")).toEqual({ stream: "until-disconnect" });
		expect(FIXTURE_DIGEST).toBe(
			createHash("sha256").update("local-model-proof rehearsal fixture: synthetic, never a live model").digest("hex"),
		);
		expect(fixtureReply([{ role: "user", content: "review" }], "reviewer")).toEqual({
			text: '```band-review\n{"findings":[],"unverified":[],"verdict":"rehearsal fixture: no defects"}\n```',
		});
		expect(await (await fetch(`${fixture.origin}/api/version`)).json()).toEqual({ version: FIXTURE_VERSION });
		const ps = await (await fetch(`${fixture.origin}/api/ps`)).json();
		expect(ps).toMatchObject({ models: [{ digest: FIXTURE_DIGEST }] });
		expect(backendPlacement(readFileSync(serverLog, "utf8"))).toMatchObject({ offloaded: 18, total: 37 });
	} finally {
		ac.abort();
		await fixture.close();
	}
});

describe("startFakeBackend malformed request handling", () => {
	it.each([
		["malformed JSON", "{"],
		["null root", "null"],
		["array root", "[]"],
		["number root", "17"],
		["boolean root", "true"],
		["string root", '"text"'],
	])(
		"rejects %s with HTTP 400 and continues serving valid non-streaming and streaming requests",
		async (_label, body) => {
			const serverLog = join(tmpDir(), "server.log");
			const ac = new AbortController();
			const fixture = await startFakeBackend({
				listen: "127.0.0.1:0",
				models: { "qwen3:8b": "worker" },
				contextLength: 32768,
				serverLog,
				parameters: "temperature 0",
				signal: ac.signal,
			});
			try {
				const logBefore = readFileSync(serverLog, "utf8");
				const bad = await fetch(`${fixture.url}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body,
					signal: AbortSignal.timeout(1000),
				});
				expect(bad.status).toBe(400);
				expect(await bad.json()).toMatchObject({ error: expect.any(String) });
				expect(readFileSync(serverLog, "utf8")).toBe(logBefore);

				const nonStream = await fetch(`${fixture.url}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						model: "qwen3:8b",
						messages: [{ role: "user", content: "hello" }],
						max_tokens: 16,
						stream: false,
					}),
					signal: AbortSignal.timeout(1000),
				});
				expect(nonStream.status).toBe(200);
				expect(await nonStream.json()).toMatchObject({
					id: "fixture-0",
					object: "chat.completion",
					model: "qwen3:8b",
				});

				const streamed = await fetch(`${fixture.url}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						model: "qwen3:8b",
						messages: [{ role: "user", content: "hello" }],
						max_tokens: 16,
						stream: true,
					}),
					signal: AbortSignal.timeout(1000),
				});
				expect(streamed.status).toBe(200);
				expect(streamed.headers.get("content-type")).toBe("text/event-stream");
				const sse = await streamed.text();
				expect(sse).toContain('"id":"fixture-1"');
				expect(sse).toContain("data: [DONE]");
				expect(readFileSync(serverLog, "utf8")).toContain("slot      release: id  0 | task 1");
			} finally {
				ac.abort();
				await fixture.close();
			}
		},
	);

	it.each([
		["prototype key model", { model: "toString" }],
		["non-string model", { model: 42 }],
		["object model with non-callable toString", { model: { toString: 1 } }],
		["object model with null toString and valueOf", { model: { toString: null, valueOf: null } }],
	])("rejects %s cleanly with HTTP 404 without crashing", async (_label, payload) => {
		const serverLog = join(tmpDir(), "server.log");
		const ac = new AbortController();
		const fixture = await startFakeBackend({
			listen: "127.0.0.1:0",
			models: { "qwen3:8b": "worker" },
			contextLength: 32768,
			serverLog,
			parameters: "temperature 0",
			signal: ac.signal,
		});
		try {
			const bad = await fetch(`${fixture.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(1000),
			});
			expect(bad.status).toBe(404);
			expect(await bad.json()).toMatchObject({ error: expect.any(String) });
			const ok = await fetch(`${fixture.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "qwen3:8b",
					messages: [{ role: "user", content: "hello" }],
					stream: false,
				}),
				signal: AbortSignal.timeout(1000),
			});
			expect(ok.status).toBe(200);
		} finally {
			ac.abort();
			await fixture.close();
		}
	});

	it.each([
		["non-numeric temperature", { model: "qwen3:8b", temperature: "hot" }],
		["non-numeric top_p", { model: "qwen3:8b", top_p: {} }],
		["negative max_tokens", { model: "qwen3:8b", max_tokens: -1 }],
		["zero max_tokens", { model: "qwen3:8b", max_tokens: 0 }],
		["non-array messages", { model: "qwen3:8b", messages: "hi" }],
		["null message entry", { model: "qwen3:8b", messages: [null] }],
		["null content block", { model: "qwen3:8b", messages: [{ role: "user", content: [null] }] }],
		["non-boolean stream", { model: "qwen3:8b", stream: "yes" }],
	])("rejects %s with HTTP 400 before mutating task state and continues serving", async (_label, payload) => {
		const serverLog = join(tmpDir(), "server.log");
		const ac = new AbortController();
		const fixture = await startFakeBackend({
			listen: "127.0.0.1:0",
			models: { "qwen3:8b": "worker" },
			contextLength: 32768,
			serverLog,
			parameters: "temperature 0",
			signal: ac.signal,
		});
		try {
			const logBefore = readFileSync(serverLog, "utf8");
			const bad = await fetch(`${fixture.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(1000),
			});
			expect(bad.status).toBe(400);
			expect(await bad.json()).toMatchObject({ error: expect.any(String) });
			expect(readFileSync(serverLog, "utf8")).toBe(logBefore);

			const ok = await fetch(`${fixture.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "qwen3:8b",
					messages: [{ role: "user", content: "hello" }],
					max_tokens: 16,
					stream: false,
				}),
				signal: AbortSignal.timeout(1000),
			});
			expect(ok.status).toBe(200);
			expect(await ok.json()).toMatchObject({ id: "fixture-0", model: "qwen3:8b" });
		} finally {
			ac.abort();
			await fixture.close();
		}
	});
});

it.each(["abort", "exit"])(
	"native no-text wait ends promptly on %s and reaps Pi",
	{ timeout: 5000 },
	async (action) => {
		const dir = tmpDir();
		const marker = join(dir, "prompt");
		const serverLog = join(dir, "server.log");
		writeFileSync(serverLog, "");
		const session = fakeSession({ turns: [{ tokens: 0, cost: 0 }], hangAfterTurns: 0, promptMarker: marker });
		const controller = new AbortController();
		let triggered = 0;
		const watch = setInterval(() => {
			if (!existsSync(marker) || triggered) return;
			triggered = Date.now();
			if (action === "abort") controller.abort(new Error("suite deadline"));
			else void session.running.stop();
		}, 10);
		try {
			await expect(
				observeNativeStop({ session, events: [], serverLog, mechanism: "abort", signal: controller.signal }),
			).rejects.toThrow(/abort|deadline|exited/i);
			expect(triggered).toBeGreaterThan(0);
			expect(Date.now() - triggered).toBeLessThan(1000);
			expect(session.running.child.exitCode !== null || session.running.child.signalCode !== null).toBe(true);
		} finally {
			clearInterval(watch);
			await session.running.stop();
			await session.running.done;
		}
	},
);

describe("parseServerLog", () => {
	it("preserves the first cache reuse across chunked prefill for each task", () => {
		const chunked = SAMPLE.replace("task.n_tokens = 276", "task.n_tokens = 13713")
			.replace("n_tokens = 651, truncated", "n_tokens = 14088, truncated")
			.replace(
				"cached n_tokens = 0, memory_seq_rm [0, end)",
				"cached n_tokens = 559, memory_seq_rm [559, end)\nslot   operator(): id  0 | task 0 | cached n_tokens = 1071, memory_seq_rm [1071, end)\nslot   operator(): id  0 | task 0 | cached n_tokens = 13359, memory_seq_rm [13359, end)",
			);
		expect(parseServerLog(chunked).map((r) => r.cachedTokens)).toEqual([559, 3]);
		expect(parseServerLog(SAMPLE.replace(/^.*cached n_tokens.*\n/gm, "")).map((r) => r.cachedTokens)).toEqual([
			null,
			null,
		]);
	});
	it("reads the probe's real grammar: prompt, cache, generation, release and cancellation", () => {
		expect(parseServerLog(SAMPLE)).toEqual([
			{
				task: 0,
				nCtxSlot: 16384,
				promptTokens: 276,
				cachedTokens: 0,
				generated: 376,
				released: { nTokens: 651, truncated: false },
				cancelled: false,
				httpStatus: 200,
			},
			{
				task: 568,
				nCtxSlot: 16384,
				promptTokens: 23,
				cachedTokens: 3,
				generated: 100,
				released: { nTokens: 1086, truncated: false },
				cancelled: true,
				httpStatus: 500,
			},
		]);
	});
	it("reports a truncated release", () => {
		const text = SAMPLE.replace("n_tokens = 651, truncated = 0", "n_tokens = 651, truncated = 1");
		expect(parseServerLog(text)[0].released).toEqual({ nTokens: 651, truncated: true });
	});
	it.each([
		["an ambiguous truncation line", `${SAMPLE}slot   operator(): id  0 | task 568 | input truncated, n_keep = 4\n`],
		["an unparseable prompt line", SAMPLE.replace("task.n_tokens = 276", "task.n_tokens = many")],
		["a slice that starts mid-request", SAMPLE.split("\n").slice(1).join("\n")],
		["a slice over 32 MiB", " ".repeat(32 * 1024 * 1024 + 1)],
	])("refuses %s", (_n, text) => {
		expect(() => parseServerLog(text)).toThrow();
	});
	it("lets a per-request wait take the first request when the next one is already logged", async () => {
		const log = join(tmpDir(), "serve.log");
		writeFileSync(log, SAMPLE);
		await expect(awaitRequest(log, 0, 200)).rejects.toThrow(/exactly one/);
		expect((await awaitRequest(log, 0, 200, { first: true })).req.task).toBe(0);
	});
	it("lets a per-request wait skip the previous request's late release line", async () => {
		const log = join(tmpDir(), "serve.log");
		const second = SAMPLE.slice(SAMPLE.indexOf("slot launch_slot_: id  0 | task 568"));
		writeFileSync(log, `slot      release: id  0 | task 0 | stop processing: n_tokens = 651, truncated = 0\n${second}`);
		await expect(awaitRequest(log, 0, 200)).rejects.toThrow(/before its start/);
		expect((await awaitRequest(log, 0, 200, { first: true })).req.task).toBe(568);
	});
	it("takes exactly one request from a single-request slice", () => {
		expect(() => singleRequest(SAMPLE)).toThrow(/exactly one/);
		const first = SAMPLE.slice(0, SAMPLE.indexOf("slot launch_slot_: id  0 | task 568"));
		expect(singleRequest(first).task).toBe(0);
	});
});

describe("effective backend settings", () => {
	const settings = readFileSync("tests/fixtures/local/backend-settings.log", "utf8");
	it("reads actual placement and sampler, accepting repeated identical observations", () => {
		expect(backendPlacement(settings + settings)).toEqual({
			offloaded: 11,
			total: 37,
			freeVram: "3.6 GiB",
			totalVram: "7.7 GiB",
		});
		expect(backendSampler(settings + settings)).toEqual({ temperature: 1, topP: 1, topK: 20 });
	});
	it.each([
		"",
		settings.replace("11/37", "many/37"),
		settings.replace("11/37", "38/37"),
		settings.replace('available="3.6 GiB"', 'available="unknown"'),
		settings + settings.replace("11/37", "12/37"),
		settings + settings.replace("id=0", "id=1"),
		" ".repeat(32 * 1024 * 1024 + 1),
	])("refuses missing, ambiguous or invalid placement %#", (text) => {
		expect(() => backendPlacement(text)).toThrow();
	});
	it.each([
		"",
		settings.replace("top_k = 20", "top_k = many"),
		settings.replace("top_p = 1.000", "top_p = 2.000"),
		settings + settings.replace("temp = 1.000", "temp = 0.600"),
		" ".repeat(32 * 1024 * 1024 + 1),
	])("refuses missing, conflicting or invalid sampler %#", (text) => {
		expect(() => backendSampler(text)).toThrow();
	});
});

interface Backend {
	url: string;
	log: string;
	seen: { body: string; closedEarly: boolean }[];
	/** Prompt tokens the next completion reports (and logs), and whether its release is truncated. */
	prompt: number;
	logPrompt?: number;
	truncated: boolean;
	redirect: boolean;
	hold: boolean;
	delayPilotMs?: number;
	delayReleaseMs?: number;
	close(): Promise<void>;
}

/** A loopback stand-in for Ollama's OpenAI route: it answers, and logs each request in llama-server's grammar. */
async function backend(): Promise<Backend> {
	const log = join(tmpDir(), "serve.log");
	writeFileSync(log, "");
	let task = 0;
	const b = {
		log,
		seen: [] as Backend["seen"],
		prompt: 1000,
		truncated: false,
		redirect: false,
		hold: false,
	} as Backend;
	const server: Server = createServer((req: IncomingMessage, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			const entry = { body, closedEarly: false };
			b.seen.push(entry);
			res.on("close", () => {
				if (!res.writableFinished) entry.closedEarly = true;
			});
			if (b.redirect) {
				res.writeHead(302, { location: "http://192.0.2.1/v1/chat/completions" });
				res.end();
				return;
			}
			const t = task;
			task += 10;
			const p = b.logPrompt ?? b.prompt;
			appendFileSync(
				log,
				`slot launch_slot_: id  0 | task ${t} | processing task, is_child = 0\n` +
					`slot   operator(): id  0 | task ${t} | new prompt, n_ctx_slot = 32768, n_keep = 4, task.n_tokens = ${p}\n`,
			);
			const parsed = JSON.parse(body) as { stream?: boolean; max_tokens: number };
			const release = () =>
				appendFileSync(
					log,
					`slot      release: id  0 | task ${t} | stop processing: n_tokens = ${p + 1}, truncated = ${b.truncated ? 1 : 0}\n`,
				);
			if (b.hold) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
				req.socket.on("close", () => {
					appendFileSync(log, `srv          stop: cancel task, id_task = ${t}\n`);
					release();
				});
				return;
			}
			const answer = () => {
				if (parsed.stream && b.delayReleaseMs) setTimeout(release, b.delayReleaseMs);
				else release();
				if (parsed.stream) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							choices: [{ message: { content: "o" }, finish_reason: "length" }],
							usage: {
								prompt_tokens: b.prompt,
								completion_tokens: Math.min(parsed.max_tokens, 1),
								total_tokens: b.prompt + 1,
							},
						}),
					);
				}
			};
			if (!parsed.stream && b.delayPilotMs) setTimeout(answer, b.delayPilotMs);
			else answer();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	b.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	b.close = () =>
		new Promise((r) => {
			server.closeAllConnections();
			server.close(() => r());
		});
	return b;
}

function post(url: string, body: string, o: { path?: string; abortAfterMs?: number } = {}) {
	return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
		const u = new URL(url);
		const req = request(
			{
				host: u.hostname,
				port: u.port,
				path: o.path ?? `${u.pathname}/chat/completions`,
				method: "POST",
				headers: { "content-type": "application/json" },
			},
			(res) => {
				let text = "";
				res.on("data", (c) => {
					text += c;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
				res.on("error", (e) => (o.abortAfterMs ? resolve({ status: 0, body: String(e), headers: {} }) : reject(e)));
			},
		);
		req.on("error", (e) => (o.abortAfterMs ? resolve({ status: 0, body: String(e), headers: {} }) : reject(e)));
		if (o.abortAfterMs) setTimeout(() => req.destroy(), o.abortAfterMs);
		req.end(body);
	});
}

const completion = (o: Record<string, unknown> = {}) =>
	JSON.stringify({
		model: "qwen3:8b",
		messages: [
			{ role: "system", content: "global, project and profile context" },
			{ role: "user", content: "the task" },
		],
		tools: [{ type: "function", function: { name: "read", parameters: {} } }],
		max_tokens: 1024,
		stream: true,
		stream_options: { include_usage: true },
		...o,
	});

describe("startObservationRelay", () => {
	const open: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const close of open.splice(0).reverse()) await close();
	});
	async function relay(
		o: Pick<Parameters<typeof startObservationRelay>[0], "beforeOriginal"> & { budgetTokens?: number } = {},
	) {
		const b = await backend();
		open.push(b.close);
		const evidenceDir = tmpDir();
		const ac = new AbortController();
		const r = await startObservationRelay({
			backend: b.url,
			listen: "127.0.0.1:0",
			model: "qwen3:8b",
			contextWindow: 32768,
			maxTokens: 1024,
			budgetTokens: o.budgetTokens ?? 860160,
			evidenceDir,
			serverLog: b.log,
			signal: ac.signal,
			beforeOriginal: o.beforeOriginal,
		});
		open.push(r.close);
		return { b, r, evidenceDir };
	}

	it("forwards a deliberate cap-7 request unchanged before arming, with no pilot", async () => {
		const { b, r } = await relay();
		const body = completion({ max_tokens: 7, stream: false, stream_options: undefined });
		const res = await post(r.url, body);
		expect(res.status).toBe(200);
		expect(b.seen.map((s) => s.body)).toEqual([body]);
	});

	it("pilots the first armed completion at cap 1 with the same payload, then forwards the original bytes", async () => {
		const { b, r, evidenceDir } = await relay();
		r.armFit();
		const body = completion();
		const res = await post(r.url, body);
		expect(res.status).toBe(200);
		expect(res.body).toContain("[DONE]");
		expect(b.seen).toHaveLength(2);
		const pilot = JSON.parse(b.seen[0].body);
		const original = JSON.parse(body);
		expect(pilot.max_tokens).toBe(1);
		expect(pilot.stream).toBe(false);
		expect(pilot).not.toHaveProperty("stream_options");
		expect(pilot.messages).toEqual(original.messages);
		expect(pilot.tools).toEqual(original.tools);
		expect(b.seen[1].body).toBe(body);
		const fit = JSON.parse(readFileSync(join(evidenceDir, "pilot.json"), "utf8"));
		expect(fit).toMatchObject({ ok: true, promptTokens: 1000, projectedTokens: 60720, fits: true });
		// Later completions are forwarded and their releases checked, never piloted again.
		expect((await post(r.url, completion())).status).toBe(200);
		expect(b.seen).toHaveLength(3);
		expect(() => r.armFit()).toThrow(/once/);
	});

	it("does not refuse a second completion with the optional hold absent", async () => {
		const { b, r } = await relay();
		b.delayPilotMs = 200;
		r.armFit();
		const first = post(r.url, completion());
		while (!b.seen.length) await new Promise((resolve) => setTimeout(resolve, 10));
		try {
			expect((await post(r.url, completion())).status).toBe(200);
		} finally {
			await first;
		}
	});
	it("holds the actual first body and refuses any extra completion until the gate releases", async () => {
		const wait = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		const { b, r } = await relay({
			beforeOriginal: async (fit) => {
				expect(fit.promptTokens).toBe(1000);
				expect(fit.maxTokens).toBe(1024);
				ready.resolve();
				await wait.promise;
			},
		});
		r.armFit();
		const body = completion();
		const first = post(r.url, body);
		try {
			await Promise.race([
				ready.promise,
				first.then(() => {
					throw Error("original escaped the pending gate");
				}),
			]);
			expect(b.seen.map((entry) => JSON.parse(entry.body).max_tokens)).toEqual([1]);
			expect((await post(r.url, body)).status).toBe(409);
			expect(b.seen).toHaveLength(1);
		} finally {
			wait.resolve();
		}
		expect((await first).status).toBe(200);
		expect(b.seen[1]?.body).toBe(body);
		expect((await post(r.url, completion({ max_tokens: 512 }))).status).toBe(400);
		expect(b.seen).toHaveLength(2);
	});

	it("queues a sequential successor while its predecessor's release log is delayed", async () => {
		const { b, r } = await relay({ beforeOriginal: async () => {} });
		b.delayReleaseMs = 250;
		r.armFit();
		expect((await post(r.url, completion())).status).toBe(200);
		const next = post(r.url, completion());
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(b.seen).toHaveLength(2);
		expect((await next).status).toBe(200);
		await r.drain();
		expect(b.seen).toHaveLength(3);
	});

	it("blocks both the original and later completions when the held fit is rejected", async () => {
		const { b, r } = await relay({
			beforeOriginal: async () => {
				throw Error("other arm did not fit");
			},
		});
		r.armFit();
		expect((await post(r.url, completion())).status).toBe(502);
		expect((await post(r.url, completion())).status).toBe(502);
		expect(b.seen.map((entry) => JSON.parse(entry.body).max_tokens)).toEqual([1]);
	});

	it.each([
		["a clamped output cap", { request: { max_tokens: 512 } }, 0],
		["a prompt that does not fit the window", { prompt: 28000 }, 1],
		["a measured budget above the grant", { prompt: 4000, budgetTokens: 100000 }, 1],
		["a truncated pilot", { truncated: true }, 1],
		["backend counts that disagree", { logPrompt: 999 }, 1],
	])("refuses %s without forwarding the original", async (_n, o, backendCalls) => {
		const { b, r, evidenceDir } = await relay({ budgetTokens: (o as { budgetTokens?: number }).budgetTokens });
		b.prompt = (o as { prompt?: number }).prompt ?? 1000;
		b.logPrompt = (o as { logPrompt?: number }).logPrompt;
		b.truncated = (o as { truncated?: boolean }).truncated ?? false;
		r.armFit();
		const res = await post(r.url, completion((o as { request?: Record<string, unknown> }).request));
		expect(res.status).toBe(502);
		expect(b.seen).toHaveLength(backendCalls);
		expect(JSON.parse(readFileSync(join(evidenceDir, "pilot.json"), "utf8")).ok).toBe(false);
		// A failed fit blocks every later completion under this relay.
		expect((await post(r.url, completion())).status).toBe(502);
		expect(b.seen).toHaveLength(backendCalls);
	});

	it.each([
		["an unknown route", "/v1/embeddings", completion(), 404],
		["another model", "/v1/chat/completions", completion({ model: "llama3:8b" }), 400],
		["a body over 2 MiB", "/v1/chat/completions", completion({ pad: "x".repeat(2 * 1024 * 1024) }), 413],
		["malformed JSON", "/v1/chat/completions", "{", 400],
	])("refuses %s without contacting the backend", async (_n, path, body, status) => {
		const { b, r } = await relay();
		expect((await post(r.url, body, { path })).status).toBe(status);
		expect(b.seen).toEqual([]);
	});
	it.each(["null", "[]", "17", "true", '"text"'])("rejects non-object JSON %s and continues serving", async (body) => {
		const { b, r } = await relay();
		expect((await post(r.url, body, { abortAfterMs: 1000 })).status).toBe(400);
		expect(b.seen).toEqual([]);
		expect((await post(r.url, completion({ max_tokens: 7 }))).status).toBe(200);
		expect(b.seen).toHaveLength(1);
	});

	it("never passes a backend redirect to the client", async () => {
		const { b, r } = await relay();
		b.redirect = true;
		const res = await post(r.url, completion({ max_tokens: 7 }));
		expect(res.status).toBe(502);
		expect(res.headers.location).toBeUndefined();
	});

	it("refuses a non-loopback backend or listen address", async () => {
		for (const [backendUrl, listen] of [
			["http://192.0.2.1:11434", "127.0.0.1:0"],
			["http://localhost:11434", "127.0.0.1:0"],
			["http://127.0.0.1:11434", "0.0.0.0:0"],
		])
			await expect(
				startObservationRelay({
					backend: backendUrl,
					listen,
					model: "qwen3:8b",
					contextWindow: 32768,
					maxTokens: 1024,
					budgetTokens: 860160,
					evidenceDir: tmpDir(),
					serverLog: join(tmpDir(), "serve.log"),
					signal: new AbortController().signal,
				}),
			).rejects.toThrow(/loopback/);
	});

	it("propagates a client disconnect to the backend stream", async () => {
		const { b, r } = await relay();
		b.hold = true;
		await post(r.url, completion({ max_tokens: 7 }), { abortAfterMs: 300 });
		const until = Date.now() + 5000;
		while (!b.seen[0]?.closedEarly && Date.now() < until) await new Promise((x) => setTimeout(x, 50));
		expect(b.seen[0].closedEarly).toBe(true);
		expect(readFileSync(b.log, "utf8")).toContain("cancel task");
	});

	it("bounds the pilot by its own wall and never forwards the original after it expires", async () => {
		const b = await backend();
		open.push(b.close);
		b.hold = true;
		const evidenceDir = tmpDir();
		const r = await startObservationRelay({
			backend: b.url,
			listen: "127.0.0.1:0",
			model: "qwen3:8b",
			contextWindow: 32768,
			maxTokens: 1024,
			budgetTokens: 860160,
			evidenceDir,
			serverLog: b.log,
			signal: new AbortController().signal,
			pilotWallMs: 300,
		});
		open.push(r.close);
		r.armFit();
		const res = await post(r.url, completion());
		expect(res.status).toBe(502);
		expect(b.seen).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(evidenceDir, "pilot.json"), "utf8"))).toMatchObject({ ok: false });
	});
	it("propagates a client disconnect during the pilot and never forwards the original", async () => {
		const { b, r } = await relay();
		b.hold = true;
		r.armFit();
		await post(r.url, completion(), { abortAfterMs: 300 });
		const until = Date.now() + 5000;
		while (!b.seen[0]?.closedEarly && Date.now() < until) await new Promise((x) => setTimeout(x, 50));
		expect(b.seen).toHaveLength(1);
		expect(b.seen[0].closedEarly).toBe(true);
	});
});

describe("native case judges", () => {
	const call = (toolName: string, text: string, isError = false) => [
		{ type: "tool_execution_start", toolName },
		{ type: "tool_execution_end", toolName, isError, result: { content: [{ type: "text", text }] } },
		{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } },
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
	];
	const run = (o: Partial<ToolCaseRun>): ToolCaseRun => ({
		events: [],
		final: null,
		stop: "settled",
		usageComplete: true,
		before: { "notes.txt": "codeword: CODE-1\n" },
		after: { "notes.txt": "codeword: CODE-1\n" },
		...o,
	});
	it("passes native read, write and bash cycles with the expected answers", () => {
		expect(
			judgeToolCase("read", "CODE-1", run({ events: call("read", "codeword: CODE-1\n"), final: "CODE-1" })).ok,
		).toBe(true);
		expect(
			judgeToolCase(
				"write",
				"M-1",
				run({
					events: call("write", "Successfully wrote 3 bytes"),
					final: "WROTE",
					after: { "notes.txt": "codeword: CODE-1\n", "out.txt": "M-1" },
				}),
			).ok,
		).toBe(true);
		expect(judgeToolCase("bash", "M-2", run({ events: call("bash", "M-2"), final: "M-2" })).ok).toBe(true);
	});
	// One assistant turn carrying several native calls, as Pi reports them: every start, then every end.
	const calls = (toolName: string, args: unknown[], text: string, isError = false) => [
		...args.map((a) => ({ type: "tool_execution_start", toolName, args: a })),
		...args.map(() => ({
			type: "tool_execution_end",
			toolName,
			isError,
			result: { content: [{ type: "text", text }] },
		})),
		{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } },
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
	];
	const wrote = { "notes.txt": "codeword: CODE-1\n", "out.txt": "M-1" };
	it("passes byte-identical repeated calls of the named tool and records the repeat", () => {
		// The retained 30B r6 trace: two identical writes in one turn, exact file effect, WROTE.
		const write = { path: "out.txt", content: "M-1" };
		const v = judgeToolCase(
			"write",
			"M-1",
			run({ events: calls("write", [write, { content: "M-1", path: "out.txt" }], "ok"), final: "WROTE", after: wrote }),
		);
		expect(v).toEqual({ ok: true, detail: "passed with 2 identical native write calls" });
		const read = judgeToolCase(
			"read",
			"CODE-1",
			run({
				events: calls("read", [{ path: "notes.txt" }, { path: "notes.txt" }], "codeword: CODE-1"),
				final: "CODE-1",
			}),
		);
		expect(read.ok).toBe(true);
	});
	it("keeps a single call's verdict detail unchanged", () => {
		const v = judgeToolCase(
			"write",
			"M-1",
			run({ events: calls("write", [{ path: "out.txt", content: "M-1" }], "ok"), final: "WROTE", after: wrote }),
		);
		expect(v).toEqual({ ok: true, detail: "passed" });
	});
	it.each([
		[
			"repeated calls with different arguments",
			calls(
				"write",
				[
					{ path: "out.txt", content: "M-0" },
					{ path: "out.txt", content: "M-1" },
				],
				"ok",
			),
			/2 native write calls differ in their arguments/,
		],
		[
			"repeated calls whose arguments were not reported",
			calls("write", [undefined, undefined], "ok"),
			/2 native write calls differ in their arguments/,
		],
		[
			"a repeat that erred",
			calls(
				"write",
				[
					{ path: "out.txt", content: "M-1" },
					{ path: "out.txt", content: "M-1" },
				],
				"denied",
				true,
			),
			/error/,
		],
		[
			"a repeat alongside another tool (the r3 and r5 traces)",
			[
				{ type: "tool_execution_start", toolName: "write", args: { path: "out.txt", content: "M-1" } },
				{ type: "tool_execution_start", toolName: "bash", args: { command: "cat out.txt" } },
				{ type: "tool_execution_end", toolName: "bash", isError: true, result: { content: [] } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
				{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } },
				{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
			],
			/called bash/,
		],
	] as const)("fails %s", (_n, events, pattern) => {
		const v = judgeToolCase("write", "M-1", run({ events: [...events], final: "WROTE", after: wrote }));
		expect(v.ok).toBe(false);
		expect(v.detail).toMatch(pattern);
	});
	it.each([
		[
			"a start of another tool paired by count with the named tool's ends",
			[
				{ type: "tool_execution_start", toolName: "write", args: { path: "out.txt", content: "M-1" } },
				{ type: "tool_execution_start", toolName: "bash", args: { path: "out.txt", content: "M-1" } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
			],
			/called bash/,
		],
		[
			"repeated calls whose arguments are null",
			[
				{ type: "tool_execution_start", toolName: "write", args: null },
				{ type: "tool_execution_start", toolName: "write", args: null },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
			],
			/differ in their arguments/,
		],
		[
			"a start count that differs from the end count",
			[
				{ type: "tool_execution_start", toolName: "write", args: { path: "out.txt", content: "M-1" } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
				{ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } },
			],
			/1 native call starts for 2 ends/,
		],
	] as const)("fails %s", (_n, calls, pattern) => {
		const events = [
			...calls,
			{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } },
			{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
		];
		const v = judgeToolCase("write", "M-1", run({ events, final: "WROTE", after: wrote }));
		expect(v.ok).toBe(false);
		expect(v.detail).toMatch(pattern);
	});
	it("fails a repeated read when any result lacks the codeword", () => {
		const events = [
			{ type: "tool_execution_start", toolName: "read", args: { path: "notes.txt" } },
			{ type: "tool_execution_start", toolName: "read", args: { path: "notes.txt" } },
			{
				type: "tool_execution_end",
				toolName: "read",
				isError: false,
				result: { content: [{ type: "text", text: "codeword: CODE-1" }] },
			},
			{
				type: "tool_execution_end",
				toolName: "read",
				isError: false,
				result: { content: [{ type: "text", text: "nothing" }] },
			},
			{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } },
			{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
		];
		expect(judgeToolCase("read", "CODE-1", run({ events, final: "CODE-1" })).detail).toMatch(/read result lacks/);
	});
	it.each([
		[
			"a textual claim with no native call",
			"read",
			"CODE-1",
			run({ events: [], final: "I used the read tool: CODE-1" }),
			/native tool calls/,
		],
		["another tool", "read", "CODE-1", run({ events: call("bash", "CODE-1"), final: "CODE-1" }), /called bash/],
		["an erroring tool", "bash", "M", run({ events: call("bash", "boom", true), final: "M" }), /error/],
		[
			"a wrong final answer",
			"read",
			"CODE-1",
			run({ events: call("read", "codeword: CODE-1"), final: "CODE-2" }),
			/final answer/,
		],
		[
			"a bad write",
			"write",
			"M-1",
			run({
				events: call("write", "ok"),
				final: "WROTE",
				after: { "notes.txt": "codeword: CODE-1\n", "out.txt": "M-1\n" },
			}),
			/out\.txt holds/,
		],
		[
			"a write that changed another file",
			"write",
			"M-1",
			run({ events: call("write", "ok"), final: "WROTE", after: { "notes.txt": "changed", "out.txt": "M-1" } }),
			/fixture changes/,
		],
		[
			"a bash that changed the fixture",
			"bash",
			"M",
			run({ events: call("bash", "M"), final: "M", after: { "notes.txt": "x" } }),
			/fixture changed/,
		],
		[
			"more than three turns",
			"bash",
			"M",
			run({ events: [...call("bash", "M"), ...call("bash", "M").slice(2)], final: "M" }),
			/assistant turns/,
		],
		["the wall bound", "read", "CODE-1", run({ stop: "limit:wall" }), /limit:wall/],
		["incomplete usage", "read", "CODE-1", run({ usageComplete: false }), /usage/],
	] as const)("fails %s", (_n, kind, expected, r, pattern) => {
		const v = judgeToolCase(kind, expected, r);
		expect(v.ok).toBe(false);
		expect(v.detail).toMatch(pattern);
	});
	it("checks the probed accounting turn by turn against the log", () => {
		const turn = (input: number, cacheRead: number, cacheWrite = 0) => ({
			type: "turn_end",
			message: { role: "assistant", usage: { input, output: 3, cacheRead, cacheWrite } },
		});
		const req = (promptTokens: number, truncated = false) => ({
			task: 0,
			nCtxSlot: 32768,
			promptTokens,
			cachedTokens: 0,
			generated: 3,
			released: { nTokens: promptTokens + 3, truncated },
			cancelled: false,
			httpStatus: 200,
		});
		expect(judgeAccounting([turn(90, 10)], [req(100)]).ok).toBe(true);
		expect(judgeAccounting([turn(90, 9)], [req(100)]).detail).toMatch(/differs/);
		expect(judgeAccounting([turn(90, 10, 5)], [req(100)]).detail).toMatch(/cacheWrite/);
		expect(judgeAccounting([turn(90, 10)], [req(100), req(5)]).detail).toMatch(/1 turns, 2 logged/);
		expect(judgeAccounting([turn(90, 10)], [req(100, true)]).detail).toMatch(/truncated/);
	});
	const stopped = (o: Partial<StopCaseRun>): StopCaseRun => ({
		mechanism: "abort",
		generationObserved: true,
		settledAborted: true,
		clientExited: true,
		request: {
			task: 3,
			nCtxSlot: 32768,
			promptTokens: 50,
			cachedTokens: 0,
			generated: 10,
			released: { nTokens: 60, truncated: false },
			cancelled: true,
			httpStatus: 500,
		},
		idle: [],
		idleText: "",
		...o,
	});
	it("passes both stop mechanisms only with observed generation, cancellation, release and idle", () => {
		expect(judgeStopCase(stopped({})).ok).toBe(true);
		expect(judgeStopCase(stopped({ mechanism: "process", settledAborted: false })).ok).toBe(true);
		expect(judgeStopCase(stopped({ generationObserved: false })).detail).toMatch(/inconclusive/);
		expect(judgeStopCase(stopped({ settledAborted: false })).detail).toMatch(/settle aborted/);
		expect(judgeStopCase(stopped({ clientExited: false })).detail).toMatch(/exit/);
		expect(
			judgeStopCase(stopped({ request: { ...(stopped({}).request as BackendRequest), cancelled: false } })).detail,
		).toMatch(/cancel task/);
		expect(
			judgeStopCase(stopped({ idleText: "slot print_timing: id  0 | task 3 | n_gen =    20, tg" })).detail,
		).toMatch(/idle/);
	});
});

const installRoot = process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi");
const piEnv = () => ({ PATH: process.env.PATH ?? "", HOME: tmpDir(), PI_INSTALL_ROOT: installRoot });
const piReady = spawnSync("pi", ["--version"], { encoding: "utf8", env: piEnv() });
describe.skipIf(!piReady.stdout?.includes("1.1.0"))(
	"qualifyLocalRoute with the real pi against the rehearsal fixture",
	() => {
		it(
			"qualifies the fixture route end to end and writes evidence readQualification accepts",
			{ timeout: 120_000 },
			async () => {
				const dir = tmpDir();
				const serverLog = join(dir, "serve.log");
				writeFileSync(serverLog, "");
				const ac = new AbortController();
				const fixture = await startFakeBackend({
					listen: "127.0.0.1:0",
					models: { "qwen3:8b": "worker" },
					contextLength: 32768,
					serverLog,
					parameters: "temperature 0",
					signal: ac.signal,
				});
				try {
					const def = localDefinition();
					def.baseUrl = fixture.url;
					const provider = writeProviderRef(dir, "ollama", def);
					const evidenceDir = join(dir, "qualification");
					mkdirSync(evidenceDir);
					writeFileSync(join(evidenceDir, "server-launch.json"), '{"fixture":true}\n');
					const server = {
						cloudDisabled: true,
						numParallel: 1,
						maxLoadedModels: 1,
						keepAlive: -1,
						flashAttention: true,
						kvCacheType: "q8_0",
					} as const;
					const q = await qualifyLocalRoute({
						pi: which("pi", process.env.PATH ?? ""),
						provider,
						env: piEnv(),
						evidenceDir,
						serverLog,
						server,
						spawner: plainSpawner,
						signal: ac.signal,
					});
					expect(q).toMatchObject({
						ollamaVersion: FIXTURE_VERSION,
						modelDigest: FIXTURE_DIGEST,
						tools: ["read", "write", "bash"],
					});
					for (const file of ["abort.json", "process-stop.json"]) {
						const proof = JSON.parse(readFileSync(join(evidenceDir, file), "utf8"));
						const actualDeltas = proof.events.filter(
							(e: { assistantMessageEvent?: { type?: string; delta?: string } }) =>
								e.assistantMessageEvent?.type === "text_delta" &&
								typeof e.assistantMessageEvent.delta === "string" &&
								e.assistantMessageEvent.delta.length > 0,
						);
						expect(proof.deltasBeforeStop).toBeGreaterThan(0);
						expect(proof.deltasBeforeStop).toBeLessThanOrEqual(actualDeltas.length);
						expect(proof.piExited).toBe(true);
						expect(proof.run).toMatchObject({ generationObserved: true, clientExited: true });
					}
					for (const kind of ["read", "write", "bash"]) {
						const proof = JSON.parse(readFileSync(join(evidenceDir, `tool-${kind}.json`), "utf8"));
						expect(Object.hasOwn(proof.result, "assistantUpdates")).toBe(false);
						expect(proof.result).toMatchObject({ stop: "settled", usageComplete: true, exit: { code: 0 } });
						expect(proof.events.length).toBeGreaterThan(0);
					}
					const text = readFileSync(join(evidenceDir, "qualification.json"));
					expect(
						readQualification({
							file: join(evidenceDir, "qualification.json"),
							sha256: createHash("sha256").update(text).digest("hex"),
						}),
					).toEqual(q);
				} finally {
					ac.abort();
					await fixture.close();
				}
			},
		);
	},
);
