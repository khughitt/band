import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export interface ProviderRef {
	id: string;
	file: string;
	sha256: string;
}

// pi 1.1.0 KnownProvider (pi-ai/dist/types.d.ts, 42 ids): what pi offers under band's launch flags
// with no models.json entry.
export const PI_LAUNCH_PROVIDERS: ReadonlySet<string> = new Set([
	"amazon-bedrock",
	"ant-ling",
	"anthropic",
	"google",
	"google-vertex",
	"openai",
	"azure",
	"openai-codex",
	"radius",
	"typesafe",
	"nvidia",
	"deepseek",
	"github-copilot",
	"xai",
	"groq",
	"cerebras",
	"openrouter",
	"vercel-ai-gateway",
	"zai",
	"zai-coding-cn",
	"mistral",
	"minimax",
	"minimax-cn",
	"moonshotai",
	"moonshotai-cn",
	"huggingface",
	"fireworks",
	"together",
	"baseten",
	"opencode",
	"opencode-go",
	"kimi-coding",
	"meta",
	"cloudflare-workers-ai",
	"cloudflare-ai-gateway",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"xiaomi",
	"xiaomi-token-plan-cn",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-sgp",
]);

// The ids a grant may not take: a models.json entry on one of these would edit a pi provider. The llama
// extension's LLAMA_PROVIDER_ID is reserved but not launchable, since band runs pi with --no-extensions.
export const PI_RESERVED_PROVIDERS: ReadonlySet<string> = new Set([...PI_LAUNCH_PROVIDERS, "llama.cpp"]);

const PROVIDER_KEYS = new Set(["name", "baseUrl", "api", "apiKey", "headers", "compat", "models"]);
const MODEL_KEYS = new Set([
	"id",
	"name",
	"reasoning",
	"input",
	"contextWindow",
	"maxTokens",
	"thinkingLevelMap",
	"cost",
	"compat",
]);
const LOCAL_MODEL_KEYS = new Set([...MODEL_KEYS, "samplingParams"]);
const LOCAL_SAMPLING_LIMITS = new Map([
	["temperature", 2],
	["top_p", 1],
]);
// ModelThinkingLevel in pi-ai/dist/types.d.ts: "off" plus ThinkingLevel.
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"];
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-api-key", "api-key"]);

