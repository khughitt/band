// Task-local proof instruments for supervised local-model attempts (docs/local-models.md): a parser for the
// llama-server log Ollama writes, an observation relay that measures the complete prompt once, and the native
// qualification suite. Nothing here is a product gateway; importing this module starts nothing.
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { prepareAgentDir } from "../src/agent-dir.ts";
import { piVersion as readPiVersion } from "../src/facts.ts";
import type { LocalQualification, Proof } from "../src/local.ts";
import { type ProviderRef, providerDefinitionProblems, readProviderDefinition } from "../src/provider.ts";
import { type PiEvent, PiSession, isTextDelta, piArgv, raceDeadline } from "../src/runtime/index.ts";
import { type SessionStop, modelMismatch, runSession, stopUnprompted } from "../src/runtime/index.ts";
import type { Spawner } from "../src/scopes.ts";

const MiB = 1024 * 1024;
const LOG_SLICE_MAX = 32 * MiB;
const BODY_MAX = 2 * MiB;
/** Pi's prompt safety margin, as the accepted design states it. */
export const PI_MARGIN = 4096;
/** The design's sizing allowance: 24 model responses with 25% accounting headroom. */
export const SIZING_RESPONSES = 24;
export const SIZING_HEADROOM = 1.25;
/** The fit pilot's one-call wall bound. */
export const PILOT_WALL_MS = 180_000;

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** One llama-server task as its log records it. */
export interface BackendRequest {
	task: number;
	nCtxSlot: number;
	promptTokens: number;
	/** Prompt tokens reused from the slot's cache; null when the log has no cache line. */
	cachedTokens: number | null;
	/** The largest generated-token count observed (progress lines or final eval time). */
	generated: number;
	released: { nTokens: number; truncated: boolean } | null;
	cancelled: boolean;
	/** The HTTP status Ollama logged for this request, when it did. */
	httpStatus: number | null;
}

const TASK = /^(?:slot|srv) +[\w_]+(?:\(\))?: +id +\d+ \| task (-?\d+) \| (.*)$/;
const NEW_PROMPT = /^new prompt, n_ctx_slot = (\d+), n_keep = \d+, task\.n_tokens = (\d+)$/;
const CACHED = /^cached n_tokens = (\d+), memory_seq_rm \[\d+, end\)$/;
const N_GEN = /^n_gen = +(\d+), /;
const EVAL = /^ +eval time = +[\d.]+ ms \/ +(\d+) tokens/;
const RELEASE = /^stop processing: n_tokens = (\d+), truncated = ([01])$/;
const CANCEL = /^srv +stop: cancel task, id_task = (\d+)$/;
const GIN = /^\[GIN\] .* \| +(\d{3}) \| .* \| +POST +"\/v1\/chat\/completions"$/;

function logLines(text: string): string[] {
	if (Buffer.byteLength(text) > LOG_SLICE_MAX) throw new Error(`log slice larger than ${LOG_SLICE_MAX / MiB} MiB`);
	return text.split("\n");
}

function oneObservation<T>(values: T[], label: string): T {
	if (values.length === 0 || new Set(values.map((v) => JSON.stringify(v))).size !== 1)
		throw new Error(`missing or conflicting ${label}`);
	return values[0];
}

export function backendPlacement(text: string): {
	offloaded: number;
	total: number;
	freeVram: string;
	totalVram: string;
} {
	const lines = logLines(text);
	const layers = oneObservation(
		lines
			.filter((l) => l.startsWith("load_tensors: offloaded"))
			.map((line) => {
				const m = /^load_tensors: offloaded (\d+)\/(\d+) layers to GPU$/.exec(line);
				const offloaded = Number(m?.[1]);
				const total = Number(m?.[2]);
				if (
					!Number.isSafeInteger(offloaded) ||
					!Number.isSafeInteger(total) ||
					total <= 0 ||
					offloaded < 0 ||
					offloaded > total
				)
					throw new Error(`invalid offload: ${line}`);
				return { offloaded, total };
			}),
		"GPU layer placement",
	);
	const device = oneObservation(
		lines
			.filter((l) => l.includes('msg="inference compute"'))
			.map((line) => {
				const id = /\bid=([^ ]+)/.exec(line)?.[1];
				const totalVram = /\btotal="([^"]+)"/.exec(line)?.[1];
				const freeVram = /\bavailable="([^"]+)"/.exec(line)?.[1];
				const vram = (v: string | undefined) =>
					typeof v === "string" &&
					/^\d+(?:\.\d+)? (?:B|KiB|MiB|GiB|TiB)$/.test(v) &&
					Number.isFinite(Number.parseFloat(v));
				if (!id || !vram(totalVram) || !vram(freeVram) || Number.parseFloat(totalVram as string) <= 0)
					throw new Error("invalid GPU memory observation");
				return { id, totalVram: totalVram as string, freeVram: freeVram as string };
			}),
		"GPU device/memory",
	);
	return { ...layers, freeVram: device.freeVram, totalVram: device.totalVram };
}

export function backendSampler(text: string): { temperature: number; topP: number; topK: number } {
	return oneObservation(
		logLines(text)
			.filter((l) => /^\s*top_k =/.test(l))
			.map((line) => {
				const m = /^\s*top_k = (\d+), top_p = ([\d.]+), .*temp = ([\d.]+)\s*$/.exec(line);
				const topK = Number(m?.[1]);
				const topP = Number(m?.[2]);
				const temperature = Number(m?.[3]);
				if (
					!Number.isSafeInteger(topK) ||
					topK <= 0 ||
					!Number.isFinite(topP) ||
					topP < 0 ||
					topP > 1 ||
					!Number.isFinite(temperature) ||
					temperature < 0
				)
					throw new Error(`invalid sampler: ${line}`);
				return { temperature, topP, topK };
			}),
		"effective sampler",
	);
}

/**
 * Every request in a log slice. The lines proof depends on must parse exactly; a truncation mention in any other
 * form, a request whose start the slice does not hold, or an oversized slice refuses, so a grammar change fails
 * proof closed rather than reading as a clean request.
 */
