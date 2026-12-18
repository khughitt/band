// The severity scoring model (records band/docs/specs/2026-10-18-severity-scoring-design.md: findings,
// verification, the person's steps from binding to the tree through file shapes, and what each output records):
// the person's blind scores, their adjudication of the reviewer, and each output's final state.
// Pure: no git, no file I/O, no clock.
import type { Finding, Unverified } from "../../src/findings.ts";
import { LEVELS, type Level, type LevelCounts, countLevels, isBlocking } from "../../src/severity.ts";
import { type AttemptRecord, reviewRecord, summarize } from "./records.ts";

export interface Where {
	file: string;
	line: number | null;
}
export interface Defect {
	id: string;
	level: Level;
	status: "confirmed" | "uncertain";
	summary: string;
	where: Where[];
	evidence: string;
	foundBy: "person" | "reviewer";
}
export interface Resolution {
	kind: "established" | "substitute" | "waived";
	detail: string;
}
export interface VerificationItem {
	id: string;
	requirement: string;
	source: "person" | "reviewer";
	resolution: Resolution | null;
}
export interface TreeRef {
	head: string;
	uncommittedDigest: string | null;
}
export interface Pending {
	defects: string[];
	why: string;
}
type Observation = { summary: string; where: Where[] };
/** A pre-existing observation in the final state; `finding` is the reviewer finding's index, null for the person's. */
export type FinalObservation = Observation & { finding: number | null };

/** band's facts about one labelled output ("What one finding is", item 5; "What each output records"): recorded apart from findings. */
export interface LabelFacts {
	attempt: string;
	/** This and `uncommitted` are null when band recorded no change snapshot: never read as no change. */
	hasChange: boolean | null;
	uncommitted: boolean | null;
	checksFailed: boolean;
	review: "judged" | "failed" | "not-reached";
	findings: Finding[] | null;
	unverified: Unverified[] | null;
}

export function labelFacts(r: AttemptRecord): LabelFacts {
	const s = summarize(r);
	const judged = s.review === "judged" ? reviewRecord(r) : null;
	return {
		attempt: r.id,
		hasChange: s.hasChange,
		uncommitted: s.uncommitted,
		checksFailed: s.checksFailed === true,
		review: s.review,
		findings: judged?.findings ?? null,
		unverified: judged?.unverified ?? null,
	};
}

export interface BlindScore {
	attempt: string;
	tree: TreeRef;
	mergeable: boolean;
	pending: Pending | null;
	defects: Defect[];
	verification: VerificationItem[];
	preexisting: Observation[];
}
export type ReviewerAdjudication = { finding: number } & (
	| { defects: string[] }
	| { new: Defect }
	| { rejected: string }
	| { preexisting: string }
);
export type DefectRevision = { defect: string; why: string } & (
	| { level: Level }
	| { withdraw: true }
	| { status: "confirmed" }
);
export interface LabelAdjudication {
	reviewer: ReviewerAdjudication[];
	/** `same`: the person's items a reviewer item states ("Adjudication"); absent when it names none. */
	verification: { item: string; resolution: Resolution | null; same?: string[] }[];
	revise: DefectRevision[];
	mergeable: boolean;
	mergeableWhy: string | null;
	pending: Pending | null;
	/** An unmerged output the person keeps ("Filing defects"). */
	retained: boolean;
}
export interface Adjudication {
	at: string;
	drafted: string | null;
	labels: Record<string, LabelAdjudication>;
}
/**
 * Each a tally by resolution ("What each output records", "Reviewer agreement under scoring"). The expected set E is the person's items not waived. `missed`: the items of E
 * no reviewer item names through `same`. `outside`: the reviewer's items that name no item of E.
 */
export type VerificationCounts = Record<
	"person" | "reviewer" | "missed" | "outside",
	Record<"open" | "established" | "substitute" | "waived", number>
