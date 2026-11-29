import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ModelPolicy } from "./config.ts";
import { type ProviderRef, readProviderDefinition } from "./provider.ts";

/** A policy pin on a local model's qualification JSON: its absolute path and the SHA-256 of its bytes. */
export interface QualificationRef {
	file: string;
	sha256: string;
}

export interface Proof {
	file: string;
	sha256: string;
	outcome: "passed";
}

/**
 * The reviewed record that one endpoint configuration (server, model, provider definition, pi) passed the standalone
 * tool, instruction, output-limit, usage and cancellation cases. It is an assertion with hashed evidence, not an
 * authenticated claim: server-only settings rest on the owned launch evidence, and live APIs cannot attest to them.
 */
export interface LocalQualification {
	schema: 1;
	backend: "ollama";
	provider: string;
	model: string;
	endpoint: string;
	providerSha256: string;
	piVersion: string;
	ollamaVersion: string;
	modelDigest: string;
	quantization: string;
	contextWindow: number;
	maxTokens: number;
	effectiveContext: number;
	thinking: string[];
	tools: string[];
	parameters: string;
	server: {
		cloudDisabled: true;
		numParallel: 1;
		maxLoadedModels: 1;
		keepAlive: -1;
		flashAttention: boolean;
		kvCacheType: string;
	};
	usage: { promptIncludesCache: true; cacheWrite: 0; abortedComplete: false };
	limitations: { limits: "advisory"; backendStopNeedsObservation: true };
	evidence: {
		instructions: Proof;
		tools: Record<string, Proof>;
		outputLimit: Proof;
		usage: Proof;
		abort: Proof;
		processStop: Proof;
		serverLaunch: Proof;
	};
}

export type LocalCheckName =
	| "local-qualification"
	| "local-capability"
	| "local-endpoint"
	| "local-identity"
	| "local-context";

/** What the endpoint showed at one moment, beside the qualified settings no API can show (labelled as such). */
export interface LocalSnapshot {
	qualification: QualificationRef;
	provider: ProviderRef;
	model: string;
	endpoint: string;
	piVersion: string;
	observed: {
		ollamaVersion: string;
		modelDigest: string;
		quantization: string;
		contextLength: number;
		parameters: string;
		capabilities: string[];
	};
	qualified: {
		server: LocalQualification["server"];
		usage: LocalQualification["usage"];
		limitations: LocalQualification["limitations"];
	};
}

export type LocalCheck = { ok: true; snapshot: LocalSnapshot } | { ok: false; check: LocalCheckName; detail: string };
/** A local role's observations around its session; null for a hosted role, `after` null when never prompted. */
export interface LocalEvidence {
	before: LocalCheck | null;
	after: LocalCheck | null;
}

/** What pi reports it selected (get_state), compared with the qualified configuration before a prompt. */
export interface SelectedModel {
	baseUrl?: unknown;
	contextWindow?: unknown;
	maxTokens?: unknown;
	thinkingLevel?: unknown;
}

const MiB = 1024 * 1024;
const QUALIFICATION_MAX = MiB;
const PROOF_MAX = 32 * MiB;
const RESPONSE_MAX = 2 * MiB;
const DEADLINE_MS = 10_000;
// ModelThinkingLevel in pi-ai/dist/types.d.ts.
const PI_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const DIGEST = /^[0-9a-f]{64}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Invalid extends Error {}