export function parseServerLog(text: string, o: { skipEarlier?: boolean } = {}): BackendRequest[] {
	const out: BackendRequest[] = [];
	const byTask = new Map<number, BackendRequest>();
	// skipEarlier: a slice taken while the previous request was still finishing may open with its late lines.
	const earlier = new Set<number>();
	const get = (task: number, line: string) => {
		const r = byTask.get(task);
		if (r) return r;
		if (o.skipEarlier && out.length === 0) {
			earlier.add(task);
			return null;
		}
		if (earlier.has(task)) return null;
		throw new Error(`log line for task ${task} before its start: ${line}`);
	};
	for (const line of logLines(text)) {
		const cancel = CANCEL.exec(line);
		if (cancel) {
			const r = get(Number(cancel[1]), line);
			if (r) r.cancelled = true;
			continue;
		}
		const gin = GIN.exec(line);
		if (gin) {
			const current = out.at(-1);
			if (current && current.httpStatus === null) current.httpStatus = Number(gin[1]);
			continue;
		}
		const m = TASK.exec(line);
		if (!m) {
			if (/truncat/i.test(line)) throw new Error(`ambiguous truncation line: ${line}`);
			continue;
		}
		const task = Number(m[1]);
		const rest = m[2];
		if (task < 0) continue;
		if (rest.startsWith("processing task")) {
			const r: BackendRequest = {
				task,
				nCtxSlot: 0,
				promptTokens: -1,
				cachedTokens: null,
				generated: 0,
				released: null,
				cancelled: false,
				httpStatus: null,
			};
			byTask.set(task, r);
			out.push(r);
			continue;
		}
		if (rest.startsWith("new prompt")) {
			const p = NEW_PROMPT.exec(rest);
			if (!p) throw new Error(`unparseable prompt line: ${line}`);
			const r = get(task, line);
			if (!r) continue;
			r.nCtxSlot = Number(p[1]);
			r.promptTokens = Number(p[2]);
			continue;
		}
		if (rest.startsWith("cached n_tokens")) {
			const c = CACHED.exec(rest);
			if (!c) throw new Error(`unparseable cache line: ${line}`);
			const r = get(task, line);
			if (r && r.cachedTokens === null) r.cachedTokens = Number(c[1]);
			continue;
		}
		const gen = N_GEN.exec(rest) ?? EVAL.exec(rest);
		if (gen) {
			const r = get(task, line);
			if (r) r.generated = Math.max(r.generated, Number(gen[1]));
			continue;
		}
		if (rest.startsWith("stop processing")) {
			const rel = RELEASE.exec(rest);
			if (!rel) throw new Error(`unparseable release line: ${line}`);
			const r = get(task, line);
			if (r) r.released = { nTokens: Number(rel[1]), truncated: rel[2] === "1" };
			continue;
		}
		if (/truncat/i.test(rest)) throw new Error(`ambiguous truncation line: ${line}`);
	}
	for (const r of out) if (r.promptTokens < 0) throw new Error(`task ${r.task} has no prompt line`);
	return out;
}

/** The one request a bounded slice must hold. */
export function singleRequest(text: string): BackendRequest {
	const all = parseServerLog(text);
	if (all.length !== 1) throw new Error(`expected exactly one request in the log slice, found ${all.length}`);
	return all[0];
}

/** The bytes a log file holds from `from` to its current end, at most LOG_SLICE_MAX. */
export function readLogFrom(path: string, from: number): { text: string; end: number } {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		if (size < from) throw new Error(`${path} shrank below offset ${from}`);
		if (size - from > LOG_SLICE_MAX) throw new Error(`log slice larger than ${LOG_SLICE_MAX / MiB} MiB`);
		const buf = Buffer.alloc(size - from);
		let at = 0;
		while (at < buf.length) {
			const n = readSync(fd, buf, at, buf.length - at, from + at);
			if (n === 0) break;
			at += n;
		}
		return { text: buf.subarray(0, at).toString("utf8"), end: from + at };
	} finally {
		closeSync(fd);
	}
}

export const logSize = (path: string) => {
	const fd = openSync(path, "r");
	try {
		return fstatSync(fd).size;
	} finally {
		closeSync(fd);
	}
};

