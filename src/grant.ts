import { createHash } from "node:crypto";
import {
	BUDGET_DIMS,
	type Budget,
	type ClaudeEntry,
	type Kind,
	type ModelPolicy,
	type PiEntry,
	type RouteEntry,
	type Selection,
	type SourcePolicy,
	criticOf,
	isRevisionKind,
	producerOf,
} from "./config.ts";
import { isLocal } from "./local.ts";
import { canonicalJson } from "./request.ts";
import type { RetryConstraints } from "./resolution.ts";

export interface Overrides {
	model?: string;
	/** A request about the source, not authority: `computeGrant` ignores it. */
	base?: string;
	/** A request about which outputs get reviewed, not authority: `computeGrant` ignores it. */
	review?: "any-change";
	reviewRoute?: string;
	budget?: Budget;
}

export type GrantedBudget = { usd?: number; tokens: number; wallSeconds: number };

export interface RevisionGrant {
	maxRounds: 2;
	consult: "never" | "review-clarification";
	questionRoute: string | null;
	producer: {
		name: string;
		role: string;
		model: ModelPolicy & { thinking: string };
		budget: GrantedBudget;
	};
	reviewer: {
		name: string;
		role: string;
		model: ModelPolicy;
		budget: Required<Budget>;
	};
	totals: {
		launches: 4;
		maxLaunches: number;
		tokens: number;
		tokenCeiling: number;
		minWallSeconds: number;
		wallSeconds: number;
	};
}

type ReviewGrant =
	| { reviewer: ModelPolicy; reviewRoute?: undefined; reviewBudget: Required<Budget> }
	| { reviewer: ModelPolicy; reviewRoute: Selection & { entry: PiEntry }; reviewBudget: Required<Budget> }
	| {
			reviewer: { id: string; family: string };
			reviewRoute: Selection & { entry: ClaudeEntry };
			reviewBudget: { tokens: number; wallSeconds: number };
			funding: { sessions: 1; maxAdditionalUsd: 0 };
	  };

type GrantCommon = {
	worker: ModelPolicy & { thinking: string };
	tools: string[];
	budget: GrantedBudget;
	checksWallSeconds: number;
	narrowings: string[];
	required: string[];
};

export type SinglePassGrant = GrantCommon & {
	procedure: "single-pass/1";
	producer: string;
	producerRole: string | null;
	revision?: undefined;
} & ReviewGrant;

export type DocumentRevisionGrant = GrantCommon & {
	procedure: "document-revision/1";
	reviewer: ModelPolicy;
	reviewRoute?: undefined;
	reviewBudget: Required<Budget>;
	revision: RevisionGrant;
};

export type Grant = SinglePassGrant | DocumentRevisionGrant;

export function isPiReviewGrant(grant: Grant): grant is Extract<Grant, { reviewer: ModelPolicy }> {
	return grant.reviewRoute?.entry.harness !== "claude-code";
}

function entryDigest(entry: RouteEntry): string {
	return createHash("sha256").update(canonicalJson(entry)).digest("hex");
}

export type GrantResult = { ok: true; grant: Grant } | { ok: false; check: string; detail: string };

function refuse(check: string, detail: string): GrantResult {
	return { ok: false, check, detail };
}

/** A document kind runs only on a no-secret local model with its pinned loopback provider (docs/local-models.md). */
const localRoute = (m: ModelPolicy) => isLocal(m) && m.provider !== null;

function safeTwiceSum(a: number, b: number): number | null {
	if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0) return null;
	const sum = a + b;
	if (!Number.isSafeInteger(sum)) return null;
	const twice = 2 * sum;
	return Number.isSafeInteger(twice) ? twice : null;
}

