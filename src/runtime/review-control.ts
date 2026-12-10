import type { Attempt } from "../attempts.ts";
import type { Grant } from "../grant.ts";
import type { Exit, Spawner } from "../scopes.ts";
import type { observeClaudeCard } from "./claude-card-observations.ts";
import type { Checked, Recipe, Verified } from "./qualification.ts";
import type { Packet } from "./review-snapshot.ts";
import type { SessionStop } from "./session-run.ts";

export type Measure = {
	value: number | null;
	unit: string | null;
	source: string | null;
	completeness: "complete" | "lower-bound" | "unknown";
};
export type Measures = { tokens: Measure; listUsd: Measure; cashUsd: Measure; quotaDebit: Measure };
export type Evidence = {
	acceptedOutputBytes?: number;
	nativeCard?: {
		cancelAfterInit: boolean;
		terminalSeen: boolean;
		drainComplete: boolean;
		incompatible: boolean;
		observations: ReturnType<ReturnType<typeof observeClaudeCard>["receipt"]>;
	};
	sessionId: string | null;
	model: string | null;
	effort: string | null;
	usage: Measures;
	acknowledged: boolean | null;
	exit: Exit;
	text: string | null;
	stop: SessionStop;
	detail: string | null;
};
type LaunchCommon = {
	packet: Packet;
	effort: "medium" | "high";
	requestedId: string | null;
	cwd: string;
	spawner: Spawner;
	attempt: Attempt;
	signal: AbortSignal;
	deadlineMs: number;
};
export type NativeLaunch = LaunchCommon & { verified: Verified; grant: Grant; claudeCardLimits?: undefined };
export type CardLaunch = LaunchCommon & {
	verified: Pick<Verified, "selection" | "env"> & {
		recipe: Extract<Recipe, { harness: "claude-code" }>;
		qualification: Pick<Verified["qualification"], "maxPacketBytes" | "cleanupTailMs">;
		loginValidUntil: number | null;
	};
	grant: Pick<Grant, "reviewBudget">;
	deadlineMono: number;
	nativeCard?: { cancelOnInit: boolean; readPaths: Record<string, string> };
	claudeCardLimits: { maxTurns: number; maxOutputBytes: number; graceMs: number };
};
export type Launch = NativeLaunch | CardLaunch;
export function reviewWallRemaining(input: Launch): number {
	return input.claudeCardLimits ? input.deadlineMono - performance.now() : input.deadlineMs - Date.now();
}
export type ReviewHandle = { stop: () => Promise<void>; done: Promise<Evidence> };
export type ReviewRunner<Input extends Launch = NativeLaunch> = (
	input: Input,
	progress: (nativeId: string, observed: { model: string; effort: string | null }) => void,
) => Promise<Checked<ReviewHandle>>;

export function measure(value: number | null, unit: string | null, source: string | null, complete: boolean): Measure {
	return { value, unit, source, completeness: value === null ? "unknown" : complete ? "complete" : "lower-bound" };
}
export function reviewMeasures(tokens: number | null, usd: number | null, source: string, complete: boolean): Measures {
	return {
		tokens: measure(tokens, "tokens", tokens === null ? null : source, complete),
		listUsd: measure(usd, "USD", usd === null ? null : source, complete),
		cashUsd: measure(null, "USD", null, false),
		quotaDebit: measure(null, null, null, false),
	};
}

export const badExit = (exit: Exit) =>
	exit.code !== 0 ||
	Boolean(exit.signal || exit.timedOut || exit.stopped || exit.error || exit.stopError || exit.leftover);
