import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	PI_LAUNCH_PROVIDERS,
	PI_RESERVED_PROVIDERS,
	providerDefinitionProblems,
	readProviderDefinition,
} from "../src/provider.ts";
import { type Def, localDefinition, validDefinition } from "./helpers/provider.ts";

const valid = validDefinition;
const problems = (d: unknown) => providerDefinitionProblems(d, "HYPER_API_KEY");

describe("providerDefinitionProblems", () => {
	it("accepts the valid fixture", () => {
		expect(problems(valid())).toEqual([]);
		const braced = valid();
		braced.apiKey = "${HYPER_API_KEY}";
		expect(problems(braced)).toEqual([]);
		const nullableMap = valid();
		nullableMap.name = "Hyper";
		nullableMap.models[0].name = "Example Model";
		nullableMap.models[0].thinkingLevelMap = { off: "off", low: null, high: "high" };
		expect(problems(nullableMap)).toEqual([]);
	});

	it("accepts the granted env reference as a header value", () => {
		const d = valid();
		d.headers = { Authorization: "$HYPER_API_KEY", "X-Api-Key": "${HYPER_API_KEY}" };
		expect(problems(d)).toEqual([]);
	});

	it("refuses a definition that is not an object", () => {
		expect(problems([])).toEqual([expect.stringContaining("$")]);
		expect(problems(null)).toHaveLength(1);
	});

	const rows: [string, (d: Def) => void, string][] = [
		[
			"http baseUrl",
			(d) => {
				d.baseUrl = "http://x.example";
			},
			"baseUrl",
		],
		[
			"unparseable baseUrl",
			(d) => {
				d.baseUrl = "nope";
			},
			"baseUrl",
		],
		[
			"other api",
			(d) => {
				d.api = "anthropic-messages";
			},
			"api",
		],
		[
			"empty models",
			(d) => {
				d.models = [];
			},
			"models",
		],
		[
			"non-array models",
			(d) => {
				d.models = {};
			},
			"models",
		],
		["duplicate model id", (d) => d.models.push({ ...d.models[0] }), "models[1].id"],
		[
			"modelOverrides",
			(d) => {
				d.modelOverrides = {};
			},
			"modelOverrides",
		],
		[
			"oauth",
			(d) => {
				d.oauth = {};
			},
			"oauth",
		],
		[
			"authHeader",
			(d) => {
				d.authHeader = true;
			},
			"authHeader",
		],
		[
			"extra",
			(d) => {
				d.extra = 1;
			},
			"extra",
		],
		[
			"model baseUrl",
			(d) => {
				d.models[0].baseUrl = "http://x.example";
			},
			"models[0].baseUrl",
		],
		[
			"model api",
			(d) => {
				d.models[0].api = "openai-completions";
			},
			"models[0].api",
		],
		[
			"model headers",
			(d) => {
				d.models[0].headers = {};
			},
			"models[0].headers",
		],
		[
			"samplingParams",
			(d) => {
				d.models[0].samplingParams = { model: "x", max_tokens: 100000 };
			},
			"models[0].samplingParams",
		],
		[
			"samplingParamsByThinkingLevel",
			(d) => {
				d.models[0].samplingParamsByThinkingLevel = {};
			},
			"models[0].samplingParamsByThinkingLevel",
		],
		[
			"promptCache",
			(d) => {
				d.models[0].promptCache = {};
			},
			"models[0].promptCache",
		],
		[
			"inputLimits",
			(d) => {
				d.models[0].inputLimits = {};
			},
			"models[0].inputLimits",
		],
		[
			"unknown model key",
			(d) => {
				d.models[0].mystery = 1;
			},
			"models[0].mystery",
		],
		[
			"missing model id",
			(d) => {
				d.models[0].id = undefined;
			},
			"models[0].id",
		],
		[
			"empty model id",
			(d) => {
				d.models[0].id = "";
			},
			"models[0].id",
		],
		[
			"non-boolean reasoning",
			(d) => {
				d.models[0].reasoning = "yes";
			},
			"models[0].reasoning",
		],
		[
			"bad input",
			(d) => {
				d.models[0].input = ["text", "audio"];
			},
			"models[0].input",
		],
		[
			"non-array input",
			(d) => {
				d.models[0].input = "text";
			},
			"models[0].input",
		],
		[
			"cost tiers",
			(d) => {
				d.models[0].cost.tiers = [];
			},
			"models[0].cost.tiers",
		],
		[
			"missing cacheWrite",
			(d) => {
				d.models[0].cost.cacheWrite = undefined;
			},
			"models[0].cost.cacheWrite",
		],
		[
			"missing cost",
			(d) => {
				d.models[0].cost = undefined;
			},
			"models[0].cost",
		],
		[
			"negative cost",
			(d) => {
				d.models[0].cost.input = -1;
			},
			"models[0].cost.input",
		],
		[
			"infinite cost",
			(d) => {
				d.models[0].cost.output = Number.POSITIVE_INFINITY;
			},
			"models[0].cost.output",
		],
		[
			"zero contextWindow",
			(d) => {
				d.models[0].contextWindow = 0;
			},
			"models[0].contextWindow",
		],
		[
			"fractional maxTokens",
			(d) => {
				d.models[0].maxTokens = 1.5;
			},
			"models[0].maxTokens",
		],
		[
			"unknown thinking level",
			(d) => {
				d.models[0].thinkingLevelMap.turbo = "x";
			},
			"thinkingLevelMap.turbo",
		],
		[
			"numeric thinkingLevelMap value",
			(d) => {
				d.models[0].thinkingLevelMap.high = 1;
			},
			"models[0].thinkingLevelMap.high",
		],
		[
			"boolean thinkingLevelMap value",
			(d) => {
				d.models[0].thinkingLevelMap.high = true;
			},
			"models[0].thinkingLevelMap.high",
		],
		[
			"object thinkingLevelMap value",
			(d) => {
				d.models[0].thinkingLevelMap.high = {};
			},
			"models[0].thinkingLevelMap.high",
		],
		[
			"array thinkingLevelMap value",
			(d) => {
				d.models[0].thinkingLevelMap.high = ["high"];
			},
			"models[0].thinkingLevelMap.high",
		],
		[
			"undefined thinkingLevelMap value",
			(d) => {
				d.models[0].thinkingLevelMap.high = undefined;
			},
			"models[0].thinkingLevelMap.high",
		],
		[
			"empty provider name",
			(d) => {
				d.name = "";
			},
			"name",
		],
		[
			"empty model name",
			(d) => {
				d.models[0].name = "";
			},
			"models[0].name",
		],
		[
			"command header",
			(d) => {
				d.headers["User-Agent"] = "!cat key";
			},
			"headers.User-Agent",
		],
		[
			"command name",
			(d) => {
				d.models[0].name = "!x";
			},
			"models[0].name",
		],
		[
			"other env apiKey",
			(d) => {
				d.apiKey = "$OTHER";
			},
			"apiKey",
		],
		[
			"literal apiKey",
			(d) => {
				d.apiKey = "literal";
			},
			"apiKey",
		],
		[
			"escaped apiKey",
			(d) => {
				d.apiKey = "$$HYPER_API_KEY";
			},
			"apiKey",
		],
		[
			"missing apiKey",
			(d) => {
				d.apiKey = undefined;
			},
			"apiKey",
		],
		[
			"env in header",
			(d) => {
				d.headers["X-Trace"] = "$HOME";
			},
			"headers.X-Trace",
		],
		[
			"dollar in header",
			(d) => {
				d.headers["X-Trace"] = "a$$b";
			},
			"headers.X-Trace",
		],
		[
			"non-string header",
			(d) => {
				d.headers["X-Trace"] = 1;
			},
			"headers.X-Trace",
		],
		[
			"literal Authorization",
			(d) => {
				d.headers.Authorization = "Bearer abc";
			},
			"headers.Authorization",
		],
		[
			"literal api-key",
			(d) => {
				d.headers["api-key"] = "abc";
			},
			"headers.api-key",
		],
		[
			"literal Cookie",
			(d) => {
				d.headers.Cookie = "a=b";
			},
			"headers.Cookie",
		],
	];
	const compatBad: [string, unknown][] = [
		["thinkingTokenBudgetField", "messages"],
		["supportsThinkingTokenBudget", true],
		["chatTemplateKwargs", {}],
		["chatTemplateArgs", {}],
		["openRouterRouting", {}],
		["vercelGatewayRouting", {}],
		["vllmPriority", 1],
		["futureFlag", true],
		["supportsUsageInStreaming", false],
		["thinkingFormat", "chat-template"],
		["thinkingFormat", "baseten"],
		["maxTokensField", "tokens"],
		["supportsStore", "yes"],
	];
	for (const [key, value] of compatBad) {
		rows.push([
			`provider compat ${key}=${JSON.stringify(value)}`,
			(d) => {
				d.compat = { [key]: value };
			},
			`compat.${key}`,
		]);
		rows.push([
			`model compat ${key}=${JSON.stringify(value)}`,
			(d) => {
				d.models[0].compat = { [key]: value };
			},
			`models[0].compat.${key}`,
		]);
	}
	rows.push([
		"non-object compat",
		(d) => {
			d.compat = [];
		},
		"compat",
	]);

	it.each(rows)("refuses %s", (_name, mutate, fragment) => {
		const d = valid();
		mutate(d);
		const found = problems(d);
		expect(found.some((p) => p.includes(fragment))).toBe(true);
		for (const p of found) expect(p).toMatch(/^[^:]+: .+/);
	});

	it.each(["__proto__", "constructor", "toString", "hasOwnProperty"])(
		"reports prototype-named compat key %s",
		(key) => {
			const d = valid();
			d.compat = JSON.parse(`{"${key}":true}`);
			d.models[0].compat = JSON.parse(`{"${key}":true}`);
			const found = problems(d);
			expect(found.some((p) => p.startsWith(`compat.${key}:`))).toBe(true);
			expect(found.some((p) => p.startsWith(`models[0].compat.${key}:`))).toBe(true);
		},
	);

	it("accepts usage-in-streaming true and every listed thinking format", () => {
		const d = valid();
		d.compat = { supportsUsageInStreaming: true, thinkingFormat: "ant-ling" };
		expect(problems(d)).toEqual([]);
	});

	it("collects every problem", () => {
		const d = valid();
		d.baseUrl = "http://x";
		d.extra = 1;
		d.models[0].cost.input = -1;
		expect(problems(d).length).toBeGreaterThanOrEqual(3);
	});
});

