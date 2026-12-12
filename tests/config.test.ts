import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, criticOf, isRevisionKind, loadKind, loadPolicy } from "../src/config.ts";
import { readProviderDefinition } from "../src/provider.ts";
import { type Def, localDefinition } from "./helpers/provider.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("loadKind", () => {
	it("loads code-xs with single-pass worker binding and default required dimensions", () => {
		const k = loadKind("kinds/code-xs.toml");
		expect(k.name).toBe("code-xs");
		expect(k.flow).toEqual({ procedure: "single-pass/1", producer: "worker" });
		expect(k.team.worker?.budget).toEqual({ usd: 2, tokens: 2_000_000, wallSeconds: 1800 });
		expect(k.required.sort()).toEqual(["budget.tokens", "budget.usd", "budget.wallSeconds", "model", "tools"]);
	});
	it("always requires model, tools, tokens and wall-clock time, even when required is narrowed", () => {
		const dir = tmpDir();
		const path = join(dir, "k.toml");
		// A top-level key must come before the first table header, or TOML puts it in that table.
		const text = `required = ["budget.tokens"]\n${readFileSync("kinds/code-xs.toml", "utf8")}`;
		writeFileSync(path, text);
		expect(loadKind(path).required.sort()).toEqual(["budget.tokens", "budget.wallSeconds", "model", "tools"]);
	});
	it("names the file and field of a bad value", () => {
		const path = join(tmpDir(), "k.toml");
		writeFileSync(path, 'name = "x"\nsource = "science"\n');
		expect(() => loadKind(path)).toThrow(/k.toml: source must be "tasks"/);
	});
});

describe("loadPolicy", () => {
	it("loads the example and digests its bytes", () => {
		const p = loadPolicy("policy.example.toml");
		expect(p.tasks.projects).toEqual(["mind6"]);
		expect(p.tasks.workers[0]).toMatchObject({ id: "anthropic/claude-sonnet-5-5", family: "anthropic/claude" });
		expect(p.tasks.unattended).toBe(false);
		expect(p.digest).toMatch(/^[0-9a-f]{64}$/);
	});
	it("reads the optional review cap, a whole number of attempts", () => {
		expect(loadPolicy("policy.example.toml").tasks.reviewCap).toBe(1);
		const path = join(tmpDir(), "p.toml");
		const without = readFileSync("policy.example.toml", "utf8").replace(
			/\[sources\.tasks\.dispatch\]\nreview_cap = 1\n/,
			"",
		);
		writeFileSync(path, without);
		expect(loadPolicy(path).tasks.reviewCap).toBeNull();
		writeFileSync(path, `${without}\n[sources.tasks.dispatch]\nreview_cap = 1.5\n`);
		expect(() => loadPolicy(path)).toThrow(/dispatch.review_cap must be a whole number/);
	});

	it("refuses unattended = true, which no source allows yet", () => {
		const path = join(tmpDir(), "p.toml");
		writeFileSync(path, readFileSync("policy.example.toml", "utf8").replace("unattended = false", "unattended = true"));
		expect(() => loadPolicy(path)).toThrow(/unattended must be false/);
	});
});

describe("loadPolicy model providers", () => {
	const withModel = (table: "workers" | "reviewers", id: string) => {
		const path = join(tmpDir(), "p.toml");
		writeFileSync(
			path,
			`${readFileSync("policy.example.toml", "utf8")}\n[[sources.tasks.${table}]]\nid = "${id}"\nfamily = "x/y"\ncredential = { env = "X_API_KEY", file = "/keys/x" }\n`,
		);
		return path;
	};
	const refusal = (field: string, id: string, provider: string) =>
		`${field}.id "${id}": provider "${provider}" is neither a built-in pi provider nor granted in sources.tasks.providers`;

	it("loads a model on a provider pi offers without extensions", () => {
		const p = loadPolicy(withModel("workers", "openrouter/x"));
		expect(p.tasks.workers.at(-1)).toMatchObject({ id: "openrouter/x", provider: null });
	});
	it.each([
		["an ungranted custom provider", "hyper/m1", "hyper"],
		["llama.cpp, which only pi's extension registers", "llama.cpp/m1", "llama.cpp"],
		["an inherited property name", "constructor/m1", "constructor"],
	])("refuses a worker on %s", (_, id, provider) => {
		expect(() => loadPolicy(withModel("workers", id))).toThrow(refusal("sources.tasks.workers[1]", id, provider));
	});
	it("refuses a reviewer on an ungranted custom provider", () => {
		expect(() => loadPolicy(withModel("reviewers", "hyper/r1"))).toThrow(
			refusal("sources.tasks.reviewers[1]", "hyper/r1", "hyper"),
		);
	});
});

