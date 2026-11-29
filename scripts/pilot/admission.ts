// The cash cap's admissions (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, "Spending"). Figures are catalog estimates; the key's limit is the backstop.
import { BASELINE, type Model } from "./manifest.ts";

export const CAP = 15;
export const MARGIN = 0.5;
export const REVIEW_USD = 0.75;
export const CHEAP_USD = 1;
export const BASELINE_USD = 2;

export const workerCeiling = (m: Model): number => (m === BASELINE ? BASELINE_USD : CHEAP_USD);
export const attemptReserve = (m: Model): number => workerCeiling(m) + REVIEW_USD;

export type Observed = ReadonlyMap<Model, number[]>;

export function expectedCharge(m: Model, observed: Observed): number {
	const seen = observed.get(m) ?? [];
	return seen.length ? 1.5 * Math.max(...seen) : attemptReserve(m);
}

/** The worst position of the task's own order: prior expected charges plus this attempt's reserve. */
export function taskReserve(models: Model[], observed: Observed): number {
	let before = 0;
	let worst = 0;
	for (const m of models) {
		worst = Math.max(worst, before + attemptReserve(m));
		before += expectedCharge(m, observed);
	}
	return worst;
}

export interface Decision {
	ok: boolean;
	spent: number;
	need: number;
	detail: string;
}

// Exact, with a tolerance only for floating-point noise: a real excess, even a sub-cent one, is refused.
const fits = (spent: number, need: number) => spent + need <= CAP + 1e-9;
const decision = (spent: number, need: number, what: string): Decision => ({
	ok: fits(spent, need),
	spent,
	need,
	detail: `${what}: spent ${spent.toFixed(4)} + need ${need.toFixed(4)} ${fits(spent, need) ? "≤" : ">"} cap ${CAP}`,
});

export function admitTask(spent: number, models: Model[], observed: Observed): Decision {
	return decision(spent, taskReserve(models, observed) + MARGIN, "task");
}

export function admitAttempt(spent: number, model: Model): Decision {
	return decision(spent, attemptReserve(model) + MARGIN, `attempt ${model}`);
}

export function spentFrom(catalog: number, keyUsageSinceStart: number | null): number {
	return keyUsageSinceStart === null ? catalog : Math.max(catalog, keyUsageSinceStart);
}
