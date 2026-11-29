import { describe, expect, it } from "vitest";
import { type Kind, type ModelPolicy, type SourcePolicy, isRevisionKind, loadKind } from "../src/config.ts";
import { computeGrant, computeRetryGrant, kindDigest } from "../src/grant.ts";

const kind: Kind = {
	name: "code-xs",
	source: "tasks",
	deliverable: "change",
	process: "direct",
	size: "xs",
	flow: { procedure: "single-pass/1", producer: "worker" },
	team: {
		worker: {
			model: { provider: "anthropic", model: "claude-sonnet-5-5", thinking: "medium" },
			budget: { usd: 2, tokens: 2_000_000, wallSeconds: 1800 },
		},
	},
	context: ["global", "project", "profile"],
	tools: ["read", "bash", "edit"],
	consult: "never",
	review: { models: [], budget: { usd: 2, tokens: 1_000_000, wallSeconds: 900 }, rubric: "rubrics/code-review.md" },
	checks: { wallSeconds: 1800 },
	required: ["model", "tools", "budget.usd", "budget.tokens", "budget.wallSeconds"],
};
const cred = { env: "K", file: "/k" };
const policy: SourcePolicy = {
	projects: ["tst"],
	documentKinds: [],
	tools: ["read", "bash", "edit", "write"],
	unattended: false,
	ceilings: { usd: 1, tokens: 4_000_000, wallSeconds: 3600 },
	reviewCeilings: { usd: 5, tokens: 500_000, wallSeconds: 1800 },
	checksWallSeconds: 1200,
	workers: [
		{
			id: "anthropic/claude-sonnet-5-5",
			family: "anthropic/claude",
			credential: cred,
			subscription: false,
			provider: null,
			local: null,
		},
		{ id: "zai/glm-x", family: "zai/glm", credential: cred, subscription: true, provider: null, local: null },
	],
	reviewers: [
		{
			id: "anthropic/claude-opus-5-5",
			family: "anthropic/claude",
			credential: cred,
			subscription: false,
			provider: null,
			local: null,
		},
		{ id: "openai/gpt-6.1", family: "openai/gpt", credential: cred, subscription: false, provider: null, local: null },
	],
	reviewRoutes: new Map(),
	projectEnv: {},
	providers: new Map(),
	admission: null,
	reviewCap: null,
};

describe("computeGrant", () => {
	it("intersects request and policy and records each narrowing", () => {
		const r = computeGrant(kind, {}, policy, "tst");
		if (!r.ok) throw new Error(r.detail);
		expect(r.grant.budget).toEqual({ usd: 1, tokens: 2_000_000, wallSeconds: 1800 });
		expect(r.grant.reviewBudget).toEqual({ usd: 2, tokens: 500_000, wallSeconds: 900 });
		expect(r.grant.checksWallSeconds).toBe(1200);
		expect(r.grant.narrowings).toEqual([
			"budget.usd: requested 2, granted 1",
			"review.tokens: requested 1000000, granted 500000",
			"checks.wallSeconds: requested 1800, granted 1200",
		]);
	});
	it("picks the first policy reviewer of another family", () => {
		const r = computeGrant(kind, {}, policy, "tst");
		expect(r.ok && r.grant.reviewer.id).toBe("openai/gpt-6.1");
	});
	it("refuses a project the policy does not list", () => {
		expect(computeGrant(kind, {}, policy, "other")).toMatchObject({ ok: false, check: "project-not-eligible" });
	});
	it("refuses a model override the policy does not grant, and accepts one it does", () => {
		expect(computeGrant(kind, { model: "x/y" }, policy, "tst")).toMatchObject({
			ok: false,
			check: "model-not-granted",
		});
		const r = computeGrant(kind, { model: "zai/glm-x" }, policy, "tst");
		expect(r.ok && r.grant.worker.id).toBe("zai/glm-x");
	});
	it("refuses a required tool the policy withholds", () => {
		const r = computeGrant({ ...kind, tools: ["read", "browser"] }, {}, policy, "tst");
		expect(r).toMatchObject({ ok: false, check: "tools-not-granted", detail: "browser" });
	});
	it("lets an override narrow a budget but never widen it", () => {
		const r = computeGrant(kind, { budget: { tokens: 10, usd: 100 } }, policy, "tst");
		if (!r.ok) throw new Error(r.detail);
		expect(r.grant.budget.tokens).toBe(10);
		expect(r.grant.budget.usd).toBe(1);
	});
	it("refuses when no reviewer of another family exists", () => {
		const only = { ...policy, reviewers: [policy.reviewers[0]] };
		expect(computeGrant(kind, {}, only, "tst")).toMatchObject({ ok: false, check: "no-reviewer-of-another-family" });
	});
	it("refuses a required budget dimension the policy does not cap", () => {
		const r = computeGrant(kind, {}, { ...policy, ceilings: { tokens: 1, wallSeconds: 1 } }, "tst");
		expect(r).toMatchObject({ ok: false, check: "budget-not-granted", detail: "budget.usd" });
	});
});

