import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { loadKind, loadPolicy } from "../src/config.ts";
import { type Overrides, computeGrant } from "../src/grant.ts";
import type { LimitMark } from "../src/limits.ts";
import { type PreflightInput, preflight as runPreflight } from "../src/preflight.ts";
import { REVIEW_TOOLS } from "../src/runtime/index.ts";
import { type VerifyDeps, productionReviewVerification } from "../src/runtime/index.ts";
import { type Exit, type Running, type Spawner, plainSpawner } from "../src/scopes.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { ALL_TOOLS, type FakeOllama, type LocalFixture, fakeOllama, localFixture } from "./helpers/local.ts";
import { authStatus, reviewTime, routeFixture } from "./helpers/review-route.ts";
import { tmpDir } from "./helpers/tmp.ts";

const facts = async (fact: string) =>
	({
		"headless-controls": {
			fact,
			harness: "pi",
			type: "set",
			status: "probed",
			value: ["prompt", "abort"],
			version: "1.1.0",
		},
		"usage-reported": {
			fact,
			harness: "pi",
			type: "set",
			status: "probed",
			value: ["tokens", "cost"],
			version: "1.1.0",
		},
	})[fact] ?? null;

/** The example policy with its credential files pointed at a temporary key (or at nothing). */
function examplePolicy(withKeys = true) {
	const dir = tmpDir();
	const key = join(dir, "key");
	if (withKeys) writeFileSync(key, "k\n");
	const text = readFileSync("policy.example.toml", "utf8").replaceAll(/~\/\.config\/band\/keys\/\w+/g, key);
	writeFileSync(join(dir, "policy.toml"), text);
	return loadPolicy(join(dir, "policy.toml"));
}

function failingProbe(exit: Exit): Spawner {
	return (spec) => {
		const child = plainSpawner(spec);
		return { ...child, done: child.done.then(() => exit) } as Running;
	};
}

const preflight = (i: Omit<PreflightInput, "grant"> & { overrides: Overrides; project: string }) =>
	runPreflight({ ...i, grant: computeGrant(i.kind, i.overrides, i.policy.tasks, i.project) });

describe("preflight", () => {
	it("refuses a missing credential before any claim", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy: examplePolicy(false),
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			expect(r).toMatchObject({ ok: false, check: "credential" });
			expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({ ok: false, check: "credential" });
		} finally {
			a.lock.release();
		}
	});
	it("records the grant, version, facts and probe, before any claim", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy: examplePolicy(),
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			expect(r.ok).toBe(true);
			const ev = a.log.read().events;
			const pre = ev.find((e) => e.type === "preflight");
			expect(pre).toMatchObject({ ok: true, piVersion: "1.1.0", probe: "ok" });
			expect(ev.some((e) => e.type === "scope" && e.role === "probe")).toBe(true);
		} finally {
			a.lock.release();
		}
	});
	// Contract row A5: without an autonomy run nothing the worker can reach around is marked enforced.
	it("marks wall-clock time and the ceilings advisory, and the environment a starting state", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy: examplePolicy(),
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			const pre = a.log.read().events.find((e) => e.type === "preflight") as { limits?: LimitMark[] };
			const mark = (limit: string) => pre.limits?.find((l) => l.limit === limit)?.mark;
			expect(mark("wall-clock time per scope")).toBe("advisory");
			expect(mark("token ceiling")).toBe("advisory");
			expect(mark("dollar ceiling")).toBe("advisory");
			expect(mark("environment")).toBe("starting-state");
			expect(pre.limits?.filter((l) => l.mark === "enforced")).toEqual([]);
			expect(pre.limits?.every((l) => l.reason.length > 0)).toBe(true);
		} finally {
			a.lock.release();
		}
	});
	it("refuses before the claim with the failing check named", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy: examplePolicy(),
				project: "not-listed",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			expect(r).toMatchObject({ ok: false, check: "project-not-eligible" });
			expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({
				ok: false,
				check: "project-not-eligible",
			});
		} finally {
			a.lock.release();
		}
	});
	for (const exit of [
		{ code: 0, signal: null, timedOut: true, stopped: false },
		{ code: 0, signal: null, timedOut: false, stopped: false, leftover: "scope still active" },
	]) {
		it(`rejects a probe with exit zero and ${exit.timedOut ? "timeout" : "leftover"}`, async () => {
			const a = createAttempt(tmpDir(), {});
			try {
				const r = await preflight({
					attempt: a,
					kind: loadKind("kinds/code-xs.toml"),
					globalInstructions: "AGENTS.md",
					overrides: {},
					policy: examplePolicy(),
					project: "mind6",
					spawner: failingProbe(exit),
					pi: FAKE_PI,
					workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
					readFact: facts,
				});
				expect(r).toMatchObject({ ok: false, check: "scope-probe" });
				expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({
					ok: false,
					check: "scope-probe",
				});
			} finally {
				a.lock.release();
			}
		});
	}
	it("records capability-reader failures", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy: examplePolicy(),
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: async () => {
					throw new Error("fact store unavailable");
				},
			});
			expect(r).toMatchObject({
				ok: false,
				check: "capability-fact",
				detail: expect.stringContaining("fact store unavailable"),
			});
			expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({
				ok: false,
				check: "capability-fact",
			});
		} finally {
			a.lock.release();
		}
	});
	it("passes an explicit no-secret worker yet still refuses a missing hosted reviewer key", async () => {
		const run = async (withKeys: boolean) => {
			const a = createAttempt(tmpDir(), {});
			try {
				const policy = examplePolicy(withKeys);
				policy.tasks.workers[0].credential = { mode: "none" };
				return await preflight({
					attempt: a,
					kind: loadKind("kinds/code-xs.toml"),
					globalInstructions: "AGENTS.md",
					overrides: {},
					policy,
					project: "mind6",
					spawner: plainSpawner,
					pi: FAKE_PI,
					workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
					readFact: facts,
				});
			} finally {
				a.lock.release();
			}
		};
		// Past the credential step, a no-secret worker without a pinned qualification meets the local check.
		expect(await run(true)).toMatchObject({ ok: false, check: "local-qualification" });
		expect(await run(false)).toMatchObject({
			ok: false,
			check: "credential",
			detail: expect.stringMatching(/^openai\/gpt-6\.1: /),
		});
	});
	it("records credential read failures", async () => {
		const a = createAttempt(tmpDir(), {});
		try {
			const policy = examplePolicy();
			const directory = tmpDir();
			for (const model of [...policy.tasks.workers, ...policy.tasks.reviewers])
				model.credential = { env: "ANTHROPIC_API_KEY", file: directory };
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: {},
				policy,
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			expect(r).toMatchObject({ ok: false, check: "credential", detail: expect.stringContaining(directory) });
			expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({ ok: false, check: "credential" });
		} finally {
			a.lock.release();
		}
	});
});