>;
export interface ReviewerOutcome {
	level: Level;
	adjudication: "defects" | "new" | "rejected" | "preexisting";
	confirmed: Level[];
	uncertain: boolean;
}
/** `matchedBy`: the reviewer finding indices adjudicated onto the defect. */
export type FinalDefect = Defect & { matchedBy: number[] };
export interface FinalScore {
	score: LevelCounts | null;
	scoreReason: "no change" | "review failed" | "not reviewed" | "not adjudicated" | "set not judged" | null;
	uncertain: LevelCounts;
	verification: VerificationCounts;
	preexisting: FinalObservation[];
	mergeableBlind: boolean | null;
	mergeable: boolean | null;
	pending: boolean;
	blockingBlind: boolean | null;
	blockingFinal: boolean | null;
	uncertainBlocking: boolean;
	reviewer: ReviewerOutcome[] | null;
	defects: FinalDefect[];
	/** The adjudication's `mergeableWhy`: set only when the mergeable call changed. */
	moved: string | null;
	/** The person's revisions of their blind defects; null until adjudication (reviewer agreement's record of moved calls). */
	revisions: DefectRevision[] | null;
	retained: boolean;
}

const ADJUDICATIONS = ["defects", "new", "rejected", "preexisting"] as const;
const REVISIONS = ["level", "withdraw", "status"] as const;
const KINDS = ["established", "substitute", "waived"] as const;