describe("grant budget boundaries", () => {
	it.each([
		[2, 1, undefined, 1],
		[undefined, 1, undefined, 1],
		[2, undefined, undefined, undefined],
		[undefined, undefined, undefined, undefined],
		[undefined, 1, 0.5, 0.5],
		[undefined, 1, 100, 1],
	])("caps optional USD request %s policy %s override %s at %s", (request, ceiling, override, want) => {
		const optional = {
			...kind,
			required: kind.required.filter((r) => r !== "budget.usd"),
			team: {
				worker: {
					...kind.team.worker,
					budget: { ...kind.team.worker.budget, usd: request },
				},
			},
		};
		const r = computeGrant(
			optional,
			{ budget: { usd: override } },
			{ ...policy, ceilings: { ...policy.ceilings, usd: ceiling } },
			"tst",
		);
		if (!r.ok) throw new Error(r.detail);
		expect(r.grant.budget).toEqual({
			...(want === undefined ? {} : { usd: want }),
			tokens: 2_000_000,
			wallSeconds: 1800,
		});
	});
	it.each([2, undefined])("refuses an explicit optional USD override without a policy cap, request %s", (request) => {
		const optional = {
			...kind,
			required: kind.required.filter((r) => r !== "budget.usd"),
			team: {
				worker: {
					...kind.team.worker,
					budget: { ...kind.team.worker.budget, usd: request },
				},
			},
		};
		expect(
			computeGrant(optional, { budget: { usd: 0.5 } }, { ...policy, ceilings: { tokens: 10, wallSeconds: 10 } }, "tst"),
		).toMatchObject({ ok: false, check: "budget-not-granted", detail: "budget.usd" });
	});
	it.each(["usd", "tokens", "wallSeconds"] as const)("refuses invalid %s overrides", (dim) => {
		for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(computeGrant(kind, { budget: { [dim]: value } }, policy, "tst")).toMatchObject({
				ok: false,
				check: "budget-not-granted",
				detail: `budget.${dim}`,
			});
		}
	});
});