describe("providerDefinitionProblems for an unauthenticated local provider", () => {
	const local = (d: unknown) => providerDefinitionProblems(d, null);
	const withUrl = (baseUrl: string) => ({ ...localDefinition(), baseUrl });

	it("accepts the literal IPv4 and IPv6 loopback routes with the dummy key", () => {
		for (const url of [
			"http://127.0.0.1:11434/v1",
			"http://127.0.0.1:11434/v1/",
			"http://[::1]:8080/v1",
			"http://[::1]:65535/v1/",
		])
			expect(local(withUrl(url)), url).toEqual([]);
	});

	it("refuses a local definition under the hosted rule and a hosted one under the local rule", () => {
		expect(providerDefinitionProblems(localDefinition(), "KEY")).not.toEqual([]);
		expect(local(validDefinition())).not.toEqual([]);
	});

	it.each([
		"http://localhost:11434/v1",
		"http://127.1:11434/v1",
		"http://2130706433:11434/v1",
		"http://0x7f000001:11434/v1",
		"http://0177.0.0.1:11434/v1",
		"http://[::ffff:127.0.0.1]:11434/v1",
		"http://[0:0:0:0:0:0:0:1]:11434/v1",
		"http://user:pw@127.0.0.1:11434/v1",
		"http://127.0.0.1:11434/v1?x=1",
		"http://127.0.0.1:11434/v1#f",
		"http://127.0.0.1/v1",
		"http://127.0.0.1:0/v1",
		"http://127.0.0.1:011434/v1",
		"http://127.0.0.1:65536/v1",
		"http://127.0.0.1:11434/",
		"http://127.0.0.1:11434/v1/chat",
		"http://127.0.0.1:11434/V1",
		"https://127.0.0.1:11434/v1",
		"HTTP://127.0.0.1:11434/v1",
		"http://127.0.0.2:11434/v1",
		"http://192.168.1.2:11434/v1",
		"http://127.0.0.1.:11434/v1",
		" http://127.0.0.1:11434/v1",
	])("refuses the non-literal or non-loopback route %s", (url) => {
		expect(local(withUrl(url))).toEqual([expect.stringMatching(/^baseUrl: /)]);
	});

	it.each([
		["a real key reference", "$OLLAMA_KEY"],
		["another literal", "sk-local"],
		["an empty key", ""],
	])("refuses %s as the apiKey", (_name, apiKey) => {
		expect(local({ ...localDefinition(), apiKey })).toEqual([expect.stringMatching(/^apiKey: /)]);
	});

	it.each([
		["an env reference", { "X-Trace": "$HOME" }, "headers.X-Trace"],
		["a braced env reference", { "X-Trace": "${HOME}" }, "headers.X-Trace"],
		["a credential-bearing header", { Authorization: "Bearer x" }, "headers.Authorization"],
		["a cookie", { Cookie: "a=b" }, "headers.Cookie"],
		["a command", { "X-Trace": "!cat /etc/passwd" }, "headers.X-Trace"],
	])("refuses %s in headers", (_name, headers, path) => {
		expect(local({ ...localDefinition(), headers })).toContainEqual(expect.stringContaining(path));
	});

	it("accepts an ordinary literal header", () => {
		expect(local({ ...localDefinition(), headers: { "User-Agent": "band-test" } })).toEqual([]);
	});

	it("accepts temperature and top_p for loopback providers only", () => {
		const samplingParams = { temperature: 1, top_p: 1 };
		const localProvider = localDefinition();
		localProvider.models[0].samplingParams = samplingParams;
		expect(local(localProvider)).toEqual([]);
		const hostedProvider = validDefinition();
		hostedProvider.models[0].samplingParams = samplingParams;
		expect(problems(hostedProvider)).toEqual(["models[0].samplingParams: not an accepted key"]);
	});

	it.each([
		[null, "samplingParams:"],
		[{ temperature: "1" }, "samplingParams.temperature:"],
		[{ temperature: -0.1 }, "samplingParams.temperature:"],
		[{ temperature: 2.1 }, "samplingParams.temperature:"],
		[{ top_p: 1.1 }, "samplingParams.top_p:"],
		[{ top_p: Number.POSITIVE_INFINITY }, "samplingParams.top_p:"],
		[{ messages: [] }, "samplingParams.messages:"],
		[{ max_tokens: 10 }, "samplingParams.max_tokens:"],
	])("refuses invalid sampler settings %j", (samplingParams, path) => {
		const d = localDefinition();
		d.models[0].samplingParams = samplingParams;
		expect(local(d)).toEqual([expect.stringContaining(`models[0].${path}`)]);
	});

	it.each(["input", "output", "cacheRead", "cacheWrite"])("refuses a nonzero %s price", (key) => {
		const d = localDefinition();
		d.models[0].cost[key] = 0.01;
		expect(local(d)).toEqual([`models[0].cost.${key}: must be 0 for an unauthenticated local provider`]);
	});

	it("keeps the nested allowlists and duplicate checks", () => {
		const d = localDefinition();
		d.models[0].samplingParamsByThinkingLevel = {};
		d.models.push({ ...localDefinition().models[0] });
		expect(local(d)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("models[0].samplingParamsByThinkingLevel"),
				expect.stringContaining("models[1].id"),
			]),
		);
	});
});