// The files are written by a person or a drafter: every shape is checked, and unknown fields are refused.
type Obj = Record<string, unknown>;
export function object(v: unknown, at: string): Obj {
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${at}: expected an object`);
	return v as Obj;
}
export function fields(v: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Obj {
	const o = object(v, at);
	for (const k of Object.keys(o))
		if (!required.includes(k) && !optional.includes(k)) throw new Error(`${at}: unknown field ${k}`);
	for (const k of required) if (!(k in o)) throw new Error(`${at}: missing ${k}`);
	return o;
}
export function text(v: unknown, at: string): string {
	if (typeof v !== "string" || v.trim() === "") throw new Error(`${at}: expected text`);
	return v;
}
export const textOrNull = (v: unknown, at: string) => (v === null ? null : text(v, at));
export function flag(v: unknown, at: string): boolean {
	if (typeof v !== "boolean") throw new Error(`${at}: expected true or false`);
	return v;
}
export function list(v: unknown, at: string): unknown[] {
	if (!Array.isArray(v)) throw new Error(`${at}: expected a list`);
	return v;
}
export function oneOf<T extends string>(v: unknown, values: readonly T[], at: string): T {
	if (!values.includes(v as T)) throw new Error(`${at}: expected one of ${values.join(", ")}`);
	return v as T;
}

export function where(v: unknown, at: string): Where[] {
	return list(v, `${at}: where`).map((w) => {
		const o = fields(w, `${at}: where`, ["file", "line"]);
		if (o.line !== null && !(Number.isInteger(o.line) && (o.line as number) > 0))
			throw new Error(`${at}: where: line must be a positive integer or null`);
		return { file: text(o.file, `${at}: where: file`), line: o.line as number | null };
	});
}
function defect(v: unknown, at: string, id: string, foundBy: Defect["foundBy"]): Defect {
	const o = fields(v, at, ["level", "status", "summary", "where", "evidence"]);
	return {
		id,
		level: oneOf(o.level, LEVELS, `${at}: level`),
		status: oneOf(o.status, ["confirmed", "uncertain"] as const, `${at}: status`),
		summary: text(o.summary, `${at}: summary`),
		where: where(o.where, at),
		evidence: text(o.evidence, `${at}: evidence`),
		foundBy,
	};
}
export function resolution(v: unknown, at: string): Resolution | null {
	if (v === null) return null;
	const o = fields(v, at, ["kind", "detail"]);
	return { kind: oneOf(o.kind, KINDS, `${at}: kind`), detail: text(o.detail, `${at}: detail`) };
}
function pendingOf(v: unknown, label: string): Pending | null {
	if (v === undefined || v === null) return null;
	const o = fields(v, `${label}: pending`, ["defects", "why"]);
	const defects = list(o.defects, `${label}: pending: defects`).map((d) => text(d, `${label}: pending: defects`));
	if (defects.length === 0) throw new Error(`${label}: pending names no defect`);
	return { defects, why: text(o.why, `${label}: pending: why`) };
}
/** Every label of the set appears in the file, and no other. */
function covered(v: unknown, set: Record<string, unknown>, file: string): Obj {
	const labels = object(v, `${file}: labels`);
	for (const label of Object.keys(labels))
		if (!Object.hasOwn(set, label)) throw new Error(`${label}: not a label of this set`);
	for (const label of Object.keys(set))
		if (!Object.hasOwn(labels, label)) throw new Error(`${label}: missing from the ${file}`);
	return labels;
}

const blocking = (d: Defect) => d.status === "confirmed" && isBlocking(d.level);
const open = (items: VerificationItem[]) => items.filter((i) => i.resolution === null).map((i) => i.id);

/** "Consistency rules": what a no can rest on. The uncertain P1/P2 defects a pending no names are kept apart from the rest. */
function grounds(defects: Defect[], openItems: string[], pending: Pending | null, f: LabelFacts) {
	const other = [
		...defects.filter(blocking).map((d) => d.id),
		...(f.uncommitted ? ["uncommitted work"] : []),
		...(f.checksFailed ? ["failed checks"] : []),
		...openItems,
		...(f.hasChange === false ? ["no change"] : []),
	];
	const named = (pending?.defects ?? []).filter((id) =>
		defects.some((d) => d.id === id && d.status === "uncertain" && isBlocking(d.level)),
	);
	return { other, named };
}

/**
 * "Consistency rules" on the state a step leaves. Failing checks never refuse a yes: the change may not have caused them. Round 1's
 * retrospective checks its frozen yes calls by it too ("Round 1").
 */
export function checkCall(label: string, mergeable: boolean, s: State, pending: Pending | null, f: LabelFacts): void {
	if (mergeable) {
		const against = [
			...s.defects.filter(blocking).map((d) => `a confirmed ${d.level} (${d.id})`),
			...(f.uncommitted ? ["uncommitted work"] : []),
			...open(s.items).map((id) => `open verification item ${id}`),
			...(f.hasChange === null || f.uncommitted === null ? ["change not recorded"] : []),
			...(f.hasChange === false ? ["no change"] : []),
		];
		if (against.length) throw new Error(`${label}: mergeable yes with ${against.join(", ")}`);
		return;
	}
	const g = grounds(s.defects, open(s.items), pending, f);
	if (!g.other.length && !g.named.length)
		throw new Error(
			`${label}: mergeable no needs a basis: a confirmed P1 or P2, a pending uncertain P1 or P2, uncommitted work, failed checks, an open verification item or no change`,
		);
}

function checkPending(label: string, mergeable: boolean, p: Pending, s: State): void {
	if (mergeable) throw new Error(`${label}: pending is recorded only with a no`);
	for (const id of p.defects) {
		const d = s.defects.find((x) => x.id === id);
		if (!d) throw new Error(`${label}: pending names ${s.withdrawn.has(id) ? "withdrawn" : "unknown"} defect ${id}`);
		if (d.status !== "uncertain")
			throw new Error(`${label}: pending defect ${id} is confirmed; a pending no names uncertain defects only`);
		if (!isBlocking(d.level))
			throw new Error(`${label}: pending defect ${id} is ${d.level}; only an uncertain P1 or P2 supports a no`);
	}
}

export interface State {
	defects: FinalDefect[];
	withdrawn: Set<string>;
	items: VerificationItem[];
}

/** The state a label is left in: blind defects with their revisions applied, the reviewer's new ones, and every item. */
export function settle(
	blind: { defects: Defect[]; verification: VerificationItem[] } | null,
	adj: LabelAdjudication | null,
	f: LabelFacts,
): State {
	const revised = new Map((blind?.defects ?? []).map((d) => [d.id, { ...d }]));
	const withdrawn = new Set<string>();
	for (const r of adj?.revise ?? []) {
		const d = revised.get(r.defect);
		if (!d) throw new Error(`revision of unknown defect ${r.defect}`);
		if ("withdraw" in r) withdrawn.add(r.defect);
		else if ("level" in r) d.level = r.level;
		else d.status = r.status;
	}
	const entries = adj?.reviewer ?? [];
	const added = entries.flatMap((e) => ("new" in e ? [e.new] : []));
	const matchedBy = (id: string) =>
		entries
			.filter((e) => ("defects" in e && e.defects.includes(id)) || ("new" in e && e.new.id === id))
			.map((e) => e.finding)
			.sort((a, b) => a - b);
	const defects = [...revised.values(), ...added]
		.filter((d) => !withdrawn.has(d.id))
		.map((d) => ({ ...d, matchedBy: matchedBy(d.id) }));
	// The reviewer's items stay open until adjudication resolves them.
	const raised = (f.unverified ?? []).map(
		(u, i): VerificationItem => ({ id: `r${i}`, requirement: u.requirement, source: "reviewer", resolution: null }),
	);
	const resolved = new Map((adj?.verification ?? []).map((v) => [v.item, v.resolution]));
	const items = [...(blind?.verification ?? []), ...raised].map((v) =>
		resolved.has(v.id) ? { ...v, resolution: resolved.get(v.id) ?? null } : v,
	);
	return { defects, withdrawn, items };
}

/** `pilot judge --file`: the person's blind call for every label ("Order" step 2, "File shapes"). */
export function parseBlind(
	input: unknown,
	facts: Record<string, LabelFacts>,
	trees: Record<string, TreeRef>,
): { note: string | null; drafted: string | null; scores: Record<string, BlindScore> } {
	const o = fields(input, "judgment", ["drafted", "note", "labels"]);
	const labels = covered(o.labels, facts, "judgment");
	const scores: Record<string, BlindScore> = {};
	for (const [label, f] of Object.entries(facts)) {
		const tree = trees[label];
		if (!tree) throw new Error(`${label}: no recorded tree`);
		const l = fields(labels[label], label, ["mergeable", "defects", "verification", "preexisting"], ["pending"]);
		const defects = list(l.defects, `${label}: defects`).map((d, i) =>
			defect(d, `${label}: defect ${label}${i + 1}`, `${label}${i + 1}`, "person"),
		);
		const verification = list(l.verification, `${label}: verification`).map((v, i): VerificationItem => {
			const at = `${label}: item p${i}`;
			const x = fields(v, at, ["requirement", "resolution"]);
			const requirement = text(x.requirement, `${at}: requirement`);
			return { id: `p${i}`, requirement, source: "person", resolution: resolution(x.resolution, `${at}: resolution`) };
		});
		const preexisting = list(l.preexisting, `${label}: preexisting`).map((p, i) => {
			const at = `${label}: preexisting ${i}`;
			const x = fields(p, at, ["summary", "where"]);
			return { summary: text(x.summary, `${at}: summary`), where: where(x.where, at) };
		});
		const mergeable = flag(l.mergeable, `${label}: mergeable`);
		const pending = pendingOf(l.pending, label);
		const s: State = {
			defects: defects.map((d) => ({ ...d, matchedBy: [] })),
			withdrawn: new Set(),
			items: verification,
		};
		if (pending) checkPending(label, mergeable, pending, s);
		checkCall(label, mergeable, s, pending, f);
		scores[label] = { attempt: f.attempt, tree, mergeable, pending, defects, verification, preexisting };
	}
	return { note: textOrNull(o.note, "judgment: note"), drafted: textOrNull(o.drafted, "judgment: drafted"), scores };
}

function revision(label: string, v: unknown, blind: BlindScore, prior: DefectRevision[]): DefectRevision {
	const x = fields(v, `${label}: revision`, ["defect", "why"], REVISIONS);
	const id = text(x.defect, `${label}: revision: defect`);
	const d = blind.defects.find((y) => y.id === id);
	if (!d) throw new Error(`${label}: revise names unknown defect ${id}`);
	const at = `${label}: revision of ${id}`;
	const kinds = REVISIONS.filter((k) => k in x);
	if (kinds.length !== 1) throw new Error(`${at} needs exactly one of ${REVISIONS.join(", ")}`);
	const kind = kinds[0];
	const same = prior.filter((r) => r.defect === id);
	if (same.some((r) => kind in r)) throw new Error(`${at}: a second ${kind} revision`);
	if (same.length && (kind === "withdraw" || same.some((r) => "withdraw" in r)))
		throw new Error(`${at}: a withdrawn defect takes no other revision`);
	const why = text(x.why, `${at}: why`);
	if (kind === "withdraw") {
		if (x.withdraw !== true) throw new Error(`${at}: withdraw must be true`);
		return { defect: id, why, withdraw: true };
	}
	if (kind === "level") {
		const level = oneOf(x.level, LEVELS, `${at}: level`);
		if (level === d.level) throw new Error(`${at}: ${id} is already ${level}`);
		return { defect: id, why, level };
	}
	if (x.status !== "confirmed") throw new Error(`${at}: status can only become confirmed`);
	if (d.status === "confirmed") throw new Error(`${at}: ${id} is already confirmed`);
	return { defect: id, why, status: "confirmed" };
}

/**
 * Every reviewer finding adjudicated exactly once ("Adjudication"), each `defects:` naming a known defect. `at` prefixes the
 * messages; a `new` defect continues the label's ids after the blind ones.
 */
export function reviewerEntries(
	at: string,
	label: string,
	v: unknown,
	findings: number,
	blindIds: string[],
): ReviewerAdjudication[] {
	const seen = new Set<number>();
	let next = blindIds.length;
	const reviewer = list(v, `${at}: reviewer`).map((e, k): ReviewerAdjudication => {
		const x = fields(e, `${at}: reviewer entry ${k}`, ["finding"], ADJUDICATIONS);
		const i = x.finding as number;
		if (!Number.isInteger(i)) throw new Error(`${at}: reviewer entry ${k}: finding must be an index`);
		const ref = `${at}: reviewer finding ${i}`;
		if (i < 0 || i >= findings) throw new Error(`${ref} does not exist; the review has ${findings}`);
		if (seen.has(i)) throw new Error(`${ref} adjudicated twice`);
		seen.add(i);
		const kinds = ADJUDICATIONS.filter((key) => key in x);
		if (kinds.length !== 1) throw new Error(`${ref} needs exactly one of ${ADJUDICATIONS.join(", ")}`);
		if (kinds[0] === "defects") {
			const ids = list(x.defects, `${ref}: defects`).map((d) => text(d, `${ref}: defects`));
			if (!ids.length) throw new Error(`${ref} names no defect`);
			return { finding: i, defects: ids };
		}
		if (kinds[0] === "new") return { finding: i, new: defect(x.new, `${ref}: new`, `${label}${++next}`, "reviewer") };
		if (kinds[0] === "rejected") return { finding: i, rejected: text(x.rejected, `${ref}: rejected`) };
		return { finding: i, preexisting: text(x.preexisting, `${ref}: preexisting`) };
	});
	for (let i = 0; i < findings; i++) if (!seen.has(i)) throw new Error(`${at}: reviewer finding ${i} not adjudicated`);
	const known = new Set([...blindIds, ...reviewer.flatMap((e) => ("new" in e ? [e.new.id] : []))]);
	for (const e of reviewer)
		for (const id of "defects" in e ? e.defects : [])
			if (!known.has(id)) throw new Error(`${at}: reviewer finding ${e.finding} names unknown defect ${id}`);
	return reviewer;
}

/** A reviewer item's `same` ("Adjudication"): the label's own person items, each once, at least one. */
function same(at: string, v: unknown, own: string[]): string[] {
	const ids = list(v, `${at}: same`).map((id) => text(id, `${at}: same`));
	if (!ids.length) throw new Error(`${at}: same names no item`);
	ids.forEach((id, i) => {
		if (!own.includes(id)) throw new Error(`${at}: same names ${id}, which is not one of the person's items`);
		if (ids.indexOf(id) !== i) throw new Error(`${at}: same names ${id} twice`);
	});
	return ids;
}