/** Request ∩ policy. A grant is never widened after this (docs/policy.md#grants). */
export function computeGrant(kind: Kind, overrides: Overrides, policy: SourcePolicy, project: string): GrantResult {
	if (!policy.projects.includes(project)) return refuse("project-not-eligible", project);
	const document = kind.deliverable === "document";
	if (document && !policy.documentKinds.includes(kind.name)) return refuse("kind-not-granted", kind.name);
	const producerSpec = producerOf(kind);
	const modelId = overrides.model ?? `${producerSpec.model.provider}/${producerSpec.model.model}`;
	const worker = policy.workers.find((w) => w.id === modelId);
	if (!worker) return refuse("model-not-granted", modelId);
	if (document && !localRoute(worker))
		return refuse("document-route-not-local", `${worker.id}: not a no-secret local model with a granted provider`);
	if (document && overrides.reviewRoute !== undefined)
		return refuse("document-route-not-local", `review route ${overrides.reviewRoute}: not a local model`);
	const withheld = kind.tools.filter((t) => !policy.tools.includes(t));
	if (withheld.length > 0) return refuse("tools-not-granted", withheld.join(","));

	const narrowings: string[] = [];
	const cap = (
		label: string,
		requested: Budget,
		ceilings: Budget,
		required: (dim: string) => boolean,
	): Budget | string => {
		const out: Budget = {};
		for (const dim of BUDGET_DIMS) {
			const want = requested[dim];
			const ceiling = ceilings[dim];
			const name = `${label}.${dim}`;
			if (
				(want !== undefined && (!Number.isFinite(want) || want <= 0)) ||
				(ceiling !== undefined && (!Number.isFinite(ceiling) || ceiling <= 0))
			)
				return name;
			if (want === undefined || ceiling === undefined) {
				if (required(dim)) return want === undefined ? `${name} not requested` : name;
				if (ceiling !== undefined) out[dim] = ceiling;
				continue;
			}
			out[dim] = Math.min(want, ceiling);
			if (ceiling < want) narrowings.push(`${name}: requested ${want}, granted ${ceiling}`);
		}
		return out;
	};
	const requested: Budget = { ...producerSpec.budget };
	for (const dim of BUDGET_DIMS) {
		const o = overrides.budget?.[dim];
		if (o === undefined) continue;
		if (!Number.isFinite(o) || o <= 0 || policy.ceilings[dim] === undefined)
			return refuse("budget-not-granted", `budget.${dim}`);
		if (requested[dim] !== undefined) requested[dim] = Math.min(o, requested[dim] as number);
		else if (!kind.required.includes(`budget.${dim}`)) requested[dim] = o;
	}
	const budget = cap("budget", requested, policy.ceilings, (dim) => kind.required.includes(`budget.${dim}`));
	if (typeof budget === "string") return refuse("budget-not-granted", budget);
	const grantedProducerBudget = budget as GrantedBudget;
	const workerWithThinking = { ...worker, thinking: producerSpec.model.thinking };

	if (isRevisionKind(kind)) {
		const criticSpec = criticOf(kind);
		const reviewBudget = cap("review", criticSpec.budget, policy.reviewCeilings, () => true);
		if (typeof reviewBudget === "string") return refuse("budget-not-granted", reviewBudget);
		const grantedCriticBudget = reviewBudget as Required<Budget>;
		const preferred = criticSpec.model.models.length > 0 ? criticSpec.model.models : policy.reviewers.map((r) => r.id);
		const candidates = preferred
			.map((id) => policy.reviewers.find((r) => r.id === id))
			.filter((r): r is ModelPolicy => r !== undefined && localRoute(r));
		if (candidates.length === 0)
			return refuse("document-route-not-local", "no no-secret local reviewer with a granted provider");
		const reviewer = candidates.find((r) => r.family !== worker.family);
		if (!reviewer) return refuse("no-reviewer-of-another-family", worker.family);

		const revPolicy = policy.revision?.get(kind.name);
		if (!revPolicy) return refuse("revision-not-granted", `${kind.name}: missing sources.tasks.revision.${kind.name}`);
		if (kind.consult === "review-clarification" && !revPolicy.questionRoute)
			return refuse(
				"question-route-not-granted",
				`${kind.name}: consult "review-clarification" requires question_route in sources.tasks.revision.${kind.name}`,
			);
		const requiredTokens = safeTwiceSum(grantedProducerBudget.tokens, grantedCriticBudget.tokens);
		const requiredWall = safeTwiceSum(grantedProducerBudget.wallSeconds, grantedCriticBudget.wallSeconds);
		if (requiredTokens === null || requiredWall === null)
			return refuse(
				"revision-budget-overflow",
				`${kind.name}: per-launch token or wall budgets overflow safe integers`,
			);
		if (
			!Number.isSafeInteger(revPolicy.maxLaunches) ||
			!Number.isSafeInteger(revPolicy.tokens) ||
			!Number.isSafeInteger(revPolicy.wallSeconds)
		)
			return refuse("revision-budget-overflow", `${kind.name}: policy revision totals must be safe integers`);
		const launchesNeeded = 4 as const;
		if (revPolicy.maxLaunches < launchesNeeded)
			return refuse(
				"revision-allowance-insufficient",
				`max_launches ${revPolicy.maxLaunches} is less than required ${launchesNeeded}`,
			);
		if (revPolicy.tokens < requiredTokens)
			return refuse(
				"revision-allowance-insufficient",
				`tokens ${revPolicy.tokens} is less than required ${requiredTokens}`,
			);
		if (revPolicy.wallSeconds < requiredWall)
			return refuse(
				"revision-allowance-insufficient",
				`wall_seconds ${revPolicy.wallSeconds} is less than required ${requiredWall}`,
			);
		return {
			ok: true,
			grant: {
				procedure: "document-revision/1",
				worker: workerWithThinking,
				tools: [],
				budget: grantedProducerBudget,
				checksWallSeconds: 0,
				narrowings,
				required: kind.required,
				reviewer,
				reviewBudget: grantedCriticBudget,
				revision: {
					maxRounds: 2,
					consult: kind.consult,
					questionRoute: kind.consult === "review-clarification" ? revPolicy.questionRoute : null,
					producer: {
						name: kind.flow.producer,
						role: producerSpec.role?.instructions ?? "",
						model: workerWithThinking,
						budget: grantedProducerBudget,
					},
					reviewer: {
						name: kind.flow.reviewer,
						role: criticSpec.role.instructions,
						model: reviewer,
						budget: grantedCriticBudget,
					},
					totals: {
						launches: launchesNeeded,
						maxLaunches: revPolicy.maxLaunches,
						tokens: requiredTokens,
						tokenCeiling: revPolicy.tokens,
						minWallSeconds: requiredWall,
						wallSeconds: revPolicy.wallSeconds,
					},
				},
			},
		};
	}

	const entry = overrides.reviewRoute === undefined ? undefined : policy.reviewRoutes.get(overrides.reviewRoute);
	if (overrides.reviewRoute !== undefined && !entry) return refuse("review-route-not-granted", overrides.reviewRoute);
	if (overrides.reviewRoute !== undefined && !policy.reviewDisclosure?.get(overrides.reviewRoute)?.includes(project))
		return refuse("review-route-not-granted", "whole-project disclosure is not granted for this route");
	if (entry && kind.review.models.length > 0 && !kind.review.models.includes(entry.model))
		return refuse("review-route-not-granted", "review model is outside the kind allowlist");
	if (entry?.family === worker.family) return refuse("no-reviewer-of-another-family", worker.family);

	const included = entry?.harness === "claude-code";
	const { usd: wantedUsd, ...wantedReview } = kind.review.budget;
	const { usd: usdCeiling, ...reviewCeilings } = policy.reviewCeilings;
	const reviewBudget = included
		? cap("review", wantedReview, reviewCeilings, (dim) => dim !== "usd")
		: cap("review", kind.review.budget, policy.reviewCeilings, () => true);
	if (typeof reviewBudget === "string") return refuse("budget-not-granted", reviewBudget);
	if (included && (wantedUsd !== undefined || usdCeiling !== undefined))
		narrowings.push("review.usd: included-only, granted maximum additional USD 0");

	// A document kind runs no checks.
	const checksWallSeconds = document ? 0 : Math.min(kind.checks.wallSeconds, policy.checksWallSeconds);
	if (!document && policy.checksWallSeconds < kind.checks.wallSeconds)
		narrowings.push(`checks.wallSeconds: requested ${kind.checks.wallSeconds}, granted ${checksWallSeconds}`);
	const common = {
		procedure: "single-pass/1" as const,
		producer: kind.flow.producer,
		producerRole: producerSpec.role?.instructions ?? null,
		worker: workerWithThinking,
		tools: [...kind.tools],
		budget: grantedProducerBudget,
		checksWallSeconds,
		narrowings,
		required: kind.required,
	};

	if (entry && overrides.reviewRoute !== undefined) {
		const binding = { name: overrides.reviewRoute, digest: entryDigest(entry) };
		if (entry.harness === "claude-code")
			return {
				ok: true,
				grant: {
					...common,
					reviewer: { id: entry.model, family: entry.family },
					reviewRoute: { entry, binding },
					reviewBudget: { tokens: reviewBudget.tokens as number, wallSeconds: reviewBudget.wallSeconds as number },
					funding: { sessions: 1, maxAdditionalUsd: 0 },
				},
			};
		const reviewer = policy.reviewers.find(
			(r) =>
				r.id === entry.model &&
				r.family === entry.family &&
				r.provider?.id === "hyper" &&
				!r.subscription &&
				!("mode" in r.credential),
		);
		if (!reviewer) return refuse("review-route-not-granted", "no matching metered reviewer policy model");
		return {
			ok: true,
			grant: { ...common, reviewer, reviewRoute: { entry, binding }, reviewBudget: reviewBudget as Required<Budget> },
		};
	}

	const preferred = kind.review.models.length > 0 ? kind.review.models : policy.reviewers.map((r) => r.id);
	const candidates = preferred
		.map((id) => policy.reviewers.find((r) => r.id === id))
		.filter((r): r is ModelPolicy => r !== undefined && (!document || localRoute(r)));
	if (document && candidates.length === 0)
		return refuse("document-route-not-local", "no no-secret local reviewer with a granted provider");
	const reviewer = candidates.find((r) => r.family !== worker.family);
	if (!reviewer) return refuse("no-reviewer-of-another-family", worker.family);
	return { ok: true, grant: { ...common, reviewer, reviewBudget: reviewBudget as Required<Budget> } };
}

