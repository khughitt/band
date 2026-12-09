// The pilot's one piece of state (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, its scripts/pilot.ts section): committed, written whole, never edited by hand.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { TaskText } from "../../src/adapters/tasks/brief.ts";
import { type Locations, parsePortableJson, portableJson } from "./paths.ts";
import type { Adjudication, BlindScore } from "./scoring.ts";

export const WORKERS = [
	"openrouter/z-ai/glm-5.3-flash",
	"openrouter/qwen/qwen3-coder-next",
	"openrouter/deepseek/deepseek-v4-flash-0731",
	"openrouter/anthropic/claude-sonnet-5.5",
] as const;
export type Model = (typeof WORKERS)[number];
export const BASELINE: Model = WORKERS[3];
export const REVIEWER = "openrouter/openai/gpt-6.1-sol";
export const SELECTED = 8;
export const RESERVES = 4;

/** A 4×4 Williams square over W1..W4 (pilot design, "Comparable attempts on one task"): each model first once, each ordered pair adjacent once. */
const SQUARE = [
	[0, 1, 3, 2],
	[1, 2, 0, 3],
	[2, 3, 1, 0],
	[3, 0, 2, 1],
] as const;
export function order(row: number): Model[] {
	return SQUARE[row % 4].map((i) => WORKERS[i]);
}

export interface Candidate {
	id: string;
	project: string;
	root: string;
	/** Mechanical exclusions retain identity/reason only; source titles stay in the tracker. */
	title: string | null;
	complexity: string;
	excluded: string | null;
	screen: { ok: boolean; reason: string } | null;
	baseline: { ok: boolean; detail: string; retained: string | null } | null;
}
export interface Judgment {
	mergeable: Record<string, boolean>;
	merged: string | null;
	note: string | null;
	at: string;
	/** Scored rounds (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "File shapes"): each label's blind score, and the `<harness>/<model>` that drafted the file. */
	scores?: Record<string, BlindScore>;
	drafted?: string | null;
}
export interface PilotTask {
	id: string;
	project: string;
	root: string;
	row: number;
	/** The task text at admission; rounds before concise titles omit `long_title` and `tldr`. */
	snapshot: TaskText;
	admittedAt: string;
	base: string | null;
	labels: Record<string, string> | null;
	judgment: Judgment | null;
	left: { reason: string; at: string } | null;
	/** Explicit acknowledgment that the stopped set was handed back and its cleanup completed. */
	handbackAt: string | null;
	replaces: string | null;
	adjudication?: Adjudication | null;
}
export interface AttemptNote {
	attemptId: string;
	task: string;
	model: string;
	audit: { verdictSeen: string[]; namesSeen: string[] } | null;
	instructions: { worker: boolean | null; reviewer: boolean | null };
	/** The person's decision on a flagged attempt (pilot design, "Comparable attempts on one task"): kept in the "as decided" analysis or not. */
	inclusion: { include: boolean; reason: string } | null;
	/** Operator acknowledgment of the fix for this attempt's configuration/environment fault. */
	repair: { at: string; reason: string } | null;
}
export interface Manifest {
	round: number;
	/** Set on a round scored by severity (severity scoring design, "The person"); round 1 never carries it. */
	scoring?: "severity";
	startedAt: string;
	seed: number;
	approvedAt: string | null;
	keyUsageAtStart: number | null;
	candidates: Candidate[];
	tasks: PilotTask[];
	attempts: AttemptNote[];
}

export function newManifest(seed: number, now: Date): Manifest {
	return {
		round: 1,
		startedAt: now.toISOString(),
		seed,
		approvedAt: null,
		keyUsageAtStart: null,
		candidates: [],
		tasks: [],
		attempts: [],
	};
}

const ROUND_FILE = /^round-(\d+)\.json$/;

/** The highest-numbered round's manifest in `dir`; round 1's name while no round has one (severity scoring design, "Contract and code changes"). */
export function latestManifest(dir: string): string {
	const rounds = (existsSync(dir) ? readdirSync(dir) : []).flatMap((name) => {
		const n = name.match(ROUND_FILE)?.[1];
		return n === undefined ? [] : [Number(n)];
	});
	return join(dir, `round-${rounds.length ? Math.max(...rounds) : 1}.json`);
}

export function loadManifest(path: string, locations: Locations, requestedPath = path): Manifest {
	if (!existsSync(path)) throw new Error(`no manifest at ${path}; run pilot select first`);
	const m = parsePortableJson(readFileSync(path, "utf8"), locations) as unknown as Manifest;
	const shaped = Array.isArray(m.candidates) && Array.isArray(m.tasks) && Array.isArray(m.attempts);
	if (!Number.isInteger(m.round) || m.round < 1 || !shaped) throw new Error(`${path}: not a pilot manifest`);
	if (requestedPath !== path) validateManifestRound(requestedPath, m.round);
	validateManifest(path, m, locations);
	return m;
}

export function saveManifest(path: string, m: Manifest, locations: Locations): void {
	validateManifest(path, m, locations);
	const encoded = JSON.parse(portableJson(m, locations)) as Manifest;
	// Distinct projects may share a checkout on this host; their operational roots still carry their own identity.
	for (const item of [...encoded.candidates, ...encoded.tasks]) item.root = `\${project:${item.project}}`;
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(encoded, null, "\t")}\n`);
	renameSync(tmp, path);
}

function validateManifestRound(path: string, round: number): void {
	// A manifest named for a round holds that round, so the ledger named from it does too.
	const named = basename(path).match(ROUND_FILE)?.[1];
	if (named !== undefined && Number(named) !== round)
		throw new Error(`${path}: holds round ${round}, not round ${named}`);
}

function validateManifest(path: string, m: Manifest, locations: Locations): void {
	validateManifestRound(path, m.round);
	if (m.scoring !== undefined && m.scoring !== "severity") throw new Error(`unknown scoring ${m.scoring}`);
	// Round 1 is frozen (severity scoring design, "Round 1"): its manifest keeps the shape it was judged in.
	const scored = (t: PilotTask) =>
		t.adjudication !== undefined || t.judgment?.scores !== undefined || t.judgment?.drafted !== undefined;
	if (m.round === 1 && (m.scoring !== undefined || m.tasks.some(scored)))
		throw new Error("round 1 is frozen: it carries no scoring fields");
	for (const c of m.candidates) {
		if (c.excluded !== null && c.title !== null) throw new Error(`excluded candidate ${c.id}: title must be null`);
		if (c.excluded === null && typeof c.title !== "string")
			throw new Error(`candidate ${c.id}: title must be a string`);
	}
	for (const item of [...m.candidates, ...m.tasks]) {
		const root = locations.projects[item.project];
		if (root === undefined) throw new Error(`unknown pilot project: ${item.project}`);
		if (item.root !== root) throw new Error(`pilot project ${item.project}: root does not match project discovery`);
	}
}