describe("both roles before claim", () => {
	const open: FakeOllama[] = [];
	afterEach(async () => {
		for (const s of open.splice(0)) await s.close();
	});
	async function attempt(o: { worker?: LocalFixture; reviewer?: LocalFixture }) {
		const a = createAttempt(tmpDir(), {});
		try {
			const policy = examplePolicy();
			if (o.worker) policy.tasks.workers = [o.worker.model];
			if (o.reviewer) policy.tasks.reviewers = [o.reviewer.model];
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/code-xs.toml"),
				globalInstructions: "AGENTS.md",
				overrides: o.worker ? { model: o.worker.model.id } : {},
				policy,
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			return { r, events: a.log.read().events };
		} finally {
			a.lock.release();
		}
	}
	const server = async () => {
		const s = await fakeOllama();
		open.push(s);
		return s;
	};

	it("checks a local worker before claim and records its snapshot", async () => {
		const s = await server();
		const worker = localFixture(s.url, { tools: ALL_TOOLS, thinking: ["off", "medium"] });
		const { r, events } = await attempt({ worker });
		expect(r.ok).toBe(true);
		const pre = events.find((e) => e.type === "preflight");
		expect(pre).toMatchObject({
			ok: true,
			local: {
				worker: { ok: true, snapshot: { model: "ollama/qwen3:8b", qualification: worker.ref } },
				reviewer: null,
			},
		});
		expect(s.requests).toHaveLength(3);
		const limits = (pre as { limits?: { limit: string; reason: string }[] }).limits;
		expect(limits?.find((l) => l.limit === "token ceiling")?.reason).toContain("the worker holds no model key");
	});

	it("refuses a local worker whose loaded context is smaller than declared, keeping the check in the event", async () => {
		const s = await server();
		s.ps.models[0].context_length = 16384;
		const worker = localFixture(s.url, { tools: ALL_TOOLS, thinking: ["off", "medium"] });
		const { r, events } = await attempt({ worker });
		expect(r).toMatchObject({ ok: false, check: "local-context" });
		expect(events.find((e) => e.type === "preflight")).toMatchObject({
			ok: false,
			check: "local-context",
			local: { worker: { ok: false, check: "local-context" }, reviewer: null },
		});
		expect(events.some((e) => e.type === "scope")).toBe(false);
	});

	it("refuses an off-only local reviewer, since review requests thinking high", async () => {
		const s = await server();
		const { r, events } = await attempt({ reviewer: localFixture(s.url, { tools: REVIEW_TOOLS }) });
		expect(r).toMatchObject({ ok: false, check: "local-capability" });
		expect(events.find((e) => e.type === "preflight")).toMatchObject({
			local: { worker: null, reviewer: { ok: false, check: "local-capability" } },
		});
	});

	it("refuses a local reviewer qualified without the review tools", async () => {
		const s = await server();
		const reviewer = localFixture(s.url, { thinking: ["high"] });
		expect((await attempt({ reviewer })).r).toMatchObject({ ok: false, check: "local-capability" });
	});

	it("admits a local reviewer qualified for high with the review tools", async () => {
		const s = await server();
		const reviewer = localFixture(s.url, { thinking: ["high"], tools: REVIEW_TOOLS });
		const { r, events } = await attempt({ reviewer });
		expect(r.ok).toBe(true);
		expect(events.find((e) => e.type === "preflight")).toMatchObject({
			local: { worker: null, reviewer: { ok: true } },
		});
	});

	it("records hosted roles as null local evidence", async () => {
		const { r, events } = await attempt({});
		expect(r.ok).toBe(true);
		expect(events.find((e) => e.type === "preflight")).toMatchObject({ local: { worker: null, reviewer: null } });
	});
});