/** Reads at most `max` bytes of a regular file without following a final symlink or waiting on a FIFO. */
function readBounded(path: string, max: number, what: string): Buffer {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (e) {
		throw new Invalid(`${what}: ${(e as Error).message}`);
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Invalid(`${what}: not a regular file`);
		if (st.size > max) throw new Invalid(`${what}: larger than ${max / MiB} MiB`);
		const buf = Buffer.alloc(st.size);
		let at = 0;
		while (at < st.size) {
			const n = readSync(fd, buf, at, st.size - at, at);
			if (n === 0) break;
			at += n;
		}
		if (at !== st.size || readSync(fd, Buffer.alloc(1), 0, 1, at) !== 0)
			throw new Invalid(`${what}: changed size while being read`);
		return buf;
	} finally {
		closeSync(fd);
	}
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function exactKeys(o: Obj, keys: readonly string[], at: string): void {
	for (const k of Object.keys(o))
		if (!keys.includes(k)) throw new Invalid(`${at ? `${at}.` : ""}${k}: not an accepted field`);
	for (const k of keys) if (!(k in o)) throw new Invalid(`${at ? `${at}.` : ""}${k}: missing`);
}
function obj(v: unknown, at: string): Obj {
	if (!isObj(v)) throw new Invalid(`${at}: not an object`);
	return v;
}
function text(v: unknown, at: string, empty = false): string {
	if (typeof v !== "string" || (!empty && v === ""))
		throw new Invalid(`${at}: not a ${empty ? "" : "non-empty "}string`);
	return v;
}
function count(v: unknown, at: string): number {
	if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new Invalid(`${at}: not a positive integer`);
	return v;
}
function digest(v: unknown, at: string): string {
	if (typeof v !== "string" || !DIGEST.test(v)) throw new Invalid(`${at}: not a lowercase SHA-256 digest`);
	return v;
}
function exactly(v: unknown, want: unknown, at: string): void {
	if (v !== want) throw new Invalid(`${at}: must be ${JSON.stringify(want)}`);
}
function names(v: unknown, at: string, o: { allowed?: Set<string>; empty?: boolean } = {}): string[] {
	if (!Array.isArray(v) || (v.length === 0 && !o.empty) || v.some((x) => typeof x !== "string" || x === ""))
		throw new Invalid(`${at}: not a ${o.empty ? "" : "non-empty "}list of names`);
	if (new Set(v).size !== v.length) throw new Invalid(`${at}: duplicate names`);
	if (o.allowed)
		for (const x of v) if (!o.allowed.has(x)) throw new Invalid(`${at}: "${x}" is not a pi thinking level`);
	return v as string[];
}

/** A proof path stays inside the qualification's directory, also after symlinks resolve, and hashes as pinned. */
function proof(v: unknown, at: string, base: string, self: string): Proof {
	const p = obj(v, at);
	exactKeys(p, ["file", "sha256", "outcome"], at);
	const file = text(p.file, `${at}.file`);
	const pinned = digest(p.sha256, `${at}.sha256`);
	exactly(p.outcome, "passed", `${at}.outcome`);
	if (isAbsolute(file) || file.split(/[\\/]/).includes(".."))
		throw new Invalid(`${at}.file: must be relative to the qualification, without ".."`);
	let real: string;
	try {
		real = realpathSync(join(base, file));
	} catch (e) {
		throw new Invalid(`${at}.file: ${(e as Error).message}`);
	}
	const inside = relative(base, real);
	if (inside === "" || inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside))
		throw new Invalid(`${at}.file: resolves outside the qualification's directory`);
	if (real === self) throw new Invalid(`${at}.file: is the qualification itself`);
	const actual = sha(readBounded(real, PROOF_MAX, `${at}.file`));
	if (actual !== pinned) throw new Invalid(`${at}.sha256: ${actual} does not match the pinned ${pinned}`);
	return { file, sha256: pinned, outcome: "passed" };
}

