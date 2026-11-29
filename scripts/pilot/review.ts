// The person's blind packet and their judgment (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md: the question, its scripts/pilot.ts section). Blindness is advisory: crew's task notes name models.
import { collectChange } from "../../src/adapters/tasks/change.ts";
import type { Run } from "../../src/tasks-cli.ts";
import { type AttemptNote, type Judgment, type PilotTask, WORKERS } from "./manifest.ts";
import { type AttemptRecord, summarize, workerModel } from "./records.ts";
import { type LabelFacts, type TreeRef, type VerificationItem, labelFacts } from "./scoring.ts";
import { rng } from "./select.ts";

export const LABELS = ["A", "B", "C", "D"] as const;

export function assignLabels(attemptIds: string[], seed: number): Record<string, string> {
	if (attemptIds.length !== LABELS.length) throw new Error(`a set has four attempts, not ${attemptIds.length}`);
	const next = rng(seed);
	const ids = [...attemptIds];
	for (let i = ids.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[ids[i], ids[j]] = [ids[j], ids[i]];
	}
	return Object.fromEntries(LABELS.map((label, i) => [label, ids[i]]));
}

export interface PacketEntry {
	label: string;
	worktree: string;
	branch: string;
	checksExit: number | null;
	/** How the checks ended, in the words band gives the reviewer. */
	checks: string;
	diffStat: string;
	diff: string;
	uncommitted: boolean;
	matchesReviewed: boolean | null;
	/** The current tree, which a scored step binds to (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Binding to the tree"). */
	head: string;
	uncommittedDigest: string | null;
	workerStop: string | null;
}

/** The diff band reviewed: commits and uncommitted work against the base, compared with the snapshot band recorded. */
export async function packetEntry(label: string, r: AttemptRecord, run: Run): Promise<PacketEntry> {
	const s = summarize(r);
	if (!s.workspace || !s.base) throw new Error(`attempt ${r.id} has no workspace`);
	const ch = await collectChange(s.workspace.path, s.base, run);
	if (!ch.ok) throw new Error(`attempt ${r.id}: ${ch.detail}`);
	const recorded = (r.events.findLast((e) => e.type === "change-after-checks") ??
		r.events.findLast((e) => e.type === "change")) as unknown as
		| { head?: string; uncommittedDigest?: string | null }
		| undefined;
	return {
		label,
		worktree: s.workspace.path,
		branch: s.workspace.branch,
		checksExit: s.checksExit,
		checks: s.checks,
		diffStat: ch.change.diffStat,
		diff: ch.change.diff,
		uncommitted: ch.change.uncommittedDigest !== null,
		matchesReviewed: recorded
			? recorded.head === ch.change.head && (recorded.uncommittedDigest ?? null) === ch.change.uncommittedDigest
			: null,
		head: ch.change.head,
		uncommittedDigest: ch.change.uncommittedDigest,
		workerStop: s.workerStop,
	};
}

/** What a scored step reads of each label: its current tree, whether band last recorded that tree, and band's facts. */
export interface ScoredInputs {
	trees: Record<string, TreeRef>;
	matches: Record<string, boolean | null>;
	facts: Record<string, LabelFacts>;
}
export async function scoredInputs(
	labels: Record<string, string>,
	records: AttemptRecord[],
	run: Run,
): Promise<ScoredInputs> {
	const out: ScoredInputs = { trees: {}, matches: {}, facts: {} };
	for (const [label, id] of Object.entries(labels)) {
		const r = records.find((x) => x.id === id);
		if (!r) throw new Error(`attempt ${id} not found`);
		const e = await packetEntry(label, r, run);
		out.trees[label] = { head: e.head, uncommittedDigest: e.uncommittedDigest };
		out.matches[label] = e.matchesReviewed;
		out.facts[label] = labelFacts(r);
	}
	return out;
}

export function parseJudgment(args: string[], labels: Record<string, string>): Omit<Judgment, "at"> {
	const mergeable: Record<string, boolean> = {};
	let merged: string | null = null;
	let note: string | null = null;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--merged" || a === "--note") {
			if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${a} requires a value`);
			if (a === "--merged") merged = args[++i];
			else note = args[++i];
		} else {
			const m = a.match(/^([A-Z])=(.*)$/);
			if (!m || !(m[1] in labels)) throw new Error(`unknown label in ${a}`);
			if (m[2] !== "yes" && m[2] !== "no") throw new Error(`${a}: judge yes or no, not ${m[2]}`);
			mergeable[m[1]] = m[2] === "yes";
		}
	}
	const missing = Object.keys(labels).filter((label) => !(label in mergeable));
	if (missing.length) throw new Error(`judge every label; missing ${missing.join(", ")}`);
	if (merged !== null && mergeable[merged] !== true)
		throw new Error(`--merged ${merged}: only an attempt judged yes can be merged`);
	return { mergeable, merged, note };
}

export function judgeable(task: PilotTask, counted: AttemptRecord[], notes: AttemptNote[]): string | null {
	if (task.left) return `set stopped: ${task.left.reason}`;
	if (counted.length !== WORKERS.length) return `${counted.length} of ${WORKERS.length} attempts counted`;
	const models = counted.map(workerModel);
	const missing = WORKERS.filter((model) => !models.includes(model));
	if (missing.length) return `counted attempts must include one of each worker models; missing ${missing.join(", ")}`;
	const unaudited = counted.filter((r) => !notes.some((n) => n.attemptId === r.id));
	if (unaudited.length) return `${unaudited.map((r) => r.id).join(", ")} unaudited`;
	const changed = notes.filter(
		(n) =>
			counted.some((r) => r.id === n.attemptId) &&
			(n.instructions.worker === false || n.instructions.reviewer === false),
	);
	if (changed.length) return `instructions differed in ${changed.map((n) => n.attemptId).join(", ")}`;
	return null;
}

export function reveal(labels: Record<string, string>, records: AttemptRecord[]): string[] {
	return Object.entries(labels).map(([label, id]) => {
		const r = records.find((x) => x.id === id);
		if (!r) return `${label}: attempt ${id} not found`;
		const s = summarize(r);
		const review = s.review === "judged" ? `review judged, ${s.reviewerPass ? "pass" : "fail"}` : `review ${s.review}`;
		return `${label}: ${s.model} — ${review}`;
	});
}

/** The reviewer's findings and items by the indices adjudication names, with no models (severity scoring design, "Order"). */
export function findingsView(
	labels: Record<string, string>,
	records: AttemptRecord[],
	person: Record<string, VerificationItem[]>,
): string[] {
	return Object.entries(labels).flatMap(([label, id]) => {
		const r = records.find((x) => x.id === id);
		if (!r) throw new Error(`attempt ${id} not found`);
		const own = person[label];
		if (!own) throw new Error(`${label}: no blind score`);
		const f = labelFacts(r);
		if (!f.findings || !f.unverified) return [`${label}: review ${f.review}`];
		return [
			`${label}: review judged — ${f.findings.length} findings, ${f.unverified.length} unverified`,
			...f.findings.map((x, i) => `  [${i}] ${x.severity} ${x.file}:${x.line ?? "-"} — ${x.summary} (fix: ${x.fix})`),
			...f.unverified.map((u, j) => `  r${j} "${u.requirement}" — evidence: ${u.evidence}`),
			// The person's own items, so adjudication can name them in a reviewer item's `same` (severity scoring design, "Order" and "Adjudication").
			...own.map((v) => `  ${v.id} "${v.requirement}" — ${v.resolution?.kind ?? "open"}`),
		];
	});
}
