import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ModelPolicy } from "../../src/config.ts";
import type { QualificationRef } from "../../src/config.ts";
import type { Overrides } from "../../src/grant.ts";
import type { ProviderRef } from "../../src/provider.ts";
import type { RunDeps } from "../../src/run.ts";
import { type Def, localDefinition, writeProviderRef } from "./provider.ts";
import { clean, hello, run, setup } from "./run.ts";
import { type TestProject, addTask, makeProject } from "./tasks-project.ts";
import { tmpDir } from "./tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The qwen3:8b Q4_K_M manifest digest observed through /api/ps. */
export const QWEN_DIGEST = "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41";
export const QWEN_PARAMETERS =
	'repeat_penalty                 1\nstop                           "<|im_start|>"\nstop                           "<|im_end|>"\ntemperature                    0.6\ntop_k                          20\ntop_p                          0.95';
export const ALL_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

// biome-ignore lint/suspicious/noExplicitAny: fixture mutation
export type Q = Record<string, any>;

export interface LocalFixture {
	dir: string;
	/** The qualification as last written; mutate it and call write() to re-pin. */
	q: Q;
	def: Def;
	provider: ProviderRef;
	ref: QualificationRef;
	model: ModelPolicy;
	/** Rewrites the qualification JSON and its ref's digest (the ref object is updated in place). */
	write(): void;
	/** Writes `text` as an evidence file (relative to the qualification) and returns its proof entry. */
	proof(name: string, text?: string): { file: string; sha256: string; outcome: "passed" };
}

/**
 * A qualified local model: a loopback provider definition at `url`, hashed evidence files and a qualification
 * JSON that agrees with them and with fakeOllama's defaults. `tools` and `thinking` are the tested sets.
 */
export function localFixture(
	url: string,
	o: {
		tools?: string[];
		thinking?: string[];
		def?: (d: Def) => void;
		dir?: string;
		/** Another identity than ollama/qwen3:8b (family qwen/qwen3), e.g. for a local reviewer. */
		id?: { provider: string; model: string; family: string };
	} = {},
): LocalFixture {
	const id = o.id ?? { provider: "ollama", model: "qwen3:8b", family: "qwen/qwen3" };
	const dir = o.dir ?? tmpDir("band-local-");
	mkdirSync(join(dir, "evidence"), { recursive: true });
	const def = localDefinition();
	def.baseUrl = url;
	def.models[0].id = id.model;
	o.def?.(def);
	const provider = writeProviderRef(dir, id.provider, def);
	const proof = (name: string, text = `${name} passed\n`) => {
		writeFileSync(join(dir, "evidence", name), text);
		return { file: `evidence/${name}`, sha256: sha(text), outcome: "passed" as const };
	};
	const tools = o.tools ?? ["read", "write", "bash"];
	const q: Q = {
		schema: 1,
		backend: "ollama",
		provider: id.provider,
		model: id.model,
		endpoint: url,
		providerSha256: provider.sha256,
		piVersion: "1.1.0",
		ollamaVersion: "0.40.11",
		modelDigest: QWEN_DIGEST,
		quantization: "Q4_K_M",
		contextWindow: def.models[0].contextWindow,
		maxTokens: def.models[0].maxTokens,
		effectiveContext: 32768,
		thinking: o.thinking ?? ["off"],
		tools,
		parameters: QWEN_PARAMETERS,
		server: {
			cloudDisabled: true,
			numParallel: 1,
			maxLoadedModels: 1,
			keepAlive: -1,
			flashAttention: true,
			kvCacheType: "q8_0",
		},
		usage: { promptIncludesCache: true, cacheWrite: 0, abortedComplete: false },
		limitations: { limits: "advisory", backendStopNeedsObservation: true },
		evidence: {
			instructions: proof("instructions.json"),
			tools: Object.fromEntries(tools.map((t) => [t, proof(`tool-${t}.json`)])),
			outputLimit: proof("output-limit.json"),
			usage: proof("usage.json"),
			abort: proof("abort.json"),
			processStop: proof("process-stop.json"),
			serverLaunch: proof("server-launch.json"),
		},
	};
	const ref: QualificationRef = { file: join(dir, "qualification.json"), sha256: "" };
	const write = () => {
		const text = JSON.stringify(q, null, 2);
		writeFileSync(ref.file, text);
		ref.sha256 = sha(text);
	};
	write();
	const model: ModelPolicy = {
		id: `${id.provider}/${id.model}`,
		family: id.family,
		credential: { mode: "none" },
		subscription: false,
		provider,
		local: ref,
	};
	return { dir, q, def, provider, ref, model, write, proof };
}

export type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

export interface FakeOllama {
	/** The granted endpoint: http://127.0.0.1:<port>/v1 */
	url: string;
	origin: string;
	version: Q;
	show: Q;
	ps: Q;
	/** Replace one route's behavior, keyed "<METHOD> <path>". */
	routes: Record<string, Handler>;
	requests: { method: string; path: string; body: string }[];
	close(): Promise<void>;
}

