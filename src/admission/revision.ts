/** Durable four-launch allocation, consumption fence and drain accounting for document-revision/1 reservations. */
import type { BandEvent } from "../events.ts";
import type { RevisionGrant } from "../grant.ts";
import { unitName } from "../scopes.ts";
import type { EvidenceRef, ReservationRef } from "./reference.ts";

export type RevisionSlotName = "producer" | "reviewer";

export type RevisionLaunchAllocation = {
	index: 0 | 1 | 2 | 3;
	round: 1 | 2;
	slot: RevisionSlotName;
	participant: string;
	role: "worker" | "review";
	model: string;
	unit: string;
	tokens: number;
	wallSeconds: number;
};

export type RevisionJournalSpec = {
	deadlineMs: number;
	maxLaunches: number;
	tokenCeiling: number;
	wallSeconds: number;
	consult: "never" | "review-clarification";
	questionRoute: string | null;
	allocations: readonly [
		RevisionLaunchAllocation,
		RevisionLaunchAllocation,
		RevisionLaunchAllocation,
		RevisionLaunchAllocation,
	];
};

export type RevisionLaunchDrain = {
	sequence: number;
	evidence: EvidenceRef;
	launchKnown: boolean;
	exitKnown: boolean;
	usageKnown: boolean;
	tokens: number | null;
	usable: boolean;
};

export type RevisionLaunchState = RevisionLaunchAllocation & {
	consumed: { sequence: number; promptDigest: string } | null;
	drained: RevisionLaunchDrain | null;
};

export type RevisionReservation = {
	deadlineMs: number;
	maxLaunches: number;
	tokenCeiling: number;
	wallSeconds: number;
	consult: "never" | "review-clarification";
	questionRoute: string | null;
	launches: readonly [RevisionLaunchState, RevisionLaunchState, RevisionLaunchState, RevisionLaunchState];
	consumedCount: number;
	drainedCount: number;
	remainingLaunches: number;
	returnedLaunches: number;
	allocatedTokens: number;
	encumberedTokens: number;
	returnedTokens: number;
};

export type RevisionReserveInput = {
	grant: RevisionGrant;
	deadlineMs: number;
};

export type RevisionLaunchEvent = {
	type: "revision-launch";
	ref: ReservationRef;
	index: 0 | 1 | 2 | 3;
	round: 1 | 2;
	slot: RevisionSlotName;
	participant: string;
	unit: string;
	promptDigest: string;
};

export type RevisionDrainEvent = {
	type: "revision-drain";
	ref: ReservationRef;
	index: 0 | 1 | 2 | 3;
	round: 1 | 2;
	slot: RevisionSlotName;
	participant: string;
	unit: string;
	evidence: EvidenceRef;
	launchKnown: boolean;
	exitKnown: boolean;
	usageKnown: boolean;
	tokens: number | null;
	usable: boolean;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9_:-]*$/;
const HASH = /^[a-f0-9]{64}$/;
const ORDER = [
	{ index: 0, round: 1, slot: "producer", role: "worker" },
	{ index: 1, round: 1, slot: "reviewer", role: "review" },
	{ index: 2, round: 2, slot: "producer", role: "worker" },
	{ index: 3, round: 2, slot: "reviewer", role: "review" },
] as const;

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const hasKeys = (v: unknown, keys: string) =>
	v !== null &&
	typeof v === "object" &&
	!Array.isArray(v) &&
	Object.keys(v).sort().join(" ") === keys.split(" ").sort().join(" ");
const validEvidence = (v: unknown): v is EvidenceRef =>
	hasKeys(v, "record digest") &&
	typeof (v as EvidenceRef).record === "string" &&
	(v as EvidenceRef).record.length > 0 &&
	HASH.test((v as EvidenceRef).digest);

export function revisionUnitName(attemptId: string, slot: RevisionSlotName, round: 1 | 2): string {
	return unitName(attemptId, slot === "producer" ? "worker" : "review", round);
}

