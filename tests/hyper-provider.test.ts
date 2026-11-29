import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hyperDefinition } from "../scripts/hyper-provider.ts";
import { providerDefinitionProblems } from "../src/provider.ts";

const script = resolve(import.meta.dirname, "../scripts/hyper-provider.ts");
const fixturePath = resolve(import.meta.dirname, "fixtures/hyper-catalog.json");
// A trimmed live GET https://hyper.charm.land/v1/provider response (2026-10-28).
const fixture = () => JSON.parse(readFileSync(fixturePath, "utf8"));
const temporary: string[] = [];
afterAll(() => {
	for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

describe("hyperDefinition", () => {
	it("maps the catalog as extension 0.4.2 does", () => {
		expect(hyperDefinition(fixture(), ["glm-5.3-flash"])).toEqual({
			name: "Charm Hyper",
			baseUrl: "https://hyper.charm.land/v1",
			api: "openai-completions",
			apiKey: "$HYPER_API_KEY",
			headers: { "User-Agent": "pi-hyper-provider/0.4.2" },
			models: [
				{
					id: "glm-5.3-flash",
					name: "GLM 5.3 Flash",
					reasoning: true,
					thinkingLevelMap: {
						off: null,
						minimal: null,
						low: "low",
						medium: null,
						high: "high",
						xhigh: null,
						max: "max",
					},
					input: ["text", "image"],
					cost: { input: 0.16332, output: 0.5444, cacheRead: 0.031575, cacheWrite: 0 },
					contextWindow: 1048576,
					maxTokens: 131072,
					compat: {
						supportsStore: false,
						supportsReasoningEffort: true,
						thinkingFormat: "deepseek",
						maxTokensField: "max_tokens",
					},
				},
			],
		});
	});

	it("maps a 'none' reasoning level to off, an on/off reasoner to max, and a non-reasoner to no map", () => {
		const catalog = fixture();
		const qwen = hyperDefinition(catalog, ["qwen3.8-flash"]).models as Record<string, unknown>[];
		expect(qwen[0]?.thinkingLevelMap).toEqual({
			off: "none",
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		const { reasoning_levels, default_reasoning_effort, cost_per_1m_out_cached, ...bare } = catalog.models.find(
			(m: { id: string }) => m.id === "glm-5.3-flash",
		);
		catalog.models.push(
			{ ...bare, id: "on-off", cost_per_1m_out_cached, supports_attachments: false },
			{ ...bare, id: "plain", can_reason: false },
		);
		const [onOff, plain] = hyperDefinition(catalog, ["on-off", "plain"]).models as Record<string, unknown>[];
		expect(onOff?.thinkingLevelMap).toEqual({
			off: "off",
			minimal: null,
			low: null,
			medium: null,
			high: null,
			xhigh: null,
			max: "max",
		});
		expect(onOff?.input).toEqual(["text"]);
		expect((onOff?.compat as Record<string, unknown>).supportsReasoningEffort).toBe(false);
		expect(plain).not.toHaveProperty("thinkingLevelMap");
		expect(plain?.reasoning).toBe(false);
		expect((plain?.cost as Record<string, unknown>).cacheRead).toBe(0);
	});

	it("produces a definition the policy accepts", () => {
		const def = hyperDefinition(fixture(), ["glm-5.3-flash", "qwen3.8-flash"]);
		expect(providerDefinitionProblems(def, "HYPER_API_KEY")).toEqual([]);
		expect((def.models as { id: string }[]).map((m) => m.id)).toEqual(["glm-5.3-flash", "qwen3.8-flash"]);
	});

	it("refuses a model not in the catalog", () => {
		expect(() => hyperDefinition(fixture(), ["glm-5.3-flash", "nope"])).toThrow("nope: not in Hyper's catalog");
	});

	it("stops on a key the allowlist refuses", () => {
		const catalog = fixture();
		catalog.models[1].sampling_params = { temperature: 0.2 };
		expect(() => hyperDefinition(catalog, ["glm-5.3-flash", "qwen3.8-flash"])).toThrow(
			"qwen3.8-flash: needs sampling_params, which the provider allowlist refuses",
		);
	});

	it("refuses a catalog entry the extension's schema would refuse", () => {
		const catalog = fixture();
		catalog.models[0].context_window = "1M";
		expect(() => hyperDefinition(catalog, ["glm-5.3-flash"])).toThrow("glm-5.3-flash: context_window");
	});
});

describe("hyper-provider CLI", () => {
	it("prints the definition and its digest", () => {
		const home = mkdtempSync(join(tmpdir(), "hyper-provider-"));
		temporary.push(home);
		const r = spawnSync(
			process.execPath,
			[script, "--model", "glm-5.3-flash", "--model", "qwen3.8-flash", "--catalog", fixturePath],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home }, timeout: 10000 },
		);
		expect(r.status, r.stderr).toBe(0);
		const def = hyperDefinition(fixture(), ["glm-5.3-flash", "qwen3.8-flash"]);
		expect(r.stdout).toBe(`${JSON.stringify(def, null, 2)}\n`);
		expect(JSON.parse(r.stdout)).toEqual(def);
		const digest = createHash("sha256").update(r.stdout).digest("hex");
		expect(r.stderr).toBe(`sha256 ${digest}\n`);
	});

	it("refuses to run without a model", () => {
		const home = mkdtempSync(join(tmpdir(), "hyper-provider-"));
		temporary.push(home);
		const r = spawnSync(process.execPath, [script, "--catalog", fixturePath], {
			encoding: "utf8",
			env: { PATH: process.env.PATH ?? "", HOME: home },
			timeout: 10000,
		});
		expect(r.status).toBe(2);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("--model");
	});
});