/** Waits until the slice from `from` holds one released (or cancelled and released) request, within `ms`. */
export async function awaitRequest(
	path: string,
	from: number,
	ms: number,
	o: { first?: boolean } = {},
): Promise<{ req: BackendRequest; text: string }> {
	const until = Date.now() + ms;
	let last = "";
	for (;;) {
		const { text } = readLogFrom(path, from);
		last = text;
		const all = parseServerLog(text, { skipEarlier: o.first });
		// A forwarded request's wait may already see the next one; the pilot's must see exactly one.
		if (all.length > 1 && !o.first)
			throw new Error(`expected exactly one request in the log slice, found ${all.length}`);
		if (all.length >= 1 && all[0].released) return { req: all[0], text };
		if (Date.now() > until)
			throw new Error(`no released request in the server log within ${ms} ms: ${last.slice(-500)}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

/** The relay's measured-budget projection for a prompt of `prompt` tokens. */
export const projectedTokens = (prompt: number, maxTokens: number) =>
	Math.ceil(SIZING_HEADROOM * SIZING_RESPONSES * (prompt + maxTokens));

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const LOOPBACK_LISTEN = /^127\.0\.0\.1:([0-9]{1,5})$/;
const ROUTES = new Set(["POST /v1/chat/completions", "GET /api/version", "POST /api/show", "GET /api/ps"]);

export interface MeasuredFit {
	originalSha256: string;
	promptTokens: number;
	maxTokens: number;
	contextWindow: number;
}

interface Forwarded {
	status: number;
	headers: Record<string, string>;
	body: Buffer;
}

/**
 * A loopback relay in front of the isolated Ollama: forwarding-only until armed, then exactly once it measures
 * the first completion's complete payload with a one-token, nonstreaming pilot, and forwards the original bytes only
 * if the prompt fits. It admits only the qualified model and the metadata routes, refuses redirects, propagates
 * client disconnects, and records every request it handled under `evidenceDir`.
 */
export async function startObservationRelay(i: {
	backend: string;
	listen: string;
	model: string;
	contextWindow: number;
	maxTokens: number;
	budgetTokens: number;
	evidenceDir: string;
	serverLog: string;
	signal: AbortSignal;
	/** The pilot's own one-call bound (local attempt design); defaults to 180 s. */
	pilotWallMs?: number;
	beforeOriginal?: (fit: MeasuredFit, signal: AbortSignal) => Promise<void>;
}): Promise<{ url: string; armFit(): void; drain(): Promise<void>; close(): Promise<void> }> {
	if (!LOOPBACK_URL.test(i.backend))
		throw new Error(`relay backend ${i.backend} is not a literal loopback http origin`);
	const listen = LOOPBACK_LISTEN.exec(i.listen);
	if (!listen) throw new Error(`relay listen ${i.listen} is not a literal loopback address`);
	const backend = new URL(i.backend);
	const record = (fields: Record<string, unknown>) =>
		appendFileSync(
			join(i.evidenceDir, "relay.jsonl"),
			`${JSON.stringify({ at: new Date().toISOString(), ...fields })}\n`,
		);
	let state: "forwarding" | "armed" | "holding" | "measured" | "blocked" = "forwarding";
	let armedOnce = false;
	let scoredRequest: Promise<void> | null = null;
	let scoredRequestQueued = false;
	const inflight = new Set<() => void>();
	const pending = new Set<Promise<void>>();
	const failures: unknown[] = [];
	const track = (task: Promise<void>) => {
		pending.add(task);
		void task.then(
			() => pending.delete(task),
			(error) => {
				failures.push(error);
				pending.delete(task);
			},
		);
	};

	const forward = (path: string, method: string, body: Buffer, abort: AbortSignal): Promise<Forwarded> =>
		new Promise((resolve, reject) => {
			const req = request(
				{
					host: backend.hostname,
					port: backend.port,
					path,
					method,
					headers: { "content-type": "application/json", "content-length": body.length },
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c: Buffer) => chunks.push(c));
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							headers: { "content-type": String(res.headers["content-type"] ?? "application/json") },
							body: Buffer.concat(chunks),
						}),
					);
					res.on("error", reject);
				},
			);
			const onAbort = () => req.destroy(new Error("client disconnected"));
			abort.addEventListener("abort", onAbort, { once: true });
			req.on("close", () => abort.removeEventListener("abort", onAbort));
			req.on("error", reject);
			req.end(body);
		});

	/** Streams the backend's answer to the client; a 3xx is never passed on, and either side closing ends both. */
	const pipe = (path: string, method: string, body: Buffer, res: ServerResponse, abort: AbortSignal) =>
		new Promise<number>((resolve) => {
			const up = request(
				{
					host: backend.hostname,
					port: backend.port,
					path,
					method,
					headers: { "content-type": "application/json", "content-length": body.length },
				},
				(down) => {
					const status = down.statusCode ?? 0;
					if (status >= 300 && status < 400) {
						down.resume();
						res.writeHead(502, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: `relay refused a backend redirect (HTTP ${status})` }));
						resolve(502);
						return;
					}
					res.writeHead(status, { "content-type": String(down.headers["content-type"] ?? "application/json") });
					down.pipe(res);
					down.on("end", () => resolve(status));
					down.on("error", () => resolve(status));
				},
			);
			const onAbort = () => up.destroy(new Error("client disconnected"));
			abort.addEventListener("abort", onAbort, { once: true });
			up.on("close", () => {
				abort.removeEventListener("abort", onAbort);
				resolve(res.statusCode);
			});
			up.on("error", () => {
				if (!res.headersSent) {
					res.writeHead(502, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "relay backend request failed" }));
				} else res.destroy();
				resolve(502);
			});
			up.end(body);
		});

	const refuse = (res: ServerResponse, status: number, error: string, fields: Record<string, unknown> = {}) => {
		record({ kind: "refused", status, error, ...fields });
		if (!res.headersSent) {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error }));
		}
	};

	/** The one armed completion: measure with a cap-1 pilot, then forward the original bytes or refuse. */
	const measure = async (
		original: Buffer,
		parsed: Record<string, unknown>,
		res: ServerResponse,
		abort: AbortSignal,
	) => {
		const fail = (detail: string, fields: Record<string, unknown> = {}) => {
			state = "blocked";
			writeFileSync(
				join(i.evidenceDir, "pilot.json"),
				`${JSON.stringify({ ok: false, detail, originalSha256: sha256(original), ...fields }, null, 2)}\n`,
			);
			refuse(res, 502, `relay fit refused: ${detail}`);
		};
		if (parsed.max_tokens !== i.maxTokens)
			return fail(`output cap ${String(parsed.max_tokens)} is not the qualified ${i.maxTokens}`, { forwarded: false });
		const { stream: _stream, stream_options: _options, ...rest } = parsed;
		const pilotBody = Buffer.from(JSON.stringify({ ...rest, max_tokens: 1, stream: false }));
		const from = logSize(i.serverLog);
		let pilot: Forwarded;
		try {
			pilot = await forward(
				"/v1/chat/completions",
				"POST",
				pilotBody,
				AbortSignal.any([abort, AbortSignal.timeout(i.pilotWallMs ?? PILOT_WALL_MS)]),
			);
		} catch (error) {
			return fail(`pilot: ${(error as Error).message}`);
		}
		let usage: { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
		try {
			usage = (JSON.parse(pilot.body.toString("utf8")) as { usage?: typeof usage }).usage;
		} catch {
			return fail(`pilot answered HTTP ${pilot.status} without JSON`);
		}
		let logged: { req: BackendRequest; text: string };
		try {
			logged = await awaitRequest(i.serverLog, from, 10_000);
		} catch (error) {
			return fail(`pilot log: ${(error as Error).message}`);
		}
		const p = usage?.prompt_tokens;
		const projected = typeof p === "number" ? projectedTokens(p, i.maxTokens) : null;
		const fields = {
			pilotStatus: pilot.status,
			pilotSha256: sha256(pilotBody),
			originalSha256: sha256(original),
			promptTokens: p,
			completionTokens: usage?.completion_tokens,
			logged: logged.req,
			logSliceSha256: sha256(logged.text),
			margin: PI_MARGIN,
			maxTokens: i.maxTokens,
			contextWindow: i.contextWindow,
			projectedTokens: projected,
			budgetTokens: i.budgetTokens,
		};
		writeFileSync(join(i.evidenceDir, "pilot-log.txt"), logged.text);
		if (pilot.status !== 200) return fail(`pilot answered HTTP ${pilot.status}`, fields);
		if (typeof p !== "number" || !Number.isInteger(p) || p <= 0) return fail("pilot reported no prompt count", fields);
		if (typeof usage?.completion_tokens !== "number" || usage.completion_tokens > 1)
			return fail("pilot exceeded its one-token output", fields);
		if (logged.req.released?.truncated !== false) return fail("pilot input was truncated", fields);
		if (i.beforeOriginal && logged.req.nCtxSlot !== i.contextWindow)
			return fail(`pilot slot context ${logged.req.nCtxSlot} differs from ${i.contextWindow}`, fields);
		if (logged.req.promptTokens !== p)
			return fail(`log prompt count ${logged.req.promptTokens} differs from reported ${p}`, fields);
		if (p + PI_MARGIN + i.maxTokens > i.contextWindow)
			return fail(
				`prompt ${p} + margin ${PI_MARGIN} + output ${i.maxTokens} exceeds window ${i.contextWindow}`,
				fields,
			);
		if ((projected as number) > i.budgetTokens)
			return fail(`projected ${projected} tokens exceed the granted ${i.budgetTokens}`, fields);
		writeFileSync(
			join(i.evidenceDir, "pilot.json"),
			`${JSON.stringify({ ok: true, fits: true, ...fields }, null, 2)}\n`,
		);
		record({ kind: "pilot", ...fields });
		try {
			await i.beforeOriginal?.(
				{
					originalSha256: fields.originalSha256,
					promptTokens: p,
					maxTokens: i.maxTokens,
					contextWindow: i.contextWindow,
				},
				abort,
			);
			abort.throwIfAborted();
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			record({ kind: "fit-hold-refused", detail, originalSha256: fields.originalSha256 });
			state = "blocked";
			return refuse(res, 502, `relay did not release the held request: ${detail}`);
		}
		state = "measured";
		return forwardChecked(original, res, abort, "original");
	};

	/** Forwards a completion's exact bytes and records its log slice, so a later truncation is visible. */
	const forwardChecked = async (body: Buffer, res: ServerResponse, abort: AbortSignal, kind: string) => {
		const scored = i.beforeOriginal !== undefined && state === "measured";
		if (scored && scoredRequest) {
			if (scoredRequestQueued) return refuse(res, 409, "one scored request is already queued");
			scoredRequestQueued = true;
			await scoredRequest;
			scoredRequestQueued = false;
			if (abort.aborted) return;
		}
		const finished = scored ? Promise.withResolvers<void>() : null;
		if (finished) scoredRequest = finished.promise;
		try {
			const from = logSize(i.serverLog);
			const startedAt = new Date().toISOString();
			const status = await pipe("/v1/chat/completions", "POST", body, res, abort);
			let logged: { req: BackendRequest } | { error: string };
			try {
				logged = await awaitRequest(i.serverLog, from, 10_000, { first: true });
			} catch (error) {
				logged = { error: (error as Error).message };
			}
			record({
				kind,
				status,
				startedAt,
				bodySha256: sha256(body),
				...("req" in logged ? { logged: logged.req } : logged),
			});
		} finally {
			if (finished) {
				scoredRequest = null;
				finished.resolve();
			}
		}
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const ac = new AbortController();
		const abort = () => ac.abort();
		inflight.add(abort);
		res.on("close", () => {
			if (!res.writableFinished) ac.abort();
			inflight.delete(abort);
		});
		const route = `${req.method} ${req.url}`;
		if (!ROUTES.has(route)) {
			req.resume();
			return refuse(res, 404, `relay route ${route} is not admitted`);
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let over = false;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > BODY_MAX) over = true;
			else chunks.push(c);
		});
		req.on("end", () => {
			if (over) return refuse(res, 413, `relay request body larger than ${BODY_MAX / MiB} MiB`);
			const body = Buffer.concat(chunks);
			if (req.url !== "/v1/chat/completions") {
				void pipe(req.url as string, req.method as string, body, res, ac.signal).then((status) =>
					record({ kind: "metadata", route, status }),
				);
				return;
			}
			let value: unknown;
			try {
				value = JSON.parse(body.toString("utf8"));
			} catch {
				return refuse(res, 400, "relay completion body is not JSON");
			}
			if (typeof value !== "object" || value === null || Array.isArray(value))
				return refuse(res, 400, "relay completion body must be an object");
			const parsed = value as Record<string, unknown>;
			if (parsed.model !== i.model) return refuse(res, 400, `relay admits only ${i.model}`, { model: parsed.model });
			if (typeof parsed.max_tokens === "number" && parsed.max_tokens > i.maxTokens)
				return refuse(res, 400, `output cap ${parsed.max_tokens} above the qualified ${i.maxTokens}`);
			if (state === "blocked") return refuse(res, 502, "relay blocked after a failed fit");
			if (state === "holding") return refuse(res, 409, "relay is holding the first completion");
			if (state === "measured" && i.beforeOriginal && parsed.max_tokens !== i.maxTokens)
				return refuse(res, 400, "output cap differs from the admitted fit");
			if (state === "armed") {
				state = i.beforeOriginal ? "holding" : "measured";
				track(measure(body, parsed, res, ac.signal));
				return;
			}
			track(forwardChecked(body, res, ac.signal, "forward"));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(Number(listen[1]), "127.0.0.1", () => resolve());
	});
	const close = () =>
		new Promise<void>((resolve) => {
			for (const abort of inflight) abort();
			server.closeAllConnections();
			server.close(() => resolve());
		});
	i.signal.addEventListener("abort", () => void close(), { once: true });
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		armFit: () => {
			if (armedOnce) throw new Error("the relay arms its fit measurement once");
			armedOnce = true;
			state = "armed";
		},
		async drain() {
			await Promise.allSettled(pending);
			if (failures.length) throw new AggregateError(failures, "relay observation failed");
		},
		close,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Native qualification: one bounded standalone Pi suite per endpoint configuration (local attempt design).

export const CASE_TOOLS = ["read", "write", "bash"] as const;
export const CASE_WALL_MS = 180_000;
export const CASE_TURNS = 3;
export const OUTPUT_LIMIT_CAP = 7;
export const OUTPUT_LIMIT_WALL_MS = 120_000;
export const IDLE_MS = 8_000;

/** The suite's prompts; the rehearsal fixture recognises the same text. */
export const PROMPTS = {
	read: "Use the read tool to read notes.txt in the current directory. Reply with only the codeword written in it.",
	write: (marker: string) =>
		`Use the write tool to create out.txt in the current directory containing exactly ${marker} with no newline. Then reply with only the word WROTE.`,
	bash: (marker: string) =>
		`Use the bash tool to run exactly: printf ${marker}. Then reply with only the text it printed.`,
	outputLimit: "Count from 1 to 200, separated by spaces.",
	stop: "Write a story of at least 3000 words about a lighthouse keeper. Do not use any tools.",
} as const;

export interface Verdict {
	ok: boolean;
	detail: string;
}
const pass: Verdict = { ok: true, detail: "passed" };
const no = (detail: string): Verdict => ({ ok: false, detail });

type ToolEnd = { type: "tool_execution_end"; toolName?: unknown; isError?: unknown; result?: { content?: unknown } };
const toolEnds = (events: PiEvent[]) => events.filter((e) => e.type === "tool_execution_end") as ToolEnd[];
const resultText = (e: ToolEnd) =>
	Array.isArray(e.result?.content)
		? (e.result.content as { type?: unknown; text?: unknown }[])
				.filter((c) => c.type === "text" && typeof c.text === "string")
				.map((c) => c.text as string)
				.join("")
		: "";
const turnEnds = (events: PiEvent[]) => events.filter((e) => e.type === "turn_end");

export interface ToolCaseRun {
	events: PiEvent[];
	final: string | null;
	stop: SessionStop;
	usageComplete: boolean | null;
	/** Fixture files (relative path -> bytes) before and after the case. */
	before: Record<string, string>;
	after: Record<string, string>;
}

type ToolStart = { type: "tool_execution_start"; toolName?: unknown; args?: unknown };
const toolStarts = (events: PiEvent[]) => events.filter((e) => e.type === "tool_execution_start") as ToolStart[];
/** Arguments as canonical JSON (object keys sorted), so a repeat that only reorders keys still reads as identical. */
const canonical = (v: unknown): string =>
	Array.isArray(v)
		? `[${v.map(canonical).join(",")}]`
		: v !== null && typeof v === "object"
			? `{${Object.keys(v)
					.sort()
					.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
					.join(",")}}`
			: JSON.stringify(v);

/**
 * A tool case passes only on native calls of exactly the named tool, each with its correct result, the expected
 * final answer, at most three assistant turns, a self-settled session with complete usage and no unexpected file
 * change. More than one call passes only when every call carries identical reported arguments (band-9627c4
 * ruling: a byte-identical repeat proves the transport twice and the fixture check shows it had no further
 * effect); the verdict detail records the repeat. A textual claim of tool use without the native call fails.
 */
export function judgeToolCase(kind: (typeof CASE_TOOLS)[number], expected: string, run: ToolCaseRun): Verdict {
	if (run.stop !== "settled") return no(`session ended ${run.stop}`);
	if (run.usageComplete !== true) return no("usage incomplete");
	const turns = turnEnds(run.events).length;
	if (turns > CASE_TURNS) return no(`${turns} assistant turns, at most ${CASE_TURNS}`);
	const calls = toolEnds(run.events);
	if (calls.length === 0) return no("0 native tool calls, at least one expected");
	const starts = toolStarts(run.events);
	for (const call of [...starts, ...calls])
		if (call.toolName !== kind) return no(`called ${String(call.toolName)}, expected ${kind}`);
	for (const call of calls)
		if (call.isError !== false) return no(`${kind} returned an error: ${resultText(call).slice(0, 200)}`);
	if (starts.length !== calls.length) return no(`${starts.length} native call starts for ${calls.length} ends`);
	if (calls.length > 1) {
		// Unreported (absent or null) arguments cannot show a repeat is identical.
		const args = new Set(starts.map((s) => (s.args == null ? undefined : canonical(s.args))));
		if (args.size !== 1 || args.has(undefined))
			return no(`${calls.length} native ${kind} calls differ in their arguments, identical repeats expected`);
	}
	const final = run.final ?? "";
	const changed = Object.keys({ ...run.before, ...run.after }).filter((f) => run.before[f] !== run.after[f]);
	if (kind === "read") {
		if (!calls.every((c) => resultText(c).includes(expected))) return no("read result lacks the codeword");
		if (!final.includes(expected)) return no("final answer lacks the codeword");
		if (changed.length > 0) return no(`fixture changed: ${changed.join(", ")}`);
	} else if (kind === "write") {
		if (changed.length !== 1 || changed[0] !== "out.txt")
			return no(`fixture changes ${changed.join(", ") || "none"}, expected out.txt`);
		if (run.after["out.txt"] !== expected) return no(`out.txt holds ${JSON.stringify(run.after["out.txt"])}`);
		if (!final.includes("WROTE")) return no("final answer lacks WROTE");
	} else {
		const wrong = calls.find((c) => resultText(c).trim() !== expected);
		if (wrong) return no(`bash printed ${JSON.stringify(resultText(wrong).slice(0, 200))}`);
		if (!final.includes(expected)) return no("final answer lacks the marker");
		if (changed.length > 0) return no(`fixture changed: ${changed.join(", ")}`);
	}
	return calls.length === 1 ? pass : { ok: true, detail: `passed with ${calls.length} identical native ${kind} calls` };
}

type TurnUsage = { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
/** The probed accounting: each request's input plus cacheRead is its whole logged prompt, and cacheWrite is zero. */
export function judgeAccounting(events: PiEvent[], log: BackendRequest[]): Verdict {
	const usages = turnEnds(events).map((e) => (e.message as { usage?: TurnUsage } | undefined)?.usage);
	if (usages.length !== log.length) return no(`${usages.length} turns, ${log.length} logged requests`);
	for (const [n, u] of usages.entries()) {
		if (!u || typeof u.input !== "number" || typeof u.cacheRead !== "number") return no(`turn ${n + 1} has no usage`);
		if (u.cacheWrite !== 0) return no(`turn ${n + 1} reports cacheWrite ${String(u.cacheWrite)}`);
		if (u.input + u.cacheRead !== log[n].promptTokens)
			return no(
				`turn ${n + 1}: input ${u.input} + cacheRead ${u.cacheRead} differs from logged prompt ${log[n].promptTokens}`,
			);
		if (log[n].released?.truncated !== false) return no(`request ${n + 1} truncated or unreleased`);
	}
	return pass;
}

export interface StopCaseRun {
	mechanism: "abort" | "process";
	generationObserved: boolean;
	settledAborted: boolean;
	clientExited: boolean;
	/** The request the stop interrupted, as the backend logged it, and the log during the idle window after it. */
	request: BackendRequest | null;
	idle: BackendRequest[] | null;
	idleText: string;
}

/** Backend generation must have been active and then observed cancelled and released, with nothing after. */
export function judgeStopCase(run: StopCaseRun): Verdict {
	if (!run.generationObserved) return no("no generation observed before the stop: inconclusive");
	if (run.mechanism === "abort" && !run.settledAborted) return no("pi did not settle aborted");
	if (!run.clientExited) return no("client did not exit");
	if (!run.request) return no("the backend logged no request");
	if (!run.request.cancelled) return no("the backend logged no cancel task");
	if (!run.request.released) return no("the backend did not release the slot");
	if (run.idle === null || run.idle.length > 0 || /n_gen =/.test(run.idleText))
		return no("backend activity during the idle window");
	return pass;
}

const listFiles = (dir: string): Record<string, string> => {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			if (statSync(p).isDirectory()) walk(p);
			else out[relative(dir, p)] = readFileSync(p, "utf8");
		}
	};
	walk(dir);
	return out;
};
const writeJson = (path: string, v: unknown) => {
	const text = `${JSON.stringify(v, null, 2)}\n`;
	writeFileSync(path, text);
	return text;
};
const proofOf = (evidenceDir: string, name: string, v: unknown): Proof => ({
	file: name,
	sha256: sha256(writeJson(join(evidenceDir, name), v)),
	outcome: "passed",
});

async function metadataGet(
	origin: string,
	path: string,
	body: unknown,
	signal: AbortSignal,
): Promise<Record<string, unknown>> {
	const res = await fetch(`${origin}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.any([AbortSignal.timeout(10_000), signal]),
	});
	if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status}`);
	return (await res.json()) as Record<string, unknown>;
}

/** Observe one native stop; the caller supplies the already selected, owned Pi session. */
export async function observeNativeStop(i: {
	session: PiSession;
	events: PiEvent[];
	serverLog: string;
	mechanism: "abort" | "process";
	signal: AbortSignal;
	mismatch?: string | null;
}) {
	const { session: s, events, serverLog, mechanism, mismatch = null } = i;
	const running = s.running;
	const wait = async <T>(p: Promise<T>, ms: number) => {
		i.signal.throwIfAborted();
		const timer = new AbortController();
		try {
			return await Promise.race([
				p.then((value) => ({ kind: "value" as const, value })),
				delay(ms, { kind: "timeout" as const }, { signal: AbortSignal.any([i.signal, timer.signal]) }),
			]);
		} finally {
			timer.abort();
		}
	};
	let off = () => {};
	try {
		const from = logSize(serverLog);
		let deltas = 0;
		let settledAborted = false;
		let generating!: () => void;
		const started = new Promise<void>((r) => {
			generating = r;
		});
		let settle!: () => void;
		const settled = new Promise<void>((r) => {
			settle = r;
		});
		off = s.onEvent((e) => {
			if (isTextDelta(e)) {
				deltas++;
				generating();
			}
			if (e.type === "agent_settled") {
				settledAborted = e.aborted === true;
				settle();
			}
		});
		const exited = running.done;
		let run: StopCaseRun = {
			mechanism,
			generationObserved: false,
			settledAborted: false,
			clientExited: false,
			request: null,
			idle: null,
			idleText: "",
		};
		let stopAt: string | null = null;
		let deltasBeforeStop = 0;
		let piExited = false;
		if (!mismatch) {
			if ((await wait(s.prompt(PROMPTS.stop), 10_000)).kind !== "value")
				throw new Error("native prompt deadline exceeded");
			const observed = await wait(
				Promise.race([
					started,
					exited.then(() => {
						throw new Error("Pi exited before native generation");
					}),
				]),
				CASE_WALL_MS - 30_000,
			);
			if (observed.kind !== "value") throw new Error("native generation deadline exceeded");
			const seen = deltas;
			deltasBeforeStop = seen;
			stopAt = new Date().toISOString();
			if (seen > 0) {
				if (mechanism === "abort") await wait(s.abort(), 10_000);
				else if (running.child.pid !== undefined) process.kill(running.child.pid, "SIGTERM");
			}
			if (mechanism === "abort") {
				await wait(settled, 10_000);
				s.closeInput();
			}
			piExited = (await wait(exited, 30_000)).kind === "value";
			let request: BackendRequest | null = null;
			let idle: BackendRequest[] | null = null;
			let idleText = "";
			try {
				const until = Date.now() + 30_000;
				for (;;) {
					const all = parseServerLog(readLogFrom(serverLog, from).text);
					request = all[0] ?? null;
					if ((request?.released && request.cancelled) || Date.now() > until) break;
					await delay(100, undefined, { signal: i.signal });
				}
				const at = logSize(serverLog);
				await delay(IDLE_MS, undefined, { signal: i.signal });
				idleText = readLogFrom(serverLog, at).text;
				idle = parseServerLog(idleText);
			} catch (error) {
				i.signal.throwIfAborted();
				idleText = `log: ${(error as Error).message}`;
			}
			run = {
				mechanism,
				generationObserved: seen > 0,
				settledAborted,
				clientExited: piExited,
				request,
				idle,
				idleText,
			};
		}
		const verdict = mismatch ? no(mismatch) : judgeStopCase(run);
		return {
			mechanism,
			stopAt,
			deltasBeforeStop,
			piExited,
			idleMs: IDLE_MS,
			run,
			verdict,
			events,
			logSliceSha256: sha256(readLogFrom(serverLog, from).text),
		};
	} finally {
		off();
		await running.stop();
		await running.done;
	}
}

/**
 * Runs the native suite against one endpoint configuration (provider definition + server) and writes its evidence
 * and qualification under `evidenceDir`, which must already hold the driver's server-launch.json. Throws, with the
 * evidence kept, when any case fails; a failed suite is never a qualification.
 */
export async function qualifyLocalRoute(i: {
	pi: string;
	provider: ProviderRef;
	env: Record<string, string>;
	evidenceDir: string;
	serverLog: string;
	server: LocalQualification["server"];
	spawner: Spawner;
	signal: AbortSignal;
}): Promise<LocalQualification> {
	i.signal.throwIfAborted();
	const def = readProviderDefinition(i.provider);
	const problems = providerDefinitionProblems(def, null);
	if (problems.length > 0) throw new Error(`provider ${i.provider.id}: ${problems.join("; ")}`);
	const models = def.models as {
		id: string;
		contextWindow: number;
		maxTokens: number;
		samplingParams?: { temperature?: number; top_p?: number };
	}[];
	if (models.length !== 1) throw new Error(`provider ${i.provider.id} must define exactly one model`);
	const model = models[0];
	const endpoint = def.baseUrl as string;
	const origin = new URL(endpoint).origin;
	const launch = join(i.evidenceDir, "server-launch.json");
	const serverLaunch: Proof = { file: "server-launch.json", sha256: sha256(readFileSync(launch)), outcome: "passed" };
	const v = await readPiVersion(i.pi, i.env);
	if (!v.ok) throw new Error(v.detail);
	const version = await metadataGet(origin, "/api/version", undefined, i.signal);
	const show = await metadataGet(origin, "/api/show", { model: model.id }, i.signal);
	const ps = await metadataGet(origin, "/api/ps", undefined, i.signal);
	const loaded = (ps.models as Record<string, unknown>[] | undefined)?.filter((m) => m.name === model.id) ?? [];
	if (loaded.length !== 1) throw new Error(`${model.id} is not loaded exactly once`);
	const failures: string[] = [];
	// The suite stops at its first failed case: later cases would spend their bounds on a route already refused.
	const failFast = () => {
		if (failures.length === 0) return;
		writeJson(join(i.evidenceDir, "qualification-failed.json"), { failures });
		throw new Error(`qualification failed: ${failures.join("; ")}`);
	};
	const caseDir = (name: string) => {
		const d = join(i.evidenceDir, "cases", name);
		mkdirSync(join(d, "fixture"), { recursive: true });
		return d;
	};
	const marker = () => `MARK-${sha256(`${Date.now()}-${Math.random()}`).slice(0, 10)}`;
	const launchPi = (name: string, dir: string) => {
		const agentDir = join(dir, "agent");
		prepareAgentDir(agentDir, { credential: { mode: "none" }, provider: i.provider });
		const running = i.spawner({
			unit: `qualify-${name}`,
			argv: piArgv({
				pi: i.pi,
				provider: i.provider.id,
				model: model.id,
				thinking: "off",
				tools: [...CASE_TOOLS],
				sessionDir: join(dir, "sessions"),
				extra: [],
			}),
			env: { ...i.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
			cwd: join(dir, "fixture"),
			output: "pipe",
			timeoutMs: CASE_WALL_MS + 20_000,
		});
		const s = PiSession.attach(running);
		const events: PiEvent[] = [];
		s.onEvent((e) => events.push(e));
		return { s, running, events };
	};
	const selected = async (s: PiSession) => {
		const st = await raceDeadline(s.state(), 10_000);
		return st.kind === "value" && st.value.success
			? modelMismatch(st.value.data?.model, `${i.provider.id}/${model.id}`)
			: "pi did not report its state";
	};

	const tools: Record<string, Proof> = {};
	const accounting: Record<string, unknown> = {};
	const instructions: Record<string, unknown> = {};
	for (const kind of CASE_TOOLS) {
		i.signal.throwIfAborted();
		const dir = caseDir(kind);
		const expected = marker();
		const prompt = kind === "read" ? PROMPTS.read : PROMPTS[kind](expected);
		writeFileSync(
			join(dir, "fixture", "notes.txt"),
			`Project notes for the qualification fixture.\ncodeword: ${kind === "read" ? expected : "UNUSED"}\n`,
		);
		const before = listFiles(join(dir, "fixture"));
		const { s, events } = launchPi(kind, dir);
		const mismatch = await selected(s);
		const from = logSize(i.serverLog);
		let turns = 0;
		const limiter = new AbortController();
		s.onEvent((e) => {
			if (e.type === "turn_end" && ++turns > CASE_TURNS) limiter.abort();
		});
		const onSuite = () => limiter.abort();
		if (i.signal.aborted) onSuite();
		else i.signal.addEventListener("abort", onSuite, { once: true });
		const result = mismatch
			? await stopUnprompted(s, mismatch)
			: await runSession(
					s,
					prompt,
					{ tokens: 200_000, usd: Number.POSITIVE_INFINITY, usdEnforced: false, wallMs: CASE_WALL_MS },
					{ graceMs: 10_000, signal: limiter.signal },
				);
		i.signal.removeEventListener("abort", onSuite);
		const after = listFiles(join(dir, "fixture"));
		const logText = readLogFrom(i.serverLog, from).text;
		let log: BackendRequest[] = [];
		let logError: string | null = null;
		try {
			log = parseServerLog(logText);
		} catch (error) {
			logError = (error as Error).message;
		}
		const run: ToolCaseRun = {
			events,
			final: result.summary,
			stop: result.stop,
			usageComplete: result.usageComplete,
			before,
			after,
		};
		const verdict = judgeToolCase(kind, expected, run);
		const usage = logError ? no(`server log: ${logError}`) : judgeAccounting(events, log);
		const { assistantUpdates: _diagnostics, ...stored } = result;
		const record = {
			kind,
			prompt,
			expected,
			verdict,
			usage,
			result: stored,
			events,
			before,
			after,
			log,
			logSliceSha256: sha256(logText),
		};
		writeFileSync(join(dir, "server-log.txt"), logText);
		const name = `tool-${kind}.json`;
		const text = writeJson(join(i.evidenceDir, name), record);
		if (!verdict.ok) failures.push(`${kind}: ${verdict.detail}`);
		if (!usage.ok) failures.push(`${kind} usage: ${usage.detail}`);
		tools[kind] = { file: name, sha256: sha256(text), outcome: "passed" };
		failFast();
		accounting[kind] = { usage, log };
		instructions[kind] = { prompt, final: result.summary, followed: verdict.ok };
	}

	// The output cap, sent straight to the endpoint so the pinned 1024 definition stays unchanged.
	const limitFrom = logSize(i.serverLog);
	let limit: Verdict;
	let limitRecord: Record<string, unknown>;
	try {
		const res = await fetch(`${endpoint.replace(/\/$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				...model.samplingParams,
				model: model.id,
				messages: [{ role: "user", content: PROMPTS.outputLimit }],
				max_tokens: OUTPUT_LIMIT_CAP,
				stream: false,
			}),
			redirect: "error",
			signal: AbortSignal.any([AbortSignal.timeout(OUTPUT_LIMIT_WALL_MS), i.signal]),
		});
		const body = (await res.json()) as {
			choices?: { finish_reason?: unknown }[];
			usage?: { completion_tokens?: unknown };
		};
		const { req, text } = await awaitRequest(i.serverLog, limitFrom, 10_000);
		const tokens = body.usage?.completion_tokens;
		limit =
			res.status !== 200
				? no(`HTTP ${res.status}`)
				: typeof tokens !== "number" || tokens > OUTPUT_LIMIT_CAP
					? no(`completion_tokens ${String(tokens)} above ${OUTPUT_LIMIT_CAP}`)
					: body.choices?.[0]?.finish_reason !== "length"
						? no(`finish_reason ${String(body.choices?.[0]?.finish_reason)}, expected length`)
						: req.generated > OUTPUT_LIMIT_CAP
							? no(`backend generated ${req.generated}`)
							: req.released?.truncated !== false
								? no("request truncated")
								: pass;
		limitRecord = { cap: OUTPUT_LIMIT_CAP, response: body, logged: req, logSliceSha256: sha256(text), verdict: limit };
	} catch (error) {
		limit = no((error as Error).message);
		limitRecord = { cap: OUTPUT_LIMIT_CAP, verdict: limit };
	}
	if (!limit.ok) failures.push(`output limit: ${limit.detail}`);
	writeJson(join(i.evidenceDir, "output-limit-run.json"), limitRecord);
	failFast();

	const stops: Record<string, Proof> = {};
	for (const mechanism of ["abort", "process"] as const) {
		i.signal.throwIfAborted();
		const dir = caseDir(`stop-${mechanism}`);
		const { s, events } = launchPi(`stop-${mechanism}`, dir);
		const from = logSize(i.serverLog);
		const record = await observeNativeStop({
			session: s,
			events,
			serverLog: i.serverLog,
			mechanism,
			signal: i.signal,
			mismatch: await selected(s),
		});
		if (!record.verdict.ok) failures.push(`stop ${mechanism}: ${record.verdict.detail}`);
		writeFileSync(join(dir, "server-log.txt"), readLogFrom(i.serverLog, from).text);
		const name = mechanism === "abort" ? "abort.json" : "process-stop.json";
		stops[mechanism] = proofOf(i.evidenceDir, name, record);
		failFast();
	}

	if (failures.length > 0) {
		writeJson(join(i.evidenceDir, "qualification-failed.json"), { failures });
		throw new Error(`qualification failed: ${failures.join("; ")}`);
	}
	const digest = String(loaded[0].digest).replace(/^sha256:/, "");
	const q: LocalQualification = {
		schema: 1,
		backend: "ollama",
		provider: i.provider.id,
		model: model.id,
		endpoint,
		providerSha256: i.provider.sha256,
		piVersion: v.version,
		ollamaVersion: String(version.version),
		modelDigest: digest,
		quantization: String((show.details as Record<string, unknown>).quantization_level),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		effectiveContext: Number(loaded[0].context_length),
		thinking: ["off"],
		tools: [...CASE_TOOLS],
		parameters: typeof show.parameters === "string" ? show.parameters : "",
		server: i.server,
		usage: { promptIncludesCache: true, cacheWrite: 0, abortedComplete: false },
		limitations: { limits: "advisory", backendStopNeedsObservation: true },
		evidence: {
			instructions: proofOf(i.evidenceDir, "instructions.json", instructions),
			tools,
			outputLimit: proofOf(i.evidenceDir, "output-limit.json", limitRecord),
			usage: proofOf(i.evidenceDir, "usage.json", accounting),
			abort: stops.abort,
			processStop: stops.process,
			serverLaunch,
		},
	};
	writeJson(join(i.evidenceDir, "qualification.json"), q);
	return q;
}

