// Prints a pi provider definition for Hyper, and its sha256, for review before a policy pins it
// (docs/policy.md#providers). Writes nothing and spends nothing.
// Usage: node scripts/hyper-provider.ts --model <id> [--model <id>…] [--catalog <file>]
// The mapping follows @charmland/pi-hyper-provider 0.4.2 (src/models.ts toProviderModel, src/hyper.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { providerDefinitionProblems } from "../src/provider.ts";

const CATALOG_URL = "https://hyper.charm.land/v1/provider";
const ENV = "HYPER_API_KEY";
// pi's thinking levels above "off", in the order the extension walks them.
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
// The extension's ON_OFF_THINKING_LEVEL_MAP: a reasoner without levels is on (max) or off.
const ON_OFF = { off: "off", minimal: null, low: null, medium: null, high: null, xhigh: null, max: "max" };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// The catalog fields extension 0.4.2's ProviderModelSchema reads, with the check it applies.
// It reads default_reasoning_effort and maps it to nothing; any other field would be dropped
// silently, so a chosen model carrying one stops the script.
const isNonNegative = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isPositiveInteger = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
const isText = (v: unknown) => typeof v === "string" && v !== "";
const FIELDS: Record<string, { required: boolean; valid: (v: unknown) => boolean }> = {
	id: { required: true, valid: isText },
	name: { required: true, valid: isText },
	cost_per_1m_in: { required: true, valid: isNonNegative },
	cost_per_1m_out: { required: true, valid: isNonNegative },
	cost_per_1m_in_cached: { required: true, valid: isNonNegative },
	cost_per_1m_out_cached: { required: false, valid: isNonNegative },
	context_window: { required: true, valid: isPositiveInteger },
	default_max_tokens: { required: true, valid: isPositiveInteger },
	can_reason: { required: true, valid: (v) => typeof v === "boolean" },
	reasoning_levels: { required: false, valid: (v) => Array.isArray(v) && v.length > 0 && v.every(isText) },
	default_reasoning_effort: { required: false, valid: isText },
	supports_attachments: { required: true, valid: (v) => typeof v === "boolean" },
};

function checkEntry(id: string, entry: Obj): void {
	for (const key of Object.keys(entry)) {
		if (!Object.hasOwn(FIELDS, key)) throw new Error(`${id}: needs ${key}, which the provider allowlist refuses`);
	}
	for (const [key, field] of Object.entries(FIELDS)) {
		if (!(key in entry)) {
			if (field.required) throw new Error(`${id}: ${key} is missing from Hyper's catalog entry`);
		} else if (!field.valid(entry[key])) {
			throw new Error(`${id}: ${key} is not what extension 0.4.2 accepts (${JSON.stringify(entry[key])})`);
		}
	}
}

// buildThinkingLevelMap in the extension: "off" maps to the catalog's "off" or "none" level when it has one.
function thinkingLevelMap(levels: string[]): Record<string, string | null> {
	const map: Record<string, string | null> = { off: levels.find((l) => l === "off" || l === "none") ?? null };
	for (const level of LEVELS) map[level] = levels.includes(level) ? level : null;
	return map;
}

function toModel(m: Obj): Obj {
	const levels = (m.reasoning_levels as string[] | undefined) ?? [];
	const supportsReasoningEffort = levels.length > 0;
	const map = supportsReasoningEffort ? thinkingLevelMap(levels) : m.can_reason ? ON_OFF : undefined;
	return {
		id: m.id,
		name: m.name,
		reasoning: m.can_reason,
		...(map ? { thinkingLevelMap: map } : {}),
		input: m.supports_attachments ? ["text", "image"] : ["text"],
		// R3's cache reading: the "out" cached rate is what pi charges for cache reads.
		cost: {
			input: m.cost_per_1m_in,
			output: m.cost_per_1m_out,
			cacheRead: m.cost_per_1m_out_cached ?? 0,
			cacheWrite: m.cost_per_1m_in_cached,
		},
		contextWindow: m.context_window,
		maxTokens: m.default_max_tokens,
		compat: { supportsStore: false, supportsReasoningEffort, thinkingFormat: "deepseek", maxTokensField: "max_tokens" },
	};
}

// The provider object for `models`, in the order given. The extension sets baseUrl, api and the
// User-Agent header on every model; they are provider-level here, where policy load admits them (docs/policy.md#providers).
export function hyperDefinition(catalog: unknown, models: string[]): Record<string, unknown> {
	if (!isObj(catalog) || !Array.isArray(catalog.models)) throw new Error("Hyper's catalog has no models array");
	const entries = catalog.models as unknown[];
	const chosen = models.map((id) => {
		const entry = entries.find((e) => isObj(e) && e.id === id);
		if (!isObj(entry)) throw new Error(`${id}: not in Hyper's catalog`);
		checkEntry(id, entry);
		return toModel(entry);
	});
	const def = {
		name: "Charm Hyper",
		baseUrl: "https://hyper.charm.land/v1",
		api: "openai-completions",
		apiKey: `$${ENV}`,
		headers: { "User-Agent": "pi-hyper-provider/0.4.2" },
		models: chosen,
	};
	const problems = providerDefinitionProblems(def, ENV);
	if (problems.length > 0) throw new Error(`the definition fails the provider allowlist: ${problems.join("; ")}`);
	return def;
}

async function readCatalog(file: string | undefined): Promise<unknown> {
	if (file !== undefined) return JSON.parse(readFileSync(file, "utf8"));
	const res = await fetch(CATALOG_URL);
	if (!res.ok) throw new Error(`GET ${CATALOG_URL}: ${res.status} ${res.statusText}`);
	return res.json();
}

const USAGE = "usage: node scripts/hyper-provider.ts --model <id> [--model <id>…] [--catalog <file>]";

async function main(argv: string[]): Promise<number> {
	let values: { model?: string[]; catalog?: string };
	try {
		({ values } = parseArgs({
			args: argv,
			options: { model: { type: "string", multiple: true }, catalog: { type: "string" } },
		}));
	} catch (e) {
		console.error(`hyper-provider: ${(e as Error).message}\n${USAGE}`);
		return 2;
	}
	if (!values.model?.length) {
		console.error(USAGE);
		return 2;
	}
	const text = `${JSON.stringify(hyperDefinition(await readCatalog(values.catalog), values.model), null, 2)}\n`;
	process.stdout.write(text);
	process.stderr.write(`sha256 ${createHash("sha256").update(text).digest("hex")}\n`);
	return 0;
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(`hyper-provider: ${(error as Error).message}`);
			process.exitCode = 1;
		},
	);
}
