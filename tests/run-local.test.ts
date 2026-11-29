import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { plainSpawner } from "../src/scopes.ts";
import { type LocalAttempt, localAttempt } from "./helpers/local.ts";
import { events, clean, hello } from "./helpers/run.ts";
import { tmpDir } from "./helpers/tmp.ts";

const open: LocalAttempt[] = [];
afterEach(async () => {
	for (const g of open.splice(0)) await g.close();
});
async function local(o: Parameters<typeof localAttempt>[0] = {}) {
	const g = await localAttempt(o);
	open.push(g);
	return g;
}

/** Runs `before` as the worker's scope starts (after preflight, setup and baseline) and `after` once it exits. */
function aroundWorker(g: LocalAttempt, o: { before?: () => void; after?: () => void; exit?: object }) {
	g.deps.spawner = (spec) => {
		const worker = spec.unit.includes("-worker-");
		if (worker) o.before?.();
		const r = plainSpawner(spec);
		if (worker)
			r.done = r.done.then((exit) => {
				o.after?.();
				return { ...exit, ...o.exit };
			});
		return r;
	};
}

describe("changed qualification never reaches prompt", () => {
	const marker = (g: LocalAttempt) => join(g.dir, "prompted");
	const promptedWorker = (g: LocalAttempt) => {
		writeFileSync(
			JSON.parse(g.deps.env.FAKE_PI_SCRIPTS as string)[g.worker?.f.model.id as string],
			JSON.stringify({ ...hello, promptMarker: marker(g) }),
		);
	};
	it.each([
		[
			"a rewritten qualification",
			"local-qualification",
			(g: LocalAttempt) => writeFileSync(g.worker?.f.ref.file as string, "{}"),
		],
		[
			"a rewritten provider definition",
			"local-qualification",
			(g: LocalAttempt) => writeFileSync(g.worker?.f.provider.file as string, "{}"),
		],
		[
			"an unloaded model",
			"local-identity",
			(g: LocalAttempt) => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.ps.models = [];
			},
		],
		[
			"a shrunken loaded context",
			"local-context",
			(g: LocalAttempt) => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.ps.models[0].context_length = 16384;
			},
		],
	])("stops the owned pi unprompted after admission on %s", async (_n, check, mutate) => {
		const g = await local();
		promptedWorker(g);
		aroundWorker(g, { before: () => mutate(g) });
		const r = await g.attempt();
		expect(existsSync(marker(g))).toBe(false);
		expect(r.verdict?.outcome).toBe("incomplete");
		const ev = events(g.deps, r.attemptId);
		const ended = ev.find((e) => e.type === "runtime-ended");
		expect(ended).toMatchObject({
			stop: "errored",
			detail: expect.stringContaining(check),
			usageComplete: null,
			assistantUpdates: null,
			local: { before: { ok: false, check }, after: null },
		});
		expect(ev.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
		const source = await g.p.tasks.showNoFetch(g.id);
		expect(source.claim).toBeNull();
		expect(source.park).not.toBeNull();
	});

	it("refuses a pi that selected limits other than the qualified ones", async () => {
		const g = await local();
		const scripts = JSON.parse(g.deps.env.FAKE_PI_SCRIPTS as string);
		writeFileSync(
			scripts[g.worker?.f.model.id as string],
			JSON.stringify({ ...hello, promptMarker: marker(g), modelOverride: { contextWindow: 8192 } }),
		);
		const r = await g.attempt();
		expect(existsSync(marker(g))).toBe(false);
		expect(events(g.deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			local: { before: { ok: false, check: "local-qualification", detail: expect.stringContaining("contextWindow") } },
		});
		expect(r.verdict?.outcome).toBe("incomplete");
	});

	it("keeps both the local diagnostic and the worker's failed scope cleanup", async () => {
		const g = await local();
		promptedWorker(g);
		aroundWorker(g, {
			before: () => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.ps.models = [];
			},
			exit: { stopError: "manager stop failed" },
		});
		const r = await g.attempt();
		expect(existsSync(marker(g))).toBe(false);
		expect(r.verdict?.outcome).not.toBe("passed");
		expect(events(g.deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			detail: expect.stringContaining("local-identity"),
			exit: { stopError: "manager stop failed" },
		});
	});
});

