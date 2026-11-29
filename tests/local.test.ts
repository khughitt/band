import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkLocalModel, readQualification } from "../src/local.ts";
import { type FakeOllama, type LocalFixture, QWEN_DIGEST, fakeOllama, localFixture } from "./helpers/local.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

describe("qualification evidence is pinned", () => {
	const url = "http://127.0.0.1:11434/v1";

	it("reads a qualification whose bytes and evidence match their pins", () => {
		const f = localFixture(url);
		expect(readQualification(f.ref)).toEqual(f.q);
	});

	it("reads a qualification with no tools and no tool proofs", () => {
		const f = localFixture(url, { tools: [] });
		expect(f.q.evidence.tools).toEqual({});
		expect(readQualification(f.ref).tools).toEqual([]);
	});
	it("refuses no tools beside a tool proof", () => {
		const f = localFixture(url, { tools: [] });
		f.q.evidence.tools.read = f.proof("tool-read.json");
		f.write();
		expect(() => readQualification(f.ref)).toThrow(/evidence\.tools: proofs for read, tools $/);
	});
	it("still refuses an empty thinking list", () => {
		const f = localFixture(url, { tools: [] });
		f.q.thinking = [];
		f.write();
		expect(() => readQualification(f.ref)).toThrow(/thinking: not a non-empty list of names/);
	});

	const refusals: [string, (f: LocalFixture) => void, RegExp][] = [
		["modified bytes", (f) => writeFileSync(f.ref.file, `${JSON.stringify(f.q)} `), /sha256/],
		["a missing file", (f) => rmSync(f.ref.file), /qualification\.json/],
		[
			"an oversized file",
			(f) => {
				const text = `${JSON.stringify(f.q)}${" ".repeat(1024 * 1024)}`;
				writeFileSync(f.ref.file, text);
				f.ref.sha256 = sha(text);
			},
			/1 MiB/,
		],
		[
			"an unknown top-level field",
			(f) => {
				f.q.extra = 1;
				f.write();
			},
			/extra/,
		],
		[
			"an unknown server field",
			(f) => {
				f.q.server.extra = 1;
				f.write();
			},
			/server\.extra/,
		],
		[
			"an unknown evidence field",
			(f) => {
				f.q.evidence.extra = f.q.evidence.usage;
				f.write();
			},
			/evidence\.extra/,
		],
		[
			"another schema",
			(f) => {
				f.q.schema = 2;
				f.write();
			},
			/schema/,
		],
		[
			"another backend",
			(f) => {
				f.q.backend = "llama.cpp";
				f.write();
			},
			/backend/,
		],
		[
			"a zero context",
			(f) => {
				f.q.contextWindow = 0;
				f.write();
			},
			/contextWindow/,
		],
		[
			"a fractional output cap",
			(f) => {
				f.q.maxTokens = 1.5;
				f.write();
			},
			/maxTokens/,
		],
		[
			"a declared window above the effective context",
			(f) => {
				f.q.effectiveContext = 16384;
				f.write();
			},
			/contextWindow/,
		],
		[
			"an uppercase digest",
			(f) => {
				f.q.modelDigest = QWEN_DIGEST.toUpperCase();
				f.write();
			},
			/modelDigest/,
		],
		[
			"an empty quantization",
			(f) => {
				f.q.quantization = "";
				f.write();
			},
			/quantization/,
		],
		[
			"a non-string parameters",
			(f) => {
				f.q.parameters = null;
				f.write();
			},
			/parameters/,
		],
		[
			"an unknown thinking level",
			(f) => {
				f.q.thinking = ["off", "turbo"];
				f.write();
			},
			/thinking/,
		],
		[
			"duplicate tools",
			(f) => {
				f.q.tools = ["read", "read"];
				f.write();
			},
			/tools/,
		],
		[
			"a cloud-enabled server",
			(f) => {
				f.q.server.cloudDisabled = false;
				f.write();
			},
			/server\.cloudDisabled/,
		],
		[
			"an expiring keep-alive",
			(f) => {
				f.q.server.keepAlive = 300;
				f.write();
			},
			/server\.keepAlive/,
		],
		[
			"a parallel server",
			(f) => {
				f.q.server.numParallel = 2;
				f.write();
			},
			/server\.numParallel/,
		],
		[
			"cache writes",
			(f) => {
				f.q.usage.cacheWrite = 1;
				f.write();
			},
			/usage\.cacheWrite/,
		],
		[
			"complete aborted usage",
			(f) => {
				f.q.usage.abortedComplete = true;
				f.write();
			},
			/usage\.abortedComplete/,
		],
		[
			"enforced limits",
			(f) => {
				f.q.limitations.limits = "enforced";
				f.write();
			},
			/limitations\.limits/,
		],
		[
			"a failed proof",
			(f) => {
				f.q.evidence.abort.outcome = "failed";
				f.write();
			},
			/evidence\.abort/,
		],
		[
			"a missing tool proof",
			(f) => {
				f.q.evidence.tools.bash = undefined;
				f.write();
			},
			/evidence\.tools/,
		],
		[
			"an extra tool proof",
			(f) => {
				f.q.evidence.tools.ls = f.q.evidence.usage;
				f.write();
			},
			/evidence\.tools/,
		],
		[
			"a proof whose bytes changed",
			(f) => writeFileSync(join(f.dir, "evidence", "usage.json"), "changed"),
			/evidence\.usage/,
		],
		["a missing proof", (f) => rmSync(join(f.dir, "evidence", "abort.json")), /evidence\.abort/],
		[
			"a traversing proof path",
			(f) => {
				f.q.evidence.usage.file = "../usage.json";
				f.write();
			},
			/evidence\.usage/,
		],
		[
			"an absolute proof path",
			(f) => {
				f.q.evidence.usage.file = join(f.dir, "evidence", "usage.json");
				f.write();
			},
			/evidence\.usage/,
		],
		[
			"a proof symlink escaping the directory",
			(f) => {
				const outside = join(tmpDir(), "usage.json");
				writeFileSync(outside, "usage.json passed\n");
				rmSync(join(f.dir, "evidence", "usage.json"));
				symlinkSync(outside, join(f.dir, "evidence", "usage.json"));
			},
			/evidence\.usage/,
		],
		[
			"a proof naming the qualification itself",
			(f) => {
				f.q.evidence.usage = { file: "qualification.json", sha256: "0".repeat(64), outcome: "passed" };
				f.write();
			},
			/evidence\.usage/,
		],
		[
			"an oversized proof",
			(f) => {
				const fd = openSync(join(f.dir, "evidence", "usage.json"), "w");
				ftruncateSync(fd, 32 * 1024 * 1024 + 1);
				closeSync(fd);
			},
			/32 MiB/,
		],
		[
			"a FIFO proof, without blocking",
			(f) => {
				rmSync(join(f.dir, "evidence", "usage.json"));
				expect(spawnSync("mkfifo", [join(f.dir, "evidence", "usage.json")]).status).toBe(0);
			},
			/evidence\.usage/,
		],
	];
	it.each(refusals)("refuses %s, naming the file and field", (_name, mutate, pattern) => {
		const f = localFixture(url);
		mutate(f);
		expect(() => readQualification(f.ref)).toThrow(pattern);
		expect(() => readQualification(f.ref)).toThrow(f.ref.file);
	});
});

