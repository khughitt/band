import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instructionMarker } from "../src/adapters/tasks/brief.ts";
import { diffShape } from "../src/adapters/tasks/change.ts";
import { type Attempt, createAttempt } from "../src/attempts.ts";
import type { ModelPolicy } from "../src/config.ts";
import { workEnv, writeTasksShim } from "../src/environment.ts";
import { parseReview } from "../src/findings.ts";
import type { Grant } from "../src/grant.ts";
import { checksStatus, reviewPrompt, reviewStatus, runReview } from "../src/review.ts";
import { REVIEW_TOOLS } from "../src/runtime/index.ts";
import { type Running, type Spawner, plainSpawner } from "../src/scopes.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { localFixture } from "./helpers/local.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { subjectFixture } from "./helpers/resolution.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const block = (json: string) => `Some prose first.\n\n\`\`\`band-review\n${json}\n\`\`\`\n`;

describe("parseReview (Review Focus 5)", () => {
	it("rejects a legacy crew-review fence in live parseReview", () => {
		expect(parseReview('```crew-review\n{"findings":[],"unverified":[],"verdict":"ok"}\n```')).toEqual({
			ok: false,
			detail: "no band-review block",
		});
	});
	it("reads findings and the verdict from the block", () => {
		const r = parseReview(
			block(
				'{"findings":[{"severity":"P2","file":"a.ts","line":3,"summary":"s","fix":"f"}],"unverified":[],"verdict":"needs a test"}',
			),
		);
		expect(r).toEqual({
			ok: true,
			verdict: "needs a test",
			unverified: [],
			findings: [
				{
					severity: "P2",
					file: "a.ts",
					line: 3,
					summary: "s",
					fix: "f",
				},
			],
		});
	});
	it("uses the last block when there are two", () => {
		const text =
			block('{"findings":[],"unverified":[],"verdict":"first"}') +
			block('{"findings":[],"unverified":[],"verdict":"second"}');
		expect(parseReview(text)).toMatchObject({ ok: true, verdict: "second" });
	});
	it("refuses broken JSON, a missing block, a bad severity, and no text at all", () => {
		expect(parseReview(block("{not json")).ok).toBe(false);
		expect(parseReview("no block here").ok).toBe(false);
		expect(
			parseReview(
				block(
					'{"findings":[{"severity":"Huge","file":"a","line":1,"summary":"s","fix":"f"}],"unverified":[],"verdict":"v"}',
				),
			).ok,
		).toBe(false);
		expect(parseReview(null).ok).toBe(false);
		for (const top of ["null", "[]", '"text"', "3"])
			expect(parseReview(block(top))).toEqual({
				ok: false,
				detail: "block is not a JSON object",
			});
	});
});

describe("parseReview unverified items", () => {
	it("reads P-levels and unverified items", () => {
		const r = parseReview(
			block(
				'{"findings":[{"severity":"P2","file":"a.ts","line":3,"summary":"s","fix":"f"}],"unverified":[{"requirement":"Verify both references","evidence":"the two-checkout run"}],"verdict":"v"}',
			),
		);
		expect(r).toMatchObject({
			ok: true,
			unverified: [{ requirement: "Verify both references", evidence: "the two-checkout run" }],
		});
	});
	it("refuses old labels", () => {
		expect(
			parseReview(
				block(
					'{"findings":[{"severity":"Important","file":"a","line":1,"summary":"s","fix":"f"}],"unverified":[],"verdict":"v"}',
				),
			),
		).toMatchObject({ ok: false, detail: expect.stringMatching(/^malformed finding/) });
	});
	it("requires the unverified array", () => {
		expect(parseReview(block('{"findings":[],"verdict":"v"}'))).toEqual({
			ok: false,
			detail: "block lacks findings, unverified or verdict",
		});
	});
	it("refuses malformed unverified items", () => {
		expect(
			parseReview(block('{"findings":[],"unverified":[{"requirement":"","evidence":"e"}],"verdict":"v"}')),
		).toMatchObject({ ok: false, detail: expect.stringMatching(/^malformed unverified item/) });
	});
	it.each([null, 1, "text", [], {}])("refuses malformed review items: %j", (item) => {
		for (const key of ["findings", "unverified"]) {
			const data = { findings: [], unverified: [], verdict: "v", [key]: [item] };
			expect(parseReview(block(JSON.stringify(data)))).toMatchObject({
				ok: false,
				detail: expect.stringMatching(/^malformed/),
			});
		}
	});
	it("refuses mixed severity contracts", () => {
		expect(
			parseReview(
				block(
					'{"findings":[{"severity":"P2","file":"a","line":1,"summary":"s","fix":"f"},{"severity":"Minor","file":"a","line":2,"summary":"s","fix":"f"}],"unverified":[],"verdict":"v"}',
				),
			).ok,
		).toBe(false);
	});
});