export function buildRevisionSpec(
	attempt: string,
	input: RevisionReserveInput,
	fail: (message: string, check?: string) => never,
): RevisionJournalSpec {
	if (!hasKeys(input, "grant deadlineMs") || !posInt(input.deadlineMs)) fail("invalid revision reservation input");
	const g = input.grant;
	if (!g || g.maxRounds !== 2 || g.totals?.launches !== 4) fail("revision grant must declare 2 rounds and 4 launches");
	if (!posInt(g.totals.maxLaunches) || !posInt(g.totals.tokenCeiling) || !posInt(g.totals.wallSeconds))
		fail("revision grant totals must be positive safe integers");
	if (g.totals.maxLaunches < 4)
		fail(`max_launches ${g.totals.maxLaunches} is less than required 4`, "revision-allowance-insufficient");
	const prod = g.producer;
	const rev = g.reviewer;
	if (
		!NAME.test(prod?.name ?? "") ||
		!NAME.test(rev?.name ?? "") ||
		prod.name === rev.name ||
		!prod.model?.id ||
		!rev.model?.id ||
		prod.model.family === rev.model.family ||
		!posInt(prod.budget?.tokens) ||
		!posInt(prod.budget?.wallSeconds) ||
		!posInt(rev.budget?.tokens) ||
		!posInt(rev.budget?.wallSeconds)
	)
		fail("invalid revision participant bindings or per-launch budgets");
	const sumTokens = 2 * (prod.budget.tokens + rev.budget.tokens);
	const sumWall = 2 * (prod.budget.wallSeconds + rev.budget.wallSeconds);
	if (!posInt(sumTokens) || !posInt(sumWall))
		fail("revision per-launch budgets overflow safe integers", "revision-budget-overflow");
	if (g.totals.tokens !== sumTokens || g.totals.tokenCeiling < sumTokens)
		fail("revision token ceiling is below 4-launch allocation", "revision-allowance-insufficient");
	if (g.totals.minWallSeconds !== sumWall || g.totals.wallSeconds < sumWall)
		fail("revision wall ceiling is below 4-launch allocation", "revision-allowance-insufficient");
	if (g.consult !== "never" && g.consult !== "review-clarification") fail("invalid revision consult mode");
	if (g.consult === "never" && g.questionRoute !== null) fail("consult never takes no questionRoute");
	if (g.consult === "review-clarification" && (!g.questionRoute || !ROUTE.test(g.questionRoute)))
		fail("consult review-clarification requires a granted questionRoute", "question-route-not-granted");

	const allocations = ORDER.map((o) => ({
		index: o.index,
		round: o.round,
		slot: o.slot,
		participant: o.slot === "producer" ? prod.name : rev.name,
		role: o.role,
		model: o.slot === "producer" ? prod.model.id : rev.model.id,
		unit: revisionUnitName(attempt, o.slot, o.round),
		tokens: o.slot === "producer" ? prod.budget.tokens : rev.budget.tokens,
		wallSeconds: o.slot === "producer" ? prod.budget.wallSeconds : rev.budget.wallSeconds,
	})) as unknown as RevisionJournalSpec["allocations"];

	return {
		deadlineMs: input.deadlineMs,
		maxLaunches: g.totals.maxLaunches,
		tokenCeiling: g.totals.tokenCeiling,
		wallSeconds: g.totals.wallSeconds,
		consult: g.consult,
		questionRoute: g.questionRoute,
		allocations,
	};
}