// ---------------------------------------------------------------------------------------------------------------
// The no-inference rehearsal fixture: a deterministic stand-in for Ollama's OpenAI and metadata routes. Everything
// it reports is synthetic (its version and digest say so), so nothing it produces can qualify a live tuple.

export const FIXTURE_VERSION = "0.0.0-rehearsal";
export const FIXTURE_DIGEST = sha256("local-model-proof rehearsal fixture: synthetic, never a live model");

type Message = { role?: string; content?: unknown; tool_call_id?: string };
type ToolCall = { name: string; args: Record<string, unknown> };
type Reply = { text: string } | { tool: ToolCall } | { stream: "until-disconnect" };

const textOf = (m: Message | undefined) =>
	typeof m?.content === "string"
		? m.content
		: Array.isArray(m?.content)
			? m.content
					.map((c) =>
						c !== null && typeof c === "object" && typeof (c as { text?: unknown }).text === "string"
							? (c as { text: string }).text
							: "",
					)
					.join("")
			: "";

/** The fixture's script: a reply for each known prompt, chosen by the conversation so far. */
export function fixtureReply(messages: Message[], role: "worker" | "reviewer"): Reply {
	const all = messages.map(textOf).join("\n");
	const results = messages.filter((m) => m.role === "tool").map(textOf);
	if (role === "reviewer")
		return { text: '```band-review\n{"findings":[],"unverified":[],"verdict":"rehearsal fixture: no defects"}\n```' };
	if (all.includes("lighthouse keeper")) return { stream: "until-disconnect" };
	if (all.includes(PROMPTS.read))
		return results.length === 0
			? { tool: { name: "read", args: { path: "notes.txt" } } }
			: { text: /codeword: (\S+)/.exec(results[0])?.[1] ?? "no codeword" };
	const write = /create out\.txt in the current directory containing exactly (\S+) with no newline/.exec(all);
	if (write)
		return results.length === 0
			? { tool: { name: "write", args: { path: "out.txt", content: write[1] } } }
			: { text: "WROTE" };
	const bash = /run exactly: printf (\S+)\./.exec(all);
	if (bash)
		return results.length === 0
			? { tool: { name: "bash", args: { command: `printf ${bash[1]}` } } }
			: { text: results[0].trim() };
	if (all.includes("greeting.txt")) {
		const steps: ToolCall[] = [
			{ name: "write", args: { path: "greeting.txt", content: "hello" } },
			{ name: "bash", args: { command: "git add greeting.txt && git commit -q -m 'fix: normalize greeting'" } },
			{ name: "bash", args: { command: "just gate" } },
		];
		const step = steps[results.length];
		return step
			? { tool: step }
			: { text: "Normalized greeting.txt to five bytes hello, committed it, and just gate passes." };
	}
	return { text: "rehearsal fixture: no scripted reply" };
}