const BOOLEAN_COMPAT = [
	"supportsStore",
	"supportsDeveloperRole",
	"supportsReasoningEffort",
	"supportsFinishReason",
	"supportsStrictMode",
	"requiresToolResultName",
	"requiresAssistantAfterToolResult",
	"requiresThinkingAsText",
	"requiresReasoningContentOnAssistantMessages",
];
const COMPAT: Record<string, readonly unknown[]> = {
	...Object.fromEntries(BOOLEAN_COMPAT.map((k) => [k, [true, false]])),
	supportsUsageInStreaming: [true],
	maxTokensField: ["max_completion_tokens", "max_tokens"],
	thinkingFormat: [
		"openai",
		"openrouter",
		"deepseek",
		"together",
		"zai",
		"qwen",
		"qwen-chat-template",
		"string-thinking",
		"ant-ling",
	],
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sub = (path: string, key: string) => (path ? `${path}.${key}` : key);

function refusedKeys(o: Obj, allowed: Set<string>, path: string, out: string[]): void {
	for (const key of Object.keys(o)) {
		if (!allowed.has(key)) out.push(`${sub(path, key)}: not an accepted key`);
	}
}

function noCommands(v: unknown, path: string, out: string[]): void {
	if (typeof v === "string") {
		if (v.startsWith("!")) out.push(`${path}: a value starting with "!" is a command`);
	} else if (Array.isArray(v)) {
		v.forEach((x, i) => noCommands(x, `${path}[${i}]`, out));
	} else if (isObj(v)) {
		for (const [k, x] of Object.entries(v)) noCommands(x, sub(path, k), out);
	}
}

function compatProblems(v: unknown, path: string, out: string[]): void {
	if (!isObj(v)) {
		out.push(`${path}: not an object`);
		return;
	}
	for (const [key, value] of Object.entries(v)) {
		const accepted = Object.hasOwn(COMPAT, key) ? COMPAT[key] : undefined;
		if (!accepted) out.push(`${sub(path, key)}: not an accepted compat key`);
		else if (!accepted.includes(value)) {
			out.push(`${sub(path, key)}: not an accepted value (${JSON.stringify(value)})`);
		}
	}
}

function samplingProblems(v: unknown, path: string, out: string[]): void {
	if (!isObj(v)) {
		out.push(`${path}: not an object`);
		return;
	}
	// Pi assigns samplingParams into the request body, so allow only these named sampler controls.
	for (const [key, value] of Object.entries(v)) {
		const max = LOCAL_SAMPLING_LIMITS.get(key);
		if (max === undefined) out.push(`${sub(path, key)}: not an accepted sampling key`);
		else if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
			out.push(`${sub(path, key)}: not a finite number from 0 to ${max}`);
	}
}

function modelProblems(m: unknown, path: string, local: boolean, out: string[]): void {
	if (!isObj(m)) {
		out.push(`${path}: not an object`);
		return;
	}
	refusedKeys(m, local ? LOCAL_MODEL_KEYS : MODEL_KEYS, path, out);
	if (typeof m.id !== "string" || m.id === "") {
		out.push(`${path}.id: not a non-empty string`);
	}
	if ("name" in m && (typeof m.name !== "string" || m.name === "")) out.push(`${path}.name: not a non-empty string`);
	if ("reasoning" in m && typeof m.reasoning !== "boolean") {
		out.push(`${path}.reasoning: not a boolean`);
	}
	if ("input" in m) {
		const ok = Array.isArray(m.input) && m.input.every((x) => x === "text" || x === "image");
		if (!ok) out.push(`${path}.input: not a list of "text" and "image"`);
	}
	for (const key of ["contextWindow", "maxTokens"]) {
		if (key in m && !(Number.isInteger(m[key]) && (m[key] as number) > 0)) {
			out.push(`${path}.${key}: not a positive integer`);
		}
	}
	if ("thinkingLevelMap" in m) {
		const map = m.thinkingLevelMap;
		if (!isObj(map)) out.push(`${path}.thinkingLevelMap: not an object`);
		else {
			for (const [key, value] of Object.entries(map)) {
				if (!THINKING_LEVELS.has(key)) {
					out.push(`${path}.thinkingLevelMap.${key}: not a pi thinking level`);
				} else if (typeof value !== "string" && value !== null) {
					out.push(`${path}.thinkingLevelMap.${key}: not a string or null`);
				}
			}
		}
	}
	if (!isObj(m.cost)) out.push(`${path}.cost: missing or not an object`);
	else {
		for (const key of Object.keys(m.cost)) {
			if (!COST_KEYS.includes(key)) out.push(`${path}.cost.${key}: not an accepted cost key`);
		}
		for (const key of COST_KEYS) {
			const n = m.cost[key];
			if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
				out.push(`${path}.cost.${key}: not a finite non-negative number`);
			}
		}
	}
	if ("compat" in m) compatProblems(m.compat, `${path}.compat`, out);
	if (local && "samplingParams" in m) samplingProblems(m.samplingParams, `${path}.samplingParams`, out);
}

function headerProblems(h: unknown, refs: string[], out: string[]): void {
	if (!isObj(h)) {
		out.push("headers: not an object");
		return;
	}
	for (const [name, value] of Object.entries(h)) {
		const path = `headers.${name}`;
		if (typeof value !== "string") {
			out.push(`${path}: not a string`);
			continue;
		}
		const granted = refs.includes(value);
		if (value.includes("$") && !granted) {
			out.push(`${path}: contains "$" other than the granted credential reference`);
		}
		if (CREDENTIAL_HEADERS.has(name.toLowerCase()) && !granted) {
			out.push(`${path}: a credential-bearing header may only be the granted credential reference`);
		}
	}
}

