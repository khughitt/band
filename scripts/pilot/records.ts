// Reads band's attempt records for the pilot (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md: spending, running the round); never writes them.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type BandEvent, EventLog } from "../../src/events.ts";
import type { Finding, Unverified } from "../../src/findings.ts";
import { checksStatus } from "../../src/review.ts";
import type { Exit } from "../../src/scopes.ts";
import { type LevelCounts, countLevels, storedLevel } from "../../src/severity.ts";
import { checkFailure } from "../../src/verdict.ts";

export interface AttemptRecord {
	id: string;
	dir: string;
	task: string;
	createdAt: string;
	events: BandEvent[];
}

type Usage = { tokens?: number; usd?: number | null } | null | undefined;
interface Ev {
	ok?: boolean;
	item?: { ref?: string };
	request?: { overrides?: { model?: string } };
	grant?: { worker?: { id?: string }; budget?: { usd?: number }; reviewBudget?: { usd?: number } };
	model?: string | null;
	usdEnforced?: boolean | null;
	thinkingLevel?: string | null;
	stop?: string;
	usage?: Usage;
	usageComplete?: boolean | null;
	overshoot?: unknown;
	reason?: string;
	outcome?: string;
	reasons?: string[];
	findings?: (Omit<Finding, "severity"> & { severity: string })[];
	unverified?: Unverified[];
	hasChange?: boolean;
	uncommittedDigest?: string | null;
	exit?: Exit;
	path?: string;
	name?: string;
	branch?: string;
	branchPoint?: string;
}
const first = (r: AttemptRecord, type: string): Ev | undefined =>
	r.events.find((e) => e.type === type) as unknown as Ev | undefined;
const last = (r: AttemptRecord, type: string): Ev | undefined =>
	r.events.findLast((e) => e.type === type) as unknown as Ev | undefined;