describe("reviewPrompt", () => {
	it.each([
		{ label: "case 1", length: 104_438, removed: 206, newline: "lost" },
		{ label: "case 1 control", length: 54, removed: 1, newline: "unchanged" },
	])("reports the fixture shape before the diff: $label", ({ length, removed, newline }) => {
		// Minimal extracts preserve the audit's measured shape, without copying private cassette contents.
		const path = "tests/fixtures/ena/files-first.json";
		const diff = [
			`diff --git a/${path} b/${path}`,
			`--- a/${path}`,
			`+++ b/${path}`,
			`@@ -1,${removed} +1 @@`,
			...Array.from({ length: removed }, () => "-old"),
			`+${"x".repeat(length)}`,
			...(newline === "lost" ? ["\\ No newline at end of file"] : []),
			"",
		].join("\n");
		const p = reviewPrompt({
			agentsMd: null,
			goal: "G",
			acceptance: [],
			diff,
			diffShape: diffShape(diff, [path]),
			checkLog: "ok",
			rubric: "R",
			status: { worker: "settled", checks: "exit 0", uncommitted: false },
		});
		const row = `| "${path}" | 1 | ${removed} | ${length} | ${newline} | no |`;
		expect(p).toContain(row);
		expect(p.indexOf(row)).toBeLessThan(p.indexOf("## Diff against the branch point"));
	});
	it.each(["C", "A", "B", "D"])("marks only case 2's lockfile change, attempt %s", (attempt) => {
		const paths = attempt === "C" ? ["python/pyproject.toml", "python/uv.lock"] : ["python/pyproject.toml"];
		const diff = paths
			.map((path) =>
				[
					`diff --git a/${path} b/${path}`,
					`--- a/${path}`,
					`+++ b/${path}`,
					"@@ -1 +1,34 @@",
					" existing",
					...Array.from({ length: 33 }, () => "+dependency"),
					"",
				].join("\n"),
			)
			.join("");
		const p = reviewPrompt({
			agentsMd: null,
			goal: "G",
			acceptance: [],
			diff,
			diffShape: diffShape(diff, paths),
			checkLog: "ok",
			rubric: "R",
			status: { worker: "settled", checks: "exit 0", uncommitted: false },
		});
		expect(p).toContain('| "python/pyproject.toml" | 33 | 0 | 10 | unchanged | no |');
		if (attempt === "C") expect(p).toContain('| "python/uv.lock" | 33 | 0 | 10 | unchanged | yes |');
		else expect(p).not.toContain("| yes |");
	});
	it("carries the guide, goal, acceptance, diff, check log and rubric", () => {
		const p = reviewPrompt({
			agentsMd: "# guide",
			goal: "G",
			acceptance: ["A1"],
			diff: "+x",
			diffShape: [],
			checkLog: "ok",
			rubric: "R",
			status: { worker: "settled", checks: "exit 0", uncommitted: false },
		});
		for (const s of ["# guide", "G", "A1", "+x", "ok", "R"]) expect(p).toContain(s);
		expect(p.split("\n", 1)[0]).toBe(instructionMarker("G", ["A1"]));
	});
	it("renders band's status between the check log and the diff", () => {
		const p = reviewPrompt({
			agentsMd: null,
			goal: "G",
			acceptance: [],
			diff: "+x",
			diffShape: [],
			checkLog: "ok",
			rubric: "R",
			status: reviewStatus({
				workerStop: "limit:tokens",
				checks: { code: 1, signal: null, timedOut: false, stopped: false },
				uncommitted: true,
			}),
		});
		const at = [
			"## Check log (observed by band)",
			"## Status (observed by band)\n\n- worker: stopped: limit:tokens\n- checks: exit 1\n- uncommitted work: yes",
			"## Diff against the branch point",
		].map((h) => p.indexOf(h));
		expect(at.every((i) => i >= 0)).toBe(true);
		expect(at).toEqual([...at].sort((x, y) => x - y));
	});
	it("states when checks have no exit status", () => {
		expect(
			reviewStatus({
				workerStop: "settled",
				checks: { code: null, signal: null, timedOut: false, stopped: false },
				uncommitted: false,
			}).checks,
		).toBe("no exit status");
	});
	it("states a ceiling and a signal", () => {
		const base = { workerStop: "settled" as const, uncommitted: false };
		const exit = { code: null, signal: null, timedOut: false, stopped: false };
		expect(reviewStatus({ ...base, checks: { ...exit, timedOut: true, stopped: true, signal: "SIGTERM" } })).toEqual({
			worker: "settled",
			checks: "reached their ceiling",
			uncommitted: false,
		});
		expect(reviewStatus({ ...base, checks: { ...exit, signal: "SIGTERM" } }).checks).toBe("signal SIGTERM");
	});
	it("states checks that never ran", () => {
		expect(checksStatus(null)).toBe("not run");
		expect(checksStatus({ code: 0, signal: null, timedOut: false, stopped: false })).toBe("exit 0");
	});
});