describe("computeRetryGrant", () => {
	const constraints = () => ({
		kind: kind.name,
		kindDigest: kindDigest(kind),
		workerModel: "zai/glm-x",
		reviewerModel: "openai/gpt-6.1",
		tools: kind.tools,
		budget: kind.team.worker.budget,
		reviewBudget: kind.review.budget,
		checksWallSeconds: kind.checks.wallSeconds,
		reviewMode: "passing" as const,
	});
	it("inherits a non-default allowed worker and exact reviewer, narrowing current ceilings", () => {
		const result = computeRetryGrant(kind, constraints(), policy, "tst");
		expect(result).toMatchObject({
			ok: true,
			grant: {
				worker: { id: "zai/glm-x" },
				reviewer: { id: "openai/gpt-6.1" },
				budget: { usd: 1, tokens: 2000000, wallSeconds: 1800 },
				reviewBudget: { usd: 2, tokens: 500000, wallSeconds: 900 },
				checksWallSeconds: 1200,
			},
		});
	});
	it("carries the provider ref through a retry grant", () => {
		const ref = { id: "hyper", file: "/p/hyper.json", sha256: "a".repeat(64) };
		const hyper = {
			id: "hyper/m1",
			family: "hyper/x",
			credential: cred,
			subscription: false,
			provider: ref,
			local: null,
		};
		const withHyper = { ...policy, workers: [...policy.workers, hyper], providers: new Map([["hyper", ref]]) };
		const result = computeRetryGrant(kind, { ...constraints(), workerModel: "hyper/m1" }, withHyper, "tst");
		expect(result).toMatchObject({ ok: true, grant: { worker: { provider: ref } } });
	});
	it("refuses kind drift, absent kind, disallowed workers/tools and exact reviewer loss", () => {
		expect(computeRetryGrant({ ...kind, tools: ["read"] }, constraints(), policy, "tst").ok).toBe(false);
		expect(computeRetryGrant(null, constraints(), policy, "tst").ok).toBe(false);
		expect(computeRetryGrant(kind, { ...constraints(), workerModel: "missing/model" }, policy, "tst").ok).toBe(false);
		expect(computeRetryGrant(kind, constraints(), { ...policy, tools: [] }, "tst").ok).toBe(false);
		expect(computeRetryGrant(kind, { ...constraints(), reviewerModel: "missing/model" }, policy, "tst").ok).toBe(false);
	});
	it("cannot widen the loaded kind tool request merely because policy allows it", () => {
		expect(computeRetryGrant(kind, { ...constraints(), tools: [...kind.tools, "write"] }, policy, "tst").ok).toBe(
			false,
		);
	});
	it("never invents an absent optional budget dimension from current policy", () => {
		const optional = {
			...kind,
			team: {
				worker: {
					...kind.team.worker,
					budget: { tokens: 10, wallSeconds: 30 },
				},
			},
			required: ["budget.tokens", "budget.wallSeconds"],
		};
		const result = computeRetryGrant(
			optional,
			{ ...constraints(), kindDigest: kindDigest(optional), budget: optional.team.worker.budget },
			policy,
			"tst",
		);
		expect(result).toMatchObject({ ok: true });
		if (result.ok) expect(result.grant.budget).toEqual({ tokens: 10, wallSeconds: 30 });
	});
});

