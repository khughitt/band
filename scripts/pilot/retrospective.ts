// Round 1's retrospective (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Round 1" and "Filing defects"): severity levels drafted from the person's frozen notes,
// checked against the frozen manifest and the committed schema-1 ledger, and reported apart from round 1's frozen
// report. Round 1 was not measured blind, so nothing here changes its outcomes or decisions. Pure: the caller reads files.
import { createHash } from "node:crypto";
import type { Finding } from "../../src/findings.ts";
import { LEVELS, type Level, type LevelCounts, storedLevel } from "../../src/severity.ts";
import { oneLook, perTaskTable } from "./compare.ts";
import type { Manifest } from "./manifest.ts";
import { parsePortableJson } from "./paths.ts";
import { type LedgerRow, filingCandidates, spending, summaryTables } from "./report.ts";
import {
	type Defect,
	type FinalScore,
	type LabelAdjudication,
	type LabelFacts,
	type ReviewerAdjudication,
	type VerificationItem,
	type Where,
	checkCall,
	fields,
	finalScore,
	flag,
	list,
	object,
	oneOf,
	resolution,
	reviewerEntries,
	settle,
	text,
	textOrNull,
	where,
} from "./scoring.ts";

/** One line of round 1's ledger, its `findings` read through the old-label mapping. */
export interface Round1Row {
	attempt: string;
	task: string;
	model: string | null;
	set: string;
	class: string;
	end: string | null;
	checksExit: number | null;
	review: string;
	findings: LevelCounts;
	mergeable: boolean | null;
	merged: boolean;
	include: boolean | null;
	flagged: boolean;
	charge: number;
	/** Recorded in round 1 and required in a ledger row; the retrospective only carries them into its table rows. */
	project: string;
	complexity: string;
	family: string;
	verdictSeen: number;
	namesSeen: number;
	limitUsd: boolean;
}

/** A defect the person's frozen note names, quoted from it. Reviewer-sourced ones arrive as `new` in `reviewer`. */
export interface RetroDefect {
	level: Level;
	status: "confirmed" | "uncertain";
	summary: string;
	where: Where[];
	quote: string;
}
export interface RetroOutput {
	task: string;
	label: string;
	named: "some" | "none";
	retained: boolean;
	defects: RetroDefect[];
	reviewer: ReviewerAdjudication[];
	verification: VerificationItem[];
}
/** `outputs` is keyed by attempt id. */
export interface Retrospective {
	kind: "retrospective";
	round: 1;
	manifestSha256: string;
	spec: string;
	at: string;
	drafted: string | null;
	outputs: Record<string, RetroOutput>;
}

const KEPT = [
	"attempt",
	"task",
	"model",
	"set",
	"class",
	"end",
	"checksExit",
	"review",
	"mergeable",
	"merged",
	"include",
	"flagged",
	"charge",
	"project",
	"complexity",
	"family",
	"verdictSeen",
	"namesSeen",
	"limitUsd",
] as const;
// The committed ledger holds no path reference; decoding a portable line still needs anchors.
const ANCHORS = { projects: {}, state: "/state", home: "/home" };

/** The one schema-1 reader ("Round 1"). It exists only for the retrospective. */
export function readRound1Ledger(jsonl: string): Round1Row[] {
	return jsonl
		.split("\n")
		.filter((line) => line !== "")
		.map((line, n) => {
			const r = parsePortableJson(line, ANCHORS);
			const old = r.findings;
			if ("schema" in r || typeof old !== "object" || old === null || Array.isArray(old))
				throw new Error(`ledger line ${n + 1}: not a schema-1 row`);
			const missing = KEPT.find((k) => !(k in r));
			if (missing) throw new Error(`ledger line ${n + 1}: missing ${missing}`);
			const invalid = (key: string) => new Error(`ledger line ${n + 1}: invalid ${key}`);
			for (const key of ["attempt", "task", "set", "class", "review", "project", "complexity", "family"])
				if (typeof r[key] !== "string") throw invalid(key);
			for (const key of ["model", "end"]) if (r[key] !== null && typeof r[key] !== "string") throw invalid(key);
			for (const key of ["merged", "flagged", "limitUsd"]) if (typeof r[key] !== "boolean") throw invalid(key);
			for (const key of ["mergeable", "include"])
				if (r[key] !== null && typeof r[key] !== "boolean") throw invalid(key);
			if (r.checksExit !== null && !Number.isInteger(r.checksExit)) throw invalid("checksExit");
			for (const key of ["verdictSeen", "namesSeen"])
				if (!Number.isSafeInteger(r[key]) || (r[key] as number) < 0) throw invalid(key);
			if (typeof r.charge !== "number" || !Number.isFinite(r.charge) || r.charge < 0) throw invalid("charge");
			const findings: LevelCounts = { P1: 0, P2: 0, P3: 0 };
			for (const [label, count] of Object.entries(old)) {
				if (!Number.isSafeInteger(count) || count < 0) throw invalid(`findings.${label}`);
				findings[storedLevel(label)] += count;
			}
			return { ...(Object.fromEntries(KEPT.map((k) => [k, r[k]])) as Omit<Round1Row, "findings">), findings };
		});
}