const attempts: Attempt[] = [];
const running: Running[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const r of running.splice(0)) {
		await r.stop().catch(() => {});
		await r.done.catch(() => {});
	}
	for (const a of attempts.splice(0)) a.lock.release();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reviewCase(script: object) {
	const root = tmpDir();
	roots.push(root);
	const a = createAttempt(join(root, "attempts"), {});
	attempts.push(a);
	const scriptPath = join(root, "script.json");
	const recordPath = join(root, "record.json");
	const keyPath = join(root, "key");
	writeFileSync(scriptPath, JSON.stringify(script));
	writeFileSync(keyPath, "review-key\n");
	const shimDir = join(root, "shim");
	writeTasksShim(shimDir, TASKS_BIN);
	const env = workEnv({
		base: {
			...process.env,
			TASKS_SESSION: "foreign",
			SSH_AUTH_SOCK: "ssh",
			GH_TOKEN: "gh",
			GITHUB_TOKEN: "github",
			CODEX_THREAD_ID: "foreign",
			UNRELATED_SECRET: "secret",
		},
		shimDir,
		ghConfigDir: join(root, "gh"),
		passthrough: { FAKE_PI_SCRIPT: scriptPath, FAKE_PI_RECORD: recordPath },
	});
	const reviewer: ModelPolicy = {
		id: "p/reviewer",
		family: "review",
		subscription: false,
		credential: { env: "TEST_PROVIDER_KEY", file: keyPath },
		provider: null,
		local: null,
	};
	const grant = {
		procedure: "single-pass/1" as const,
		producer: "worker",
		producerRole: null,
		worker: { ...reviewer, id: "p/worker", family: "worker", thinking: "low" },
		reviewer,
		tools: ["read", "write", "bash"],
		budget: { tokens: 1_000, usd: 1, wallSeconds: 5 },
		reviewBudget: { tokens: 1_000, usd: 1, wallSeconds: 5 },
		checksWallSeconds: 5,
		narrowings: [] as string[],
		required: [] as string[],
	} satisfies Grant;
	const spawner: Spawner = (spec) => {
		const r = plainSpawner(spec);
		running.push(r);
		return r;
	};
	return {
		a,
		spawner,
		recordPath,
		keyPath,
		input: {
			pi: FAKE_PI,
			piVersion: "1.1.0",
			grant,
			wsPath: root,
			env,
			prompt: () => "review this diff",
			checkClaim: async () => {},
			tools: REVIEW_TOOLS,
			lookupEffort: async () => ({ ok: true, effortLookup: { status: "inactive" } }) as const,
			graceMs: 500,
		},
	};
}