describe("explicit review grants", () => {
	const pins = {
		recipe_file: "/operator/recipe.json",
		recipe_sha256: "a".repeat(64),
		qualification_file: "/operator/proof.json",
		qualification_sha256: "b".repeat(64),
	};
	const native = {
		...pins,
		harness: "claude-code",
		funding: "included-only",
		model: "sonnet",
		family: "anthropic/claude",
	} as const;
	const pi = { ...pins, harness: "pi", funding: "metered", model: "hyper/reviewer", family: "hyper/reviewer" } as const;
	const routed: SourcePolicy = {
		...policy,
		reviewDisclosure: new Map([
			["native", ["tst"]],
			["hyper", ["tst"]],
		]),
		reviewRoutes: new Map<string, import("../src/config.ts").RouteEntry>([
			["native", native],
			["hyper", pi],
		]),
		reviewers: [
			...policy.reviewers,
			{
				...policy.reviewers[1],
				id: pi.model,
				family: pi.family,
				provider: { id: "hyper", file: "/operator/hyper.json", sha256: "c".repeat(64) },
			},
		],
	};
	it.each([undefined, 2])("grants one native session with zero additional cash for requested USD %s", (usd) => {
		const selected = { ...kind, review: { ...kind.review, budget: { usd, tokens: 10, wallSeconds: 60 } } };
		const result = computeGrant(selected, { model: "zai/glm-x", reviewRoute: "native" }, routed, "tst");
		expect(result).toMatchObject({
			ok: true,
			grant: {
				reviewer: { id: "sonnet", family: "anthropic/claude" },
				reviewRoute: { entry: native, binding: { name: "native", digest: expect.stringMatching(/^[a-f0-9]{64}$/) } },
				funding: { sessions: 1, maxAdditionalUsd: 0 },
				reviewBudget: { tokens: 10, wallSeconds: 60 },
			},
		});
		if (!result.ok) throw new Error(result.detail);
		expect(result.grant.reviewer).not.toHaveProperty("credential");
		expect(result.grant.reviewBudget).not.toHaveProperty("usd");
		expect(result.grant.narrowings.join(" ")).toMatch(/review\.usd.*0/);
	});
	it("admits included review without either USD dimension", () => {
		const selected = { ...kind, review: { ...kind.review, budget: { tokens: 10, wallSeconds: 60 } } };
		const noUsd = { ...routed, reviewCeilings: { tokens: 15, wallSeconds: 90 } };
		expect(computeGrant(selected, { model: "zai/glm-x", reviewRoute: "native" }, noUsd, "tst").ok).toBe(true);
	});
	it("selects the exact Pi provider/model and keeps the three metered dimensions", () => {
		const result = computeGrant(kind, { reviewRoute: "hyper" }, routed, "tst");
		expect(result).toMatchObject({
			ok: true,
			grant: {
				reviewer: { id: "hyper/reviewer", family: "hyper/reviewer", credential: cred },
				reviewBudget: { usd: 2, tokens: 500_000, wallSeconds: 900 },
			},
		});
	});
	it.each([
		["absent alias", { reviewRoute: "absent" }, kind, routed, "review-route-not-granted"],
		["wrong family", { reviewRoute: "native" }, kind, routed, "no-reviewer-of-another-family"],
		[
			"literal kind mismatch",
			{ model: "zai/glm-x", reviewRoute: "native" },
			{ ...kind, review: { ...kind.review, models: ["anthropic/sonnet"] as string[] } },
			routed,
			"review-route-not-granted",
		],
		[
			"metered model mismatch",
			{ reviewRoute: "hyper" },
			kind,
			{ ...routed, reviewers: policy.reviewers },
			"review-route-not-granted",
		],
		[
			"missing native token request",
			{ model: "zai/glm-x", reviewRoute: "native" },
			{ ...kind, review: { ...kind.review, budget: { wallSeconds: 60 } } },
			routed,
			"budget-not-granted",
		],
		[
			"missing native wall ceiling",
			{ model: "zai/glm-x", reviewRoute: "native" },
			kind,
			{ ...routed, reviewCeilings: { tokens: 10 } },
			"budget-not-granted",
		],
		[
			"missing metered USD ceiling",
			{ reviewRoute: "hyper" },
			kind,
			{ ...routed, reviewCeilings: { tokens: 10, wallSeconds: 30 } },
			"budget-not-granted",
		],
	] as const)("refuses %s without picking another route", (_case, overrides, selected, current, check) => {
		expect(computeGrant(selected, overrides, current, "tst")).toMatchObject({ ok: false, check });
	});
	it("replays the exact pinned route and refuses retargeted pins or a wider included budget", () => {
		const selection = computeGrant(kind, { model: "zai/glm-x", reviewRoute: "native" }, routed, "tst");
		if (!selection.ok || !selection.grant.reviewRoute) throw new Error("expected bound native grant");
		const constraints = {
			kind: kind.name,
			kindDigest: kindDigest(kind),
			workerModel: "zai/glm-x",
			reviewerModel: "sonnet",
			tools: kind.tools,
			budget: { usd: 1, tokens: 10, wallSeconds: 60 },
			reviewBudget: { tokens: 10, wallSeconds: 60 },
			checksWallSeconds: 60,
			reviewMode: "passing" as const,
			reviewRoute: selection.grant.reviewRoute.binding,
		};
		expect(computeRetryGrant(kind, constraints, routed, "tst")).toMatchObject({
			ok: true,
			grant: { reviewer: { id: "sonnet" }, reviewBudget: { tokens: 10, wallSeconds: 60 } },
		});
		const changed = { ...routed, reviewRoutes: new Map([["native", { ...native, recipe_sha256: "f".repeat(64) }]]) };
		expect(computeRetryGrant(kind, constraints, changed, "tst")).toMatchObject({
			ok: false,
			check: "review-route-pin-changed",
		});
		expect(computeRetryGrant(kind, { ...constraints, reviewerModel: "other" }, routed, "tst")).toMatchObject({
			ok: false,
		});
		expect(
			computeRetryGrant(kind, { ...constraints, reviewBudget: { ...constraints.reviewBudget, usd: 1 } }, routed, "tst"),
		).toMatchObject({ ok: false });
	});
});

