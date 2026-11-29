// The severity comparison (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Comparison"): worst level, the Pareto pair verdict with its uncertainty, the per-model summary
// and the per-task table. Pure: no file I/O.
import { CHECKS_CEILING } from "../../src/review.ts";
import { LEVELS, type LevelCounts } from "../../src/severity.ts";
import { BASELINE, WORKERS } from "./manifest.ts";
import type { LedgerRow } from "./report.ts";
import type { DefectRevision } from "./scoring.ts";

export type Worst = "clean" | "P3" | "P2" | "P1";

export function worst(score: LevelCounts): Worst {
	if (score.P1 > 0) return "P1";
	if (score.P2 > 0) return "P2";
	if (score.P3 > 0) return "P3";
	return "clean";
}

export type PairVerdict = "better" | "same" | "worse" | "mixed" | "uncertain" | "not comparable";
const VERDICTS: PairVerdict[] = ["better", "same", "worse", "mixed", "uncertain", "not comparable"];

/** The paired verdict and its uncertainty: level by level, with no weights; `uncertain` when an uncertain count could flip a sign. */
export function pairVerdict(
	candidate: Pick<LedgerRow, "score" | "uncertain">,
	control: Pick<LedgerRow, "score" | "uncertain">,
): PairVerdict {
	if (candidate.score === null || control.score === null) return "not comparable";
	if (candidate.uncertain === null || control.uncertain === null)
		throw new Error("a scored output carries no uncertain counts");
	const [cs, cu, ks, ku] = [candidate.score, candidate.uncertain, control.score, control.uncertain];
	const diff = LEVELS.map((l) => {
		const d = cs[l] - ks[l];
		return { d, lo: d - ku[l], hi: d + cu[l] };
	});
	if (diff.some((x) => Math.sign(x.lo) !== Math.sign(x.d) || Math.sign(x.hi) !== Math.sign(x.d))) return "uncertain";
	if (diff.every((x) => x.d === 0)) return "same";
	if (diff.every((x) => x.d <= 0)) return "better";
	if (diff.every((x) => x.d >= 0)) return "worse";
	return "mixed";
}

type Distribution = Record<Worst | "unscored", number>;
export interface SeveritySummary {
	model: string;
	paired: number;
	verdicts: Record<PairVerdict, number>;
	worst: { model: Distribution; control: Distribution };
	scoredPairs: number;
	totals: { model: LevelCounts; control: LevelCounts };
	pending: { model: number; control: number };
	costPerUnblocked: number | null;
}

/** The ledger rows an analysis may keep ("Per-model summary, and the decision rule"): counted, in a judged set, with a final call. */
export const valid = (r: LedgerRow) => r.class === "counted" && r.set === "judged" && r.mergeable !== null;

const distribution = (): Distribution => ({ clean: 0, P3: 0, P2: 0, P1: 0, unscored: 0 });
const zero = (): LevelCounts => ({ P1: 0, P2: 0, P3: 0 });

/**
 * The per-model summary, with no aggregate score: catalog dollars per output the analysis keeps that has a score and no confirmed P1 or P2. The
 * numerator is every charge the model made, as in round 1; null when no output qualifies.
 */
export function costPerUnblocked(
	rows: LedgerRow[],
	exclude: (r: LedgerRow) => boolean,
	spent: Map<string, number>,
	model: string,
): number | null {
	const kept = new Map(rows.filter((r) => valid(r) && !exclude(r) && r.model === model).map((r) => [r.task, r]));
	const unblocked = [...kept.values()].filter((r) => r.score && r.score.P1 + r.score.P2 === 0).length;
	return unblocked ? (spent.get(model) ?? 0) / unblocked : null;
}

