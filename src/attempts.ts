import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type BandEvent, EventLog } from "./events.ts";
import { ulid } from "./ids.ts";
import { type LockHandle, tryLock } from "./lock.ts";

export type AttemptState = "preparing" | "working" | "verifying" | "reviewing" | "reporting" | "recovering" | "ended";

/** The outcome an attempt's `verdict` event records. */
export type VerdictOutcome = "incomplete" | "passed" | "not-passed";

const VERDICT_OUTCOMES: readonly VerdictOutcome[] = ["incomplete", "passed", "not-passed"];

/** The last `verdict` event's validated outcome, or null when absent or invalid (docs/resolution-records.md#observations). */
export function agentVerdictOf(events: readonly BandEvent[]): VerdictOutcome | null {
	const outcome = events.findLast((e) => e.type === "verdict")?.outcome;
	return typeof outcome === "string" && (VERDICT_OUTCOMES as readonly string[]).includes(outcome)
		? (outcome as VerdictOutcome)
		: null;
}

export interface RunnerIdentity {
	pid: number;
	startTicks: string;
	bootId: string;
	host: string;
}

export interface Attempt {
	id: string;
	dir: string;
	log: EventLog;
	lock: LockHandle;
}

export function attemptsRoot(env: NodeJS.ProcessEnv = process.env): string {
	const base = env.XDG_STATE_HOME || join(env.HOME ?? "", ".local", "state");
	return join(base, "band", "attempts");
}

/** A process named so that a reused pid cannot stand in for it. */
export function processIdentity(pid: number): RunnerIdentity {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return {
		pid,
		startTicks: fields[19],
		bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
		host: hostname(),
	};
}

export const runnerIdentity = (): RunnerIdentity => processIdentity(process.pid);