describe("configuration boundaries", () => {
	it.each([
		["budget infinite", "usd = 2.0", "usd = inf", "team.worker.budget.usd"],
		["budget NaN", "tokens = 2000000", "tokens = nan", "team.worker.budget.tokens"],
		["budget zero", "tokens = 2000000", "tokens = 0", "team.worker.budget.tokens"],
		["budget negative", "tokens = 2000000", "tokens = -1", "team.worker.budget.tokens"],
		["review infinite", "tokens = 1000000", "tokens = inf", "review.budget.tokens"],
		["checks infinite", "[checks]\nwall_seconds = 1800", "[checks]\nwall_seconds = inf", "checks.wall_seconds"],
		["nested model string", 'thinking = "medium"', "thinking = 1", "team.worker.model.thinking"],
	])("rejects kind %s with its full field", (_name, from, to, field) => {
		const path = join(tmpDir(), "bad-kind.toml");
		writeFileSync(path, readFileSync("kinds/code-xs.toml", "utf8").replace(from, to));
		expect(() => loadKind(path)).toThrow(ConfigError);
		expect(() => loadKind(path)).toThrow(`${path}: ${field}`);
	});
	it("refuses a kind whose context omits project, since pi always loads the repository's instructions", () => {
		const path = join(tmpDir(), "bad-kind.toml");
		writeFileSync(
			path,
			readFileSync("kinds/code-xs.toml", "utf8").replace(
				'context = ["global", "project", "profile"]',
				'context = ["global", "profile"]',
			),
		);
		expect(() => loadKind(path)).toThrow(ConfigError);
		expect(() => loadKind(path)).toThrow(`${path}: context must include "project"`);
		expect(() => loadKind(path)).toThrow(/pi always loads the repository's instructions/);
	});
	it("rejects unknown required fields", () => {
		const path = join(tmpDir(), "bad-kind.toml");
		writeFileSync(path, `required = ["budget.typo"]\n${readFileSync("kinds/code-xs.toml", "utf8")}`);
		expect(() => loadKind(path)).toThrow(`${path}: required`);
	});
	it.each([
		["model entry", "[[sources.tasks.workers]]", "[[sources.tasks.workers]]", "sources.tasks.workers[0]"],
		["subscription", "subscription = false", 'subscription = "false"', "sources.tasks.workers[0].subscription"],
		["credential", 'env = "ANTHROPIC_API_KEY"', "env = 1", "sources.tasks.workers[0].credential.env"],
		["ceiling", "tokens = 4000000", "tokens = inf", "sources.tasks.ceilings.tokens"],
		["review ceiling", "tokens = 2000000", "tokens = inf", "sources.tasks.review_ceilings.tokens"],
		[
			"checks",
			"[sources.tasks.checks]\nwall_seconds = 3600",
			"[sources.tasks.checks]\nwall_seconds = inf",
			"sources.tasks.checks.wall_seconds",
		],
	])("rejects policy %s with its full field", (name, from, to, field) => {
		const path = join(tmpDir(), "bad-policy.toml");
		let text = readFileSync("policy.example.toml", "utf8").replace(from, to);
		if (name === "model entry")
			text = text
				.replace(/\[\[sources.tasks.workers\]\][\s\S]*?(?=\[\[sources.tasks.reviewers\]\])/, "")
				.replace("unattended = false", "unattended = false\nworkers = [1]");
		writeFileSync(path, text);
		expect(() => loadPolicy(path)).toThrow(ConfigError);
		expect(() => loadPolicy(path)).toThrow(`${path}: ${field}`);
	});
	it.each(["false", "1", "[]", "{}"])("rejects project environment value %s", (value) => {
		const path = join(tmpDir(), "bad-policy.toml");
		writeFileSync(path, `${readFileSync("policy.example.toml", "utf8")}BAD = ${value}\n`);
		expect(() => loadPolicy(path)).toThrow(`${path}: sources.tasks.project_env.mind6.BAD`);
	});
	it.each(["project_env = []", "project_env = { mind6 = false }"])(
		"rejects malformed environment table %s",
		(value) => {
			const path = join(tmpDir(), "bad-policy.toml");
			const text = readFileSync("policy.example.toml", "utf8")
				.replace("unattended = false", `unattended = false\n${value}`)
				.replace("[sources.tasks.project_env.mind6]", "");
			writeFileSync(path, text);
			expect(() => loadPolicy(path)).toThrow(`${path}: sources.tasks.project_env`);
		},
	);
	it.each([
		["2026-10-14", "sources.tasks.project_env"],
		["2026-10-14T10:00:00", "sources.tasks.project_env"],
		["2026-10-14T10:00:00Z", "sources.tasks.project_env"],
		["10:00:00", "sources.tasks.project_env"],
		["{ mind6 = 2026-10-14 }", "sources.tasks.project_env.mind6"],
		["{ mind6 = 2026-10-14T10:00:00 }", "sources.tasks.project_env.mind6"],
		["{ mind6 = 2026-10-14T10:00:00Z }", "sources.tasks.project_env.mind6"],
		["{ mind6 = 10:00:00 }", "sources.tasks.project_env.mind6"],
	])("rejects date/time environment table %s at %s", (value, field) => {
		const path = join(tmpDir(), "bad-policy.toml");
		const text = readFileSync("policy.example.toml", "utf8")
			.replace("unattended = false", `unattended = false\nproject_env = ${value}`)
			.replace("[sources.tasks.project_env.mind6]", "");
		writeFileSync(path, text);
		expect(() => loadPolicy(path)).toThrow(ConfigError);
		expect(() => loadPolicy(path)).toThrow(`${path}: ${field} must be a table`);
	});
	it("accepts literal and passthrough environment values and absent subscription", () => {
		const path = join(tmpDir(), "policy.toml");
		writeFileSync(
			path,
			`${readFileSync("policy.example.toml", "utf8").replaceAll("subscription = false\n", "")}TOOL_HOME = true\nMODE = "test"\n`,
		);
		const policy = loadPolicy(path);
		expect(policy.tasks.workers[0].subscription).toBe(false);
		expect(policy.tasks.projectEnv).toEqual({ mind6: { TOOL_HOME: true, MODE: "test" } });
	});
	it.each([loadKind, loadPolicy])("wraps read and parse errors in ConfigError", (load) => {
		const path = join(tmpDir(), "missing.toml");
		expect(() => load(path)).toThrow(ConfigError);
		expect(() => load(path)).toThrow(`${path}: file`);
		writeFileSync(path, "[broken");
		expect(() => load(path)).toThrow(ConfigError);
		expect(() => load(path)).toThrow(`${path}: toml`);
	});
});

describe("credential policy boundary", () => {
	it.each([
		"HOME",
		"PATH",
		"TASKS_SESSION",
		"TASKS_SESSION_PID",
		"TASKS_OWNER",
		"GH_TOKEN",
		"GITHUB_TOKEN",
		"SSH_AUTH_SOCK",
		"CLAUDECODE",
		"CODEX_THREAD_ID",
		"GH_CONFIG_DIR",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_KEY_0",
		"GIT_CONFIG_GLOBAL",
		"XDG_RUNTIME_DIR",
		"DBUS_SESSION_BUS_ADDRESS",
	])("rejects protected worker credential %s at its policy field", (env) => {
		const path = join(tmpDir(), "policy.toml");
		writeFileSync(
			path,
			readFileSync("policy.example.toml", "utf8").replace('env = "ANTHROPIC_API_KEY"', `env = "${env}"`),
		);
		expect(() => loadPolicy(path)).toThrow(ConfigError);
		expect(() => loadPolicy(path)).toThrow("sources.tasks.workers[0].credential.env");
	});
	it("rejects protected reviewer credentials while normal provider keys remain valid", () => {
		expect(loadPolicy("policy.example.toml").tasks.reviewers[0].credential).toMatchObject({ env: "OPENAI_API_KEY" });
		const path = join(tmpDir(), "policy.toml");
		writeFileSync(
			path,
			readFileSync("policy.example.toml", "utf8").replace('env = "OPENAI_API_KEY"', 'env = "TASKS_SESSION"'),
		);
		expect(() => loadPolicy(path)).toThrow("sources.tasks.reviewers[0].credential.env");
	});
});

describe("loadPolicy providers", () => {
	// biome-ignore lint/suspicious/noExplicitAny: fixture mutation
	type Def = Record<string, any>;
	const valid = (): Def => ({
		baseUrl: "https://hyper.example/v1",
		api: "openai-completions",
		apiKey: "$HYPER_API_KEY",
		models: [
			{
				id: "m1",
				reasoning: true,
				contextWindow: 131072,
				maxTokens: 8192,
				cost: { input: 0.16, output: 0.54, cacheRead: 0.03, cacheWrite: 0 },
			},
		],
	});
	const hyperModel = (table: "workers" | "reviewers", id: string, env = "HYPER_API_KEY") =>
		`\n[[sources.tasks.${table}]]\nid = "hyper/${id}"\nfamily = "hyper/x"\nsubscription = false\n` +
		`credential = { env = "${env}", file = "/keys/hyper" }\n`;
	interface Opts {
		def?: Def;
		file?: (path: string) => string;
		sha?: (actual: string) => string;
		extra?: string;
		table?: string;
	}
	function setup(o: Opts = {}) {
		const dir = tmpDir();
		const defPath = join(dir, "hyper.json");
		const bytes = JSON.stringify(o.def ?? valid());
		writeFileSync(defPath, bytes);
		const actual = createHash("sha256").update(bytes).digest("hex");
		const file = o.file ? o.file(defPath) : defPath;
		const sha = o.sha ? o.sha(actual) : actual;
		const policy = join(dir, "p.toml");
		writeFileSync(
			policy,
			`${readFileSync("policy.example.toml", "utf8")}${hyperModel("workers", "m1")}${o.extra ?? ""}\n` +
				`[sources.tasks.providers.${o.table ?? "hyper"}]\nfile = "${file}"\nsha256 = "${sha}"\n`,
		);
		return { policy, defPath, sha: actual };
	}

	it("attaches the provider ref to models on a granted provider", () => {
		const { policy, defPath, sha } = setup();
		const p = loadPolicy(policy);
		const ref = { id: "hyper", file: defPath, sha256: sha };
		expect(p.tasks.workers.find((m) => m.id === "hyper/m1")?.provider).toEqual(ref);
		expect(p.tasks.workers.find((m) => m.id.startsWith("anthropic/"))?.provider).toBeNull();
		expect(p.tasks.reviewers[0]?.provider).toBeNull();
		expect(p.tasks.providers.get("hyper")).toEqual(ref);
	});
	it("accepts both env reference forms unchanged", () => {
		for (const apiKey of ["$HYPER_API_KEY", "${HYPER_API_KEY}"]) {
			const { policy } = setup({ def: { ...valid(), apiKey } });
			const ref = loadPolicy(policy).tasks.providers.get("hyper");
			expect(readProviderDefinition(ref as NonNullable<typeof ref>).apiKey).toBe(apiKey);
		}
	});
	it("expands ~/ in file", () => {
		const { policy, defPath } = setup();
		const home = join(defPath, "..");
		const spy = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const text = readFileSync(policy, "utf8").replace(defPath, "~/hyper.json");
			writeFileSync(policy, text);
			expect(loadPolicy(policy).tasks.providers.get("hyper")?.file).toBe(`${home}/hyper.json`);
		} finally {
			spy.mockRestore();
		}
	});

	const refusals: [string, Opts, RegExp][] = [
		["a relative file", { file: () => "hyper.json" }, /absolute/],
		["a wrong sha256", { sha: () => "0".repeat(64) }, /does not match/],
		[
			"a definition problem",
			{ def: { ...valid(), models: [{ ...valid().models[0], samplingParams: { temperature: 1 } }] } },
			/samplingParams/,
		],
		["different credential.env values", { extra: hyperModel("reviewers", "m1", "OTHER_KEY") }, /credential\.env/],
		["an apiKey naming an env no hyper model uses", { def: { ...valid(), apiKey: "$OTHER_KEY" } }, /apiKey/],
		["a model the definition does not list", { extra: hyperModel("reviewers", "m2") }, /m2/],
		["a table no worker or reviewer uses", { table: "unused" }, /no worker or reviewer/],
		["a built-in provider", { table: "openrouter" }, /built-in/],
	];
	for (const [name, opts, pattern] of refusals) {
		it(`refuses ${name}`, () => {
			const { policy } = setup(opts);
			expect(() => loadPolicy(policy)).toThrow(ConfigError);
			expect(() => loadPolicy(policy)).toThrow(/providers\.(hyper|unused|openrouter)/);
			expect(() => loadPolicy(policy)).toThrow(pattern);
		});
	}
});