describe("document kind roles before claim", () => {
	const open: FakeOllama[] = [];
	afterEach(async () => {
		for (const s of open.splice(0)) await s.close();
	});
	it("observes a local reviewer with no tools, which a change kind would refuse", async () => {
		const [ws, rs] = [await fakeOllama(), await fakeOllama("gemma3:12b")];
		open.push(ws, rs);
		// Neither server reports the tools capability: a tool-less session must not ask for it.
		for (const s of [ws, rs]) s.show.capabilities = ["completion", "thinking"];
		const worker = localFixture(ws.url, { tools: [] });
		const reviewer = localFixture(rs.url, {
			tools: [],
			thinking: ["high"],
			id: { provider: "gemma", model: "gemma3:12b", family: "google/gemma" },
		});
		const a = createAttempt(tmpDir(), {});
		try {
			const policy = examplePolicy();
			policy.tasks.documentKinds = ["curation-proposal"];
			policy.tasks.workers = [worker.model];
			policy.tasks.reviewers = [reviewer.model];
			const r = await preflight({
				attempt: a,
				kind: loadKind("kinds/curation-proposal.toml"),
				globalInstructions: null,
				overrides: {},
				policy,
				project: "mind6",
				spawner: plainSpawner,
				pi: FAKE_PI,
				workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				readFact: facts,
			});
			expect(r).toMatchObject({ ok: true, grant: { tools: [], reviewer: { id: "gemma/gemma3:12b" } } });
			expect(a.log.read().events.find((e) => e.type === "preflight")).toMatchObject({
				local: { worker: { ok: true }, reviewer: { ok: true } },
			});
		} finally {
			a.lock.release();
		}
	});
});

describe("explicit reviewer qualification at preflight", () => {
	it.each([false, true])(
		"preserves worker controls and qualifies included review only with proof valid=%s",
		async (valid) => {
			const attempt = createAttempt(tmpDir(), {});
			const fixture = routeFixture();
			const selection = fixture.publish();
			const policy = examplePolicy();
			policy.tasks.reviewRoutes = new Map([[selection.binding.name, selection.entry]]);
			policy.tasks.reviewDisclosure = new Map([[selection.binding.name, policy.tasks.projects]]);
			policy.tasks.workers[0].family = "worker-family";
			const kind = loadKind("kinds/code-xs.toml");
			const capture: VerifyDeps["capture"] = async (_exe, args, env) => {
				expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
				const out =
					args[0] === "--version"
						? fixture.recipe.version
						: JSON.stringify({
								...authStatus,
								accountId: valid ? authStatus.accountId : "fixture-wrong-account",
							});
				return { code: 0, out, rawOut: Buffer.from(out), err: "secret-diagnostic", timedOut: false };
			};
			const launchRoles: string[] = [];
			try {
				const result = await preflight({
					attempt,
					project: "mind6",
					kind,
					globalInstructions: "AGENTS.md",
					overrides: { reviewRoute: "included" },
					requestedReviewRoute: "included",
					policy,
					reviewVerification: { ...productionReviewVerification, now: () => reviewTime, capture },
					spawner: (spec) => {
						launchRoles.push(spec.unit);
						return plainSpawner(spec);
					},
					pi: FAKE_PI,
					workEnv: { PATH: process.env.PATH ?? "", HOME: tmpDir(), ANTHROPIC_API_KEY: "fake-inherited-key" },
					readFact: facts,
				});
				expect(result).toMatchObject(
					valid
						? { ok: true, verified: { observation: { overflow: "disabled" } } }
						: { ok: false, check: "included-funding-unverified" },
				);
				expect(launchRoles.length).toBe(valid ? 1 : 0);
				const log = attempt.log.read().events;
				expect(log.some((event) => event.type === "claiming")).toBe(false);
				expect(log.find((event) => event.type === "preflight")).toMatchObject({
					ok: valid,
					requestedReviewRoute: "included",
					reviewRoute: { harness: "claude-code" },
				});
				for (const privateValue of [
					authStatus.accountId,
					"fixture-wrong-account",
					"secret-diagnostic",
					fixture.entry.recipe_file,
				])
					expect(JSON.stringify(log)).not.toContain(privateValue);
			} finally {
				attempt.lock.release();
			}
		},
	);
});