describe("pi provider sets", () => {
	it("launches pi 1.1.0's known providers and reserves llama.cpp as well", () => {
		expect(PI_LAUNCH_PROVIDERS.size).toBe(42);
		for (const id of ["anthropic", "openrouter", "zai"]) expect(PI_LAUNCH_PROVIDERS.has(id)).toBe(true);
		expect(PI_LAUNCH_PROVIDERS.has("llama.cpp")).toBe(false);
		expect([...PI_RESERVED_PROVIDERS].sort()).toEqual([...PI_LAUNCH_PROVIDERS, "llama.cpp"].sort());
	});

	const types = join(
		process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi"),
		"1.1.0/node_modules/@earendil-works/pi-ai/dist/types.d.ts",
	);
	it.skipIf(!existsSync(types))(
		"matches the installed pi's KnownProvider (skipped when pi 1.1.0 is not installed)",
		() => {
			const text = readFileSync(types, "utf8");
			const m = /export type KnownProvider =([^;]+);/.exec(text);
			expect(m).not.toBeNull();
			const ids = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "");
			expect(ids.length).toBe(42);
			expect([...ids].sort()).toEqual([...PI_LAUNCH_PROVIDERS].sort());
		},
	);
});

describe("readProviderDefinition", () => {
	const dir = mkdtempSync(join(tmpdir(), "band-provider-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const write = (name: string, text: string) => {
		const file = join(dir, name);
		writeFileSync(file, text);
		return { file, sha256: createHash("sha256").update(text).digest("hex") };
	};

	it("returns the parsed object for matching bytes", () => {
		const f = write("ok.json", JSON.stringify(valid()));
		expect(readProviderDefinition({ id: "hyper", ...f })).toEqual(valid());
	});

	it("throws on a sha256 mismatch", () => {
		const f = write("bad.json", "{}");
		expect(() => readProviderDefinition({ id: "hyper", file: f.file, sha256: "0".repeat(64) })).toThrow(
			/does not match/,
		);
	});

	it("names the file for a missing file and for invalid JSON", () => {
		const missing = join(dir, "missing.json");
		expect(() => readProviderDefinition({ id: "hyper", file: missing, sha256: "0" })).toThrow(missing);
		const f = write("junk.json", "{nope");
		expect(() => readProviderDefinition({ id: "hyper", ...f })).toThrow(f.file);
	});

	it("refuses JSON that is not an object", () => {
		const f = write("arr.json", "[]");
		expect(() => readProviderDefinition({ id: "hyper", ...f })).toThrow(f.file);
	});
});