describe("document kinds", () => {
	const doc = loadKind("kinds/curation-proposal.toml");
	const local = (id: string, family: string): ModelPolicy => ({
		id,
		family,
		credential: { mode: "none" },
		subscription: false,
		provider: { id: id.slice(0, id.indexOf("/")), file: "/p.json", sha256: "0".repeat(64) },
		local: { file: "/q.json", sha256: "1".repeat(64) },
	});
	const keyed = (id: string, family: string): ModelPolicy => ({
		id,
		family,
		credential: cred,
		subscription: false,
		provider: null,
		local: null,
	});
	const localA = local("ollama/qwen3:8b", "qwen/qwen3");
	const localB = local("gemma/gemma3:12b", "google/gemma");
	const localSameFamily = local("ollama2/qwen3:4b", "qwen/qwen3");
	// A keyed model under the kind's own id: found as the worker, refused as not local.
	const hosted = keyed("ollama/qwen3:8b", "qwen/qwen3");
	const hostedReviewer = keyed("openai/gpt-6.1", "openai/gpt");
	const hostedOther = keyed("anthropic/claude-opus-5-5", "anthropic/claude");
	const listed = (o: Partial<SourcePolicy> = {}): SourcePolicy => ({
		...policy,
		documentKinds: ["curation-proposal"],
		workers: [localA],
		reviewers: [localB],
		...o,
	});

	it("refuses a document kind the policy does not list", () => {
		expect(computeGrant(doc, {}, listed({ documentKinds: [] }), "tst")).toMatchObject({
			ok: false,
			check: "kind-not-granted",
		});
	});
	it("checks the project before the kind", () => {
		expect(computeGrant(doc, {}, listed({ documentKinds: [] }), "other")).toMatchObject({
			check: "project-not-eligible",
		});
	});
	it("refuses a hosted worker", () => {
		expect(computeGrant(doc, {}, listed({ workers: [hosted], reviewers: [localB] }), "tst")).toMatchObject({
			ok: false,
			check: "document-route-not-local",
		});
	});
	it("refuses a no-secret worker without a granted provider", () => {
		const bare = { ...localA, provider: null };
		expect(computeGrant(doc, {}, listed({ workers: [bare] }), "tst")).toMatchObject({
			check: "document-route-not-local",
		});
	});
	it("refuses when every reviewer is hosted", () => {
		expect(computeGrant(doc, {}, listed({ workers: [localA], reviewers: [hostedReviewer] }), "tst")).toMatchObject({
			ok: false,
			check: "document-route-not-local",
		});
	});
	it("picks the first local reviewer of another family, with no tools and no checks time", () => {
		const r = computeGrant(doc, {}, listed({ workers: [localA], reviewers: [hostedOther, localB] }), "tst");
		expect(r).toMatchObject({ ok: true, grant: { reviewer: { id: localB.id }, tools: [], checksWallSeconds: 0 } });
		expect(r.ok && r.grant.narrowings.some((n) => n.startsWith("checks"))).toBe(false);
	});
	it("keeps the family rule among local reviewers", () => {
		expect(computeGrant(doc, {}, listed({ workers: [localA], reviewers: [localSameFamily] }), "tst")).toMatchObject({
			check: "no-reviewer-of-another-family",
		});
	});
	it("refuses a hosted worker named by override", () => {
		const other = keyed("openai/gpt-6.1", "openai/gpt");
		expect(computeGrant(doc, { model: other.id }, listed({ workers: [localA, other] }), "tst")).toMatchObject({
			check: "document-route-not-local",
		});
	});
	it("refuses a named review route, which is never a local model", () => {
		expect(computeGrant(doc, { reviewRoute: "x" }, listed(), "tst")).toMatchObject({
			check: "document-route-not-local",
		});
	});
	it("never retries a document kind", () => {
		if (isRevisionKind(doc) || doc.deliverable !== "document") throw new Error("expected single-pass document kind");
		const constraints = {
			kind: doc.name,
			kindDigest: kindDigest(doc),
			workerModel: localA.id,
			reviewerModel: localB.id,
			tools: [],
			budget: doc.team.worker.budget,
			reviewBudget: doc.review.budget,
			checksWallSeconds: 0,
			reviewMode: "passing" as const,
		};
		expect(computeRetryGrant(doc, constraints, listed(), "tst")).toMatchObject({
			ok: false,
			check: "retry-unsupported",
		});
	});
	it("leaves change kinds unaffected by document_kinds", () => {
		expect(computeGrant(kind, {}, { ...policy, documentKinds: [] }, "tst").ok).toBe(true);
	});
});