describe("loadPolicy no-secret local grants", () => {
	const QSHA = "a".repeat(64);
	const localModel = (
		table: "workers" | "reviewers",
		o: { id?: string; credential?: string; local?: string | null; subscription?: string } = {},
	) =>
		`\n[[sources.tasks.${table}]]\nid = "${o.id ?? "ollama/qwen3:8b"}"\nfamily = "qwen/qwen3"\nsubscription = ${o.subscription ?? "false"}\n${o.credential === "" ? "" : `credential = ${o.credential ?? '{ mode = "none" }'}\n`}${
			o.local === null
				? ""
				: `local = ${o.local ?? `{ qualification_file = "/q/qualification.json", sha256 = "${QSHA}" }`}\n`
		}`;
	function setup(o: { def?: Def; models?: string; table?: string | null } = {}) {
		const dir = tmpDir();
		const defPath = join(dir, "ollama.json");
		const bytes = JSON.stringify(o.def ?? localDefinition());
		writeFileSync(defPath, bytes);
		const sha = createHash("sha256").update(bytes).digest("hex");
		const policy = join(dir, "p.toml");
		writeFileSync(
			policy,
			`${readFileSync("policy.example.toml", "utf8")}${o.models ?? localModel("workers")}\n${
				o.table === null
					? ""
					: `[sources.tasks.providers.${o.table ?? "ollama"}]\nfile = "${defPath}"\nsha256 = "${sha}"\n`
			}`,
		);
		return { policy, defPath, sha };
	}

	it("loads an explicit none credential with its qualification ref on a granted provider", () => {
		const { policy, defPath, sha } = setup();
		const p = loadPolicy(policy);
		const m = p.tasks.workers.find((w) => w.id === "ollama/qwen3:8b");
		expect(m).toMatchObject({
			credential: { mode: "none" },
			local: { file: "/q/qualification.json", sha256: QSHA },
			provider: { id: "ollama", file: defPath, sha256: sha },
			subscription: false,
		});
		expect(p.tasks.workers.find((w) => w.id.startsWith("anthropic/"))?.local).toBeNull();
		expect(p.tasks.reviewers[0]?.local).toBeNull();
	});

	it("expands ~/ in qualification_file", () => {
		const home = tmpDir();
		const spy = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const { policy } = setup({
				models: localModel("workers", { local: `{ qualification_file = "~/q.json", sha256 = "${QSHA}" }` }),
			});
			expect(loadPolicy(policy).tasks.workers.find((w) => w.id === "ollama/qwen3:8b")?.local?.file).toBe(
				`${home}/q.json`,
			);
		} finally {
			spy.mockRestore();
		}
	});

	const W = "sources.tasks.workers[1]";
	const refusals: [string, Parameters<typeof setup>[0], string][] = [
		["an omitted credential", { models: localModel("workers", { credential: "" }) }, `${W}.credential must be a table`],
		[
			"none mixed with env",
			{ models: localModel("workers", { credential: '{ mode = "none", env = "K" }' }) },
			`${W}.credential: mode "none" takes no other keys`,
		],
		[
			"none mixed with file",
			{ models: localModel("workers", { credential: '{ mode = "none", file = "/k" }' }) },
			`${W}.credential: mode "none" takes no other keys`,
		],
		[
			"none with an unknown key",
			{ models: localModel("workers", { credential: '{ mode = "none", extra = 1 }' }) },
			`${W}.credential: mode "none" takes no other keys`,
		],
		[
			"another mode",
			{ models: localModel("workers", { credential: '{ mode = "anonymous" }' }) },
			`${W}.credential.mode`,
		],
		["none without a local ref", { models: localModel("workers", { local: null }) }, `${W}.local`],
		[
			"a secret credential carrying a local ref",
			{ models: localModel("workers", { credential: '{ env = "K", file = "/k" }' }) },
			`${W}.local`,
		],
		[
			"a relative qualification_file",
			{ models: localModel("workers", { local: `{ qualification_file = "q.json", sha256 = "${QSHA}" }` }) },
			`${W}.local.qualification_file`,
		],
		[
			"a non-canonical sha256",
			{ models: localModel("workers", { local: `{ qualification_file = "/q.json", sha256 = "${"A".repeat(64)}" }` }) },
			`${W}.local.sha256`,
		],
		[
			"an unknown local key",
			{
				models: localModel("workers", {
					local: `{ qualification_file = "/q.json", sha256 = "${QSHA}", extra = 1 }`,
				}),
			},
			`${W}.local`,
		],
		["a subscription", { models: localModel("workers", { subscription: "true" }) }, `${W}.subscription`],
		[
			"mixed credential modes on one provider",
			{
				models:
					localModel("workers") + localModel("reviewers", { credential: '{ env = "K", file = "/k" }', local: null }),
			},
			"sources.tasks.providers.ollama",
		],
		[
			"none on a built-in provider",
			{ models: localModel("workers", { id: "openrouter/qwen/qwen3-8b" }), table: null },
			`${W}.credential: mode "none" needs a granted custom provider`,
		],
		[
			"none on an ungranted custom provider",
			{ table: null },
			`${W}.id "ollama/qwen3:8b": provider "ollama" is neither a built-in pi provider nor granted in sources.tasks.providers`,
		],
		[
			"nonzero local prices",
			{
				def: (() => {
					const d = localDefinition();
					d.models[0].cost.output = 0.5;
					return d;
				})(),
			},
			"sources.tasks.providers.ollama",
		],
		[
			"a selected local model without explicit context and output limits",
			{
				def: (() => {
					const d = localDefinition();
					d.models[0].contextWindow = undefined;
					return d;
				})(),
			},
			"sources.tasks.providers.ollama",
		],
	];
	it.each(refusals)("refuses %s at its field", (_name, opts, field) => {
		const { policy } = setup(opts);
		expect(() => loadPolicy(policy)).toThrow(ConfigError);
		expect(() => loadPolicy(policy)).toThrow(`${policy}: ${field}`);
	});

	it("still refuses a local definition granted to a secret-bearing model", () => {
		const { policy } = setup({
			models: localModel("workers", { credential: '{ env = "K", file = "/k" }', local: null }),
		});
		expect(() => loadPolicy(policy)).toThrow(/providers\.ollama: .*baseUrl.*https/);
	});
});