/** Parses and verifies a pinned qualification and every evidence file it names; throws naming the file and field. */
export function readQualification(ref: QualificationRef): LocalQualification {
	try {
		const bytes = readBounded(ref.file, QUALIFICATION_MAX, "file");
		const actual = sha(bytes);
		if (actual !== ref.sha256) throw new Invalid(`sha256 ${actual} does not match the policy's ${ref.sha256}`);
		let parsed: unknown;
		try {
			parsed = JSON.parse(bytes.toString("utf8"));
		} catch (e) {
			throw new Invalid(`json: ${(e as Error).message}`);
		}
		const q = obj(parsed, "$");
		exactKeys(
			q,
			[
				"schema",
				"backend",
				"provider",
				"model",
				"endpoint",
				"providerSha256",
				"piVersion",
				"ollamaVersion",
				"modelDigest",
				"quantization",
				"contextWindow",
				"maxTokens",
				"effectiveContext",
				"thinking",
				"tools",
				"parameters",
				"server",
				"usage",
				"limitations",
				"evidence",
			],
			"",
		);
		exactly(q.schema, 1, "schema");
		exactly(q.backend, "ollama", "backend");
		for (const k of ["provider", "model", "endpoint", "piVersion", "ollamaVersion", "quantization"]) text(q[k], k);
		for (const k of ["providerSha256", "modelDigest"]) digest(q[k], k);
		for (const k of ["contextWindow", "maxTokens", "effectiveContext"]) count(q[k], k);
		if ((q.contextWindow as number) > (q.effectiveContext as number))
			throw new Invalid("contextWindow: above the qualified effectiveContext");
		names(q.thinking, "thinking", { allowed: PI_THINKING });
		// A model qualified for tool-less sessions (a document kind's roles) lists none and proves none.
		const tools = names(q.tools, "tools", { empty: true });
		text(q.parameters, "parameters", true);
		const server = obj(q.server, "server");
		exactKeys(
			server,
			["cloudDisabled", "numParallel", "maxLoadedModels", "keepAlive", "flashAttention", "kvCacheType"],
			"server",
		);
		exactly(server.cloudDisabled, true, "server.cloudDisabled");
		exactly(server.numParallel, 1, "server.numParallel");
		exactly(server.maxLoadedModels, 1, "server.maxLoadedModels");
		exactly(server.keepAlive, -1, "server.keepAlive");
		if (typeof server.flashAttention !== "boolean") throw new Invalid("server.flashAttention: not a boolean");
		text(server.kvCacheType, "server.kvCacheType");
		const usage = obj(q.usage, "usage");
		exactKeys(usage, ["promptIncludesCache", "cacheWrite", "abortedComplete"], "usage");
		exactly(usage.promptIncludesCache, true, "usage.promptIncludesCache");
		exactly(usage.cacheWrite, 0, "usage.cacheWrite");
		exactly(usage.abortedComplete, false, "usage.abortedComplete");
		const limitations = obj(q.limitations, "limitations");
		exactKeys(limitations, ["limits", "backendStopNeedsObservation"], "limitations");
		exactly(limitations.limits, "advisory", "limitations.limits");
		exactly(limitations.backendStopNeedsObservation, true, "limitations.backendStopNeedsObservation");
		const evidence = obj(q.evidence, "evidence");
		exactKeys(
			evidence,
			["instructions", "tools", "outputLimit", "usage", "abort", "processStop", "serverLaunch"],
			"evidence",
		);
		const base = realpathSync(dirname(ref.file));
		const self = realpathSync(ref.file);
		for (const k of ["instructions", "outputLimit", "usage", "abort", "processStop", "serverLaunch"])
			proof(evidence[k], `evidence.${k}`, base, self);
		const toolProofs = obj(evidence.tools, "evidence.tools");
		const keys = Object.keys(toolProofs).sort();
		if (keys.join(",") !== [...tools].sort().join(","))
			throw new Invalid(`evidence.tools: proofs for ${keys.join(", ") || "none"}, tools ${tools.join(", ")}`);
		for (const t of tools) proof(toolProofs[t], `evidence.tools.${t}`, base, self);
		return q as unknown as LocalQualification;
	} catch (e) {
		if (e instanceof Invalid) throw new Error(`${ref.file}: ${e.message}`);
		throw e;
	}
}

const fail = (check: LocalCheckName, detail: string): Extract<LocalCheck, { ok: false }> => ({
	ok: false,
	check,
	detail,
});
// Ollama's API names a manifest digest with or without one "sha256:" prefix.
const canonicalDigest = (v: unknown) => (typeof v === "string" ? v.replace(/^sha256:/, "") : v);
const trimSlash = (url: string) => url.replace(/\/$/, "");

/** One bounded metadata request: no redirects, at most RESPONSE_MAX bytes, aborted with the whole check. */
async function metadata(f: typeof fetch, url: string, init: RequestInit, signal: AbortSignal): Promise<Obj> {
	const res = await f(url, { ...init, redirect: "error", signal });
	if (res.status !== 200) {
		await res.body?.cancel();
		throw new Invalid(`${url}: HTTP ${res.status}`);
	}
	const reader = res.body?.getReader();
	if (!reader) throw new Invalid(`${url}: no body`);
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > RESPONSE_MAX) {
			await reader.cancel();
			throw new Invalid(`${url}: response larger than ${RESPONSE_MAX / MiB} MiB`);
		}
		chunks.push(value);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch (e) {
		throw new Invalid(`${url}: ${(e as Error).message}`);
	}
	if (!isObj(parsed)) throw new Invalid(`${url}: not a JSON object`);
	return parsed;
}