interface Counted {
	task: string;
	label: string;
	row: Round1Row;
	note: string;
	mergeable: boolean;
}

/** The counted outputs of round 1's judged sets, by attempt: each label of a judged task, with its ledger row. */
function countedOutputs(manifest: Manifest, rows: Round1Row[]): Map<string, Counted> {
	const out = new Map<string, Counted>();
	for (const t of manifest.tasks) {
		if (!t.judgment || !t.labels) continue;
		for (const [label, attempt] of Object.entries(t.labels)) {
			const row = rows.find((r) => r.attempt === attempt);
			if (row?.class !== "counted" || row.set !== "judged")
				throw new Error(`${attempt}: the ledger holds no counted output of a judged set for ${t.id} ${label}`);
			const mergeable = t.judgment.mergeable[label];
			if (mergeable === undefined) throw new Error(`${attempt}: ${t.id} records no call for ${label}`);
			out.set(attempt, { task: t.id, label, row, note: t.judgment.note ?? "", mergeable });
		}
	}
	return out;
}

/** "Round 1": a quote must appear in the note up to whitespace; `\s` covers U+00A0. */
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const defectId = (label: string, index: number) => `${label}${index + 1}`;

/**
 * band's facts for one output. Round 1 recorded no uncommitted work, and its reviews only finding counts: one
 * placeholder finding per count, in P1, P2, P3 order (no round-1 review has more than one finding).
 */
function factsOf(row: Round1Row): LabelFacts {
	const review = oneOf(row.review, ["judged", "failed", "not-reached"] as const, `${row.attempt}: review`);
	const placeholders = LEVELS.flatMap((severity) =>
		Array.from(
			{ length: row.findings[severity] },
			(): Finding => ({ severity, file: "", line: null, summary: "", fix: "" }),
		),
	);
	return {
		attempt: row.attempt,
		hasChange: true,
		uncommitted: false,
		checksFailed: row.checksExit !== 0,
		review,
		findings: review === "judged" ? placeholders : null,
		unverified: null,
	};
}

function output(attempt: string, v: unknown, c: Counted): RetroOutput {
	const o = fields(v, attempt, ["task", "label", "named", "retained", "defects", "reviewer", "verification"]);
	if (o.task !== c.task || o.label !== c.label) throw new Error(`${attempt}: is ${c.task} ${c.label} in the manifest`);
	const at = `${attempt} (${c.task} ${c.label})`;
	const named = oneOf(o.named, ["some", "none"] as const, `${at}: named`);
	const retained = flag(o.retained, `${at}: retained`);
	const note = squash(c.note);
	const defects = list(o.defects, `${at}: defects`).map((d, i): RetroDefect => {
		const ref = `${at}: defect ${defectId(c.label, i)}`;
		const x = fields(d, ref, ["level", "status", "summary", "where", "quote"]);
		if (typeof x.quote !== "string" || squash(x.quote) === "") throw new Error(`${ref} has no quote`);
		if (!note.includes(squash(x.quote))) throw new Error(`${ref} quotes text that is not in the note of ${c.task}`);
		return {
			level: oneOf(x.level, LEVELS, `${ref}: level`),
			status: oneOf(x.status, ["confirmed", "uncertain"] as const, `${ref}: status`),
			summary: text(x.summary, `${ref}: summary`),
			where: where(x.where, ref),
			quote: x.quote,
		};
	});
	if ((named === "none") !== (defects.length === 0))
		throw new Error(
			`${at}: named ${named} but lists ${defects.length ? `${defects.length} defect${defects.length > 1 ? "s" : ""}` : "no defect"}`,
		);
	const ids = new Set<string>();
	const verification = list(o.verification, `${at}: verification`).map((x, k): VerificationItem => {
		const item = fields(x, `${at}: verification item ${k}`, ["id", "requirement", "source", "resolution"]);
		const id = text(item.id, `${at}: verification item ${k}: id`);
		if (ids.has(id)) throw new Error(`${at}: verification item ${id} listed twice`);
		ids.add(id);
		return {
			id,
			requirement: text(item.requirement, `${at}: item ${id}: requirement`),
			source: person(item.source, `${at}: item ${id}`),
			resolution: resolution(item.resolution, `${at}: item ${id}: resolution`),
		};
	});
	const facts = factsOf(c.row);
	const blindIds = defects.map((_, i) => defectId(c.label, i));
	const reviewer = reviewerEntries(at, c.label, o.reviewer, facts.findings?.length ?? 0, blindIds);
	const out: RetroOutput = { task: c.task, label: c.label, named, retained, defects, reviewer, verification };
	// The consistency rules' yes rule holds for a frozen yes. A frozen no is not checked: its note need not name its basis, and
	// every count here is a lower bound ("Round 1").
	if (c.mergeable) {
		const { blind, adj } = looks(out, c);
		checkCall(at, true, settle(blind, adj, facts), null, facts);
	}
	return out;
}

