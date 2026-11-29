import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type Authorization,
	type Corpus,
	LIMITS,
	MODEL,
	SCHEDULE_SEED,
	type StoredSessionResult,
	sha,
} from "../scripts/replay/model.ts";
import {
	type ReplayRunDeps,
	type RunState,
	admitPair,
	readAuthorization,
	readRunState,
	reviewerPolicy,
	runPhase,
	schedule,
} from "../scripts/replay/runtime.ts";
import { replayDigest, scoreReplay } from "../scripts/replay/scoring.ts";
import type { Policy } from "../src/config.ts";
import { tryLock } from "../src/lock.ts";
import { lfRecords } from "../src/runtime/index.ts";
import { type Spawner, plainSpawner } from "../src/scopes.ts";
import { TEST_DEFINITION } from "./helpers/replay-definition.ts";
import { frozenCorpus, ideal, syntheticCorpus } from "./helpers/replay-score.ts";
import { committedInputs, corpusUnavailable } from "./helpers/replay.ts";
// The runtime cases run over a synthetic corpus shaped like round 1; one case schedules the real round-1 corpus in
// band's records and skips without it, naming why.
const unavailable = corpusUnavailable();
const because = unavailable ? ` (${unavailable})` : "";
const temporary: string[] = [];
afterEach(() => {
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "replay-runtime-"));
	temporary.push(directory);
	const corpus = syntheticCorpus();
	const cwd = join(directory, "workspace");
	mkdirSync(cwd);
	const original = '```crew-review\n{"findings":[],"verdict":"ok"}\n```';
	const revised = '```band-review\n{"findings":[],"unverified":[],"verdict":"ok"}\n```';
	for (const p of corpus.packets) {
		p.cwd = cwd;
		for (const arm of ["original", "revised"] as const) {
			const path = join(directory, `${p.id}-${arm}.txt`);
			const text = arm === "original" ? original : revised;
			writeFileSync(path, text);
			p.prompts[arm] = { path, sha256: sha(text) };
		}
	}
	const key = join(directory, "fake.key");
	writeFileSync(key, "fake-test-credential");
	const policy: Policy = {
		digest: "a".repeat(64),
		tasks: {
			projects: [...new Set(corpus.packets.map((p) => p.task.split("-")[0]))],
			documentKinds: [],
			tools: ["read", "grep", "find", "ls"],
			unattended: false,
			ceilings: {},
			reviewCeilings: { ...LIMITS.perCall },
			admission: null,
			reviewCap: null,
			checksWallSeconds: 1,
			workers: [],
			reviewers: [
				{
					id: MODEL,
					family: "openai",
					subscription: false,
					credential: { env: "OPENROUTER_API_KEY", file: key },
					provider: null,
					local: null,
				},
			],
			reviewRoutes: new Map(),
			projectEnv: {},
			providers: new Map(),
		},
	};
	const authorization: Authorization = {
		schema: 1,
		planCommit: TEST_DEFINITION.planCommit,
		approvalRef: "fixture-acceptance",
		approvedAt: "2026-10-22T00:00:00.000Z",
		corpusDigest: replayDigest(corpus),
		policyDigest: policy.digest,
		pilotUsd: 2,
		totalUsd: 10,
		perCall: { ...LIMITS.perCall },
		keyRef: "fixture",
		keyCapUsd: 10,
		keyApprovalRef: "fixture-key-approval",
		replacements: [],
	};
	const script = join(directory, "script.json");
	const context = {
		type: "message",
		message: {
			role: "system",
			content: "",
			sections: { preamble: "read-only reviewer", cwd: `<cwd>\n${cwd}\n</cwd>` },
			timestamp: 1,
		},
	};
	writeFileSync(
		script,
		JSON.stringify({
			turns: [{ tokens: 10, cost: 0.01 }],
			armReplies: true,
			finalText: original,
			sessionEntries: [context],
		}),
	);
	let launches = 0;
	const spawner: Spawner = (spec) => {
		launches++;
		const current = JSON.parse(readFileSync(script, "utf8"));
		if (current.armReplies) {
			const latest = (JSON.parse(readFileSync(join(directory, "run.json"), "utf8")) as RunState).calls.at(-1);
			current.finalText = latest?.slot.includes(":revised:") ? revised : original;
			writeFileSync(script, JSON.stringify(current));
		}
		return plainSpawner(spec);
	};
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: directory,
		USER: "fixture",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		FAKE_PI_SCRIPT: script,
	};
	let usage = 0;
	const deps: ReplayRunDeps = {
		definition: TEST_DEFINITION,
		directory,
		corpus,
		authorization,
		policy,
		spawner,
		pi: resolve("tests/fixtures/fake-pi"),
		env,
		privatePaths: [],
		graceMs: 500,
		verifyCorpus: async () => {},
		usage: async () => usage,
		reap: async () => {},
		now: () => new Date("2026-10-22T00:00:00.000Z"),
		adjudications: () => ({
			schema: 1,
			corpusDigest: replayDigest(corpus),
			at: "2026-10-22T00:00:00.000Z",
			drafted: "fixture",
			calls: {},
			inspections: [],
		}),
	};
	const state = (): RunState => JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
	return {
		directory,
		corpus,
		policy,
		authorization,
		deps,
		script,
		context,
		state,
		launches: () => launches,
		setUsage: (v: number) => {
			usage = v;
		},
	};
}
function frozenSchedule(c: Corpus, pilot: readonly string[]) {
	const s = schedule(c, SCHEDULE_SEED, pilot);
	expect(s).toEqual(schedule(c, SCHEDULE_SEED, pilot));
	expect(new Set(s.map((x) => x.id)).size).toBe(168);
	expect(s.filter((x) => x.phase === "pilot")).toHaveLength(18);
	expect(s.filter((x) => x.phase === "controls")).toHaveLength(4);
	expect(s.filter((x) => x.phase === "full")).toHaveLength(146);
	for (let i = 0; i < s.length; i += 2) {
		expect(s[i].packet).toBe(s[i + 1].packet);
		expect(s[i].repetition).toBe(s[i + 1].repetition);
		expect(s[i].arm).not.toBe(s[i + 1].arm);
	}
	expect(s.filter((_, i) => i % 2 === 0).filter((s) => s.arm === "original")).toHaveLength(42);
}
describe.skipIf(unavailable)(`paired replay runtime over the round-1 corpus${because}`, () => {
	it("freezes 168 unique slots, balanced adjacent arms and the exact phase population", () => {
		const inputs = committedInputs();
		frozenSchedule(frozenCorpus(inputs), inputs.definition.pilot);
	});
});
describe("paired replay runtime", () => {
	it("freezes 168 unique slots, balanced adjacent arms and the exact phase population", () => {
		frozenSchedule(syntheticCorpus(), TEST_DEFINITION.pilot);
	});
	it("requires explicit approval, exact input bindings and bounded finite limits", () => {
		const f = fixture();
		expect(readAuthorization(f.authorization, f.corpus, f.policy, TEST_DEFINITION.planCommit)).toEqual(f.authorization);
		for (const patch of [
			{ approvalRef: "" },
			{ keyApprovalRef: "" },
			{ corpusDigest: "0".repeat(64) },
			{ pilotUsd: 3 },
			{ totalUsd: 11 },
			{ keyCapUsd: 11 },
			{ perCall: { usd: 0.5, tokens: 300000, wallSeconds: 300 } },
			{ totalUsd: Number.NaN },
			{ extra: 1 },
		])
			expect(() =>
				readAuthorization({ ...f.authorization, ...patch }, f.corpus, f.policy, TEST_DEFINITION.planCommit),
			).toThrow();
	});
	it("narrows policy ceilings and refuses denied tools/projects/subscriptions or missing dimensions", () => {
		const f = fixture();
		f.policy.tasks.reviewCeilings.usd = 0.2;
		expect(reviewerPolicy(f.policy, f.corpus, LIMITS.perCall).budget.usd).toBe(0.2);
		f.policy.tasks.tools = [];
		expect(() => reviewerPolicy(f.policy, f.corpus, LIMITS.perCall)).toThrow(/tool/);
		const g = fixture();
		g.policy.tasks.projects = [];
		expect(() => reviewerPolicy(g.policy, g.corpus, LIMITS.perCall)).toThrow(/project/);
		const h = fixture();
		h.policy.tasks.reviewers[0].subscription = true;
		expect(() => reviewerPolicy(h.policy, h.corpus, LIMITS.perCall)).toThrow(/subscription|meter/);
		const j = fixture();
		j.policy.tasks.reviewCeilings.usd = undefined;
		expect(() => reviewerPolicy(j.policy, j.corpus, LIMITS.perCall)).toThrow(/ceiling|dimension/);
	});
	it("reserves the whole pair and uses provider-dominant spending", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		const state = f.state();
		state.calls = [];
		state.baseline = 10;
		state.providerHighWater = 11.3;
		const slots = state.slots.slice(0, 2) as [(typeof state.slots)[number], (typeof state.slots)[number]];
		const gate = admitPair(state, slots, f.authorization, 11.3);
		expect(gate.spent).toBeCloseTo(1.3);
		expect(gate.need).toBe(0.8);
		expect(gate.ok).toBe(false);
	});
	it("refuses a second lock holder without launching", async () => {
		const f = fixture();
		const lock = tryLock(join(f.directory, "replay.lock"));
		if (!lock) throw new Error("fixture lock");
		try {
			await expect(runPhase("pilot", 1, f.deps)).rejects.toThrow(/lock/);
			expect(f.launches()).toBe(0);
		} finally {
			lock.release();
		}
	});
	it("persists the reservation before prompting and never retries an interrupted call", async () => {
		const f = fixture();
		const controller = new AbortController();
		let seen = false;
		f.deps.spawner = (spec) => {
			const s = f.state();
			expect(s.calls.at(-1)?.charge).toBe(0.4);
			seen = true;
			const running = plainSpawner(spec);
			running.child.stdout?.on(
				"data",
				lfRecords((line) => {
					if (JSON.parse(line).command === "get_state") setImmediate(() => controller.abort());
				}),
			);
			return running;
		};
		writeFileSync(f.script, JSON.stringify({ turns: [{ tokens: 10, cost: 0.01 }], hangPrompt: true }));
		f.deps.signal = controller.signal;
		const state = await runPhase("pilot", 1, f.deps);
		expect(seen).toBe(true);
		expect(state.calls).toHaveLength(1);
		expect(state.calls[0].charge).toBe(0.4);
		await expect(runPhase("pilot", 1, { ...f.deps, signal: undefined })).rejects.toThrow(/replacement approval/);
		expect(f.state().calls).toHaveLength(1);
	});
	it("requires replacement authority and keeps the prior charge", async () => {
		const f = fixture();
		writeFileSync(
			f.script,
			JSON.stringify({ turns: [{ tokens: 10, cost: 0.01 }], finalText: "malformed", sessionEntries: [f.context] }),
		);
		await runPhase("pilot", 1, f.deps);
		const failed = f.state().calls[0];
		f.authorization.replacements.push({ failedCall: failed.id, approvalRef: "explicit fixture replacement" });
		await runPhase("pilot", 1, f.deps);
		const calls = f.state().calls;
		expect(calls).toHaveLength(2);
		expect(calls[1].replaces).toBe(failed.id);
		expect(calls[0].charge).toBe(failed.charge);
	});
	it.each(["usage unreadable", "falling usage", "provider overshoot", "tree drift"])(
		"stops between arms on %s",
		async (kind) => {
			const f = fixture();
			let n = 0;
			if (kind === "tree drift")
				f.deps.verifyCorpus = async () => {
					if (++n > 1) throw new Error("tree drift");
				};
			else
				f.deps.usage = async () => {
					n++;
					if (kind === "usage unreadable" && f.launches() >= 1) throw new Error("usage unavailable");
					if (kind === "falling usage") return f.launches() >= 1 ? 0 : 1;
					return f.launches() >= 1 ? 11 : 0;
				};
			const state = await runPhase("pilot", 1, f.deps);
			expect(state.calls).toHaveLength(1);
			expect(state.lastStop).toMatch(/usage|budget|spend|drift|ceiling/);
		},
	);
	it.each(["model", "thinking", "pricing", "stats"])("refuses wrong or missing %s", async (kind) => {
		const f = fixture();
		writeFileSync(
			f.script,
			JSON.stringify({
				turns: [{ tokens: 10, cost: 0.01 }],
				finalText: "bad",
				sessionEntries: [f.context],
				...(kind === "model" ? { reportModel: { provider: "wrong", id: "m" } } : {}),
				...(kind === "pricing" ? { modelCost: null } : {}),
				...(kind === "stats" ? { statsMode: "fail" } : {}),
			}),
		);
		if (kind === "thinking")
			f.deps.spawner = (spec) => {
				const argv = [...spec.argv];
				argv[argv.indexOf("--thinking") + 1] = "low";
				return plainSpawner({ ...spec, argv });
			};
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls).toHaveLength(1);
		expect(state.calls[0].failure).toMatch(
			kind === "thinking"
				? /thinking/
				: kind === "model"
					? /model|selected/
					: kind === "pricing"
						? /pricing/
						: /usage|stats/,
		);
	});
	it("charges the full ceiling when final stats are unavailable", async () => {
		const f = fixture();
		writeFileSync(
			f.script,
			JSON.stringify({ turns: [{ tokens: 10, cost: 0.01 }], hangFinal: true, sessionEntries: [f.context] }),
		);
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls[0].result?.usage?.usd).toBe(0.01);
		expect(state.calls[0].charge).toBe(0.4);
	});
	it("invalidates both arms when their persisted system contexts differ", async () => {
		const f = fixture();
		const original = f.deps.spawner;
		let n = 0;
		f.deps.spawner = (spec) => {
			if (++n === 2) {
				const s = JSON.parse(readFileSync(f.script, "utf8"));
				s.sessionEntries[0].message.sections.preamble = "different context";
				writeFileSync(f.script, JSON.stringify(s));
			}
			return original(spec);
		};
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls).toHaveLength(2);
		expect(state.calls.every((c) => c.failure?.includes("system context"))).toBe(true);
	});
	it("records the original tool path and failed read result", async () => {
		const f = fixture();
		const s = JSON.parse(readFileSync(f.script, "utf8"));
		s.sessionEntries.push(
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "./missing.txt" } }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "read1",
					isError: true,
					content: [{ type: "text", text: "missing" }],
				},
			},
		);
		writeFileSync(f.script, JSON.stringify(s));
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls[0].reads[0]).toMatchObject({ requested: "./missing.txt", ok: false, hash: null });
	});
	it("flags a worktree symlink's outside target", async () => {
		const f = fixture();
		const target = join(f.directory, "outside.txt");
		writeFileSync(target, "current evidence");
		symlinkSync(target, join(f.corpus.packets[0].cwd, "link"));
		const s = JSON.parse(readFileSync(f.script, "utf8"));
		s.sessionEntries.push(
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "link" } }],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "read1", isError: false, content: [] } },
		);
		writeFileSync(f.script, JSON.stringify(s));
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls).toHaveLength(1);
		expect(state.calls[0].reads[0]).toMatchObject({ outside: true, known: false });
	});
	it.each(["prior answer", "labels", "other packet", "current packet"])(
		"keeps reviewer evidence separate from preparation: %s",
		async (kind) => {
			const f = fixture();
			const first = schedule(f.corpus, SCHEDULE_SEED, TEST_DEFINITION.pilot).find((s) => s.phase === "pilot");
			const packet = f.corpus.packets.find((p) => p.id === first?.packet);
			const other = f.corpus.packets.find((p) => p.id !== packet?.id);
			if (!packet || !other) throw new Error("fixture packet");
			const target = join(f.directory, "historical-evidence.jsonl");
			writeFileSync(target, "old answer or external evidence");
			const owner = kind === "other packet" ? other : packet;
			owner.readFiles[target] = sha(readFileSync(target));
			Object.assign(owner, {
				historicalReads: kind.includes("packet") ? [target] : [],
				provenanceFiles: kind === "prior answer" ? [target] : [],
			});
			f.corpus.readFiles[target] = sha(readFileSync(target));
			if (kind === "labels") f.corpus.inputs[target] = sha(readFileSync(target));
			f.authorization.corpusDigest = replayDigest(f.corpus);
			const script = JSON.parse(readFileSync(f.script, "utf8"));
			script.sessionEntries.push(
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: target } }],
					},
				},
				{ type: "message", message: { role: "toolResult", toolCallId: "read1", isError: false, content: [] } },
			);
			writeFileSync(f.script, JSON.stringify(script));
			const state = await runPhase("pilot", 1, f.deps);
			if (kind === "current packet") {
				expect(state.calls).toHaveLength(2);
				expect(state.calls[0].reads[0]).toMatchObject({ outside: true, known: true });
			} else {
				expect(state.calls).toHaveLength(1);
				if (kind === "other packet") expect(state.calls[0].reads[0]).toMatchObject({ outside: true, known: false });
				else {
					expect(state.calls[0].failure).toMatch(/private|comparability/);
					expect(state.calls[0].providerAfter).toBe(0);
				}
			}
		},
	);
	it("refuses a no-secret reviewer credential before accounting or launch", async () => {
		const f = fixture();
		f.policy.tasks.reviewers[0].credential = { mode: "none" };
		expect(() => reviewerPolicy(f.policy, f.corpus, LIMITS.perCall)).toThrow(/no-secret/);
		let usageReads = 0;
		f.deps.usage = async () => {
			usageReads++;
			return 0;
		};
		await expect(runPhase("pilot", 1, f.deps)).rejects.toThrow(/no-secret/);
		expect(usageReads).toBe(0);
		expect(f.launches()).toBe(0);
	});
	it("rejects a replacement credential on resume before any usage or launch", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		writeFileSync((f.policy.tasks.reviewers[0].credential as { file: string }).file, "different-fake-key");
		let usageReads = 0;
		f.deps.usage = async () => {
			usageReads++;
			return 0;
		};
		await expect(runPhase("pilot", 1, f.deps)).rejects.toThrow(/credential.*identity|credential.*changed/);
		expect(usageReads).toBe(0);
		expect(f.launches()).toBe(2);
	});
	it("reconciles an interrupted reservation conservatively without launching", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		const state = f.state();
		state.calls = state.calls.slice(0, 1);
		state.calls[0].endedAt = null;
		state.calls[0].charge = 0.01;
		writeFileSync(join(f.directory, "run.json"), JSON.stringify(state));
		const before = f.launches();
		await expect(runPhase("pilot", 1, f.deps)).rejects.toThrow(/replacement approval/);
		expect(f.state().calls[0].charge).toBe(0.4);
		expect(f.launches()).toBe(before);
	});
	it("strictly validates nested resumed records", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		for (const kind of ["level", "stop", "boolean", "hash", "baseline"]) {
			const state = f.state();
			const c = state.calls[0];
			if (kind === "level" && c.reply?.ok)
				Object.assign(c.reply.findings, { 0: { severity: "P9", file: "a", line: null, summary: "x", fix: "x" } });
			if (kind === "stop" && c.result) Object.assign(c.result, { stop: "unknown" });
			if (kind === "boolean" && c.result) Object.assign(c.result.exit, { timedOut: "no" });
			if (kind === "hash") c.rawHash = "short";
			if (kind === "baseline") state.providerHighWater = null;
			expect(() => readRunState(state, f.deps)).toThrow();
		}
	});
	it("reads old and new session records without inventing completeness", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		const old = f.state();
		const r = old.calls[0].result as unknown as Record<string, unknown>;
		r.usageComplete = undefined;
		r.assistantStopReason = undefined;
		const back = readRunState(JSON.parse(JSON.stringify(old)), f.deps).calls[0].result;
		expect(back && "usageComplete" in back).toBe(false);
		const historical: StoredSessionResult = {
			stop: "settled",
			usage: null,
			overshoot: null,
			summary: null,
			exit: { code: 0, signal: null, timedOut: false, stopped: false },
		};
		old.calls[0].result = historical;
		const loaded = readRunState(JSON.parse(JSON.stringify(old)), f.deps).calls[0].result;
		expect(loaded).not.toHaveProperty("assistantUpdates");
		const next = f.state();
		Object.assign(next.calls[0].result as object, {
			stop: "limit:output",
			usageComplete: true,
			assistantStopReason: "length",
		});
		expect(readRunState(next, f.deps).calls[0].result).toMatchObject({
			stop: "limit:output",
			usageComplete: true,
			assistantStopReason: "length",
		});
		for (const bad of [{ usageComplete: "yes" }, { assistantStopReason: 1 }, { assistantStopReason: "" }]) {
			const state = f.state();
			Object.assign(state.calls[0].result as object, bad);
			expect(() => readRunState(state, f.deps), JSON.stringify(bad)).toThrow(/session result/);
		}
	});
	it.each([false, true])(
		"excludes diagnostic summaries from replay serialization and reload, unprompted=%s",
		async (unprompted) => {
			const f = fixture();
			if (unprompted) {
				const script = JSON.parse(readFileSync(f.script, "utf8"));
				script.reportModel = { provider: "wrong", id: "wrong" };
				writeFileSync(f.script, JSON.stringify(script));
			}
			await runPhase("pilot", 1, f.deps);
			const state = f.state();
			const result = state.calls[0].result;
			expect(result).not.toBeNull();
			expect(result).not.toHaveProperty("assistantUpdates");
			expect(result).toHaveProperty("exit");
			expect(state.calls[0].charge).toBe(unprompted ? 0 : 0.01);
			expect(readRunState(state, f.deps).calls[0].result).toEqual(result);
			Object.assign(result as object, { assistantUpdates: null });
			expect(() => readRunState(state, f.deps)).toThrow(/session result/);
		},
	);
	it("launches nothing when the pair reserve does not fit", async () => {
		const f = fixture();
		f.authorization.pilotUsd = 0.5;
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls).toHaveLength(0);
		expect(state.lastStop).toMatch(/reserve/);
		expect(f.launches()).toBe(0);
	});
	it("detects a read target changing between the arms", async () => {
		const f = fixture();
		const file = join(f.corpus.packets[0].cwd, "evidence.txt");
		writeFileSync(file, "frozen");
		const s = JSON.parse(readFileSync(f.script, "utf8"));
		s.sessionEntries.push(
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "evidence.txt" } }],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "read1", isError: false, content: [] } },
		);
		writeFileSync(f.script, JSON.stringify(s));
		let n = 0;
		f.deps.verifyCorpus = async () => {
			if (++n === 2) writeFileSync(file, "changed");
		};
		const state = await runPhase("pilot", 1, f.deps);
		expect(state.calls).toHaveLength(1);
		expect(state.lastStop).toMatch(/read target drift/);
	});
	it("refuses saved session tampering on resume", async () => {
		const f = fixture();
		await runPhase("pilot", 1, f.deps);
		const state = f.state();
		const session = state.calls[0].sessionFile;
		if (!session) throw new Error("session");
		writeFileSync(session, `${readFileSync(session, "utf8")}\n`);
		expect(() => readRunState(state, f.deps)).toThrow(/session identity/);
	});
	it("requires scored and inspected pilot/control gates", async () => {
		const f = fixture();
		await expect(runPhase("controls", 1, f.deps)).rejects.toThrow(/pilot/);
		await expect(runPhase("full", 1, f.deps)).rejects.toThrow(/controls|pilot/);
		expect(f.launches()).toBe(0);
	});
	it("reaps a cancelled fake scope before releasing the replay lock", async () => {
		const f = fixture();
		const controller = new AbortController();
		f.deps.signal = controller.signal;
		const children: number[] = [];
		f.deps.spawner = (spec) => {
			const running = plainSpawner(spec);
			if (running.child.pid) children.push(running.child.pid);
			return running;
		};
		writeFileSync(f.script, JSON.stringify({ turns: [{ tokens: 10, cost: 0.01 }], hangAfterTurns: 0 }));
		setTimeout(() => controller.abort(), 200);
		await runPhase("pilot", 1, f.deps);
		for (const pid of children) expect(() => process.kill(pid, 0)).toThrow();
		const lock = tryLock(join(f.directory, "replay.lock"));
		expect(lock).not.toBeNull();
		lock?.release();
	});
});