describe("explicit review routes", () => {
	const entry = `[sources.tasks.review_routes.native-sonnet]
harness = "claude-code"
model = "claude-sonnet-5-5"
family = "anthropic"
funding = "included-only"
recipe_file = "/operator/recipe.json"
recipe_sha256 = "${"a".repeat(64)}"
qualification_file = "/operator/proof.json"
qualification_sha256 = "${"b".repeat(64)}"
`;
	const load = (extra: string) => {
		const path = join(tmpDir(), "p.toml");
		const text = `${readFileSync("policy.example.toml", "utf8")}
${extra}`;
		writeFileSync(path, text);
		return { policy: loadPolicy(path), text };
	};
	it("keeps one resolved entry per alias and hashes the exact policy bytes", () => {
		const pi = entry
			.replace("native-sonnet", "hyper-review")
			.replace('"claude-code"', '"pi"')
			.replace('"claude-sonnet-5-5"', '"hyper/reviewer"')
			.replace('"included-only"', '"metered"');
		const { policy, text } = load(entry + pi);
		expect([...policy.tasks.reviewRoutes]).toMatchObject([
			["native-sonnet", { harness: "claude-code", model: "claude-sonnet-5-5", funding: "included-only" }],
			["hyper-review", { harness: "pi", model: "hyper/reviewer", funding: "metered" }],
		]);
		expect(policy.digest).toBe(createHash("sha256").update(text).digest("hex"));
	});
	it("binds a full project disclosure grant to a configured destination", () => {
		const { policy } = load(`${entry}\n[sources.tasks.review_disclosure]\nnative-sonnet = ["mind6"]\n`);
		expect(policy.tasks.reviewDisclosure?.get("native-sonnet")).toEqual(["mind6"]);
	});
	it.each([
		'missing = ["mind6"]',
		'native-sonnet = ["outsider"]',
		'native-sonnet = ["mind6","mind6"]',
		"native-sonnet = []",
	])("refuses invalid disclosure grant %s", (grant) =>
		expect(() => load(`${entry}\n[sources.tasks.review_disclosure]\n${grant}`)).toThrow(/review_disclosure/),
	);
	it.each([
		["duplicate alias", entry + entry],
		["unknown field", `${entry}endpoint = "extra"\n`],
		["credential injection", `${entry}credential = { env = "FAKE", file = "/operator/key" }\n`],
		["incompatible funding", entry.replace('"included-only"', '"metered"')],
		["bad digest", entry.replace("a".repeat(64), "A".repeat(64))],
		["noncanonical pin", entry.replace("/operator/recipe.json", "/operator/../recipe.json")],
	])("refuses %s", (_case, text) => {
		expect(() => load(text)).toThrow(/review_routes|toml/);
	});
	it("refuses harness = codex with its incompatibility error", () => {
		const codex = entry
			.replace("native-sonnet", "native-codex")
			.replace('"claude-code"', '"codex"')
			.replace('"claude-sonnet-5-5"', '"gpt-6.1-sol"')
			.replace('"anthropic"', '"openai"');
		expect(() => load(codex)).toThrow(ConfigError);
		expect(() => load(codex)).toThrow(/review_routes\.native-codex: incompatible review harness, funding or model/);
	});
});