function adjudicateLabel(label: string, v: unknown, blind: BlindScore | undefined, f: LabelFacts): LabelAdjudication {
	if (!blind) throw new Error(`${label}: not judged blind`);
	const required = ["reviewer", "verification", "revise", "mergeable", "mergeableWhy"];
	const l = fields(v, label, required, ["pending", "retained"]);
	const revise: DefectRevision[] = [];
	for (const r of list(l.revise, `${label}: revise`)) revise.push(revision(label, r, blind, revise));

	const blindIds = blind.defects.map((d) => d.id);
	const reviewer = reviewerEntries(label, label, l.reviewer, (f.findings ?? []).length, blindIds);
	const withdrawn = new Set(revise.filter((r) => "withdraw" in r).map((r) => r.defect));
	for (const e of reviewer)
		for (const id of "defects" in e ? e.defects : [])
			if (withdrawn.has(id)) throw new Error(`${label}: reviewer finding ${e.finding} names withdrawn defect ${id}`);

	const raised = (f.unverified ?? []).map((_, i) => `r${i}`);
	const own = blind.verification.map((x) => x.id);
	const items = new Set([...own, ...raised]);
	const resolved = new Set<string>();
	const verification = list(l.verification, `${label}: verification`).map((e, k) => {
		const x = fields(e, `${label}: verification entry ${k}`, ["item", "resolution"], ["same"]);
		const item = text(x.item, `${label}: verification entry ${k}: item`);
		if (!items.has(item)) throw new Error(`${label}: unknown verification item ${item}`);
		if (resolved.has(item)) throw new Error(`${label}: verification item ${item} resolved twice`);
		resolved.add(item);
		const entry = { item, resolution: resolution(x.resolution, `${label}: item ${item}: resolution`) };
		if (!("same" in x)) return entry;
		if (!raised.includes(item)) throw new Error(`${label}: verification item ${item}: only a reviewer item takes same`);
		return { ...entry, same: same(`${label}: reviewer item ${item}`, x.same, own) };
	});
	const unresolved = raised.find((id) => !resolved.has(id));
	if (unresolved) throw new Error(`${label}: reviewer item ${unresolved} not adjudicated`);

	const mergeable = flag(l.mergeable, `${label}: mergeable`);
	const mergeableWhy = textOrNull(l.mergeableWhy, `${label}: mergeableWhy`);
	if (mergeable !== blind.mergeable && mergeableWhy === null)
		throw new Error(`${label}: the final call differs from the blind call; give mergeableWhy`);
	if (mergeable === blind.mergeable && mergeableWhy !== null)
		throw new Error(`${label}: mergeableWhy is given but the call did not change`);
	const pending = pendingOf(l.pending, label);
	const retained = l.retained === undefined ? false : flag(l.retained, `${label}: retained`);
	const adj: LabelAdjudication = { reviewer, verification, revise, mergeable, mergeableWhy, pending, retained };
	const s = settle(blind, adj, f);
	if (pending) checkPending(label, mergeable, pending, s);
	// Without a new pending the blind one stands; once every defect it names is settled, the no needs another basis.
	checkCall(label, mergeable, s, pending ?? blind.pending, f);
	return adj;
}