describe("document-revision/1 grants", () => {
	const local = (id: string, family: string): ModelPolicy => ({
		id,
		family,
		credential: { mode: "none" },
		subscription: false,
		provider: { id: id.slice(0, id.indexOf("/")), file: "/p.json", sha256: "0".repeat(64) },
		local: { file: "/q.json", sha256: "1".repeat(64) },
	});
	const localA = local("ollama/qwen3:8b", "qwen/qwen3");
	const localB = local("gemma/gemma3:12b", "google/gemma");
	const revKind = (
		o: {
			consult?: "never" | "review-clarification";
			producerBudget?: { usd?: number; tokens?: number; wallSeconds?: number };
			criticBudget?: { usd?: number; tokens?: number; wallSeconds?: number };
			criticModels?: string[];
		} = {},
	): Kind => ({
		name: "curation-revision",
		source: "tasks",
		deliverable: "document",
		format: "curation-proposal/1",
		process: "direct",
		size: "xs",
		consult: o.consult ?? "review-clarification",
		flow: { procedure: "document-revision/1", producer: "curator", reviewer: "critic", maxRounds: 2 },
		team: {
			curator: {
				role: { instructions: "Propose the smallest supported change for each target." },
				model: { provider: "ollama", model: "qwen3:8b", thinking: "off" },
				budget: o.producerBudget ?? { usd: 1, tokens: 10, wallSeconds: 5 },
			},
			critic: {
				role: { instructions: "Check each proposed operation against the frozen evidence." },
				model: { models: o.criticModels ?? [] },
				budget: o.criticBudget ?? { usd: 1, tokens: 15, wallSeconds: 7 },
			},
		},
		context: [],
		tools: [],
		review: { rubric: "rubrics/curation-review.md" },
		input: { maxTargets: 4, maxRecords: 8, maxBytes: 48_000 },
		required: ["model", "tools", "budget.usd", "budget.tokens", "budget.wallSeconds"],
	});
	const revPolicy = (
		rev: { maxLaunches: number; tokens: number; wallSeconds: number; questionRoute: string | null } | null = {
			maxLaunches: 4,
			tokens: 50,
			wallSeconds: 24,
			questionRoute: "operator",
		},
		over: Partial<SourcePolicy> = {},
	): SourcePolicy => ({
		...policy,
		documentKinds: ["curation-revision"],
		workers: [localA],
		reviewers: [localB],
		revision: rev ? new Map([["curation-revision", rev]]) : new Map(),
		...over,
	});

	it("grants exact 4-launch arithmetic (10/5s producer + 15/7s critic = 50 tokens / 24s) and binds roles and question route", () => {
		const r = computeGrant(revKind(), {}, revPolicy(), "tst");
		if (!r.ok) throw new Error(`${r.check}: ${r.detail}`);
		expect(r.grant.procedure).toBe("document-revision/1");
		expect(r.grant.worker.id).toBe(localA.id);
		expect(r.grant.reviewer.id).toBe(localB.id);
		expect(r.grant.budget).toEqual({ usd: 1, tokens: 10, wallSeconds: 5 });
		expect(r.grant.reviewBudget).toEqual({ usd: 1, tokens: 15, wallSeconds: 7 });
		if (r.grant.procedure !== "document-revision/1") throw new Error("expected revision grant");
		expect(r.grant.revision).toMatchObject({
			maxRounds: 2,
			consult: "review-clarification",
			questionRoute: "operator",
			producer: {
				name: "curator",
				role: "Propose the smallest supported change for each target.",
				model: { id: localA.id, thinking: "off" },
				budget: { usd: 1, tokens: 10, wallSeconds: 5 },
			},
			reviewer: {
				name: "critic",
				role: "Check each proposed operation against the frozen evidence.",
				model: { id: localB.id },
				budget: { usd: 1, tokens: 15, wallSeconds: 7 },
			},
			totals: {
				launches: 4,
				maxLaunches: 4,
				tokens: 50,
				tokenCeiling: 50,
				minWallSeconds: 24,
				wallSeconds: 24,
			},
		});
	});

	it("refuses any existing policy without a revision entry, missing document_kinds, or missing question_route", () => {
		expect(computeGrant(revKind(), {}, revPolicy(null), "tst")).toMatchObject({
			ok: false,
			check: "revision-not-granted",
		});
		expect(computeGrant(revKind(), {}, revPolicy(undefined, { documentKinds: [] }), "tst")).toMatchObject({
			ok: false,
			check: "kind-not-granted",
		});
		expect(
			computeGrant(
				revKind({ consult: "review-clarification" }),
				{},
				revPolicy({ maxLaunches: 4, tokens: 50, wallSeconds: 24, questionRoute: null }),
				"tst",
			),
		).toMatchObject({ ok: false, check: "question-route-not-granted" });
		expect(
			computeGrant(
				revKind({ consult: "never" }),
				{},
				revPolicy({ maxLaunches: 4, tokens: 50, wallSeconds: 24, questionRoute: null }),
				"tst",
			).ok,
		).toBe(true);
	});

	it("refuses when launches, tokens or wall_seconds is one unit short or overflows safe integer arithmetic", () => {
		expect(
			computeGrant(
				revKind(),
				{},
				revPolicy({ maxLaunches: 3, tokens: 50, wallSeconds: 24, questionRoute: "operator" }),
				"tst",
			),
		).toMatchObject({ ok: false, check: "revision-allowance-insufficient" });
		expect(
			computeGrant(
				revKind(),
				{},
				revPolicy({ maxLaunches: 4, tokens: 49, wallSeconds: 24, questionRoute: "operator" }),
				"tst",
			),
		).toMatchObject({ ok: false, check: "revision-allowance-insufficient" });
		expect(
			computeGrant(
				revKind(),
				{},
				revPolicy({ maxLaunches: 4, tokens: 50, wallSeconds: 23, questionRoute: "operator" }),
				"tst",
			),
		).toMatchObject({ ok: false, check: "revision-allowance-insufficient" });
		const big = Math.floor(Number.MAX_SAFE_INTEGER / 2);
		expect(
			computeGrant(
				revKind({
					producerBudget: { usd: 1, tokens: big, wallSeconds: 5 },
					criticBudget: { usd: 1, tokens: big, wallSeconds: 7 },
				}),
				{},
				revPolicy(
					{ maxLaunches: 4, tokens: Number.MAX_SAFE_INTEGER, wallSeconds: 24, questionRoute: "operator" },
					{
						ceilings: { usd: 5, tokens: Number.MAX_SAFE_INTEGER, wallSeconds: 3600 },
						reviewCeilings: { usd: 5, tokens: Number.MAX_SAFE_INTEGER, wallSeconds: 1800 },
					},
				),
				"tst",
			),
		).toMatchObject({ ok: false, check: "revision-budget-overflow" });
	});
});
