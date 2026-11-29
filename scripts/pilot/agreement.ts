// Reviewer agreement under severity scoring (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Reviewer agreement under scoring"). Pure: it reads ledger rows and writes lines.
import { LEVELS, type Level, isBlocking } from "../../src/severity.ts";
import type { LedgerRow } from "./report.ts";
import type { VerificationCounts } from "./scoring.ts";

export interface TrustMeasure {
	agree: number;
	total: number;
	uncertain: number;
}

/** The reviewer's blocking call is a fail; the other side is the person's blocking call. */
const calls = (r: LedgerRow, side: boolean) => (r.reviewerPass === false) === side;

/** The trust bar: the reviewer's call against the adjudicated blocking call. */
export function trust(rows: LedgerRow[]): TrustMeasure {
	const m: TrustMeasure = { agree: 0, total: 0, uncertain: 0 };
	for (const r of rows) {
		if (r.reviewerPass === null || r.blockingFinal === null) continue;
		if (r.uncertainBlocking === true) {
			m.uncertain++;
			continue;
		}
		m.total++;
		if (calls(r, r.blockingFinal)) m.agree++;
	}
	return m;
}

/** Descriptive only: the reviewer's call against the person's blind blocking call. */
export function blindAgreement(rows: LedgerRow[]): { agree: number; total: number } {
	const m = { agree: 0, total: 0 };
	for (const r of rows) {
		if (r.reviewerPass === null || r.blockingBlind === null) continue;
		m.total++;
		if (calls(r, r.blockingBlind)) m.agree++;
	}
	return m;
}

const byLevel = <T>(init: () => T): Record<Level, T> => ({ P1: init(), P2: init(), P3: init() });

export function perLevel(rows: LedgerRow[]): {
	precision: Record<Level, [number, number]>;
	uncertainFindings: Record<Level, number>;
	recall: Record<Level, [number, number]>;
	confusion: Record<Level, Record<Level, number>>;
	personRecall: [number, number];
} {
	const precision = byLevel<[number, number]>(() => [0, 0]);
	const uncertainFindings = byLevel(() => 0);
	const recall = byLevel<[number, number]>(() => [0, 0]);
	const confusion = byLevel(() => byLevel(() => 0));
	const personRecall: [number, number] = [0, 0];
	for (const r of rows) {
		if (r.score === null) continue;
		for (const o of r.reviewerOutcomes ?? []) {
			if (o.uncertain) {
				uncertainFindings[o.level]++;
				continue;
			}
			precision[o.level][1]++;
			if (o.confirmed.length > 0) precision[o.level][0]++;
			for (const l of o.confirmed) confusion[o.level][l]++;
		}
		for (const d of r.defects ?? []) {
			if (d.status !== "confirmed") continue;
			recall[d.level][1]++;
			if (d.foundBy === "reviewer" || d.matchedBy.length > 0) recall[d.level][0]++;
			personRecall[1]++;
			if (d.foundBy === "person") personRecall[0]++;
		}
	}
	return { precision, uncertainFindings, recall, confusion, personRecall };
}

const pct = (a: number, t: number) => (t ? Math.round((100 * a) / t) : 0);
const frac = ([a, t]: [number, number]) => `${a}/${t} (${pct(a, t)}%)`;

const KINDS = ["open", "established", "substitute", "waived"] as const;

/** The report's agreement block, rendered after the continuity row on scored rounds. */
export function agreementLines(rows: LedgerRow[]): string[] {
	const t = trust(rows);
	const b = blindAgreement(rows);
	const p = perLevel(rows);
	const out = [
		"",
		`trust (against adjudicated defects): ${t.agree}/${t.total} (${pct(t.agree, t.total)}%); uncertain ${t.uncertain}`,
		`blind agreement (descriptive): ${b.agree}/${b.total} (${pct(b.agree, b.total)}%)`,
		"",
		"| Level | Reviewer precision | Uncertain findings | Reviewer recall |",
		"| --- | --- | --- | --- |",
		...LEVELS.map((l) => `| ${l} | ${frac(p.precision[l])} | ${p.uncertainFindings[l]} | ${frac(p.recall[l])} |`),
		"",
		`person recall: ${frac(p.personRecall)}`,
		"",
		"| Reviewer level \\ Adjudicated | P1 | P2 | P3 |",
		"| --- | --- | --- | --- |",
		...LEVELS.map((l) => `| ${l} | ${LEVELS.map((a) => p.confusion[l][a]).join(" | ")} |`),
		"",
	];
	const scored = rows
		.filter((r) => r.score !== null)
		.map((r) => {
			if (r.verification === null)
				throw new Error(`${r.task} ${r.attempt}: a scored output carries no verification counts`);
			return r.verification;
		});
	// E is the person's items not waived; the reviewer is measured by the part of E it missed.
	const sum = (source: keyof VerificationCounts, k: (typeof KINDS)[number]) =>
		scored.reduce((n, v) => n + v[source][k], 0);
	const counts = (source: keyof VerificationCounts, kinds: readonly (typeof KINDS)[number][] = KINDS) =>
		kinds.map((k) => `${k} ${sum(source, k)}`).join(", ");
	const inE = KINDS.filter((k) => k !== "waived");
	const total = (source: keyof VerificationCounts) => inE.reduce((n, k) => n + sum(source, k), 0);
	out.push(
		`verification, reviewer's items: ${counts("reviewer")}`,
		`verification, reviewer's items outside E: ${counts("outside")}`,
		`verification, expected set E (person's items, waived aside): ${counts("person", inE)}`,
		`verification, person's waived items: ${sum("person", "waived")}`,
		`verification, E missed by the reviewer: ${total("missed")}/${total("person")} (${pct(total("missed"), total("person"))}%); ${counts("missed", inE)}`,
	);
	for (const r of rows)
		if (r.blockingBlind !== null && r.blockingFinal !== null && r.blockingBlind !== r.blockingFinal)
			out.push(blockingMove(r));
	for (const r of rows)
		if (r.moved !== null)
			out.push(
				`mergeable call moved: ${r.task} ${r.attempt}: ${call(r, r.mergeableBlind)} → ${call(r, r.mergeable)}: ${r.moved}`,
			);
	return out;
}

function call(r: LedgerRow, value: boolean | null): string {
	if (value === null) throw new Error(`${r.task} ${r.attempt}: a moved call has no recorded value`);
	return value ? "yes" : "no";
}

/**
 * An output whose blocking call changed between the blind and the adjudicated look, with what moved it: the
 * reviewer's blockers the person confirmed, and the person's revisions of their blind defects.
 */
function blockingMove(r: LedgerRow): string {
	const found = (r.defects ?? [])
		.filter((d) => d.foundBy === "reviewer" && d.status === "confirmed" && isBlocking(d.level))
		.map((d) => `${d.id} ${d.level}`);
	const revised = (r.revisions ?? []).map(
		(v) => `${v.defect} ${"withdraw" in v ? "withdrawn" : "level" in v ? `to ${v.level}` : "confirmed"} (${v.why})`,
	);
	if (!found.length && !revised.length)
		throw new Error(
			`${r.task} ${r.attempt}: the blocking call moved with neither a confirmed reviewer P1 or P2 nor a revision`,
		);
	return [
		`blocking call moved: ${r.task} ${r.attempt}: ${call(r, r.blockingBlind)} → ${call(r, r.blockingFinal)}`,
		...(found.length ? [`found by the reviewer and confirmed: ${found.join(", ")}`] : []),
		...(revised.length ? [`revised: ${revised.join(", ")}`] : []),
	].join("; ");
}