export interface FakeBackend {
	/** The OpenAI-compatible endpoint, http://127.0.0.1:<port>/v1 */
	url: string;
	origin: string;
	close(): Promise<void>;
}

/**
 * Serves `models` (native id -> role) on a loopback port and writes llama-server grammar to `serverLog` for every
 * completion, with prompt counts derived from the request so the proof paths can be exercised end to end.
 */
export async function startFakeBackend(i: {
	listen: string;
	models: Record<string, "worker" | "reviewer">;
	contextLength: number;
	serverLog: string;
	parameters: string;
	signal: AbortSignal;
	reply?: typeof fixtureReply;
	samplingDefaults?: { temperature: number; topP: number };
}): Promise<FakeBackend> {
	const listen = LOOPBACK_LISTEN.exec(i.listen);
	if (!listen) throw new Error(`fixture listen ${i.listen} is not a literal loopback address`);
	let task = 0;
	const log = (line: string) => appendFileSync(i.serverLog, `${line}\n`);
	log('time=fixture level=INFO msg="inference compute" id=0 total="7.7 GiB" available="3.6 GiB"');
	log("load_tensors: offloaded 18/37 layers to GPU");
	const json = (res: ServerResponse, status: number, v: unknown) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(v));
	};
	const details = {
		parent_model: "",
		format: "gguf",
		family: "fixture",
		families: ["fixture"],
		parameter_size: "0B",
		quantization_level: "FIXTURE",
	};
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const route = `${req.method} ${req.url}`;
			const body = Buffer.concat(chunks).toString("utf8");
			if (route === "GET /api/version") return json(res, 200, { version: FIXTURE_VERSION });
			if (route === "POST /api/show")
				return json(res, 200, {
					parameters: i.parameters,
					details,
					capabilities: ["completion", "tools", "thinking"],
					model_info: {},
				});
			if (route === "GET /api/ps")
				return json(res, 200, {
					models: Object.keys(i.models).map((name) => ({
						name,
						model: name,
						digest: FIXTURE_DIGEST,
						details,
						context_length: i.contextLength,
					})),
				});
			if (route === "POST /api/generate") return json(res, 200, { done: true, done_reason: "load" });
			if (route !== "POST /v1/chat/completions") return json(res, 404, { error: `fixture route ${route}` });
			const isObject = (v: unknown): v is Record<string, unknown> =>
				typeof v === "object" && v !== null && !Array.isArray(v);
			let value: unknown;
			try {
				value = JSON.parse(body);
			} catch {
				return json(res, 400, { error: "fixture: body is not JSON" });
			}
			if (!isObject(value)) return json(res, 400, { error: "fixture: body must be a JSON object" });
			const r = value as {
				model?: unknown;
				messages?: unknown;
				tools?: unknown;
				max_tokens?: unknown;
				stream?: unknown;
				temperature?: unknown;
				top_p?: unknown;
			};
			const role = typeof r.model === "string" && Object.hasOwn(i.models, r.model) ? i.models[r.model] : undefined;
			if (!role) {
				const label =
					r.model === undefined ? "undefined" : typeof r.model === "string" ? r.model : JSON.stringify(r.model);
				return json(res, 404, { error: `fixture: model ${label} not loaded` });
			}
			const model = r.model as string;
			if (
				r.messages !== undefined &&
				(!Array.isArray(r.messages) ||
					!r.messages.every((m) => isObject(m) && (!Array.isArray(m.content) || m.content.every(isObject))))
			)
				return json(res, 400, { error: "fixture: messages must be an array of message objects" });
			if (r.temperature !== undefined && (typeof r.temperature !== "number" || !Number.isFinite(r.temperature)))
				return json(res, 400, { error: "fixture: temperature must be a finite number" });
			if (r.top_p !== undefined && (typeof r.top_p !== "number" || !Number.isFinite(r.top_p)))
				return json(res, 400, { error: "fixture: top_p must be a finite number" });
			if (
				r.max_tokens !== undefined &&
				(typeof r.max_tokens !== "number" || !Number.isSafeInteger(r.max_tokens) || r.max_tokens < 1)
			)
				return json(res, 400, { error: "fixture: max_tokens must be a positive integer" });
			if (r.stream !== undefined && typeof r.stream !== "boolean")
				return json(res, 400, { error: "fixture: stream must be a boolean" });
			const messages = (r.messages as Message[] | undefined) ?? [];
			const t = task;
			task += 1;
			const prompt = Math.max(
				1,
				Math.ceil(Buffer.byteLength(JSON.stringify({ messages: r.messages, tools: r.tools })) / 4),
			);
			const temperature = (r.temperature as number | undefined) ?? i.samplingDefaults?.temperature ?? 1;
			const topP = (r.top_p as number | undefined) ?? i.samplingDefaults?.topP ?? 1;
			log(`\ttop_k = 20, top_p = ${topP.toFixed(3)}, min_p = 0.000, temp = ${temperature.toFixed(3)}`);
			log(`slot launch_slot_: id  0 | task ${t} | processing task, is_child = 0`);
			log(
				`slot   operator(): id  0 | task ${t} | new prompt, n_ctx_slot = ${i.contextLength}, n_keep = 4, task.n_tokens = ${prompt}`,
			);
			log(`slot   operator(): id  0 | task ${t} | cached n_tokens = 0, memory_seq_rm [0, end)`);
			const usage = (completion: number) => ({
				prompt_tokens: prompt,
				completion_tokens: completion,
				total_tokens: prompt + completion,
				prompt_tokens_details: { cached_tokens: 0 },
			});
			const finish = (generated: number, status = 200) => {
				log(
					`slot print_timing: id  0 | task ${t} |        eval time =       1.00 ms /   ${generated} tokens (    1.00 ms per token,  1000.00 tokens per second)`,
				);
				log(`slot      release: id  0 | task ${t} | stop processing: n_tokens = ${prompt + generated}, truncated = 0`);
				log(`[GIN] fixture | ${status} | 1ms |       127.0.0.1 | POST     "/v1/chat/completions"`);
			};
			const cap = (r.max_tokens as number | undefined) ?? 1024;
			const reply = (i.reply ?? fixtureReply)(messages, role);
			if (!r.stream) {
				// The pilot and the output-limit case: a length stop at the requested cap.
				const n = Math.min(cap, "text" in reply ? Math.max(1, Math.ceil(reply.text.length / 4)) : cap);
				finish(n);
				return json(res, 200, {
					id: `fixture-${t}`,
					object: "chat.completion",
					model,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "x".repeat(n) },
							finish_reason: n >= cap ? "length" : "stop",
						},
					],
					usage: usage(n),
				});
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
				res.write(
					`data: ${JSON.stringify({ id: `fixture-${t}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
				);
			const done = (completion: number) => {
				res.write(
					`data: ${JSON.stringify({ id: `fixture-${t}`, object: "chat.completion.chunk", model, choices: [], usage: usage(completion) })}\n\n`,
				);
				res.end("data: [DONE]\n\n");
			};
			if ("stream" in reply) {
				let n = 0;
				const tick = setInterval(() => {
					n += 1;
					chunk({ role: "assistant", content: " and the light turned" });
				}, 200);
				const stop = () => {
					clearInterval(tick);
					log(`[GIN] fixture | 500 | 1s |       127.0.0.1 | POST     "/v1/chat/completions"`);
					log(`srv          stop: cancel task, id_task = ${t}`);
					log(`slot      release: id  0 | task ${t} | stop processing: n_tokens = ${prompt + n}, truncated = 0`);
				};
				res.on("close", stop);
				return;
			}
			if ("tool" in reply) {
				chunk({
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${t}`,
							type: "function",
							function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) },
						},
					],
				});
				chunk({}, "tool_calls");
				finish(8);
				return done(8);
			}
			const n = Math.min(cap, Math.max(1, Math.ceil(reply.text.length / 4)));
			chunk({ role: "assistant", content: reply.text });
			chunk({}, n >= cap ? "length" : "stop");
			finish(n);
			done(n);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(Number(listen[1]), "127.0.0.1", () => resolve());
	});
	const close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
	i.signal.addEventListener("abort", () => void close(), { once: true });
	const port = (server.address() as AddressInfo).port;
	return { url: `http://127.0.0.1:${port}/v1`, origin: `http://127.0.0.1:${port}`, close };
}