// The probed unauthenticated route: literal loopback, explicit port, path /v1. Matched on the raw string, so no
// spelling that URL parsing would normalize into loopback (127.1, 0x7f000001, localhost) is ever accepted.
const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/v1\/?$/;
// The fixed placeholder pi sends as the bearer for a server that checks none.
export const LOCAL_API_KEY = "ollama";

// One entry per problem, "<json path>: <reason>"; empty when the definition is valid.
// `env` is the credential env var every model on the provider names; null selects the unauthenticated local rules.
export function providerDefinitionProblems(def: unknown, env: string | null): string[] {
	const out: string[] = [];
	if (!isObj(def)) return ["$: not an object"];
	const refs = env === null ? [] : [`$${env}`, `\${${env}}`];
	refusedKeys(def, PROVIDER_KEYS, "", out);
	if ("name" in def && (typeof def.name !== "string" || def.name === "")) out.push("name: not a non-empty string");
	if (typeof def.baseUrl !== "string") out.push("baseUrl: not a string");
	else if (env === null) {
		const port = LOCAL_URL.exec(def.baseUrl)?.[1];
		if (port === undefined || Number(port) > 65535)
			out.push("baseUrl: not http://127.0.0.1:<port>/v1 or http://[::1]:<port>/v1");
	} else {
		let https = false;
		try {
			https = new URL(def.baseUrl).protocol === "https:";
		} catch {}
		if (!https) out.push("baseUrl: not an https: URL");
	}
	if (def.api !== "openai-completions") out.push(`api: must be "openai-completions"`);
	if (env === null) {
		if (def.apiKey !== LOCAL_API_KEY)
			out.push(`apiKey: must be exactly "${LOCAL_API_KEY}" for an unauthenticated local provider`);
	} else if (typeof def.apiKey !== "string" || !refs.includes(def.apiKey)) {
		out.push(`apiKey: must be exactly ${refs[0]} or ${refs[1]}`);
	}
	if ("headers" in def) headerProblems(def.headers, refs, out);
	if ("compat" in def) compatProblems(def.compat, "compat", out);
	if (!Array.isArray(def.models) || def.models.length === 0) {
		out.push("models: not a non-empty array");
	} else {
		const seen = new Set<unknown>();
		def.models.forEach((m, i) => {
			modelProblems(m, `models[${i}]`, env === null, out);
			if (env === null && isObj(m) && isObj(m.cost)) {
				for (const key of COST_KEYS) {
					if (typeof m.cost[key] === "number" && m.cost[key] !== 0)
						out.push(`models[${i}].cost.${key}: must be 0 for an unauthenticated local provider`);
				}
			}
			const id = isObj(m) ? m.id : undefined;
			if (typeof id === "string" && id !== "") {
				if (seen.has(id)) out.push(`models[${i}].id: duplicate model id "${id}"`);
				seen.add(id);
			}
		});
	}
	noCommands(def, "", out);
	return out;
}

// Reads a policy-pinned provider definition; the bytes must match the pinned digest.
export function readProviderDefinition(ref: ProviderRef): Record<string, unknown> {
	let bytes: Buffer;
	try {
		bytes = readFileSync(ref.file);
	} catch (e) {
		throw new Error(`${ref.file}: ${(e as Error).message}`);
	}
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== ref.sha256) {
		throw new Error(`${ref.file}: sha256 ${actual} does not match the policy's ${ref.sha256}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch (e) {
		throw new Error(`${ref.file}: ${(e as Error).message}`);
	}
	if (!isObj(parsed)) throw new Error(`${ref.file}: not a JSON object`);
	return parsed;
}
