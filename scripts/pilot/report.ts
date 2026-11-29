// Write the round's per-attempt ledger and the report's summary tables.
import { writeFileSync } from "node:fs";
import type { LevelCounts } from "../../src/severity.ts";
import { agreementLines } from "./agreement.ts";
import { costPerUnblocked, oneLook, perTaskTable, severitySummary, triple, valid } from "./compare.ts";
import { BASELINE, type Manifest, WORKERS } from "./manifest.ts";
import { type Locations, portableJson } from "./paths.ts";
import { type AttemptRecord, classify, summarize, workerModel } from "./records.ts";
import { type Defect, type FinalScore, finalScore, labelFacts } from "./scoring.ts";

const FAMILY: Record<string, string> = {
	"openrouter/z-ai/glm-5.3-flash": "zhipu/glm",
	"openrouter/qwen/qwen3-coder-next": "alibaba/qwen",
	"openrouter/deepseek/deepseek-v4-flash-0731": "deepseek",
	"openrouter/anthropic/claude-sonnet-5.5": "anthropic/claude",
};

export interface LedgerRow {
	schema: 2;
	task: string;
	project: string;
	complexity: string;
	/** "judged", "open", or "left: <reason>". */
	set: string;
	attempt: string;
	/** The output's label in its set; null for an attempt the set never labelled. */
	label: string | null;
	model: string | null;
	family: string;
	thinking: string | null;
	base: string | null;
	end: string | null;
	class: string;
	checksExit: number | null;
	checks: string;
	checksFailed: boolean | null;
	review: string;
	reviewerPass: boolean | null;
	/** Null unless the review is judged. */
	reviewer: LevelCounts | null;
	unverified: number | null;
	reviewerModel: string | null;
	reviewerThinking: string | null;
	workerStop: string | null;
	uncommitted: boolean | null;
	verdict: string | null;
	/** The final call on a scored manifest (null until adjudicated); the person's one call otherwise. */
	mergeable: boolean | null;
	/** The judgment made without sight of the review; equal to `mergeable` for a manifest without scoring. */
	mergeableBlind: boolean | null;
	/**
	 * Severity scoring (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "What each output records"), all null on a manifest without it. The person-derived fields (uncertain through
	 * defects) are also null for an output the person has not scored blind: a null is never a zero.
	 */
	score: FinalScore["score"];
	scoreReason: FinalScore["scoreReason"];
	uncertain: FinalScore["uncertain"] | null;
	verification: FinalScore["verification"] | null;
	preexisting: FinalScore["preexisting"] | null;
	pending: boolean | null;
	blockingBlind: boolean | null;
	blockingFinal: boolean | null;
	uncertainBlocking: boolean | null;
	reviewerOutcomes: FinalScore["reviewer"];
	defects: FinalScore["defects"] | null;
	/** The person's defects as recorded blind, unchanged by adjudication (severity scoring design, "Adjudication"); null without a blind score. */
	blindDefects: Defect[] | null;
	moved: string | null;
	revisions: FinalScore["revisions"];
	/** An unmerged output the person keeps (severity scoring design, "Filing defects"). */
	retained: boolean;
	merged: boolean;
	verdictSeen: number;
	namesSeen: number;
	flagged: boolean;
	include: boolean | null;
	instructions: { worker: boolean | null; reviewer: boolean | null } | null;
	tokens: number | null;
	usd: number | null;
	/** Whether the worker's reported totals were complete; null for older records and unprompted sessions. */
	workerUsageComplete: boolean | null;
	charge: number;
	overshoot: unknown;
	limitUsd: boolean;
	wallSeconds: number | null;
}

export function writeLedger(path: string, rows: LedgerRow[], locations: Locations): void {
	writeFileSync(path, `${rows.map((row) => portableJson(row, locations)).join("\n")}\n`);
}