/** Whether the named process is still this host's live process. Another host's process cannot be seen from here. */
export function isRunning(identity: RunnerIdentity): boolean {
	if (identity.host !== hostname()) throw new Error(`process ${identity.pid} belongs to host ${identity.host}`);
	let current: RunnerIdentity;
	try {
		current = processIdentity(identity.pid);
	} catch (error) {
		if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
	return current.bootId === identity.bootId && current.startTicks === identity.startTicks;
}

/** The lock is taken before `created` is written, so a concurrent scan never sees an unlocked new attempt. */
export function createAttempt(root: string, created: Record<string, unknown>, id: string = ulid()): Attempt {
	mkdirSync(root, { recursive: true });
	const dir = join(root, id);
	mkdirSync(dir, { mode: 0o700 });
	const lock = tryLock(join(dir, "lock"));
	if (!lock) throw new Error(`attempt ${id}: its lock is already held`);
	try {
		const log = new EventLog(join(dir, "events.jsonl"));
		log.append("created", { ...created, runner: runnerIdentity() });
		log.append("state", { state: "preparing" });

		// Fsync the log's directory entry and ancestors before another log can reference it.
		syncDirectoryEntries(dir);
		return { id, dir, log, lock };
	} catch (error) {
		lock.release();
		throw error;
	}
}

/** Visible directories may belong to interrupted initializers, so every caller persists the complete ancestry. */
export function syncDirectoryEntries(dir: string): void {
	for (let path = resolve(dir); ; path = dirname(path)) {
		const fd = openSync(path, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (path === dirname(path)) break;
	}
}

/** Takes the attempt's lock, then repairs a torn last line, which only the lock holder may do (docs/attempt-record.md#event-log). */
export function openLocked(root: string, id: string): Attempt | null {
	const dir = join(root, id);
	const lock = tryLock(join(dir, "lock"));
	if (!lock) return null;
	try {
		const log = new EventLog(join(dir, "events.jsonl"));
		const dropped = log.repairTornTail();
		if (dropped !== null) log.append("torn-tail-dropped", { text: dropped.slice(0, 500) });
		return { id, dir, log, lock };
	} catch (error) {
		lock.release();
		throw error;
	}
}

export function setState(a: Attempt, state: Exclude<AttemptState, "recovering" | "ended">): void {
	if ((state as string) === "recovering" || (state as string) === "ended")
		throw new Error(`state ${state} is written by its own event`);
	a.log.append("state", { state });
}

function stateFromEvent(event: BandEvent): Exclude<AttemptState, "recovering" | "ended"> {
	const state = event.state;
	if (
		state === "preparing" ||
		state === "working" ||
		state === "verifying" ||
		state === "reviewing" ||
		state === "reporting"
	)
		return state;
	throw new Error(`invalid state event: ${String(state)}`);
}

export function stateOf(events: BandEvent[]): AttemptState {
	let state: AttemptState = "preparing";
	let ended = false;
	for (const event of events) {
		if (event.type === "ended") ended = true;
		else if (event.type === "recovery-started") state = "recovering";
		else if (event.type === "state") state = stateFromEvent(event);
	}
	return ended ? "ended" : state;
}

export function stateBeforeRecovery(events: BandEvent[]): AttemptState {
	let state: Exclude<AttemptState, "recovering" | "ended"> = "preparing";
	for (const event of events) {
		if (event.type === "recovery-started") return state;
		if (event.type === "state") state = stateFromEvent(event);
	}
	return state;
}

const POST_WAIT_TYPES = new Set([
	"ended",
	"verdict",
	"recovery-started",
	"torn-tail-dropped",
	"cancel-requested",
	"question-answered",
	"question-closed",
	"question-declined",
	"decision-reply-intent",
	"decision-replied",
	"resume-claiming",
	"resume-claim-publication",
	"resume-claimed",
]);

function hasActiveConsultationWait(events: BandEvent[], id: string, nowMs: number): boolean {
	if (!Number.isSafeInteger(nowMs)) return false;
	if (events.some((e) => POST_WAIT_TYPES.has(e.type) || e.round === 2)) return false;
	const qs = events.filter((e) => e.type === "question");
	if (qs.length !== 1) return false;
	const q = qs[0];
	const asked = q.asked as { questionId?: unknown; expiresAt?: unknown } | undefined;
	if (
		q.round !== 1 ||
		q.attempt !== id ||
		typeof q.questionId !== "string" ||
		!q.questionId ||
		asked?.questionId !== q.questionId ||
		typeof q.deadlineMs !== "number" ||
		!Number.isSafeInteger(q.deadlineMs) ||
		typeof asked.expiresAt !== "number" ||
		!Number.isSafeInteger(asked.expiresAt) ||
		nowMs >= Math.min(q.deadlineMs, asked.expiresAt)
	)
		return false;
	return (
		events.some((e) => e.type === "question-parked" && e.questionId === q.questionId) &&
		events.some((e) => e.type === "relay-asked" && e.questionId === q.questionId)
	);
}

export function unfinishedIds(
	root: string,
	options: { nowMs?: number; skip?: (id: string, events: BandEvent[]) => boolean } = {},
): string[] {
	if (!existsSync(root)) return [];
	const nowMs = options.nowMs ?? Date.now();
	const skip = options.skip ?? ((id: string, events: BandEvent[]) => hasActiveConsultationWait(events, id, nowMs));
	return readdirSync(root)
		.filter((name) => statSync(join(root, name)).isDirectory())
		.sort()
		.filter((id) => {
			try {
				const { events, tornTail } = new EventLog(join(root, id, "events.jsonl")).read();
				if (!tornTail && skip(id, events)) return false;
				return (events.length > 0 || tornTail) && !events.some((e) => e.type === "ended");
			} catch {
				return true; // unreadable: recovery reports it rather than the scan failing for every attempt
			}
		});
}

export interface AttemptSummary {
	id: string;
	ref: string;
	project: string | null;
	kind: string | null;
	requestId: string | null;
	claiming: boolean;
	claimed: boolean;
	claimRefused: boolean;
	reported: boolean;
	ended: string | null;
	verdict: VerdictOutcome | null;
	branch: string | null;
	branchPoint: string | null;
	tornTail: boolean;
}
export type AttemptRead =
	| { ok: true; summary: AttemptSummary; events: BandEvent[] }
	| { ok: false; id: string; error: string };
export interface AttemptStore {
	attempts: AttemptRead[];
	storeError: string | null;
}

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Every attempt's evidence, read without its lock: nothing is repaired, recovered or written (docs/sweep.md#what-the-sweep-reads). */
export function readAttemptSummaries(root: string): AttemptStore {
	let ids: string[];
	try {
		ids = readdirSync(root, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { attempts: [], storeError: null };
		return { attempts: [], storeError: `${root}: ${(error as Error).message}` };
	}
	const attempts: AttemptRead[] = [];
	for (const id of ids) {
		let read: { events: BandEvent[]; tornTail: boolean };
		try {
			read = new EventLog(join(root, id, "events.jsonl")).read();
		} catch (error) {
			attempts.push({ ok: false, id, error: (error as Error).message });
			continue;
		}
		const { events, tornTail } = read;
		if (events.length === 0 && !tornTail) continue; // not started yet, as recovery's scan skips it
		const find = (type: string) => events.find((e) => e.type === type) as Record<string, unknown> | undefined;
		const created = find("created") as
			| { item?: { ref?: unknown }; project?: unknown; kind?: unknown; request?: { id?: unknown } }
			| undefined;
		const ref = text(created?.item?.ref);
		if (!created || ref === null) {
			attempts.push({ ok: false, id, error: "no readable created event names its task" });
			continue;
		}
		const has = (type: string) => events.some((e) => e.type === type);
		const ended = find("ended");
		const ws = find("workspace");
		attempts.push({
			ok: true,
			events,
			summary: {
				id,
				ref,
				project: text(created.project),
				kind: text(created.kind),
				requestId: text(created.request?.id),
				claiming: has("claiming"),
				claimed: has("claimed"),
				claimRefused: has("claim-refused"),
				reported: has("reported"),
				ended: ended ? (text(ended.reason) ?? "unknown") : null,
				verdict: agentVerdictOf(events),
				branch: text(ws?.branch),
				branchPoint: text(ws?.branchPoint),
				tornTail,
			},
		});
	}
	return { attempts, storeError: null };
}

/** Whether the attempt ran a document kind, as its `created` request recorded the kind. */
export function isDocumentAttempt(events: BandEvent[]): boolean {
	const request = events.find((e) => e.type === "created")?.request as { kind?: { deliverable?: unknown } } | undefined;
	return request?.kind?.deliverable === "document";
}