/** A loopback stand-in for Ollama's metadata API with the shapes 0.40.11 returns; nothing here generates. */
export async function fakeOllama(model = "qwen3:8b"): Promise<FakeOllama> {
	const f = {
		version: { version: "0.40.11" },
		show: {
			license: "",
			modelfile: "",
			parameters: QWEN_PARAMETERS,
			template: "",
			details: {
				parent_model: "",
				format: "gguf",
				family: "qwen3",
				families: ["qwen3"],
				parameter_size: "8.2B",
				quantization_level: "Q4_K_M",
			},
			model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40960 },
			capabilities: ["completion", "tools", "thinking"],
			modified_at: "2026-10-28T08:00:00.000000000-04:00",
		},
		ps: {
			models: [
				{
					name: model,
					model,
					size: 7837287710,
					digest: QWEN_DIGEST,
					details: {
						parent_model: "",
						format: "gguf",
						family: "qwen3",
						families: ["qwen3"],
						parameter_size: "8.2B",
						quantization_level: "Q4_K_M",
					},
					expires_at: "2318-02-06T20:00:00.000000000-04:00",
					size_vram: 3867190231,
					context_length: 32768,
					runner: "llamacpp",
				},
			],
		},
		routes: {} as Record<string, Handler>,
		requests: [] as FakeOllama["requests"],
	};
	const json = (res: ServerResponse, v: unknown) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(v));
	};
	const server: Server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			const path = req.url ?? "";
			f.requests.push({ method: req.method ?? "", path, body });
			const custom = f.routes[`${req.method} ${path}`];
			if (custom) return custom(req, res, body);
			if (req.method === "GET" && path === "/api/version") return json(res, f.version);
			if (req.method === "POST" && path === "/api/show") return json(res, f.show);
			if (req.method === "GET" && path === "/api/ps") return json(res, f.ps);
			res.writeHead(404);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return Object.assign(f, {
		url: `http://127.0.0.1:${port}/v1`,
		origin: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	});
}

export interface LocalAttempt {
	p: TestProject;
	id: string;
	deps: RunDeps;
	policyPath: string;
	dir: string;
	worker: { server: FakeOllama; f: LocalFixture } | null;
	reviewer: { server: FakeOllama; f: LocalFixture } | null;
	/** The recorded argv/env of each role's fake pi. */
	recorded(role: "worker" | "reviewer"): { argv: string[]; env: Record<string, string> };
	attempt(overrides?: Overrides, signal?: AbortSignal): ReturnType<typeof run>;
	close(): Promise<void>;
}

/**
 * setup's project and policy with the worker and/or reviewer moved to qualified no-secret local models, each served
 * by its own fake Ollama. The local worker is qualified for code-xs (seven tools, thinking medium); the local reviewer
 * (gemma, another family) for the review tools at thinking high.
 */
export async function localAttempt(
	o: {
		worker?: object | null;
		reviewer?: object | null;
		localWorker?: boolean;
		localReviewer?: boolean;
		reviewerThinking?: string[];
	} = {},
): Promise<LocalAttempt> {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const s = setup(p, o.worker ?? hello, o.reviewer ?? { turns: [{ tokens: 5, cost: 0.01 }], finalText: clean });
	const roles: Pick<LocalAttempt, "worker" | "reviewer"> = { worker: null, reviewer: null };
	let policy = readFileSync(s.policyPath, "utf8");
	const tables: string[] = [];
	const swap = (role: "worker" | "reviewer", f: LocalFixture) => {
		const from = role === "worker" ? "openrouter\\/fake-worker" : "openrouter\\/fake-reviewer";
		const family = role === "worker" ? "fake\\/a" : "fake\\/b";
		policy = policy.replace(
			new RegExp(`id = "${from}"\\nfamily = "${family}"\\ncredential = \\{ env = "FAKE_KEY", file = "[^"]+" \\}`),
			`id = "${f.model.id}"\nfamily = "${f.model.family}"\ncredential = { mode = "none" }\n` +
				`local = { qualification_file = "${f.ref.file}", sha256 = "${f.ref.sha256}" }`,
		);
		tables.push(
			`[sources.tasks.providers.${f.provider.id}]\nfile = "${f.provider.file}"\nsha256 = "${f.provider.sha256}"\n`,
		);
	};
	if (o.localWorker !== false) {
		const server = await fakeOllama();
		const f = localFixture(server.url, {
			tools: ALL_TOOLS,
			thinking: ["off", "medium"],
			dir: join(s.dir, "worker-local"),
		});
		roles.worker = { server, f };
		swap("worker", f);
	}
	if (o.localReviewer) {
		const server = await fakeOllama("gemma3:4b");
		const f = localFixture(server.url, {
			tools: ["read", "grep", "find", "ls"],
			thinking: o.reviewerThinking ?? ["high"],
			dir: join(s.dir, "reviewer-local"),
			id: { provider: "ollamb", model: "gemma3:4b", family: "google/gemma" },
		});
		roles.reviewer = { server, f };
		swap("reviewer", f);
	}
	// project_env is the last table setup writes: this line joins it, before the provider tables follow.
	policy += `FAKE_PI_RECORD = true\n${tables.join("")}`;
	writeFileSync(s.policyPath, policy);
	const scripts = JSON.parse(s.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
	const workerModel = roles.worker?.f.model.id ?? "openrouter/fake-worker";
	const reviewerModel = roles.reviewer?.f.model.id ?? "openrouter/fake-reviewer";
	const records = { worker: join(s.dir, "worker-record.json"), reviewer: join(s.dir, "reviewer-record.json") };
	Object.assign(s.deps.env, {
		FAKE_PI_SCRIPTS: JSON.stringify({
			[workerModel]: scripts["openrouter/fake-worker"],
			[reviewerModel]: scripts["openrouter/fake-reviewer"],
		}),
		FAKE_PI_RECORD: JSON.stringify({ [workerModel]: records.worker, [reviewerModel]: records.reviewer }),
	});
	return {
		p,
		id,
		...s,
		...roles,
		recorded: (role) => JSON.parse(readFileSync(records[role], "utf8")),
		attempt: (overrides = {}, signal = new AbortController().signal) =>
			run(id, s.policyPath, s.deps, signal, { model: workerModel, ...overrides }),
		close: async () => {
			await roles.worker?.server.close();
			await roles.reviewer?.server.close();
		},
	};
}