/** `pilot adjudicate --file`: every reviewer finding and item, the revisions and the final call ("Adjudication", "File shapes"). */
export function parseAdjudication(
	input: unknown,
	blind: Record<string, BlindScore>,
	facts: Record<string, LabelFacts>,
	at: string,
): Adjudication {
	const o = fields(input, "adjudication", ["drafted", "labels"]);
	const labels = covered(o.labels, facts, "adjudication");
	const out: Record<string, LabelAdjudication> = {};
	for (const [label, f] of Object.entries(facts)) out[label] = adjudicateLabel(label, labels[label], blind[label], f);
	return { at, drafted: textOrNull(o.drafted, "adjudication: drafted"), labels: out };
}

function finding(facts: LabelFacts, i: number): Finding {
	const f = facts.findings?.[i];
	if (!f) throw new Error(`${facts.attempt}: reviewer finding ${i} is not in the review`);
	return f;
}

function outcome(f: Finding, i: number, adj: LabelAdjudication, defects: Defect[]): ReviewerOutcome {
	const e = adj.reviewer.find((x) => x.finding === i);
	if (!e) throw new Error(`reviewer finding ${i} not adjudicated`);
	const ids = "defects" in e ? e.defects : "new" in e ? [e.new.id] : [];
	const linked = defects.filter((d) => ids.includes(d.id));
	return {
		level: f.severity,
		adjudication: "defects" in e ? "defects" : "new" in e ? "new" : "rejected" in e ? "rejected" : "preexisting",
		confirmed: linked.filter((d) => d.status === "confirmed").map((d) => d.level),
		uncertain: linked.length > 0 && linked.every((d) => d.status === "uncertain"),
	};
}