export function ledger(m: Manifest, records: AttemptRecord[]): LedgerRow[] {
	const rows: LedgerRow[] = [];
	for (const t of m.tasks) {
		const cand = m.candidates.find((c) => c.id === t.id);
		const set = t.left ? `left: ${t.left.reason}` : t.judgment ? "judged" : "open";
		const mine = records.filter((r) => r.task === t.id);
		mine.forEach((r, i) => {
			const s = summarize(r);
			const c = classify(
				r,
				mine.slice(0, i).filter((e) => workerModel(e) === workerModel(r)),
			);
			const label = t.labels ? Object.entries(t.labels).find(([, id]) => id === r.id)?.[0] : undefined;
			const note = m.attempts.find((a) => a.attemptId === r.id);
			const verdictSeen = note?.audit?.verdictSeen.length ?? 0;
			const namesSeen = note?.audit?.namesSeen.length ?? 0;
			const blindCall = label !== undefined && t.judgment ? (t.judgment.mergeable[label] ?? null) : null;
			const scored = m.scoring === "severity";
			// Severity scoring design, "Consistency rules": on a scored round the final call is the adjudicated one, and absent until the set is adjudicated.
			const mergeable = scored && label !== undefined ? (t.adjudication?.labels[label]?.mergeable ?? null) : blindCall;
			const blind = label !== undefined ? (t.judgment?.scores?.[label] ?? null) : null;
			const bare = blind ? (({ attempt, tree, ...rest }) => rest)(blind) : null;
			// Every counted output of a scored round has a score or a reason (severity scoring design, "What each output records"), a set never labelled included.
			const adj = label !== undefined ? (t.adjudication?.labels[label] ?? null) : null;
			const final =
				scored && (label !== undefined || c.kind === "counted") ? finalScore(bare, adj, labelFacts(r)) : null;
			// The person-derived fields exist only for an output scored blind (severity scoring design, "What each output records").
			const person = final !== null && blind !== null ? final : null;
			rows.push({
				schema: 2,
				task: t.id,
				project: t.project,
				complexity: cand?.complexity ?? "",
				set,
				attempt: r.id,
				label: label ?? null,
				model: s.model,
				family: FAMILY[s.model ?? ""] ?? "",
				thinking: s.thinking,
				base: s.base,
				end: s.end,
				class: c.kind === "rerun" ? `rerun:${c.reason}` : c.kind,
				checksExit: s.checksExit,
				checks: s.checks,
				checksFailed: s.checksFailed,
				review: s.review,
				reviewerPass: s.reviewerPass,
				reviewer: s.reviewer,
				unverified: s.unverified,
				reviewerModel: s.reviewerModel,
				reviewerThinking: s.reviewerThinking,
				workerStop: s.workerStop,
				uncommitted: s.uncommitted,
				verdict: s.verdict?.outcome ?? null,
				mergeable,
				mergeableBlind: blindCall,
				score: final?.score ?? null,
				scoreReason: final?.scoreReason ?? null,
				uncertain: person?.uncertain ?? null,
				verification: person?.verification ?? null,
				preexisting: person?.preexisting ?? null,
				pending: person?.pending ?? null,
				blockingBlind: final?.blockingBlind ?? null,
				blockingFinal: final?.blockingFinal ?? null,
				uncertainBlocking: person?.uncertainBlocking ?? null,
				reviewerOutcomes: final?.reviewer ?? null,
				defects: person?.defects ?? null,
				blindDefects: blind?.defects ?? null,
				moved: final?.moved ?? null,
				revisions: final?.revisions ?? null,
				retained: final?.retained ?? false,
				merged: label !== undefined && t.judgment?.merged === label,
				verdictSeen,
				namesSeen,
				flagged: verdictSeen + namesSeen > 0,
				include: note?.inclusion?.include ?? null,
				instructions: note?.instructions ?? null,
				tokens: s.tokens,
				usd: s.usd,
				workerUsageComplete: s.usageComplete,
				charge: s.charges.worker + s.charges.reviewer,
				overshoot: s.overshoot,
				limitUsd: s.limitUsd,
				wallSeconds: s.wallSeconds,
			});
		});
	}
	return rows;
}

/** The pilot design's decision rule: 6 of 8 and within one of the baseline; 75% of fewer completed sets; below six sets, inconclusive. */
export function decide(mergeable: number, baseline: number, sets: number): "advance" | "hold" | "inconclusive" {
	if (sets < 6) return "inconclusive";
	const bar = sets >= 8 ? 6 : Math.ceil(0.75 * sets);
	return mergeable >= bar && mergeable >= baseline - 1 ? "advance" : "hold";
}

export interface ModelResult {
	model: string;
	sets: number;
	mergeable: number;
	baselineMergeable: number;
	decision: string;
}