describe("supervised admission configuration", () => {
	const base = readFileSync("policy.example.toml", "utf8");
	const table =
		'[sources.tasks.dispatch.admission]\nstate_root = "/var/lib/band"\nexecution_cap = 2\ninteractive_reserve = 1\n';
	it("requires a pin except in bootstrap mode", () => {
		const path = join(tmpDir(), "policy.toml");
		writeFileSync(path, base);
		expect(loadPolicy(path).tasks.admission).toBeNull();
		writeFileSync(path, base + table);
		expect(() => loadPolicy(path)).toThrow(/namespace/);
		expect(loadPolicy(path, { bootstrap: true }).tasks.admission).toMatchObject({
			executionCap: 2,
			interactiveReserve: 1,
			reviewCap: 1,
			namespace: null,
		});
	});
	it.each(["-1", "1.5", "9007199254740992", "0"])("refuses execution ceiling %s with one reserved", (cap) => {
		const path = join(tmpDir(), "policy.toml");
		writeFileSync(path, base + table.replace("cap = 2", `cap = ${cap}`));
		expect(() => loadPolicy(path, { bootstrap: true })).toThrow(/execution_cap|interactive_reserve/);
	});
});

describe("kind deliverables", () => {
	const write = (text: string) => {
		const path = join(tmpDir(), "k.toml");
		writeFileSync(path, text);
		return path;
	};
	const change = () => readFileSync("kinds/code-xs.toml", "utf8");
	const doc = () => readFileSync("kinds/curation-proposal.toml", "utf8");
	// A top-level key must come before the first table header, or TOML puts it in that table.
	const top = (text: string, line: string) => `${line}\n${text}`;
	const without = (key: string) => write(change().replace(new RegExp(`^${key} = .*\\n`, "m"), ""));

	it("requires a kind's deliverable", () => expect(() => loadKind(without("deliverable"))).toThrow(/deliverable/));
	it("refuses an unknown deliverable", () =>
		expect(() => loadKind(write(change().replace('deliverable = "change"', 'deliverable = "diff"')))).toThrow(
			/deliverable must be "change" or "document"/,
		));
	it("loads code-xs as a change kind", () =>
		expect(loadKind("kinds/code-xs.toml")).toMatchObject({ deliverable: "change", checks: { wallSeconds: 1800 } }));
	it("loads the curation kind", () =>
		expect(loadKind("kinds/curation-proposal.toml")).toMatchObject({
			deliverable: "document",
			format: "curation-proposal/1",
			flow: { procedure: "single-pass/1", producer: "worker" },
			tools: [],
			context: [],
			input: { maxTargets: 4, maxRecords: 8, maxBytes: 48000 },
			team: {
				worker: {
					model: { provider: "ollama", model: "qwen3:8b", thinking: "off" },
				},
			},
		}));
	it("carries the curator's role inline", () => {
		const k = loadKind("kinds/curation-proposal.toml");
		expect(k.deliverable === "document" && k.team[k.flow.producer]?.role?.instructions).toMatch(
			/kept[\s\S]*changed[\s\S]*dropped[\s\S]*unclear/,
		);
	});
	it.each([
		["context", (t: string) => top(t, 'context = ["project"]')],
		["tools", (t: string) => top(t, "tools = []")],
		["checks", (t: string) => `${t}\n[checks]\nwall_seconds = 60\n`],
	])("refuses %s on a document kind", (key, edit) => {
		const path = write(edit(doc()));
		expect(() => loadKind(path)).toThrow(ConfigError);
		expect(() => loadKind(path)).toThrow(`${path}: ${key}`);
	});
	it.each([
		["format", (t: string) => top(t, 'format = "curation-proposal/1"')],
		["role", (t: string) => `${t}\n[team.worker.role]\ninstructions = "x"\n`],
		["input", (t: string) => `${t}\n[input]\nmax_targets = 1\nmax_records = 1\nmax_bytes = 1\n`],
	])("refuses %s on a change kind", (key, edit) => {
		const path = write(edit(change()));
		expect(() => loadKind(path)).toThrow(ConfigError);
		expect(() => loadKind(path)).toThrow(key === "role" ? `${path}: team.worker.role` : `${path}: ${key}`);
	});
	it("refuses another format", () => {
		const path = write(doc().replace('format = "curation-proposal/1"', 'format = "curation-proposal/2"'));
		expect(() => loadKind(path)).toThrow(`${path}: format must be "curation-proposal/1"`);
	});
	it("requires the role's instructions", () => {
		const path = write(
			doc().replace(
				/\[team\.worker\.role\]\ninstructions = """[\s\S]*?"""\n/,
				'[team.worker.role]\ninstructions = ""\n',
			),
		);
		expect(() => loadKind(path)).toThrow(`${path}: team.worker.role.instructions`);
	});
	it.each(["max_targets", "max_records", "max_bytes"])("requires a positive integer input.%s", (key) => {
		for (const value of ["0", "-1", "1.5", '"4"']) {
			const path = write(doc().replace(new RegExp(`^${key} = .*$`, "m"), `${key} = ${value}`));
			expect(() => loadKind(path)).toThrow(`${path}: input.${key} must be a positive integer`);
		}
		const path = write(doc().replace(new RegExp(`^${key} = .*\\n`, "m"), ""));
		expect(() => loadKind(path)).toThrow(`${path}: input.${key} must be a positive integer`);
	});
});