/** Round 1's reviewer raised no unverified items (it predates them), so every item is the person's. */
function person(source: unknown, at: string): "person" {
	if (source !== "person")
		throw new Error(`${at}: source must be person; round 1's reviewer raised no unverified items`);
	return source;
}

/** `pilot retrospective <file>`: the annotation, checked against the frozen manifest's bytes and round 1's ledger. */
export function loadRetrospective(
	json: unknown,
	manifestBytes: Buffer,
	manifest: Manifest,
	rows: Round1Row[],
): Retrospective {
	const required = ["kind", "round", "manifestSha256", "spec", "at", "drafted", "outputs"];
	const o = fields(json, "retrospective", required);
	if (o.kind !== "retrospective") throw new Error('retrospective: kind must be "retrospective"');
	if (o.round !== 1 || manifest.round !== 1) throw new Error("retrospective: it annotates round 1 only");
	const sha = createHash("sha256").update(manifestBytes).digest("hex");
	if (o.manifestSha256 !== sha)
		throw new Error(`retrospective: the manifest's SHA256 is ${sha}, not ${String(o.manifestSha256)}`);
	const at = text(o.at, "retrospective: at");
	if (!/^\d{4}-\d{2}-\d{2}T/.test(at) || Number.isNaN(Date.parse(at)))
		throw new Error("retrospective: at must be an ISO timestamp");
	const counted = countedOutputs(manifest, rows);
	const given = object(o.outputs, "retrospective: outputs");
	const outputs: Record<string, RetroOutput> = {};
	for (const [attempt, v] of Object.entries(given)) {
		const c = counted.get(attempt);
		if (!c) throw new Error(`${attempt}: not a counted output of a judged set`);
		outputs[attempt] = output(attempt, v, c);
	}
	for (const attempt of counted.keys())
		if (!(attempt in given)) throw new Error(`${attempt}: missing from the retrospective`);
	return {
		kind: "retrospective",
		round: 1,
		manifestSha256: sha,
		spec: text(o.spec, "retrospective: spec"),
		at,
		drafted: textOrNull(o.drafted, "retrospective: drafted"),
		outputs,
	};
}

/** The defects the output's note names, as the blind look records them. */
const noteDefects = (out: RetroOutput): Defect[] =>
	out.defects.map((d, i) => ({
		id: defectId(out.label, i),
		level: d.level,
		status: d.status,
		summary: d.summary,
		where: d.where,
		evidence: d.quote,
		foundBy: "person",
	}));

/** The output's two looks: its note defects as the blind one, its `reviewer` list as the adjudication. */
function looks(out: RetroOutput, c: Counted) {
	const defects = noteDefects(out);
	const blind = { mergeable: c.mergeable, pending: null, defects, verification: out.verification, preexisting: [] };
	const adj: LabelAdjudication = {
		reviewer: out.reviewer,
		verification: out.verification.map((v) => ({ item: v.id, resolution: v.resolution })),
		revise: [],
		mergeable: c.mergeable,
		mergeableWhy: null,
		pending: null,
		retained: out.retained,
	};
	return { blind, adj };
}

/** The output's final state. */
function scoreOf(out: RetroOutput, c: Counted): FinalScore {
	const { blind, adj } = looks(out, c);
	return finalScore(blind, adj, factsOf(c.row));
}