const cleanReply = block('{"findings":[],"unverified":[],"verdict":"accepted"}');
describe("runReview", () => {
	it("records null local evidence for a hosted reviewer", async () => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 1, cost: 0 }], finalText: cleanReply });
		expect(await runReview(a, spawner, input)).toMatchObject({ ok: true, local: { before: null, after: null } });
	});
	it("rejects unsuccessful reviewer state before prompt even with a matching model", async () => {
		const { a, spawner, input } = reviewCase({
			turns: [],
			stateError: "state denied",
			edits: [{ path: "prompted", content: "bad" }],
			finalText: cleanReply,
		});
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("state denied"),
			session: { stop: "errored", exit: { stopped: true } },
		});
		expect(existsSync(join(input.wsPath, "prompted"))).toBe(false);
	});
	it.each(["startup", "prompt"])("stops reviewer on protocol failure at %s", async (protocolAt) => {
		const { a, spawner, input } = reviewCase({ turns: [], protocolFrame: "null", protocolAt });
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("pi protocol failed"),
			session: { stop: "errored", exit: { stopped: true } },
		});
	});
	it.each([null, {}, { input: -1, output: 0 }, { input: "bad", output: 0 }])(
		"refuses unknown reviewer pricing before prompting: %j",
		async (modelCost) => {
			const { a, spawner, input } = reviewCase({ turns: [], modelCost, edits: [{ path: "prompted", content: "bad" }] });
			const r = await runReview(a, spawner, input);
			expect(r).toMatchObject({
				ok: false,
				reason: expect.stringContaining("catalog pricing unavailable"),
				session: { stop: "errored", exit: { stopped: true } },
			});
			expect(existsSync(join(input.wsPath, "prompted"))).toBe(false);
		},
	);
	it.each([{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, null])(
		"keeps zero-price and subscription reviewers without a dollar stop: %j",
		async (modelCost) => {
			const { a, spawner, input } = reviewCase({ turns: [{ tokens: 1, cost: 2 }], modelCost, finalText: cleanReply });
			input.grant.reviewer.subscription = modelCost === null;
			expect(await runReview(a, spawner, input)).toMatchObject({ ok: true, session: { stop: "settled" } });
		},
	);
	it("uses the granted reviewer, separate state and read-only tools in the work environment, and saves its reply", async () => {
		const { a, spawner, input, recordPath } = reviewCase({ turns: [{ tokens: 5, cost: 0.01 }], finalText: cleanReply });
		const result = await runReview(a, spawner, input);
		expect(result).toMatchObject({
			ok: true,
			findings: [],
			verdict: "accepted",
			session: { stop: "settled", usage: { tokens: 5, usd: 0.01 }, exit: { code: 0 } },
		});
		expect(readFileSync(join(a.dir, "review-reply.md"), "utf8")).toBe(cleanReply);
		const recorded = JSON.parse(readFileSync(recordPath, "utf8"));
		expect(recorded.argv).toEqual([
			"--mode",
			"rpc",
			"--provider",
			"p",
			"--model",
			"reviewer",
			"--thinking",
			"high",
			"--tools",
			"read,grep,find,ls",
			"--session-dir",
			join(a.dir, "sessions", "review"),
			"--no-approve",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-mcp",
			"--no-context-files",
		]);
		expect(recorded.env.TEST_PROVIDER_KEY).toBe("review-key");
		expect(recorded.env.PI_CODING_AGENT_DIR).toBe(join(a.dir, "review-agent"));
		expect(recorded.env.PATH.startsWith(`${input.wsPath}/shim:`)).toBe(true);
		for (const key of [
			"TASKS_SESSION",
			"SSH_AUTH_SOCK",
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"CODEX_THREAD_ID",
			"UNRELATED_SECRET",
		])
			expect(recorded.env[key]).toBeUndefined();
		expect(existsSync(join(a.dir, "review-agent", "AGENTS.md"))).toBe(false);
		expect(a.log.read().events.filter((e) => e.type === "scope")).toMatchObject([
			{ role: "review", cwd: input.wsPath, timeoutMs: 6_000 },
		]);
		expect(a.log.read().events.find((e) => e.type === "review-started")).toMatchObject({
			model: "p/reviewer",
			usdEnforced: true,
			thinkingLevel: "high",
			sessionId: "fake-session",
		});
		expect(a.log.read().events.find((e) => e.type === "review-started")?.rubric).toBeUndefined();
	});
	it("records rubric path and sha256 on review-started when supplied", async () => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 5, cost: 0.01 }], finalText: cleanReply });
		const sha256 = createHash("sha256").update("rubric bytes\n").digest("hex");
		const rubric = { path: "rubrics/code-review.md", sha256 };
		const result = await runReview(a, spawner, { ...input, rubric });
		expect(result.ok).toBe(true);
		expect(a.log.read().events.find((e) => e.type === "review-started")).toMatchObject({
			model: "p/reviewer",
			rubric,
		});
	});
	it("records rubric returned from the prompt builder on review-started", async () => {
		const promptRecord = join(tmpDir(), "prompt.txt");
		const { a, spawner, input } = reviewCase({
			turns: [{ tokens: 5, cost: 0.01 }],
			finalText: cleanReply,
			promptRecord,
		});
		const sha256 = createHash("sha256").update("lazy rubric\n").digest("hex");
		const rubric = { path: "rubrics/code-review.md", sha256 };
		const result = await runReview(a, spawner, {
			...input,
			prompt: () => ({ text: "built prompt text", rubric }),
		});
		expect(result.ok).toBe(true);
		expect(readFileSync(promptRecord, "utf8")).toBe("built prompt text");
		expect(a.log.read().events.find((e) => e.type === "review-started")).toMatchObject({
			model: "p/reviewer",
			rubric,
		});
	});
	it("reviews a document packet with no tools, no effort draw and extra review-started fields", async () => {
		const promptRecord = join(tmpDir(), "prompt.txt");
		const { a, spawner, input, recordPath } = reviewCase({
			turns: [{ tokens: 5, cost: 0.01 }],
			finalText: cleanReply,
			promptRecord,
		});
		const startedFields = { subject: { kind: "document", digest: "d" }, packet: { packetDigest: "p" } };
		const result = await runReview(a, spawner, {
			...input,
			prompt: () => "review this proposal",
			tools: [],
			lookupEffort: null,
			startedFields,
		});
		expect(result).toMatchObject({ ok: true, effortLookup: { status: "not-applicable" } });
		const argv: string[] = JSON.parse(readFileSync(recordPath, "utf8")).argv;
		expect(argv).toContain("--no-tools");
		expect(argv).not.toContain("--tools");
		expect(argv.slice(argv.indexOf("--thinking"), argv.indexOf("--thinking") + 2)).toEqual(["--thinking", "high"]);
		expect(a.log.read().events.find((e) => e.type === "review-started")).toMatchObject({
			model: "p/reviewer",
			thinkingLevel: "high",
			sessionId: "fake-session",
			...startedFields,
		});
		expect(readFileSync(promptRecord, "utf8")).toBe("review this proposal");
	});
	it("qualifies a local reviewer against the tools it is passed", async () => {
		const { a, input, spawner } = reviewCase({ turns: [] });
		const local = localFixture("http://127.0.0.1:1/v1", { thinking: ["high"], tools: [] });
		local.write();
		input.grant.reviewer = local.model;
		const result = await runReview(a, spawner, { ...input, tools: [], lookupEffort: null });
		expect(result).toMatchObject({ ok: false, effortLookup: { status: "not-applicable" } });
		expect(result.ok ? "" : result.reason).not.toMatch(/local-capability|local-qualification/);
		expect(a.log.read().events.some((e) => e.type === "scope")).toBe(true);
	});
	it("reaps pi before propagating a review-started append failure", async () => {
		const { a, spawner, input } = reviewCase({ turns: [] });
		const failure = new Error("review-started append failed");
		const append = a.log.append.bind(a.log);
		a.log.append = (type, fields) => {
			if (type === "review-started") throw failure;
			return append(type, fields);
		};
		await expect(runReview(a, spawner, input)).rejects.toBe(failure);
		const child = running.at(-1)?.child;
		expect(child).toBeDefined();
		expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
	});
	it("preserves startup and independent cleanup append failures together", async () => {
		const { a, spawner, input } = reviewCase({ turns: [] });
		const startup = new Error("review-started append failed");
		const cleanup = new Error("scope-ended append failed");
		const append = a.log.append.bind(a.log);
		a.log.append = (type, fields) => {
			if (type === "review-started") throw startup;
			if (type === "scope-ended") throw cleanup;
			return append(type, fields);
		};
		const result = await runReview(a, spawner, input).catch((error: unknown) => error);
		expect(result).toBeInstanceOf(AggregateError);
		expect((result as AggregateError).errors).toEqual([startup, cleanup]);
		const child = running.at(-1)?.child;
		expect(child).toBeDefined();
		expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
	});

	it("awaits owned completion even when stopping the unprompted reviewer rejects", async () => {
		const { a, spawner, input } = reviewCase({ turns: [] });
		const startup = new Error("review-started append failed");
		const stop = new Error("scope stop failed");
		const append = a.log.append.bind(a.log);
		a.log.append = (type, fields) => {
			if (type === "review-started") throw startup;
			return append(type, fields);
		};
		let completed = false;
		const failingStop: Spawner = (spec) => {
			const r = spawner(spec);
			return {
				...r,
				stop: async () => {
					await r.stop();
					throw stop;
				},
				done: r.done.then(async (exit) => {
					await new Promise((resolve) => setTimeout(resolve, 50));
					completed = true;
					return exit;
				}),
			};
		};
		const result = await runReview(a, failingStop, input).catch((error: unknown) => error);
		expect(completed).toBe(true);
		expect(result).toBeInstanceOf(AggregateError);
		expect((result as AggregateError).errors).toEqual([startup, stop]);
	});

	it("refuses an unavailable reviewer credential before launching pi", async () => {
		const { a, spawner, input, keyPath, recordPath } = reviewCase({ turns: [] });
		rmSync(keyPath);
		const result = await runReview(a, spawner, input);
		expect(result).toEqual({
			ok: false,
			reason: expect.stringMatching(/^reviewer preparation: credential file .* does not exist$/),
			session: null,
			providerConfig: null,
			local: { before: null, after: null },
			effortLookup: { status: "not-attempted" },
		});
		expect(existsSync(recordPath)).toBe(false);
		expect(a.log.read().events.some((e) => e.type === "scope")).toBe(false);
	});
	it("names a provider definition that no longer matches its pin as a preparation failure, not a credential one", async () => {
		const { a, spawner, input, recordPath } = reviewCase({ turns: [] });
		const def = validDefinition();
		def.apiKey = "$TEST_PROVIDER_KEY";
		const ref = writeProviderRef(tmpDir(), "p", def);
		writeFileSync(ref.file, JSON.stringify({ ...def, baseUrl: "https://other.example/v1" }));
		input.grant.reviewer.provider = ref;
		const result = await runReview(a, spawner, input);
		expect(result).toEqual({
			ok: false,
			reason: expect.stringMatching(/^reviewer preparation: .*does not match/),
			session: null,
			providerConfig: null,
			local: { before: null, after: null },
			effortLookup: { status: "not-attempted" },
		});
		expect(existsSync(recordPath)).toBe(false);
	});
	it("returns the provider configuration it left and found, also when the review fails", async () => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 5, cost: 0.01 }], finalText: "no block" });
		const result = await runReview(a, spawner, input);
		expect(result.ok).toBe(false);
		const started = a.log.read().events.find((e) => e.type === "review-started")?.providerConfig;
		expect(started).toHaveLength(2);
		expect(result.providerConfig).toEqual({ before: started, after: started, changes: [] });
	});
	it("observes provider configuration again when the pre-launch claim check refuses", async () => {
		const { a, input } = reviewCase({ turns: [] });
		const spawner = vi.fn(() => {
			throw new Error("reviewer must not launch");
		});
		input.checkClaim = vi
			.fn(async (): Promise<void> => {
				rmSync(join(a.dir, "review-agent", "models.json"));
				throw new Error("claim lost");
			})
			.mockImplementationOnce(async () => {});
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: "review stopped: claim lost",
			session: null,
			providerConfig: {
				before: [{ name: "models.json", sha256: expect.any(String) }, { name: "auth.json" }],
				after: [{ name: "models.json", missing: true }, { name: "auth.json" }],
				changes: ["models.json: missing"],
			},
		});
		expect(spawner).not.toHaveBeenCalled();
	});
	it("stops the wrong actual model before prompting", async () => {
		const { a, spawner, input } = reviewCase({
			turns: [{ tokens: 5, cost: 0.01 }],
			reportModel: { provider: "p", id: "other" },
		});
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: "review model mismatch: pi selected p/other, the grant is p/reviewer",
			session: { stop: "errored", usage: null, exit: { stopped: true } },
		});
		expect(a.log.read().events.some((e) => e.type === "review-started")).toBe(false);
	});
	it("bounds an unanswered state RPC and awaits scope completion", async () => {
		const { a, spawner, input } = reviewCase({ turns: [], hangState: true });
		const started = Date.now();
		expect(await runReview(a, spawner, { ...input, graceMs: 150 })).toMatchObject({
			ok: false,
			reason: "review stopped: pi did not report its state within 150 ms",
			session: { exit: { stopped: true } },
		});
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(a.log.read().events.at(-1)).toMatchObject({ type: "scope-ended" });
	});
	it("reports cancellation while the state RPC is pending", async () => {
		const { a, spawner, input } = reviewCase({ turns: [], hangState: true });
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 100);
		try {
			expect(await runReview(a, spawner, { ...input, signal: ac.signal })).toMatchObject({
				ok: false,
				reason: "review stopped: cancelled",
				session: { stop: "cancelled", exit: { stopped: true } },
			});
		} finally {
			clearTimeout(timer);
		}
	});
	it("reports the review's granted token ceiling", async () => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 20, cost: 0.01 }], finalText: cleanReply });
		input.grant.reviewBudget.tokens = 10;
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: "review stopped: limit:tokens",
			session: { stop: "limit:tokens", usage: { tokens: 20 }, overshoot: { tokens: 10 } },
		});
	});
	it("keeps a failed requested final stats read unavailable", async () => {
		const { a, spawner, input } = reviewCase({
			turns: [{ tokens: 20, cost: 0.01 }],
			finalText: cleanReply,
			hangFinal: true,
		});
		// Keep the normal startup allowance: this case targets the final stats RPC.
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("review stopped: usage-unavailable"),
			session: {
				stop: "usage-unavailable",
				detail: "stats did not answer within 500 ms",
				usage: { tokens: 20, usd: 0.01 },
			},
		});
	});
	it("keeps an unparseable reply as evidence", async () => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 5, cost: 0.01 }], finalText: "no findings block" });
		expect(await runReview(a, spawner, input)).toMatchObject({
			ok: false,
			reason: "review unparseable: no band-review block",
			session: { stop: "settled" },
		});
		expect(readFileSync(join(a.dir, "review-reply.md"), "utf8")).toBe("no findings block");
	});
	it.each([
		{ code: 9 },
		{ timedOut: true },
		{ error: "launch failed" },
		{ stopError: "stop failed" },
		{ leftover: "scope still active" },
	])("refuses a settled reviewer with failed completion %j", async (failure) => {
		const { a, spawner, input } = reviewCase({ turns: [{ tokens: 5, cost: 0.01 }], finalText: cleanReply });
		const failed: Spawner = (spec) => {
			const r = spawner(spec);
			return { ...r, done: r.done.then((exit) => ({ ...exit, ...failure })) };
		};
		expect(await runReview(a, failed, input)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("review scope failed"),
			session: { stop: "settled", exit: failure },
		});
		expect(readFileSync(join(a.dir, "review-reply.md"), "utf8")).toBe(cleanReply);
	});
});

