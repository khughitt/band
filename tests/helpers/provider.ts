import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderRef } from "../../src/provider.ts";

// biome-ignore lint/suspicious/noExplicitAny: fixture mutation
export type Def = Record<string, any>;

/** A provider definition that passes providerDefinitionProblems for HYPER_API_KEY. */
export const validDefinition = (): Def => ({
	baseUrl: "https://hyper.example/v1",
	api: "openai-completions",
	apiKey: "$HYPER_API_KEY",
	headers: { "User-Agent": "band-test" },
	models: [
		{
			id: "m1",
			reasoning: true,
			contextWindow: 131072,
			maxTokens: 8192,
			thinkingLevelMap: { low: "low", high: "high" },
			cost: { input: 0.16, output: 0.54, cacheRead: 0.03, cacheWrite: 0 },
			compat: {
				supportsDeveloperRole: false,
				maxTokensField: "max_tokens",
				thinkingFormat: "zai",
			},
		},
	],
});

/** Writes `def` to `<dir>/<id>.json` and returns a ref pinning those bytes, as a loaded policy would. */
export function writeProviderRef(dir: string, id: string, def: Def): ProviderRef {
	const file = join(dir, `${id}.json`);
	const text = JSON.stringify(def);
	writeFileSync(file, text);
	return { id, file, sha256: createHash("sha256").update(text).digest("hex") };
}

/** An unauthenticated loopback Ollama definition that passes providerDefinitionProblems(def, null). */
export const localDefinition = (): Def => ({
	baseUrl: "http://127.0.0.1:11434/v1",
	api: "openai-completions",
	apiKey: "ollama",
	compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
	models: [
		{
			id: "qwen3:8b",
			reasoning: true,
			contextWindow: 32768,
			maxTokens: 1024,
			thinkingLevelMap: { off: "none" },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
});
