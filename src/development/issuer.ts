// The delegation issuer: Autonomy's `delegation report` and `run close`, run bounded and read strictly.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { type StoreIdentity, isRunId, isSha256, strictRecord } from "./receipts.ts";

export const REPORT_BYTES = 1024 * 1024;
export const REPORT_TIMEOUT_MS = 20_000;
export const CLOSE_TIMEOUT_MS = 60_000;
/** One report's logged facts, measured as JSON.stringify serializes them inside an event line. */
export const FACTS_BYTES = 48 * 1024;
/** The producer names at most the run and scratch directories as leftovers. */
export const LEFTOVER_PATHS = 2;
/** Room a later reply needs for the attempt's row, beyond the per-path term of replyReserve. */
export const REPLY_ROW_RESERVE = 32 * 1024;

export type IssuerOutcome = "clean" | "idle" | "quarantined" | "unwired" | "not-allocated" | "running" | "unfinished";
export type IssuerStart = {
	run: string;
	allocated: boolean;
	outcome: IssuerOutcome;
	dispositionSha256: string | null;
	leftover: string[];
};
export type IssuerReport = {
	sha256: string;
	grantDigest: string;
	storage: StoreIdentity;
	closed: "expired" | "revoked" | "containment" | null;
	startsLeft: number;
	start: IssuerStart | null;
};
export type IssuerAnswer = { report: IssuerReport; replyBytes: number } | { unavailable: string };

const VERDICTS = ["clean", "idle", "quarantined", "unwired"] as const;
const OUTCOMES: readonly string[] = [...VERDICTS, "not-allocated", "running", "unfinished"];
const CLOSURES: readonly unknown[] = [null, "expired", "revoked", "containment"];
const REPORT_FIELDS = ["grant", "grant_digest", "storage", "closed", "starts_left", "starts"];
const START_FIELDS = [
	"ordinal",
	"attempt",
	"run",
	"at",
	"roots",
	"repository",
	"actor",
	"base",
	"deadline_seconds",
	"caller",
	"allocated",
	"outcome",
	"disposition_sha256",
	"leftover",
];

type JsonRecord = Record<string, unknown>;

function require(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`delegation report ${message}`);
}

function record(value: unknown, name: string, fields: readonly string[]): JsonRecord {
	require(value !== null && typeof value === "object" && !Array.isArray(value), `${name} is not an object`);
	const actual = Object.keys(value);
	require(actual.length === fields.length &&
		fields.every((key) => Object.hasOwn(value, key)), `${name} has missing or unexpected fields`);
	return value as JsonRecord;
}