/** A row for the severity tables, never written: round 1's facts, the retrospective's score, null for the rest. */
function tableRow(row: Round1Row, label: string, s: FinalScore, blindDefects: Defect[]): LedgerRow {
	return {
		schema: 2,
		task: row.task,
		project: row.project,
		complexity: row.complexity,
		set: row.set,
		attempt: row.attempt,
		label,
		model: row.model,
		family: row.family,
		thinking: null,
		base: null,
		end: row.end,
		class: row.class,
		checksExit: row.checksExit,
		// Round 1's ledger kept the exit code alone: a null cannot tell a ceiling, a signal and no checks apart.
		checks: row.checksExit === null ? "not recorded" : `exit ${row.checksExit}`,
		checksFailed: row.checksExit === null ? null : row.checksExit !== 0,
		review: row.review,
		reviewerPass: null,
		reviewer: row.review === "judged" ? row.findings : null,
		unverified: null,
		reviewerModel: null,
		reviewerThinking: null,
		workerStop: null,
		uncommitted: null,
		verdict: null,
		mergeable: s.mergeable,
		mergeableBlind: s.mergeableBlind,
		score: s.score,
		scoreReason: s.scoreReason,
		uncertain: s.uncertain,
		verification: s.verification,
		preexisting: s.preexisting,
		pending: s.pending,
		blockingBlind: s.blockingBlind,
		blockingFinal: s.blockingFinal,
		uncertainBlocking: s.uncertainBlocking,
		reviewerOutcomes: s.reviewer,
		defects: s.defects,
		blindDefects,
		moved: s.moved,
		revisions: s.revisions,
		retained: s.retained,
		merged: row.merged,
		verdictSeen: row.verdictSeen,
		namesSeen: row.namesSeen,
		flagged: row.flagged,
		include: row.include,
		instructions: null,
		tokens: null,
		usd: null,
		workerUsageComplete: null,
		charge: row.charge,
		overshoot: null,
		limitUsd: row.limitUsd,
		wallSeconds: null,
	};
}

/** "Round 1": named for the annotation's date, not the clock, so regenerating it gives the same file. */
export const reportName = (r: Retrospective) =>
	`${r.at.slice(0, 10)}-cheap-model-pilot-round-1-severity-retrospective.md`;

/** Each counted output's final state, by attempt id, in ledger order. */
export function retrospectiveScores(r: Retrospective, manifest: Manifest, rows: Round1Row[]): Map<string, FinalScore> {
	const counted = countedOutputs(manifest, rows);
	const scores = new Map<string, FinalScore>();
	for (const row of rows) {
		const c = counted.get(row.attempt);
		if (!c) continue;
		const out = r.outputs[row.attempt];
		if (!out) throw new Error(`${row.attempt}: missing from the retrospective`);
		scores.set(row.attempt, scoreOf(out, c));
	}
	return scores;
}

/** The retrospective's own report ("Round 1", "Filing defects"); round 1's frozen report is never regenerated. */
export function retrospectiveReport(r: Retrospective, manifest: Manifest, rows: Round1Row[]): string {
	const counted = countedOutputs(manifest, rows);
	const scores = retrospectiveScores(r, manifest, rows);
	const table: LedgerRow[] = [];
	for (const row of rows) {
		const s = scores.get(row.attempt);
		const c = counted.get(row.attempt);
		if (!s || !c) continue;
		table.push(tableRow(row, c.label, s, noteDefects(r.outputs[row.attempt])));
	}
	const drafter =
		r.drafted === null
			? "the person"
			: `${r.drafted}, reading the person's frozen notes; the person did not confirm them in a separate step and may correct any by editing the annotation`;
	return [
		"# Retrospective (round 1, not measured blind)",
		"",
		`Severity levels for round 1's outputs, assigned after the fact (${r.spec} §10). Round 1's manifest, ledger, report and decisions are frozen, and nothing here changes them.`,
		"",
		`- Manifest SHA256: ${r.manifestSha256}`,
		`- Annotated: ${r.at}`,
		`- Levels assigned by: ${drafter}`,
		"",
		"Every count here is a lower bound: round 1 never asked the person to list non-blocking flaws, and its reviewer never used Minor.",
		"",
		"## Per task",
		"",
		...perTaskTable(table),
		"",
		// "What each output records": an output without a score still shows what the person's note names, as one look.
		...oneLook(table),
		"",
		"## Severity summaries",
		"",
		...summaryTables(table, spending(rows)),
		...filingCandidates(table),
	].join("\n");
}