/**
 * Checks one local role against its pinned qualification and what the granted loopback endpoint reports now:
 * version, the one loaded model's digest, quantization, parameters, capabilities and context. It only queries
 * metadata (/api/version, /api/show, /api/ps); it never loads, pulls or generates. `deadlineMs` bounds the whole
 * check, body reads included.
 */
interface LocalQualificationInput {
	model: ModelPolicy;
	piVersion: string;
	tools: readonly string[];
	thinking: string;
	selected?: SelectedModel;
}

export function checkLocalQualification(
	i: LocalQualificationInput,
):
	| Extract<LocalCheck, { ok: false }>
	| { ok: true; q: LocalQualification; endpoint: string; qualification: QualificationRef; provider: ProviderRef } {
	const m = i.model;
	if (!m.local || !m.provider || !("mode" in m.credential))
		return fail("local-qualification", `${m.id}: not a no-secret model with a granted provider and qualification`);
	let q: LocalQualification;
	let def: Obj;
	try {
		q = readQualification(m.local);
		def = readProviderDefinition(m.provider);
	} catch (e) {
		return fail("local-qualification", (e as Error).message);
	}
	const entry = Array.isArray(def.models) ? (def.models as Obj[]).find((x) => isObj(x) && x.id === q.model) : undefined;
	const endpoint = typeof def.baseUrl === "string" ? def.baseUrl : "";
	const mismatch = [
		`${q.provider}/${q.model}` !== m.id && `qualifies ${q.provider}/${q.model}, policy grants ${m.id}`,
		q.provider !== m.provider.id && `qualifies provider ${q.provider}, granted ${m.provider.id}`,
		q.providerSha256 !== m.provider.sha256 && "qualifies another provider definition digest",
		trimSlash(q.endpoint) !== trimSlash(endpoint) && `qualifies endpoint ${q.endpoint}, definition has ${endpoint}`,
		q.piVersion !== i.piVersion && `qualifies pi ${q.piVersion}, running ${i.piVersion}`,
		entry?.contextWindow !== q.contextWindow &&
			`qualifies contextWindow ${q.contextWindow}, definition declares ${entry?.contextWindow}`,
		entry?.maxTokens !== q.maxTokens && `qualifies maxTokens ${q.maxTokens}, definition declares ${entry?.maxTokens}`,
	].filter(Boolean);
	const sel = i.selected;
	if (sel) {
		mismatch.push(
			...[
				sel.contextWindow !== q.contextWindow &&
					`pi selected contextWindow ${String(sel.contextWindow)}, qualified ${q.contextWindow}`,
				sel.maxTokens !== q.maxTokens && `pi selected maxTokens ${String(sel.maxTokens)}, qualified ${q.maxTokens}`,
				(typeof sel.baseUrl !== "string" || trimSlash(sel.baseUrl) !== trimSlash(q.endpoint)) &&
					`pi selected endpoint ${String(sel.baseUrl)}, qualified ${q.endpoint}`,
				sel.thinkingLevel !== i.thinking &&
					`pi selected thinking ${String(sel.thinkingLevel)}, requested ${i.thinking}`,
			].filter((x): x is string => Boolean(x)),
		);
	}
	if (mismatch.length > 0) return fail("local-qualification", `${m.id}: ${mismatch.join("; ")}`);
	if (!q.thinking.includes(i.thinking))
		return fail("local-capability", `${m.id}: thinking "${i.thinking}" not qualified (${q.thinking.join(", ")})`);
	const unqualified = i.tools.filter((t) => !q.tools.includes(t));
	if (unqualified.length > 0)
		return fail("local-capability", `${m.id}: tools not qualified: ${unqualified.join(", ")}`);

	return { ok: true, q, endpoint, qualification: m.local, provider: m.provider };
}