/** Each model against the baseline on the tasks where both have a valid attempt the analysis keeps. */
export function analyze(rows: LedgerRow[], exclude: (r: LedgerRow) => boolean): ModelResult[] {
	const kept = rows.filter((r) => valid(r) && !exclude(r));
	const of = (model: string) => new Map(kept.filter((r) => r.model === model).map((r) => [r.task, r]));
	const baseline = of(BASELINE);
	return WORKERS.filter((w) => w !== BASELINE).map((model) => {
		const mine = of(model);
		const tasks = [...mine.keys()].filter((t) => baseline.has(t));
		const mergeable = tasks.filter((t) => mine.get(t)?.mergeable).length;
		const baselineMergeable = tasks.filter((t) => baseline.get(t)?.mergeable).length;
		return {
			model,
			sets: tasks.length,
			mergeable,
			baselineMergeable,
			decision: decide(mergeable, baselineMergeable, tasks.length),
		};
	});
}

/** Every attempt's charge per model: reruns and abandoned sets are money spent. */
export function spending(rows: Pick<LedgerRow, "model" | "charge">[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const r of rows) if (r.model) out.set(r.model, (out.get(r.model) ?? 0) + r.charge);
	return out;
}

const usd = (n: number) => `US$${n.toFixed(4)}`;

function analysisTable(title: string, results: ModelResult[]): string[] {
	return [
		`### ${title}`,
		"",
		"| Model | Sets | Mergeable | Baseline mergeable | Decision |",
		"| --- | --- | --- | --- | --- |",
		...results.map((r) => `| ${r.model} | ${r.sets} | ${r.mergeable} | ${r.baselineMergeable} | ${r.decision} |`),
		"",
	];
}

/** Severity scoring design, "Comparison" and "What each output records": the per-task table, the unscored outputs' one look, then each analysis's summary. */
function severityTables(rows: LedgerRow[]): string[] {
	return [
		"",
		"## Severity",
		"",
		"### Per task",
		"",
		...perTaskTable(rows),
		"",
		...oneLook(rows),
		"",
		...summaryTables(rows, spending(rows)),
	];
}