describe("document kind policy", () => {
	const load = (extra: string) => {
		const path = join(tmpDir(), "p.toml");
		writeFileSync(
			path,
			readFileSync("policy.example.toml", "utf8").replace("unattended = false", `unattended = false\n${extra}`),
		);
		return { path, policy: () => loadPolicy(path) };
	};
	it("grants no document kind when document_kinds is absent", () =>
		expect(loadPolicy("policy.example.toml").tasks.documentKinds).toEqual([]));
	it("reads the listed document kinds", () =>
		expect(load('document_kinds = ["curation-proposal"]').policy().tasks.documentKinds).toEqual(["curation-proposal"]));
	it.each(['document_kinds = "curation-proposal"', "document_kinds = [1]"])("refuses %s", (line) => {
		const { path, policy } = load(line);
		expect(policy).toThrow(`${path}: sources.tasks.document_kinds must be a list of strings`);
	});
});

describe("participant bindings and document-revision/1", () => {
	const designToml = `name = "curation-revision"
source = "tasks"
process = "direct"
size = "xs"
deliverable = "document"
format = "curation-proposal/1"
consult = "review-clarification"

[flow]
procedure = "document-revision/1"
producer = "curator"
reviewer = "critic"
max_rounds = 2

[team.curator.role]
instructions = "Propose the smallest supported change for each target."
[team.curator.model]
provider = "ollama"
model = "qwen3:8b"
thinking = "off"
[team.curator.budget]
usd = 1.0
tokens = 400000
wall_seconds = 900

[team.critic.role]
instructions = "Check each proposed operation against the frozen evidence."
[team.critic.model]
models = []  # use the ordered reviewer policy and the cross-family check
[team.critic.budget]
usd = 1.0
tokens = 400000
wall_seconds = 900

[review]
rubric = "rubrics/curation-review.md"
[input]
max_targets = 4
max_records = 8
max_bytes = 48000
`;
	const write = (text: string) => {
		const path = join(tmpDir(), "rev.toml");
		writeFileSync(path, text);
		return path;
	};

	it("loads the exact design TOML with bound participants, model order and budgets", () => {
		const k = loadKind(write(designToml));
		expect(k).toMatchObject({
			name: "curation-revision",
			deliverable: "document",
			format: "curation-proposal/1",
			consult: "review-clarification",
			flow: { procedure: "document-revision/1", producer: "curator", reviewer: "critic", maxRounds: 2 },
			team: {
				curator: {
					role: { instructions: "Propose the smallest supported change for each target." },
					model: { provider: "ollama", model: "qwen3:8b", thinking: "off" },
					budget: { usd: 1, tokens: 400_000, wallSeconds: 900 },
				},
				critic: {
					role: { instructions: "Check each proposed operation against the frozen evidence." },
					model: { models: [] },
					budget: { usd: 1, tokens: 400_000, wallSeconds: 900 },
				},
			},
			review: { rubric: "rubrics/curation-review.md" },
			input: { maxTargets: 4, maxRecords: 8, maxBytes: 48_000 },
		});
		const ordered = loadKind(
			write(designToml.replace("models = []", 'models = ["gemma/gemma3:12b", "llama/llama3:8b"]')),
		);
		if (!isRevisionKind(ordered)) throw new Error("expected revision kind");
		expect(criticOf(ordered).model.models).toEqual(["gemma/gemma3:12b", "llama/llama3:8b"]);
	});

	it.each([
		[
			"old top-level model",
			`${designToml}\n[model]\nprovider = "ollama"\nmodel = "qwen3:8b"\nthinking = "off"\n`,
			/model.*team/i,
		],
		["old top-level budget", `${designToml}\n[budget]\nusd = 1.0\ntokens = 10\nwall_seconds = 10\n`, /budget.*team/i],
		["old top-level role", `${designToml}\n[role]\ninstructions = "old"\n`, /role.*team/i],
		["missing producer", designToml.replace('producer = "curator"', 'producer = "absent"'), /absent.*team/],
		["missing reviewer", designToml.replace('reviewer = "critic"', 'reviewer = "absent"'), /absent.*team/],
		[
			"unused participant",
			`${designToml}\n[team.extra.role]\ninstructions = "x"\n[team.extra.model]\nmodels = []\n[team.extra.budget]\nusd = 1\ntokens = 10\nwall_seconds = 10\n`,
			/team\.extra.*unused/,
		],
		["reused slot", designToml.replace('reviewer = "critic"', 'reviewer = "curator"'), /flow\.reviewer/],
		[
			"duplicate review budget",
			`${designToml.replace('[review]\nrubric = "rubrics/curation-review.md"', '[review]\nrubric = "rubrics/curation-review.md"\n[review.budget]\nusd = 1\ntokens = 10\nwall_seconds = 10')}`,
			/review\.budget/,
		],
		[
			"duplicate review models",
			designToml.replace('rubric = "rubrics/curation-review.md"', 'rubric = "rubrics/curation-review.md"\nmodels = []'),
			/review\.models/,
		],
		["unsupported procedure", designToml.replace('"document-revision/1"', '"graph/1"'), /flow\.procedure/],
		["round count 1", designToml.replace("max_rounds = 2", "max_rounds = 1"), /flow\.max_rounds/],
		["round count 3", designToml.replace("max_rounds = 2", "max_rounds = 3"), /flow\.max_rounds/],
		["invalid consult mode", designToml.replace('"review-clarification"', '"always"'), /consult/],
		["kind-named destination", `question_route = "relay:other"\n${designToml}`, /question_route/],
		[
			"Git deliverable on revision procedure",
			designToml
				.replace(
					'deliverable = "document"\nformat = "curation-proposal/1"',
					'deliverable = "change"\ncontext = ["project"]\ntools = ["read"]',
				)
				.replace(/\[input\][\s\S]*$/, "[checks]\nwall_seconds = 60\n"),
			/deliverable|document-revision\/1/,
		],
		[
			"single-pass consult review-clarification",
			readFileSync("kinds/curation-proposal.toml", "utf8").replace(
				'consult = "never"',
				'consult = "review-clarification"',
			),
			/consult/,
		],
		[
			"single-pass reviewer binding",
			readFileSync("kinds/curation-proposal.toml", "utf8").replace(
				'producer = "worker"',
				'producer = "worker"\nreviewer = "critic"',
			),
			/flow\.reviewer/,
		],
		[
			"single-pass missing review.budget",
			readFileSync("kinds/curation-proposal.toml", "utf8").replace(/\[review\.budget\][\s\S]*$/, ""),
			/review\.budget/,
		],
	])("rejects %s", (_label, text, pattern) => {
		const path = write(text);
		expect(() => loadKind(path)).toThrow(ConfigError);
		expect(() => loadKind(path)).toThrow(pattern);
	});
});