/** The parsed kind, before any authorized overrides, is the definition being approved. */
export function kindDigest(kind: Kind): string {
	return createHash("sha256").update(canonicalJson(kind)).digest("hex");
}

/** Replays the recorded request through current policy; policy cannot add a dimension or pick another reviewer. */
export function computeRetryGrant(
	kind: Kind | null,
	constraints: RetryConstraints,
	policy: SourcePolicy,
	project: string,
): GrantResult {
	// A retry binds Git start and review commits, which a document does not have.
	if (kind?.deliverable === "document") return refuse("retry-unsupported", kind.name);
	if (!kind) return refuse("retry-kind-unavailable", constraints.kind);
	if (kind.name !== constraints.kind || kindDigest(kind) !== constraints.kindDigest)
		return refuse("retry-kind-changed", constraints.kind);
	if (constraints.tools.some((t) => !kind.tools.includes(t)))
		return refuse("retry-tools-changed", "requested tools exceed the bound kind");
	const slash = constraints.workerModel.indexOf("/");
	if (slash < 1) return refuse("model-not-granted", constraints.workerModel);
	const producerSpec = producerOf(kind);
	const binding = constraints.reviewRoute;
	if (binding) {
		const entry = policy.reviewRoutes.get(binding.name);
		if (!entry || entryDigest(entry) !== binding.digest) return refuse("review-route-pin-changed", binding.name);
		if (entry.model !== constraints.reviewerModel)
			return refuse("retry-constraints-changed", "review model differs from pinned route");
		const exceeds = (asked: Budget, limits: Budget) =>
			BUDGET_DIMS.some((dim) => {
				const limit = limits[dim];
				const want = asked[dim];
				return limit !== undefined && want !== undefined && want > limit;
			});
		if (
			exceeds(constraints.reviewBudget, kind.review.budget) ||
			exceeds(constraints.budget, producerSpec.budget) ||
			constraints.checksWallSeconds > kind.checks.wallSeconds
		)
			return refuse("retry-constraints-changed", "retry budget exceeds the bound kind");
		if (entry.harness === "claude-code" && constraints.reviewBudget.usd !== undefined)
			return refuse("retry-constraints-changed", "included review cannot request a USD budget");
	}
	const result = computeGrant(
		{
			...kind,
			team: {
				[kind.flow.producer]: {
					...producerSpec,
					model: {
						...producerSpec.model,
						provider: constraints.workerModel.slice(0, slash),
						model: constraints.workerModel.slice(slash + 1),
					},
					budget: constraints.budget,
				},
			},
			tools: constraints.tools,
			review: {
				...kind.review,
				models: binding ? kind.review.models : [constraints.reviewerModel],
				budget: constraints.reviewBudget,
			},
			checks: { wallSeconds: constraints.checksWallSeconds },
		},
		{ reviewRoute: binding?.name },
		policy,
		project,
	);
	if (result.ok)
		for (const dim of BUDGET_DIMS) {
			if (constraints.budget[dim] === undefined) delete result.grant.budget[dim];
		}
	return result;
}