export function validRevisionSpec(attempt: string, spec: unknown): spec is RevisionJournalSpec {
	if (!hasKeys(spec, "deadlineMs maxLaunches tokenCeiling wallSeconds consult questionRoute allocations")) return false;
	const s = spec as RevisionJournalSpec;
	if (
		!posInt(s.deadlineMs) ||
		!posInt(s.maxLaunches) ||
		s.maxLaunches < 4 ||
		!posInt(s.tokenCeiling) ||
		!posInt(s.wallSeconds) ||
		(s.consult !== "never" && s.consult !== "review-clarification") ||
		(s.consult === "never"
			? s.questionRoute !== null
			: typeof s.questionRoute !== "string" || !ROUTE.test(s.questionRoute)) ||
		!Array.isArray(s.allocations) ||
		s.allocations.length !== 4
	)
		return false;
	const units = new Set<string>();
	for (let i = 0; i < 4; i++) {
		const a = s.allocations[i];
		const o = ORDER[i];
		if (
			!hasKeys(a, "index round slot participant role model unit tokens wallSeconds") ||
			a.index !== o.index ||
			a.round !== o.round ||
			a.slot !== o.slot ||
			a.role !== o.role ||
			!NAME.test(a.participant) ||
			typeof a.model !== "string" ||
			!a.model.includes("/") ||
			a.unit !== revisionUnitName(attempt, o.slot, o.round) ||
			!posInt(a.tokens) ||
			!posInt(a.wallSeconds)
		)
			return false;
		units.add(a.unit);
	}
	if (units.size !== 4) return false;
	if (
		s.allocations[0].participant !== s.allocations[2].participant ||
		s.allocations[1].participant !== s.allocations[3].participant ||
		s.allocations[0].participant === s.allocations[1].participant ||
		s.allocations[0].model !== s.allocations[2].model ||
		s.allocations[1].model !== s.allocations[3].model
	)
		return false;
	const totalTokens = s.allocations.reduce((sum, a) => sum + a.tokens, 0);
	const totalWall = s.allocations.reduce((sum, a) => sum + a.wallSeconds, 0);
	return posInt(totalTokens) && totalTokens <= s.tokenCeiling && posInt(totalWall) && totalWall <= s.wallSeconds;
}

export function projectRevision(
	spec: Pick<
		RevisionJournalSpec,
		"deadlineMs" | "maxLaunches" | "tokenCeiling" | "wallSeconds" | "consult" | "questionRoute"
	>,
	launches: readonly [RevisionLaunchState, RevisionLaunchState, RevisionLaunchState, RevisionLaunchState],
	executionHeld: boolean,
): RevisionReservation {
	const allocatedTokens = launches.reduce((sum, l) => sum + l.tokens, 0);
	const consumedCount = launches.filter((l) => l.consumed !== null).length;
	const drainedCount = launches.filter((l) => l.drained !== null).length;
	const remainingLaunches = 4 - consumedCount;
	const returnedLaunches = executionHeld ? 0 : remainingLaunches;
	const returnedTokens = executionHeld
		? 0
		: launches.filter((l) => l.consumed === null).reduce((sum, l) => sum + l.tokens, 0);
	return {
		deadlineMs: spec.deadlineMs,
		maxLaunches: spec.maxLaunches,
		tokenCeiling: spec.tokenCeiling,
		wallSeconds: spec.wallSeconds,
		consult: spec.consult,
		questionRoute: spec.questionRoute,
		launches,
		consumedCount,
		drainedCount,
		remainingLaunches,
		returnedLaunches,
		allocatedTokens,
		encumberedTokens: allocatedTokens - returnedTokens,
		returnedTokens,
	};
}

export function initialRevision(spec: RevisionJournalSpec): RevisionReservation {
	const launches = spec.allocations.map((a) => ({
		...a,
		consumed: null,
		drained: null,
	})) as unknown as RevisionReservation["launches"];
	return projectRevision(spec, launches, true);
}

export function applyRevisionLaunch(
	current: RevisionReservation,
	cancelled: boolean,
	executionHeld: boolean,
	reviewHeld: boolean,
	event: RevisionLaunchEvent,
	sequence: number,
	fail: (message: string, check?: string) => never,
): RevisionReservation {
	if (!hasKeys(event, "type ref index round slot participant unit promptDigest") || !HASH.test(event.promptDigest))
		fail("malformed revision-launch record");
	if (cancelled) fail("reservation cancelled", "admission-cancelled");
	if (!executionHeld || !reviewHeld) fail("reservation already settled", "admission-settled");
	const target = current.launches[event.index];
	if (
		!target ||
		target.round !== event.round ||
		target.slot !== event.slot ||
		target.participant !== event.participant ||
		target.unit !== event.unit
	)
		fail("conflicting revision launch identity");
	if (target.consumed !== null) fail("launch identity already consumed", "admission-launch-consumed");
	for (let i = 0; i < target.index; i++) {
		const prev = current.launches[i];
		if (!prev.consumed || !prev.drained || !prev.drained.usable)
			fail("predecessor launch has not confirmed usable drain");
	}
	for (let i = target.index + 1; i < 4; i++) {
		if (current.launches[i].consumed !== null) fail("out-of-order revision launch state");
	}
	const next = current.launches.slice() as unknown as [
		RevisionLaunchState,
		RevisionLaunchState,
		RevisionLaunchState,
		RevisionLaunchState,
	];
	next[target.index] = {
		...target,
		consumed: { sequence, promptDigest: event.promptDigest },
	};
	return projectRevision(current, next, executionHeld);
}