describe("revision policy entries", () => {
	const load = (extra: string) => {
		const path = join(tmpDir(), "p.toml");
		writeFileSync(path, `${readFileSync("policy.example.toml", "utf8")}\n${extra}\n`);
		return { path, policy: () => loadPolicy(path) };
	};

	it("defaults revision map to empty and parses strict per-kind revision entries", () => {
		expect(loadPolicy("policy.example.toml").tasks.revision?.size ?? 0).toBe(0);
		const { policy } = load(`[sources.tasks.revision.curation-revision]
max_launches = 4
tokens = 1600000
wall_seconds = 3600
question_route = "operator"`);
		expect(policy().tasks.revision?.get("curation-revision")).toEqual({
			maxLaunches: 4,
			tokens: 1_600_000,
			wallSeconds: 3600,
			questionRoute: "operator",
		});
	});

	it.each([
		[
			"missing max_launches",
			"tokens = 50\nwall_seconds = 24",
			/sources\.tasks\.revision\.curation-revision\.max_launches/,
		],
		[
			"zero max_launches",
			"max_launches = 0\ntokens = 50\nwall_seconds = 24",
			/sources\.tasks\.revision\.curation-revision\.max_launches/,
		],
		[
			"fractional tokens",
			"max_launches = 4\ntokens = 50.5\nwall_seconds = 24",
			/sources\.tasks\.revision\.curation-revision\.tokens/,
		],
		[
			"unsafe float wall_seconds",
			"max_launches = 4\ntokens = 50\nwall_seconds = 9007199254740992.0",
			/sources\.tasks\.revision\.curation-revision\.wall_seconds/,
		],
		[
			"unsafe integer wall_seconds",
			"max_launches = 4\ntokens = 50\nwall_seconds = 9007199254740992",
			/wall_seconds|toml/,
		],
		[
			"bad question_route",
			'max_launches = 4\ntokens = 50\nwall_seconds = 24\nquestion_route = "https://bad/dest"',
			/sources\.tasks\.revision\.curation-revision\.question_route/,
		],
		[
			"unexpected key",
			"max_launches = 4\ntokens = 50\nwall_seconds = 24\nextra = 1",
			/sources\.tasks\.revision\.curation-revision\.extra/,
		],
	])("refuses %s in sources.tasks.revision", (_label, body, pattern) => {
		const { path, policy } = load(`[sources.tasks.revision.curation-revision]\n${body}`);
		expect(policy).toThrow(ConfigError);
		expect(policy).toThrow(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .*${pattern.source}`, "s"));
	});
});
