import type { Change } from "./adapters/tasks/change.ts";
import type { ReviewResult } from "./review.ts";
import type { SessionStop } from "./runtime/index.ts";
import type { Exit } from "./scopes.ts";
import { countLevels } from "./severity.ts";

export type Outcome = "incomplete" | "passed" | "not-passed";
export interface Verdict {
	outcome: Outcome;
	reasons: string[];
	judges: string[];
}

/** The adverse check-exit evidence, shared with the pilot's recorded facts. */
export function checkFailure(exit: Exit): string | null {
	if (exit.timedOut) return "checks reached their ceiling";
	const failures = [
		exit.code !== 0 && `exit ${exit.code}`,
		exit.signal && `signal ${exit.signal}`,
		exit.stopped && "stopped",
		exit.error && `error: ${exit.error}`,
		exit.stopError && `stop failed: ${exit.stopError}`,
		exit.leftover && `processes left running: ${exit.leftover}`,
	].filter(Boolean);
	return failures.length ? `checks failed (${failures.join("; ")})` : null;
}

/** What every deliverable is judged on besides itself (spec §7), grouped so each verdict keeps its own order. */
function sharedReasons(i: {
	workerStop: SessionStop;
	review: ReviewResult | null;
	cancelled?: boolean;
	leftovers?: string[];
	providerConfigChanges?: string[];
	localPostcheckFailures?: string[];
}): { drift: string[]; leftovers: string[]; stop: string[]; review: string[] } {
	const drift: string[] = [];
	// Drift from the prepared configuration invalidates the attempt (docs/attempt-record.md#provider-configuration).
	if (i.providerConfigChanges?.length)
		drift.push(`provider configuration changed: ${i.providerConfigChanges.join("; ")}`);
	// Drift or a lost observation after a local session invalidates the attempt, whatever its deliverable shows.
	if (i.localPostcheckFailures?.length)
		drift.push(`local model observation after the session: ${i.localPostcheckFailures.join("; ")}`);
	const leftovers = i.leftovers?.length ? [`processes left running: ${i.leftovers.join("; ")}`] : [];
	const stop: string[] = [];
	if (i.workerStop === "cancelled" || i.cancelled) stop.push("cancelled");
	if (i.workerStop !== "settled" && i.workerStop !== "cancelled") stop.push(`worker stopped: ${i.workerStop}`);
	const review: string[] = [];
	if (i.review) {
		if (!i.review.ok) review.push(i.review.reason);
		else {
			const n = countLevels(i.review.findings.map((f) => f.severity));
			if (n.P1 + n.P2 > 0) review.push(`review: ${n.P1} P1, ${n.P2} P2`);
			if (i.review.unverified.length > 0) review.push(`review: ${i.review.unverified.length} unverified`);
		}
	}
	return { drift, leftovers, stop, review };
}

/** band's verdict for the tasks adapter, labelled with its judges (docs/attempts.md#checks-and-review). */
export function decideVerdict(i: {
	change: Change | null;
	workerStop: SessionStop;
	checks: { exit: Exit } | null;
	review: ReviewResult | null;
	reviewerModel: string;
	cancelled?: boolean;
	/** The change could not be read: nothing is known about what the worker did. */
	changeError?: string;
	/** Paths whose content the checks changed: the evidence no longer describes the tree. */
	treeChangedByChecks?: string[];
	treeChangedByReview?: boolean;
	/** Processes a phase left that could not be ended: what ran next may have overlapped them. */
	leftovers?: string[];
	/** Role-prefixed provider configuration changes ("worker models.json: bytes changed"): usage can no longer be trusted. */
	providerConfigChanges?: string[];
	/** Role-prefixed local observations that failed after a session: what ran is no longer the qualified tuple. */
	localPostcheckFailures?: string[];
}): Verdict {
	// Checks stopped by a cancel (not by their ceiling) judged nothing.
	const checks =
		i.checks && !((i.cancelled || i.workerStop === "cancelled") && i.checks.exit.stopped && !i.checks.exit.timedOut)
			? i.checks
			: null;
	const judges: string[] = [];
	if (checks) judges.push("checks (observed, band)");
	if (i.review) judges.push(`review (inferred, ${i.reviewerModel})`);
	if (i.changeError)
		return {
			outcome: "not-passed",
			reasons: [`change unreadable: ${i.changeError}`],
			judges: [],
		};
	const shared = sharedReasons(i);
	const reasons: string[] = [];
	if (i.treeChangedByChecks) reasons.push(`checks changed the tree: ${i.treeChangedByChecks.join(", ")}`);
	reasons.push(...shared.drift);
	if (!i.change?.hasChange && !i.treeChangedByReview)
		return { outcome: shared.drift.length > 0 ? "not-passed" : "incomplete", reasons, judges };
	if (i.change?.touchesTasks) reasons.unshift("tasks-breach");
	if (i.treeChangedByReview) reasons.push("review coverage stale: subject changed after agent review");
	reasons.push(...shared.leftovers, ...shared.stop);
	if (checks) {
		const failure = checkFailure(checks.exit);
		if (failure) reasons.push(failure);
	}
	reasons.push(...shared.review);
	const passed = reasons.length === 0 && checks !== null && i.review !== null && i.review.ok;
	return { outcome: passed ? "passed" : "not-passed", reasons, judges };
}

/**
 * band's verdict on a document attempt (spec §7). A missing block is incomplete only from a settled, uncancelled,
 * undrifted worker: a stopped worker's reply never had the chance to hold one.
 */
export function decideDocumentVerdict(i: {
	proposal: { state: "absent" } | { state: "invalid"; problems: number } | { state: "valid" };
	workerStop: SessionStop;
	review: ReviewResult | null;
	reviewerModel: string;
	cancelled: boolean;
	leftovers: string[];
	providerConfigChanges: string[];
	localPostcheckFailures: string[];
}): Verdict {
	const judges: string[] = [];
	if (i.proposal.state !== "absent") judges.push("proposal checks (observed, band)");
	if (i.review) judges.push(`review (inferred, ${i.reviewerModel})`);
	const shared = sharedReasons(i);
	if (i.proposal.state === "absent") {
		const reasons = [...shared.drift, ...shared.stop];
		return { outcome: reasons.length > 0 ? "not-passed" : "incomplete", reasons, judges };
	}
	const reasons: string[] = [];
	if (i.proposal.state === "invalid")
		reasons.push(`proposal invalid: ${i.proposal.problems} problem${i.proposal.problems === 1 ? "" : "s"}`);
	reasons.push(...shared.drift, ...shared.leftovers, ...shared.stop, ...shared.review);
	const passed = reasons.length === 0 && i.proposal.state === "valid" && i.review !== null && i.review.ok;
	return { outcome: passed ? "passed" : "not-passed", reasons, judges };
}