describe("drift after session cannot pass", () => {
	it.each([
		[
			"an unloaded model, with a new artifact",
			hello,
			(g: LocalAttempt) => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.ps.models = [];
			},
		],
		[
			"modified parameters, with no artifact",
			{ turns: [{ tokens: 10, cost: 0 }], finalText: "nothing to do" },
			(g: LocalAttempt) => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.show.parameters = "temperature 1";
			},
		],
		[
			"missing metadata, with a new artifact",
			hello,
			(g: LocalAttempt) => {
				(g.worker as NonNullable<LocalAttempt["worker"]>).server.routes["POST /api/show"] = (_q, res) => {
					res.writeHead(500);
					res.end();
				};
			},
		],
	])("invalidates the verdict on %s", async (_n, worker, drift) => {
		const g = await local({ worker });
		aroundWorker(g, { after: () => drift(g) });
		const r = await g.attempt();
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons.join("; ")).toMatch(/local model observation after the session: worker local-/);
		expect(events(g.deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			local: { before: { ok: true }, after: { ok: false } },
		});
	});
});

describe("cancelling a local session", () => {
	it("observes the model again after a cancel instead of recording the cancel as drift", async () => {
		const g = await local();
		const hung = join(g.dir, "hung");
		writeFileSync(
			JSON.parse(g.deps.env.FAKE_PI_SCRIPTS as string)[g.worker?.f.model.id as string],
			JSON.stringify({
				turns: [
					{ tokens: 1, cost: 0 },
					{ tokens: 1, cost: 0 },
				],
				hangAfterTurns: 1,
				hangMarker: hung,
			}),
		);
		const ac = new AbortController();
		const watch = setInterval(() => existsSync(hung) && ac.abort(), 50);
		const r = await g.attempt({}, ac.signal).finally(() => clearInterval(watch));
		expect(r.ended).toBe("cancelled");
		// A cancel also interrupts change capture, which band already reports; the local check must not add drift.
		expect(r.verdict?.outcome).not.toBe("passed");
		expect(r.verdict?.reasons.join("; ")).not.toMatch(/local model observation/);
		expect(events(g.deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			stop: "cancelled",
			usageComplete: false,
			assistantUpdates: {
				promptedAt: expect.any(String),
				haltedAt: expect.any(String),
				observationEndedAt: expect.any(String),
			},
			local: { before: { ok: true }, after: { ok: true } },
		});
	});
});

describe("local roles at runtime", () => {
	it("checks a local worker and a local reviewer before and after each session and passes", async () => {
		const g = await local({ localReviewer: true });
		const r = await g.attempt();
		expect(r.verdict?.outcome, JSON.stringify(r.verdict)).toBe("passed");
		const ev = events(g.deps, r.attemptId);
		expect(ev.filter((e) => e.type === "runtime-text-delta")).toEqual([
			{ type: "runtime-text-delta", at: expect.any(String) },
		]);
		expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({
			usageComplete: true,
			assistantStopReason: "stop",
			assistantUpdates: { active: { nonemptyText: { count: 1 } }, haltedAt: null },
			local: { before: { ok: true }, after: { ok: true } },
		});
		expect(ev.find((e) => e.type === "review")).toMatchObject({
			local: { before: { ok: true }, after: { ok: true } },
			usageComplete: true,
		});
		// Preflight, before and after: three observations of each endpoint, each three queries.
		expect(g.worker?.server.requests).toHaveLength(9);
		expect(g.reviewer?.server.requests).toHaveLength(9);
	});

	it("fails review when the local reviewer drifts after its session", async () => {
		const g = await local({ localReviewer: true });
		g.deps.spawner = (spec) => {
			const r = plainSpawner(spec);
			if (spec.unit.includes("-review-"))
				r.done = r.done.then((exit) => {
					(g.reviewer as NonNullable<LocalAttempt["reviewer"]>).server.ps.models = [];
					return exit;
				});
			return r;
		};
		const r = await g.attempt();
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons.join("; ")).toMatch(/reviewer local-identity/);
	});

	it("runs a zero-price local worker offline with no credential and no dollar stop", async () => {
		const g = await local();
		const r = await g.attempt();
		expect(r.verdict?.outcome).toBe("passed");
		const env = g.recorded("worker").env;
		expect(env.PI_OFFLINE).toBe("1");
		expect(env.FAKE_KEY).toBeUndefined();
		expect(g.recorded("reviewer").env.PI_OFFLINE).toBeUndefined();
		expect(events(g.deps, r.attemptId).find((e) => e.type === "runtime-started")).toMatchObject({
			usdEnforced: false,
		});
	});
});