/** Severity scoring design, "Per-model summary, and the decision rule": each analysis's per-model summary against the control. */
export function summaryTables(rows: LedgerRow[], spend: Map<string, number>): string[] {
	const out: string[] = [];
	const analyses: [string, (r: LedgerRow) => boolean][] = [
		["All valid attempts", () => false],
		["Flagged attempts excluded", (r) => r.flagged],
		["As the person decided", (r) => r.include === false],
	];
	for (const [title, exclude] of analyses) {
		out.push(
			`### ${title}: paired against the control`,
			"",
			"| Model | Paired | better | same | worse | mixed | uncertain | not comparable | Worst (model) clean/P3/P2/P1/unscored | Worst (control) clean/P3/P2/P1/unscored | Scored pairs | Model P1/P2/P3 | Control P1/P2/P3 | Pending noes (model/control) | Spent per output without P1 or P2 |",
			"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		);
		// The per-model summary, with no aggregate score: the control's own figure, beside the candidates'; it is not paired with itself.
		const control = costPerUnblocked(rows, exclude, spend, BASELINE);
		out.push(
			`| ${BASELINE} (control) | ${Array(13).fill("—").join(" | ")} | ${control === null ? "—" : usd(control)} |`,
		);
		for (const s of severitySummary(rows, exclude, spend)) {
			const dist = (d: Record<string, number>) => ["clean", "P3", "P2", "P1", "unscored"].map((k) => d[k]).join("/");
			out.push(
				`| ${s.model} | ${s.paired} | ${s.verdicts.better} | ${s.verdicts.same} | ${s.verdicts.worse} | ${s.verdicts.mixed} | ${s.verdicts.uncertain} | ${s.verdicts["not comparable"]} | ${dist(s.worst.model)} | ${dist(s.worst.control)} | ${s.scoredPairs} | ${triple(s.totals.model)} | ${triple(s.totals.control)} | ${s.pending.model}/${s.pending.control} | ${s.costPerUnblocked === null ? "—" : usd(s.costPerUnblocked)} |`,
			);
		}
		out.push("");
	}
	return out;
}

/** Severity scoring design, "Filing defects": confirmed defects and pre-existing observations in outputs that were merged or retained. */
export function filingCandidates(rows: LedgerRow[]): string[] {
	const out = ["## Filing candidates", ""];
	const lines: string[] = [];
	for (const r of rows.filter((x) => x.class === "counted" && (x.merged || x.retained))) {
		for (const d of r.defects ?? [])
			if (d.status === "confirmed") lines.push(`- ${r.task} ${r.attempt} ${d.id} ${d.level}: ${d.summary}`);
		for (const p of r.preexisting ?? [])
			lines.push(
				`- ${r.task} ${r.attempt} pre-existing${p.finding === null ? "" : ` (finding ${p.finding})`}: ${p.summary}`,
			);
	}
	return [...out, ...(lines.length ? lines : ["none"]), ""];
}

export function tables(rows: LedgerRow[], spent: { catalog: number; key: number | null }): string {
	const out: string[] = ["## Decisions", ""];
	const severity = rows.some((r) => r.scoreReason !== null || r.score !== null);
	out.push(
		...analysisTable(
			"All valid attempts",
			analyze(rows, () => false),
		),
	);
	out.push(
		...analysisTable(
			"Flagged attempts excluded",
			analyze(rows, (r) => r.flagged),
		),
	);
	out.push(
		...analysisTable(
			"As the person decided",
			analyze(rows, (r) => r.include === false),
		),
	);
	const undecided = rows.filter((r) => valid(r) && r.flagged && r.include === null);
	for (const r of undecided) out.push(`flagged, undecided (kept in "as decided"): ${r.task} attempt ${r.attempt}`);
	if (severity) out.push(...severityTables(rows), ...filingCandidates(rows));

	const v = rows.filter(valid);
	const judged = v.filter((r) => r.workerStop === "settled" && r.checksExit === 0 && r.review === "judged");
	const agree = judged.filter((r) => r.reviewerPass === r.mergeableBlind).length;
	out.push(
		"",
		"## Reviewer continuity",
		"",
		`continuity (round-1 population): agreement ${agree}/${judged.length} (${judged.length ? Math.round((100 * agree) / judged.length) : 0}%)`,
	);
	out.push(
		"",
		"| Reviewer | Person: mergeable | Person: not mergeable |",
		"| --- | --- | --- |",
		...([true, false] as const).map(
			(pass) =>
				`| ${pass ? "Pass" : "Fail"} | ${judged.filter((r) => r.reviewerPass === pass && r.mergeableBlind === true).length} | ${judged.filter((r) => r.reviewerPass === pass && r.mergeableBlind === false).length} |`,
		),
		"",
		`band verdict over all valid attempts: agreement ${v.filter((r) => (r.verdict === "passed") === r.mergeable).length}/${v.length}`,
	);
	for (const r of judged.filter((x) => x.reviewerPass && !x.mergeableBlind))
		out.push(`false pass: ${r.task} attempt ${r.attempt}`);
	for (const r of rows.filter((x) => x.review === "failed"))
		out.push(`reviewer failure: ${r.task} attempt ${r.attempt}`);
	if (severity) out.push(...agreementLines(rows));

	const spend = spending(rows);
	out.push(
		"",
		"## Cost (catalog estimates; every attempt, reruns and stopped sets included)",
		"",
		"| Model | Spent | Mergeable (all valid) | Spent per mergeable |",
		"| --- | --- | --- | --- |",
	);
	for (const model of WORKERS) {
		const ok = v.filter((r) => r.model === model && r.mergeable).length;
		const s = spend.get(model) ?? 0;
		out.push(`| ${model} | ${usd(s)} | ${ok} | ${ok ? usd(s / ok) : "—"} |`);
	}

	out.push("", "## Confounds", "");
	for (const r of rows.filter((x) => x.limitUsd)) out.push(`limit:usd: ${r.task} attempt ${r.attempt} (${r.model})`);
	for (const r of rows.filter((x) => x.flagged))
		out.push(
			`exposure: ${r.task} attempt ${r.attempt}: verdict seen ${r.verdictSeen}, names seen ${r.namesSeen}, person: ${r.include === null ? "undecided" : r.include ? "include" : "exclude"}`,
		);
	out.push(
		"",
		"## Spend",
		"",
		`catalog estimate ${usd(spent.catalog)}; key usage ${spent.key === null ? "unread" : usd(spent.key)}`,
	);
	return out.join("\n");
}