/** Why an output has no score ("What each output records"), or null when the reviewer and the person both judged it. */
function unscored(blind: boolean, adj: boolean, facts: LabelFacts): FinalScore["scoreReason"] {
	// No change snapshot was recorded, so nothing followed it: no checks and no review.
	if (facts.hasChange === null) return "not reviewed";
	if (!facts.hasChange) return "no change";
	if (facts.review !== "judged") return facts.review === "failed" ? "review failed" : "not reviewed";
	if (!blind) return "set not judged";
	return adj ? null : "not adjudicated";
}

/** One output's final severity state ("What each output records"). A score exists only when both looks judged the same revision. */
export function finalScore(
	blind: Omit<BlindScore, "attempt" | "tree"> | null,
	adj: LabelAdjudication | null,
	facts: LabelFacts,
): FinalScore {
	const s = settle(blind, adj, facts);
	const uncertain = s.defects.filter((d) => d.status === "uncertain");
	const scoreReason = unscored(blind !== null, adj !== null, facts);
	const score =
		scoreReason === null ? countLevels(s.defects.filter((d) => d.status === "confirmed").map((d) => d.level)) : null;
	const tally = () => ({ open: 0, established: 0, substitute: 0, waived: 0 });
	const verification: VerificationCounts = { person: tally(), reviewer: tally(), missed: tally(), outside: tally() };
	// E is read from the settled items: a person item waived at adjudication leaves it.
	const expected = new Set(
		s.items.filter((v) => v.source === "person" && v.resolution?.kind !== "waived").map((v) => v.id),
	);
	const links = new Map((adj?.verification ?? []).map((e) => [e.item, e.same ?? []]));
	const named = new Set([...links.values()].flat());
	for (const v of s.items) {
		const kind = v.resolution?.kind ?? "open";
		verification[v.source][kind]++;
		if (expected.has(v.id) && !named.has(v.id)) verification.missed[kind]++;
		if (v.source === "reviewer" && !(links.get(v.id) ?? []).some((id) => expected.has(id)))
			verification.outside[kind]++;
	}
	// "Filing defects", ruling R26: a reviewer finding is filed by its own summary, the person's reason beside it; round 1's
	// placeholder findings carry no text, so there the reason stands alone.
	const preexisting: FinalObservation[] = [
		...(blind?.preexisting ?? []).map((p) => ({ ...p, finding: null })),
		...(adj?.reviewer ?? []).flatMap((e) => {
			if (!("preexisting" in e)) return [];
			const f = finding(facts, e.finding);
			const summary = f.summary.trim() === "" ? e.preexisting : `${f.summary} (${e.preexisting})`;
			return [{ summary, where: [{ file: f.file, line: f.line }], finding: e.finding }];
		}),
	];
	// A no that rests only on uncertain defects is pending ("Consistency rules", "What each output records").
	const call = adj ? adj.mergeable : (blind?.mergeable ?? null);
	const g = grounds(s.defects, open(s.items), adj?.pending ?? blind?.pending ?? null, facts);
	const pending = call === false && g.named.length > 0 && g.other.length === 0;
	const blockingFinal = score ? score.P1 + score.P2 > 0 : null;
	return {
		score,
		scoreReason,
		uncertain: countLevels(uncertain.map((d) => d.level)),
		verification,
		preexisting,
		mergeableBlind: blind?.mergeable ?? null,
		mergeable: adj?.mergeable ?? null,
		pending,
		blockingBlind: blind ? blind.defects.some(blocking) : null,
		blockingFinal,
		// "Reviewer agreement under scoring": the call depends on uncertain defects only while no confirmed P1 or P2 already makes it blocking.
		uncertainBlocking: pending || (blockingFinal === false && uncertain.some((d) => isBlocking(d.level))),
		reviewer: adj && facts.findings ? facts.findings.map((f, i) => outcome(f, i, adj, s.defects)) : null,
		defects: s.defects,
		moved: adj?.mergeableWhy ?? null,
		revisions: adj?.revise ?? null,
		retained: adj?.retained ?? false,
	};
}