it.each([
	{ supported: ["high"], expected: "high", reported: "high", lookup: "local-high-only", ok: true },
	{ supported: ["medium", "high"], expected: "medium", reported: "medium", lookup: "assigned", ok: true },
	{ supported: ["medium", "high"], expected: "medium", reported: "high", lookup: "assigned", ok: false },
	{ supported: ["medium", "high"], expected: "medium", reported: null, lookup: "assigned", ok: false },
])(
	"enforces local reviewer effort $lookup / reported $reported",
	async ({ supported, expected, reported, lookup, ok }) => {
		const marker = join(tmpDir(), "prompted");
		const g = await local({
			localReviewer: true,
			reviewerThinking: supported,
			reviewer: { turns: [{ tokens: 5, cost: 0 }], finalText: clean, promptMarker: marker, reportThinking: reported },
		});
		const helper = join(g.dir, "effort");
		const seen = join(g.dir, "consulted");
		Object.assign(g.deps, { reviewEffort: helper });
		writeFileSync(
			helper,
			`#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(seen)}, "ran");
console.log(JSON.stringify({status:"assigned", assigned:"medium", policy:"trial-1", unit:process.argv[2], recorded:true,reason:null}));
`,
			{ mode: 0o700 },
		);
		const result = await g.attempt();
		const argv = g.recorded("reviewer").argv;
		expect(argv[argv.indexOf("--thinking") + 1]).toBe(expected);
		expect(existsSync(seen)).toBe(lookup === "assigned");
		expect(existsSync(marker)).toBe(ok);
		const review = events(g.deps, result.attemptId).find((e) => e.type === "review");
		expect(review).toMatchObject({
			ok,
			effortLookup: lookup === "assigned" ? { status: lookup, arm: "medium" } : { status: lookup },
			local: ok ? { before: { ok: true }, after: { ok: true } } : { before: { ok: false }, after: null },
		});
	},
);

it("refuses a newly broken reviewer pin before consultation or launch", async () => {
	const g = await local({ localReviewer: true, reviewerThinking: ["medium", "high"] });
	const helper = join(g.dir, "effort");
	const seen = join(g.dir, "consulted");
	Object.assign(g.deps, { reviewEffort: helper });
	writeFileSync(helper, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, "ran");\n`, {
		mode: 0o700,
	});
	aroundWorker(g, { after: () => writeFileSync(g.reviewer?.f.ref.file as string, "{}") });
	const result = await g.attempt();
	const log = events(g.deps, result.attemptId);
	expect(log.find((e) => e.type === "review")).toMatchObject({
		ok: false,
		effortLookup: { status: "not-attempted" },
		reason: expect.stringMatching(/sha256|digest/),
	});
	expect(existsSync(seen)).toBe(false);
	expect(log.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
	expect((await g.p.tasks.showNoFetch(g.id)).task.notes.some((n) => n.text.startsWith("effort:"))).toBe(false);
});