it("identifies the frozen whole-deliverable subject in the reviewer packet", () => {
	const subject = subjectFixture();
	if (subject.kind !== "git") throw new Error("expected code subject");
	const packet = reviewPrompt({
		subject,
		agentsMd: null,
		goal: "G",
		acceptance: [],
		diff: "inherited and repair output",
		diffShape: [],
		checkLog: "ok",
		rubric: "R",
		status: { worker: "settled", checks: "exit 0", uncommitted: false },
	});
	expect(packet).toContain(JSON.stringify(subject));
	expect(packet).toContain("inherited defects");
	expect(packet).toContain("## Diff against the review base");
});

it.each([
	{
		label: "Pi version",
		version: "1.2.0",
		thinking: ["high"],
		tools: ["read", "grep", "find", "ls"],
		wrongDigest: false,
	},
	{
		label: "provider digest",
		version: "1.1.0",
		thinking: ["high"],
		tools: ["read", "grep", "find", "ls"],
		wrongDigest: true,
	},
	{ label: "tools", version: "1.1.0", thinking: ["high"], tools: ["read", "grep", "find"], wrongDigest: false },
	{
		label: "high support",
		version: "1.1.0",
		thinking: ["medium"],
		tools: ["read", "grep", "find", "ls"],
		wrongDigest: false,
	},
])(
	"refuses a hash-valid local qualification missing $label before effort selection",
	async ({ version, thinking, tools, wrongDigest }) => {
		const { a, input, spawner } = reviewCase({ turns: [] });
		const local = localFixture("http://127.0.0.1:1/v1", { thinking, tools });
		local.q.piVersion = version;
		if (wrongDigest) local.q.providerSha256 = "a".repeat(64);
		local.write();
		input.grant.reviewer = local.model;
		const lookupEffort = vi.fn(async () => {
			throw new Error("lookup must be skipped");
		});
		const result = await runReview(a, spawner, Object.assign(input, { lookupEffort, checkClaim: async () => {} }));
		expect(result).toMatchObject({ ok: false, effortLookup: { status: "not-attempted" } });
		expect(lookupEffort).not.toHaveBeenCalled();
		expect(a.log.read().events.some((e) => e.type === "scope")).toBe(false);
	},
);

it("keeps the assignment disposition when the reviewer scope cannot launch", async () => {
	const { a, input } = reviewCase({ turns: [] });
	const result = await runReview(
		a,
		() => {
			throw new Error("spawn refused");
		},
		{
			...input,
			lookupEffort: async () => ({ ok: true, effortLookup: { status: "assigned", arm: "medium" } }),
		},
	);
	expect(result).toMatchObject({
		ok: false,
		effortLookup: { status: "assigned", arm: "medium" },
		reason: expect.stringContaining("spawn refused"),
	});
});