export async function checkLocalModel(
	i: LocalQualificationInput & {
		signal?: AbortSignal;
		fetch?: typeof fetch;
		deadlineMs?: number;
	},
): Promise<LocalCheck> {
	const pinned = checkLocalQualification(i);
	if (!pinned.ok) return pinned;
	const { q, endpoint, qualification, provider } = pinned;
	const m = i.model;

	const origin = new URL(endpoint).origin;
	const deadline = AbortSignal.timeout(i.deadlineMs ?? DEADLINE_MS);
	// One failed request ends its siblings too, so nothing outlives the check.
	const sibling = new AbortController();
	const signal = AbortSignal.any([sibling.signal, deadline, ...(i.signal ? [i.signal] : [])]);
	const f = i.fetch ?? fetch;
	let version: Obj;
	let show: Obj;
	let ps: Obj;
	try {
		[version, show, ps] = await Promise.all([
			metadata(f, `${origin}/api/version`, { method: "GET" }, signal),
			metadata(
				f,
				`${origin}/api/show`,
				{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: q.model }) },
				signal,
			),
			metadata(f, `${origin}/api/ps`, { method: "GET" }, signal),
		]);
		if (typeof version.version !== "string") throw new Invalid("/api/version: version is not a string");
		if (!Array.isArray(show.capabilities) || show.capabilities.some((c) => typeof c !== "string"))
			throw new Invalid("/api/show: capabilities is not a list of strings");
		if (!isObj(show.details)) throw new Invalid("/api/show: details is not an object");
		if (show.parameters !== undefined && typeof show.parameters !== "string")
			throw new Invalid("/api/show: parameters is not a string");
		if (!Array.isArray(ps.models) || ps.models.some((x) => !isObj(x)))
			throw new Invalid("/api/ps: models is not a list");
	} catch (e) {
		const why = signal.aborted && !(e instanceof Invalid) ? `aborted: ${String(signal.reason)}` : (e as Error).message;
		sibling.abort();
		return fail("local-endpoint", `${m.id}: ${origin}: ${why}`);
	}
	const capabilities = show.capabilities as string[];
	const needed = [
		"completion",
		...(i.tools.length > 0 ? ["tools"] : []),
		...(i.thinking !== "off" ? ["thinking"] : []),
	];
	const missing = needed.filter((c) => !capabilities.includes(c));
	if (missing.length > 0)
		return fail("local-capability", `${m.id}: the server does not report ${missing.join(", ")} for ${q.model}`);

	const loaded = (ps.models as Obj[]).filter((x) => x.name === q.model || x.model === q.model);
	const quantization = (show.details as Obj).quantization_level;
	const parameters = (show.parameters as string | undefined) ?? "";
	const modelDigest = canonicalDigest(loaded[0]?.digest);
	const identity = [
		version.version !== q.ollamaVersion && `server ${version.version}, qualified ${q.ollamaVersion}`,
		loaded.length !== 1 && `${loaded.length} loaded models match ${q.model}; exactly one must`,
		loaded.length === 1 &&
			modelDigest !== q.modelDigest &&
			`loaded digest ${String(loaded[0].digest)}, qualified ${q.modelDigest}`,
		quantization !== q.quantization && `quantization ${String(quantization)}, qualified ${q.quantization}`,
		parameters !== q.parameters && "parameters differ from the qualified ones",
	].filter(Boolean);
	if (identity.length > 0) return fail("local-identity", `${m.id}: ${identity.join("; ")}`);

	const contextLength = loaded[0].context_length;
	if (typeof contextLength !== "number" || !Number.isInteger(contextLength) || contextLength <= 0)
		return fail("local-context", `${m.id}: loaded context_length ${String(contextLength)} is not a positive integer`);
	if (q.contextWindow > contextLength)
		return fail("local-context", `${m.id}: declared window ${q.contextWindow} above loaded context ${contextLength}`);
	if (contextLength !== q.effectiveContext)
		return fail("local-context", `${m.id}: loaded context ${contextLength}, qualified ${q.effectiveContext}`);

	return {
		ok: true,
		snapshot: {
			qualification,
			provider,
			model: m.id,
			endpoint,
			piVersion: i.piVersion,
			observed: {
				ollamaVersion: version.version as string,
				modelDigest: modelDigest as string,
				quantization: quantization as string,
				contextLength,
				parameters,
				capabilities,
			},
			qualified: { server: q.server, usage: q.usage, limitations: q.limitations },
		},
	};
}

/** checkLocalModel for a role at runtime: a throw (an unreadable pin, a fetch failure) becomes a named refusal. */
export async function observeLocal(i: Parameters<typeof checkLocalModel>[0]): Promise<LocalCheck> {
	try {
		return await checkLocalModel(i);
	} catch (error) {
		return fail("local-endpoint", `${i.model.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Whether a granted model is a no-secret local one (its credential grants an unauthenticated endpoint). */
export const isLocal = (m: ModelPolicy) => "mode" in m.credential;