export function applyRevisionDrain(
	current: RevisionReservation,
	cancelled: boolean,
	executionHeld: boolean,
	event: RevisionDrainEvent,
	sequence: number,
	fail: (message: string, check?: string) => never,
): RevisionReservation {
	if (
		!hasKeys(
			event,
			"type ref index round slot participant unit evidence launchKnown exitKnown usageKnown tokens usable",
		) ||
		!validEvidence(event.evidence) ||
		typeof event.launchKnown !== "boolean" ||
		typeof event.exitKnown !== "boolean" ||
		typeof event.usageKnown !== "boolean" ||
		typeof event.usable !== "boolean" ||
		(event.tokens !== null && !nonNegInt(event.tokens))
	)
		fail("malformed revision-drain record");
	if (!event.exitKnown) fail("cannot drain a launch whose exit is unknown");
	if (!event.launchKnown && (event.usageKnown || event.tokens !== null || event.usable))
		fail("unknown launch cannot report known usage or usability");
	if (!event.usageKnown && (event.tokens !== null || event.usable))
		fail("unknown usage cannot report verified tokens or permit another launch");
	if (event.usageKnown && event.tokens === null) fail("known usage requires integer tokens");
	if (cancelled && event.usable) fail("cancelled reservation cannot mark a launch usable");
	const target = current.launches[event.index];
	if (
		!target ||
		target.round !== event.round ||
		target.slot !== event.slot ||
		target.participant !== event.participant ||
		target.unit !== event.unit
	)
		fail("conflicting revision drain identity");
	if (!target.consumed || target.drained !== null) fail("launch is unconsumed or already drained");
	const next = current.launches.slice() as unknown as [
		RevisionLaunchState,
		RevisionLaunchState,
		RevisionLaunchState,
		RevisionLaunchState,
	];
	next[target.index] = {
		...target,
		drained: {
			sequence,
			evidence: event.evidence,
			launchKnown: event.launchKnown,
			exitKnown: event.exitKnown,
			usageKnown: event.usageKnown,
			tokens: event.tokens,
			usable: event.usable,
		},
	};
	return projectRevision(current, next, executionHeld);
}

export function hasUndrainedRevisionLaunch(rev: RevisionReservation | null): boolean {
	return rev?.launches.some((l) => l.consumed !== null && l.drained === null) ?? false;
}

export function revisionView(rev: RevisionReservation, attemptEvents: BandEvent[]) {
	return {
		deadlineMs: rev.deadlineMs,
		maxLaunches: rev.maxLaunches,
		consumedCount: rev.consumedCount,
		drainedCount: rev.drainedCount,
		remainingLaunches: rev.remainingLaunches,
		returnedLaunches: rev.returnedLaunches,
		allocatedTokens: rev.allocatedTokens,
		encumberedTokens: rev.encumberedTokens,
		returnedTokens: rev.returnedTokens,
		launches: rev.launches.map((l) => {
			const scopeStarted = attemptEvents.some((e) => e.type === "scope" && e.unit === l.unit);
			const scopeEnded = attemptEvents.find((e) => e.type === "scope-ended" && e.unit === l.unit);
			return {
				index: l.index,
				round: l.round,
				slot: l.slot,
				participant: l.participant,
				unit: l.unit,
				consumed: l.consumed !== null,
				launchKnown: l.consumed ? (l.drained?.launchKnown ?? scopeStarted) : null,
				exitKnown: l.consumed ? (l.drained?.exitKnown ?? Boolean(scopeEnded)) : null,
				usageKnown: l.consumed ? (l.drained?.usageKnown ?? false) : null,
				usable: l.drained?.usable ?? false,
				tokens: l.drained?.tokens ?? null,
			};
		}),
	};
}