/** The pilot's attempts: a `created` event naming one of its tasks, at or after the pilot's start. */
export function scanAttempts(root: string, tasks: ReadonlySet<string>, since: string): AttemptRecord[] {
	if (!existsSync(root)) return [];
	const out: AttemptRecord[] = [];
	for (const id of readdirSync(root)) {
		let events: BandEvent[];
		try {
			events = new EventLog(join(root, id, "events.jsonl")).read().events;
		} catch (error) {
			throw new Error(`attempt ${id}: unreadable log: ${(error as Error).message}`);
		}
		const created = events.find((e) => e.type === "created") as unknown as (Ev & { at: string }) | undefined;
		const task = created?.item?.ref;
		if (!created || !task || !tasks.has(task) || created.at < since) continue;
		out.push({ id, dir: join(root, id), task, createdAt: created.at, events });
	}
	return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function workerModel(r: AttemptRecord): string | null {
	return first(r, "preflight")?.grant?.worker?.id ?? first(r, "created")?.request?.overrides?.model ?? null;
}

/** Whether band sent the worker its prompt; a started session on the granted model with readable pricing. */
export function prompted(r: AttemptRecord): boolean {
	const rs = first(r, "runtime-started");
	const granted = first(r, "preflight")?.grant?.worker?.id;
	return rs !== undefined && granted !== undefined && rs.model === granted && rs.usdEnforced !== null;
}

export interface Charges {
	worker: number;
	reviewer: number;
}

/** "Charges, per attempt" under the design's spending: nothing before a prompt; the usage once prompted; the granted ceiling when that usage is unreadable. */
export function charges(r: AttemptRecord): Charges {
	const grant = first(r, "preflight")?.grant;
	if (!grant) return { worker: 0, reviewer: 0 };
	let worker = 0;
	if (prompted(r)) {
		const usd = last(r, "runtime-ended")?.usage?.usd;
		worker = typeof usd === "number" ? usd : (grant.budget?.usd ?? 0);
	}
	let reviewer = 0;
	if (first(r, "review-started")) {
		const usd = last(r, "review")?.usage?.usd;
		reviewer = typeof usd === "number" ? usd : (grant.reviewBudget?.usd ?? 0);
	}
	return { worker, reviewer };
}

export type RerunReason =
	| "cancelled"
	| "no-verdict"
	| "worker-not-prompted"
	| "change-unreadable"
	| "errored-before-usage";
export type Classification = { kind: "unfinished" } | { kind: "counted" } | { kind: "rerun"; reason: RerunReason };

function base(r: AttemptRecord): Classification {
	const ended = last(r, "ended");
	if (!ended) return { kind: "unfinished" };
	const v = last(r, "verdict");
	// Recovery rewrites only the end reason: the worker's stop and the verdict reasons keep the cancel ("Running the round").
	if (
		ended.reason === "cancelled" ||
		last(r, "runtime-ended")?.stop === "cancelled" ||
		v?.reasons?.includes("cancelled")
	)
		return { kind: "rerun", reason: "cancelled" };
	if (!v) return { kind: "rerun", reason: "no-verdict" };
	if (!prompted(r)) return { kind: "rerun", reason: "worker-not-prompted" };
	// Either snapshot failing left the output unchecked and unreviewed: band's fault, and nothing to judge ("Running the round").
	if (v.reasons?.some((x) => x.startsWith("change unreadable:"))) return { kind: "rerun", reason: "change-unreadable" };
	const re = last(r, "runtime-ended");
	if (re?.stop === "errored" && !r.events.some((e) => e.type === "usage") && !((re.usage?.tokens ?? 0) > 0))
		return { kind: "rerun", reason: "errored-before-usage" };
	return { kind: "counted" };
}

/** `earlierSameModel`: this task's earlier attempts by the same model; an error before usage reruns only once. */
export function classify(r: AttemptRecord, earlierSameModel: AttemptRecord[]): Classification {
	const c = base(r);
	if (c.kind === "rerun" && c.reason === "errored-before-usage") {
		const again = earlierSameModel.some((e) => {
			const b = base(e);
			return b.kind === "rerun" && b.reason === "errored-before-usage";
		});
		if (again) return { kind: "counted" };
	}
	return c;
}

/** The last review that judged: its findings as P-levels (older records store Critical/Important/Minor) and its unverified items. */
export function reviewRecord(r: AttemptRecord): { findings: Finding[]; unverified: Unverified[] } | null {
	const rv = r.events.findLast((e) => e.type === "review" && (e as unknown as Ev).ok === true) as unknown as
		| Ev
		| undefined;
	if (!rv) return null;
	const findings = (rv.findings ?? []).map((f) => ({ ...f, severity: storedLevel(f.severity) }));
	return { findings, unverified: rv.unverified ?? [] };
}

export interface Summary {
	id: string;
	task: string;
	model: string | null;
	thinking: string | null;
	end: string | null;
	verdict: { outcome: string; reasons: string[] } | null;
	review: "judged" | "not-reached" | "failed";
	reviewerPass: boolean | null;
	/** Null unless the review is judged. */
	reviewer: LevelCounts | null;
	unverified: number | null;
	reviewerModel: string | null;
	reviewerThinking: string | null;
	workerStop: string | null;
	/** Whether the last change event recorded uncommitted work; this and `hasChange` are null when none was recorded. */
	uncommitted: boolean | null;
	hasChange: boolean | null;
	/** The exit code alone, as round 1 recorded it: null for checks that never ran, hit their ceiling or took a signal. */
	checksExit: number | null;
	/** How the checks ended ("Running the round": exit code, or ceiling), "not run" without a checks event. */
	checks: string;
	/** Whether the checks failed by band's one definition (`checkFailure`); null when they never ran. */
	checksFailed: boolean | null;
	tokens: number | null;
	usd: number | null;
	/** The worker's reported totals were complete (true), a lower bound (false), or unknown/unprompted (null). */
	usageComplete: boolean | null;
	overshoot: unknown;
	limitUsd: boolean;
	wallSeconds: number | null;
	base: string | null;
	workspace: { path: string; branch: string; name: string } | null;
	charges: Charges;
}

export function summarize(r: AttemptRecord): Summary {
	const re = last(r, "runtime-ended");
	const rv = last(r, "review");
	const v = last(r, "verdict");
	const ws = first(r, "workspace");
	// A later failed review invalidates the summary; reviewRecord alone preserves the last successful evidence.
	const judged = rv?.ok ? reviewRecord(r) : null;
	const reviewer = judged ? countLevels(judged.findings.map((f) => f.severity)) : null;
	const rs = first(r, "review-started");
	// A snapshot band could not take (`ok: false`) records nothing about the change; only the first can fail that way.
	const latest = last(r, "change-after-checks") ?? last(r, "change");
	const change = latest?.ok === false ? undefined : latest;
	const review = judged ? "judged" : rv || rs ? "failed" : "not-reached";
	const endedAt = r.events.findLast((e) => e.type === "ended")?.at;
	const checks = last(r, "checks")?.exit;
	return {
		id: r.id,
		task: r.task,
		model: first(r, "runtime-started")?.model ?? workerModel(r),
		thinking: first(r, "runtime-started")?.thinkingLevel ?? null,
		end: last(r, "ended")?.reason ?? null,
		verdict: v ? { outcome: v.outcome ?? "", reasons: v.reasons ?? [] } : null,
		review,
		reviewerPass: reviewer ? reviewer.P1 + reviewer.P2 === 0 : null,
		reviewer,
		unverified: judged ? judged.unverified.length : null,
		reviewerModel: rs?.model ?? null,
		reviewerThinking: rs?.thinkingLevel ?? null,
		workerStop: re?.stop ?? null,
		uncommitted: change ? change.uncommittedDigest != null : null,
		hasChange: change?.hasChange ?? null,
		checksExit: checks?.code ?? null,
		checks: checksStatus(checks ?? null),
		checksFailed: checks ? checkFailure(checks) !== null : null,
		tokens: re?.usage?.tokens ?? null,
		usd: typeof re?.usage?.usd === "number" ? re.usage.usd : null,
		// Records written before completeness was recorded read as unknown, never as complete.
		usageComplete: typeof re?.usageComplete === "boolean" ? re.usageComplete : null,
		overshoot: re?.overshoot ?? null,
		limitUsd: re?.stop === "limit:usd",
		wallSeconds: endedAt ? Math.round((Date.parse(endedAt) - Date.parse(r.createdAt)) / 1000) : null,
		base: ws?.branchPoint ?? null,
		workspace: ws?.path && ws.branch && ws.name ? { path: ws.path, branch: ws.branch, name: ws.name } : null,
		charges: charges(r),
	};
}