describe("checkLocalModel", () => {
	let server: FakeOllama;
	const open: FakeOllama[] = [];
	afterEach(async () => {
		for (const s of open.splice(0)) await s.close();
	});
	const start = async () => {
		server = await fakeOllama();
		open.push(server);
		return server;
	};
	const check = (
		f: LocalFixture,
		o: { tools?: string[]; thinking?: string; piVersion?: string; deadlineMs?: number; signal?: AbortSignal } = {},
	) =>
		checkLocalModel({
			model: f.model,
			piVersion: o.piVersion ?? "1.1.0",
			tools: o.tools ?? ["read", "write", "bash"],
			thinking: o.thinking ?? "off",
			signal: o.signal,
			deadlineMs: o.deadlineMs,
		});

	it("observes the loaded model through exactly the three metadata queries", async () => {
		const s = await start();
		const f = localFixture(s.url);
		const r = await check(f);
		expect(r).toEqual({
			ok: true,
			snapshot: {
				qualification: f.ref,
				provider: f.provider,
				model: "ollama/qwen3:8b",
				endpoint: s.url,
				piVersion: "1.1.0",
				observed: {
					ollamaVersion: "0.40.11",
					modelDigest: QWEN_DIGEST,
					quantization: "Q4_K_M",
					contextLength: 32768,
					parameters: f.q.parameters,
					capabilities: ["completion", "tools", "thinking"],
				},
				qualified: { server: f.q.server, usage: f.q.usage, limitations: f.q.limitations },
			},
		});
		expect(s.requests.map((q) => `${q.method} ${q.path}`).sort()).toEqual([
			"GET /api/ps",
			"GET /api/version",
			"POST /api/show",
		]);
		expect(JSON.parse(s.requests.find((q) => q.path === "/api/show")?.body ?? "")).toEqual({ model: "qwen3:8b" });
	});

	it("accepts a sha256:-prefixed digest and a smaller declared window the qualification agrees with", async () => {
		const s = await start();
		s.ps.models[0].digest = `sha256:${QWEN_DIGEST}`;
		const f = localFixture(s.url, {
			def: (d) => {
				d.models[0].contextWindow = 16384;
			},
		});
		expect((await check(f)).ok).toBe(true);
	});

	const qualification: [string, (f: LocalFixture) => void][] = [
		[
			"a different native model",
			(f) => {
				f.q.model = "qwen3:14b";
				f.write();
			},
		],
		[
			"a different provider id",
			(f) => {
				f.q.provider = "other";
				f.write();
			},
		],
		[
			"a different provider pin",
			(f) => {
				f.q.providerSha256 = "0".repeat(64);
				f.write();
			},
		],
		[
			"a different endpoint",
			(f) => {
				f.q.endpoint = "http://127.0.0.1:1/v1";
				f.write();
			},
		],
		[
			"a different declared window",
			(f) => {
				f.q.contextWindow = 16384;
				f.q.effectiveContext = 32768;
				f.write();
			},
		],
		[
			"a different output cap",
			(f) => {
				f.q.maxTokens = 2048;
				f.write();
			},
		],
		["modified qualification bytes", (f) => writeFileSync(f.ref.file, "{}")],
		[
			"no qualification ref",
			(f) => {
				f.model.local = null;
			},
		],
	];
	it.each(qualification)("refuses %s as local-qualification without contacting the server", async (_n, mutate) => {
		const s = await start();
		const f = localFixture(s.url);
		mutate(f);
		expect(await check(f)).toMatchObject({ ok: false, check: "local-qualification" });
		expect(s.requests).toEqual([]);
	});

	it("refuses another pi version as local-qualification", async () => {
		const s = await start();
		expect(await check(localFixture(s.url), { piVersion: "1.2.0" })).toMatchObject({
			ok: false,
			check: "local-qualification",
		});
	});

	it.each([
		["an unqualified thinking level", { thinking: "high" }],
		["an unqualified tool", { tools: ["read", "write", "bash", "edit"] }],
		["the review tools on a worker-only qualification", { tools: ["read", "grep", "find", "ls"], thinking: "high" }],
	])("refuses %s as local-capability", async (_n, o) => {
		const s = await start();
		expect(await check(localFixture(s.url), o)).toMatchObject({ ok: false, check: "local-capability" });
	});

	it.each([
		["tools", {}],
		["completion", {}],
		["thinking", { thinking: "high" }],
	])("refuses a server lacking the %s capability even with a passed proof", async (capability, o) => {
		const s = await start();
		s.show.capabilities = s.show.capabilities.filter((c: string) => c !== capability);
		const f = localFixture(s.url, { thinking: ["off", "high"] });
		expect(await check(f, o)).toMatchObject({ ok: false, check: "local-capability" });
	});

	it("does not ask the server for the tools capability when no tools are requested", async () => {
		const s = await start();
		s.show.capabilities = ["completion"];
		const f = localFixture(s.url, { tools: [] });
		expect(await check(f, { tools: [] })).toMatchObject({
			ok: true,
			snapshot: { observed: { capabilities: ["completion"] } },
		});
	});

	describe("bounded local metadata", () => {
		it("refuses an unreachable endpoint", async () => {
			const s = await start();
			const f = localFixture(s.url);
			await s.close();
			open.splice(0);
			expect(await check(f)).toMatchObject({ ok: false, check: "local-endpoint" });
		});
		it("refuses a redirect without contacting its target", async () => {
			const s = await start();
			const target = await fakeOllama();
			open.push(target);
			s.routes["GET /api/version"] = (_q, res) => {
				res.writeHead(302, { location: `${target.origin}/api/version` });
				res.end();
			};
			expect(await check(localFixture(s.url))).toMatchObject({ ok: false, check: "local-endpoint" });
			expect(target.requests).toEqual([]);
		});
		it.each([
			[
				"a non-200 status",
				(s: FakeOllama) => {
					s.routes["GET /api/ps"] = (_q, res) => {
						res.writeHead(500);
						res.end("{}");
					};
				},
			],
			[
				"malformed JSON",
				(s: FakeOllama) => {
					s.routes["POST /api/show"] = (_q, res) => {
						res.writeHead(200);
						res.end("{");
					};
				},
			],
			[
				"a malformed version",
				(s: FakeOllama) => {
					s.version.version = 7;
				},
			],
			[
				"a ps without a models list",
				(s: FakeOllama) => {
					s.ps.models = {};
				},
			],
			[
				"a show without capabilities",
				(s: FakeOllama) => {
					s.show.capabilities = undefined;
				},
			],
			[
				"a show without details",
				(s: FakeOllama) => {
					s.show.details = undefined;
				},
			],
			[
				"a response over 2 MiB",
				(s: FakeOllama) => {
					s.routes["GET /api/ps"] = (_q, res) => {
						res.writeHead(200);
						res.end(`{"models":[],"pad":"${"x".repeat(2 * 1024 * 1024)}"}`);
					};
				},
			],
		])("refuses %s", async (_n, mutate) => {
			const s = await start();
			mutate(s);
			expect(await check(localFixture(s.url))).toMatchObject({ ok: false, check: "local-endpoint" });
		});
		it("refuses slow headers within the whole-check deadline", async () => {
			const s = await start();
			s.routes["GET /api/version"] = () => {};
			const began = Date.now();
			expect(await check(localFixture(s.url), { deadlineMs: 300 })).toMatchObject({
				ok: false,
				check: "local-endpoint",
			});
			expect(Date.now() - began).toBeLessThan(5000);
		});
		it("refuses a dripping body within the whole-check deadline", async () => {
			const s = await start();
			s.routes["GET /api/ps"] = (_q, res) => {
				res.writeHead(200);
				res.write('{"models":[');
				const t = setInterval(() => res.write(" "), 50);
				res.on("close", () => clearInterval(t));
			};
			const began = Date.now();
			expect(await check(localFixture(s.url), { deadlineMs: 300 })).toMatchObject({
				ok: false,
				check: "local-endpoint",
			});
			expect(Date.now() - began).toBeLessThan(5000);
		});
		it("refuses when its caller aborts", async () => {
			const s = await start();
			s.routes["GET /api/version"] = () => {};
			const c = new AbortController();
			setTimeout(() => c.abort(), 100);
			expect(await check(localFixture(s.url), { signal: c.signal })).toMatchObject({
				ok: false,
				check: "local-endpoint",
			});
		});
	});

	describe("loaded context binds admission", () => {
		const identity: [string, (s: FakeOllama) => void][] = [
			[
				"no loaded model",
				(s) => {
					s.ps.models = [];
				},
			],
			[
				"another loaded model",
				(s) => {
					s.ps.models[0].name = "llama3:8b";
					s.ps.models[0].model = "llama3:8b";
				},
			],
			["a duplicate loaded model", (s) => s.ps.models.push({ ...s.ps.models[0] })],
			[
				"a different digest",
				(s) => {
					s.ps.models[0].digest = "b".repeat(64);
				},
			],
			[
				"a malformed digest",
				(s) => {
					s.ps.models[0].digest = "sha256:xyz";
				},
			],
			[
				"a different quantization",
				(s) => {
					s.show.details.quantization_level = "Q8_0";
				},
			],
			[
				"modified parameters",
				(s) => {
					s.show.parameters = "temperature 1";
				},
			],
			[
				"another server version",
				(s) => {
					s.version.version = "0.41.0";
				},
			],
		];
		it.each(identity)("refuses %s as local-identity", async (_n, mutate) => {
			const s = await start();
			mutate(s);
			expect(await check(localFixture(s.url))).toMatchObject({ ok: false, check: "local-identity" });
		});
		it.each([
			["a declared window above the loaded context", 16384],
			["a zero loaded context", 0],
			["a non-integer loaded context", 32768.5],
			["a loaded context the qualification did not observe", 65536],
		])("refuses %s as local-context", async (_n, context) => {
			const s = await start();
			s.ps.models[0].context_length = context;
			expect(await check(localFixture(s.url))).toMatchObject({ ok: false, check: "local-context" });
		});
	});
});