/** Each model against the control on the tasks where both have an output the analysis keeps ("Per-model summary, and the decision rule"). */
export function severitySummary(
	rows: LedgerRow[],
	exclude: (r: LedgerRow) => boolean,
	spent: Map<string, number>,
): SeveritySummary[] {
	const kept = rows.filter((r) => valid(r) && !exclude(r));
	const of = (model: string) => new Map(kept.filter((r) => r.model === model).map((r) => [r.task, r]));
	const control = of(BASELINE);
	return WORKERS.filter((w) => w !== BASELINE).map((model) => {
		const mine = of(model);
		const verdicts = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<PairVerdict, number>;
		const out: SeveritySummary = {
			model,
			paired: 0,
			verdicts,
			worst: { model: distribution(), control: distribution() },
			scoredPairs: 0,
			totals: { model: zero(), control: zero() },
			pending: { model: 0, control: 0 },
			costPerUnblocked: null,
		};
		for (const [task, cand] of mine) {
			const ctrl = control.get(task);
			if (!ctrl) continue;
			out.paired++;
			verdicts[pairVerdict(cand, ctrl)]++;
			out.worst.model[cand.score ? worst(cand.score) : "unscored"]++;
			out.worst.control[ctrl.score ? worst(ctrl.score) : "unscored"]++;
			if (cand.score && ctrl.score) {
				out.scoredPairs++;
				for (const l of LEVELS) {
					out.totals.model[l] += cand.score[l];
					out.totals.control[l] += ctrl.score[l];
				}
			}
			if (cand.pending) out.pending.model++;
			if (ctrl.pending) out.pending.control++;
		}
		out.costPerUnblocked = costPerUnblocked(rows, exclude, spent, model);
		return out;
	});
}

export const triple = (c: LevelCounts) => `${c.P1}/${c.P2}/${c.P3}`;

function cell(r: LedgerRow | undefined): string {
	if (!r) return "—";
	if (r.score === null) {
		if (r.scoreReason === null) throw new Error(`${r.task} ${r.attempt}: no score and no reason`);
		return `unscored: ${r.scoreReason}`;
	}
	let out = `${triple(r.score)} ${worst(r.score)}`;
	if (r.uncertain && LEVELS.some((l) => r.uncertain?.[l])) out += ` +${triple(r.uncertain)} uncertain`;
	const flags = [
		r.uncommitted ? "uncommitted" : null,
		r.checksFailed ? (r.checks === CHECKS_CEILING ? "checks hit their ceiling" : "checks failed") : null,
		r.include === false ? "excluded" : null,
		r.pending ? "pending no" : null,
	].filter((f) => f !== null);
	return flags.length ? `${out} (${flags.join(", ")})` : out;
}

/** How adjudication revised one blind defect ("Adjudication"), shown beneath it rather than applied to it. */
function revised(r: DefectRevision): string {
	if ("withdraw" in r) return `withdrawn at adjudication (${r.why})`;
	return `revised at adjudication: to ${"level" in r ? r.level : r.status} (${r.why})`;
}

/**
 * "What each output records": an output without a score still shows what the person recorded blind, labelled as one look. Each counted
 * output with a blind record and no score, named by task, label (where known), model and attempt. The blind record is
 * shown as it was made ("Adjudication"); any revision adjudication made follows its defect, marked.
 */
export function oneLook(rows: LedgerRow[]): string[] {
	const lines = rows
		.filter((r) => r.class === "counted" && r.score === null && r.blindDefects !== null)
		.flatMap((r) => {
			if (r.scoreReason === null) throw new Error(`${r.task} ${r.attempt}: no score and no reason`);
			const name = [r.task, r.label, r.model, r.attempt].filter((x) => x !== null).join(" ");
			const head = `- ${name} (unscored: ${r.scoreReason})`;
			const defects = r.blindDefects ?? [];
			if (!defects.length) return [`${head}: no defect recorded`];
			return [
				head,
				...defects.flatMap((d) => [
					`  - ${d.id} ${d.level} ${d.status}: ${d.summary}`,
					...(r.revisions ?? []).filter((x) => x.defect === d.id).map((x) => `    - ${revised(x)}`),
				]),
			];
		});
	return ["### Unscored outputs (one look: the person's record alone)", "", ...(lines.length ? lines : ["none"])];
}

/** The per-task table: one row per task, the control's column first, then each worker in `WORKERS` order. */
export function perTaskTable(rows: LedgerRow[]): string[] {
	const models = [BASELINE, ...WORKERS.filter((w) => w !== BASELINE)];
	const counted = rows.filter((r) => r.class === "counted");
	const tasks = [...new Set(counted.map((r) => r.task))];
	return [
		`| Task | ${models.join(" | ")} |`,
		`| --- | ${models.map(() => "---").join(" | ")} |`,
		...tasks.map(
			(t) =>
				`| ${t} | ${models.map((m) => cell(counted.findLast((r) => r.task === t && r.model === m))).join(" | ")} |`,
		),
	];
}