const integer = (value: unknown, least: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= least;
const text = (value: unknown): value is string => typeof value === "string";
const absolute = (value: unknown): value is string =>
	typeof value === "string" && isAbsolute(value) && normalize(value) === value && !value.includes("\0");

function storageOf(value: unknown): StoreIdentity {
	const storage = record(value, "storage", ["path", "device", "inode"]);
	require(absolute(storage.path) && integer(storage.device, 0) && integer(storage.inode, 1), "storage is invalid");
	return { path: storage.path, device: storage.device, inode: storage.inode };
}

function startOf(value: unknown, attempt: string): IssuerStart {
	const start = record(value, "start", START_FIELDS);
	const roots = record(start.roots, "start roots", ["state", "cache"]);
	const caller = record(start.caller, "start caller", ["unit", "cgroup", "invocation_id"]);
	require(start.attempt === attempt, "row names another attempt");
	require(integer(start.ordinal, 1) &&
		isRunId(start.run) &&
		integer(start.at, 0) &&
		absolute(roots.state) &&
		absolute(roots.cache) &&
		text(start.repository) &&
		text(start.actor) &&
		text(start.base) &&
		typeof start.deadline_seconds === "number" &&
		text(caller.unit) &&
		text(caller.cgroup) &&
		text(caller.invocation_id) &&
		typeof start.allocated === "boolean" &&
		text(start.outcome) &&
		OUTCOMES.includes(start.outcome) &&
		Array.isArray(start.leftover) &&
		start.leftover.every(absolute), "row has a missing or mistyped field");
	const outcome = start.outcome as IssuerOutcome;
	const verdict = (VERDICTS as readonly string[]).includes(outcome);
	require(verdict
		? isSha256(start.disposition_sha256)
		: start.disposition_sha256 === null, "row's disposition digest does not fit its outcome");
	require(outcome === "not-allocated" || start.leftover.length === 0, "row lists leftovers for an allocated run");
	require(start.leftover.length <= LEFTOVER_PATHS, "row lists more leftover paths than the producer can");
	return {
		run: start.run,
		allocated: start.allocated,
		outcome,
		dispositionSha256: start.disposition_sha256 as string | null,
		leftover: [...start.leftover],
	};
}

/** Bytes the facts take inside an event line, by the log's own encoder. */
export function factsBytes(report: IssuerReport): number {
	return Buffer.byteLength(JSON.stringify(report));
}

/** The reply growth a later row can cause: a fixed part plus each root twice at six bytes per UTF-16 unit. */
export function replyReserve(stateRoot: string, cacheRoot: string): number {
	return REPLY_ROW_RESERVE + 12 * (stateRoot.length + cacheRoot.length);
}

/** Parse the producer's report for one attempt strictly. Throws on anything else. */
export function parseIssuerReport(stdout: Buffer, attempt: string): IssuerReport {
	require(stdout.length > 0 && stdout.length <= REPORT_BYTES, "is outside its byte bound");
	const top = record(strictRecord(stdout, "delegation report"), "report", REPORT_FIELDS);
	require(top.grant !== null && typeof top.grant === "object" && !Array.isArray(top.grant), "grant is not an object");
	require(isSha256(top.grant_digest), "grant_digest is invalid");
	const storage = storageOf(top.storage);
	require(CLOSURES.includes(top.closed), "closed is invalid");
	require(integer(top.starts_left, 0), "starts_left is invalid");
	require(Array.isArray(top.starts) && top.starts.length <= 1, "starts must hold at most this attempt's row");
	const report: IssuerReport = {
		sha256: createHash("sha256").update(stdout).digest("hex"),
		grantDigest: top.grant_digest,
		storage,
		closed: top.closed as IssuerReport["closed"],
		startsLeft: top.starts_left,
		start: top.starts.length ? startOf(top.starts[0], attempt) : null,
	};
	require(factsBytes(report) <= FACTS_BYTES, "facts exceed their logged byte bound");
	return report;
}

type Bounded = { code: number | null; stdout: Buffer; problem: string | null };

/** Run one command in its own process group; kill the group on overflow, timeout or abort. Never rejects. */
function bounded(
	executable: string,
	args: string[],
	env: Record<string, string>,
	cwd: string,
	timeoutMs: number,
	limit: number,
	signal?: AbortSignal,
): Promise<Bounded> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve({ code: null, stdout: Buffer.alloc(0), problem: "cancelled" });
		let problem: string | null = null;
		const chunks: Buffer[] = [];
		let size = 0;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true });
		} catch (error) {
			return resolve({ code: null, stdout: Buffer.alloc(0), problem: (error as Error).message });
		}
		const killGroup = () => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				// The group is already gone.
			}
		};
		const kill = (why: string) => {
			problem ??= why;
			killGroup();
		};
		const timer = setTimeout(() => kill("timed out"), timeoutMs);
		// Once stdout has ended the reply is complete; an interruption then no longer discards it.
		let replied = false;
		const onAbort = () => {
			if (!replied) kill("cancelled");
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.once("end", () => {
			replied = true;
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) kill("exceeded its byte bound");
			else chunks.push(chunk);
		});
		child.once("error", (error) => {
			problem ??= error.message;
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			// A descendant still holding the group does not outlive the call.
			killGroup();
			resolve({ code, stdout: Buffer.concat(chunks), problem });
		});
	});
}

export async function askIssuer(
	autonomy: string,
	delegation: string,
	attempt: string,
	env: Record<string, string>,
	cwd: string,
	signal?: AbortSignal,
	timeoutMs = REPORT_TIMEOUT_MS,
): Promise<IssuerAnswer> {
	const result = await bounded(
		autonomy,
		["delegation", "report", delegation, "--attempt", attempt],
		env,
		cwd,
		timeoutMs,
		REPORT_BYTES,
		signal,
	);
	if (result.problem !== null) return { unavailable: `delegation report ${result.problem}` };
	if (result.code !== 0) return { unavailable: `delegation report exited ${result.code}` };
	try {
		return { report: parseIssuerReport(result.stdout, attempt), replyBytes: result.stdout.length };
	} catch (error) {
		return { unavailable: (error as Error).message.slice(0, 1024) };
	}
}

/** Ask Autonomy to close a marked run once. Its exit does not matter: the caller reads the receipts again. */
export async function closeRun(
	autonomy: string,
	runId: string,
	env: Record<string, string>,
	cwd: string,
	timeoutMs = CLOSE_TIMEOUT_MS,
): Promise<void> {
	await bounded(autonomy, ["run", "close", runId], env, cwd, timeoutMs, REPORT_BYTES);
}
