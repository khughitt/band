import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import type { Attempt } from "./attempts.ts";
import { controlsSettled } from "./capture.ts";
import { bandEnv, insideScope } from "./environment.ts";
import type { BandEvent } from "./events.ts";

export type Role = "probe" | "setup" | "baseline" | "worker" | "checks" | "review";

export interface SpawnSpec {
	unit: string;
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	timeoutMs?: number;
	output: "pipe" | { logPath: string };
	/** How long a stop waits on SIGTERM before systemd kills (TimeoutStopSec); default 10 s. */
	stopTimeoutSec?: number;
	/** Absolute UTC epoch milliseconds shared by stop and reap; absent keeps each manager call's 30 s bound. */
	stopDeadlineMs?: number;
}

export interface Exit {
	code: number | null;
	signal: string | null;
	timedOut: boolean;
	stopped: boolean;
	error?: string;
	/** Set when stopping the unit failed; the process group was killed instead and the unit may remain. */
	stopError?: string;
	/** Set when processes the main one left behind could not be ended; the attempt's final sweep retries. */
	leftover?: string;
}

/** A unit could not be listed or stopped: the attempt must stay recoverable (docs/attempts.md#recovery-and-locks). */
export class ScopeError extends Error {}

export interface Running {
	unit: string;
	child: ChildProcess;
	done: Promise<Exit>;
	ready?: Promise<boolean>;
	stop(): Promise<void>;
}

export type Spawner = (spec: SpawnSpec) => Running;

export function unitName(attemptId: string, role: Role, n: number): string {
	return `band-${attemptId}-${role}-${n}`;
}

/** A stuck user manager must not hang band: every systemctl call has a deadline. */
const SYSTEMCTL_TIMEOUT_MS = 30_000;

function run(
	cmd: string,
	args: string[],
	env: Record<string, string>,
	timeoutMs: number = SYSTEMCTL_TIMEOUT_MS,
): Promise<{ code: number | null; out: string; err: string }> {
	if (timeoutMs <= 0) return Promise.resolve({ code: null, out: "", err: `${cmd}: shutdown deadline exhausted` });
	return new Promise((resolve) => {
		const c = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let timedOut = false;
		let error: string | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			c.kill("SIGKILL");
		}, timeoutMs);
		let out = "";
		let err = "";
		c.stdout.on("data", (d) => {
			out += d;
		});
		c.stderr.on("data", (d) => {
			err += d;
		});
		c.on("error", (e) => {
			error = e.message;
		});
		c.on("close", (code) => {
			clearTimeout(timer);
			resolve(
				timedOut
					? {
							code: null,
							out,
							err: `${cmd} ${args.join(" ")}: no answer within ${timeoutMs} ms${err ? `: ${err.trim()}` : ""}`,
						}
					: { code: error ? null : code, out, err: error ?? err },
			);
		});
	});
}

/** systemctl exits 5 for a unit that is not loaded: already gone, which is what stopping wants. */
const NOT_LOADED = 5;

function shutdownTimeout(deadlineMs?: number): number {
	return deadlineMs === undefined ? SYSTEMCTL_TIMEOUT_MS : Math.min(SYSTEMCTL_TIMEOUT_MS, deadlineMs - Date.now());
}

export async function stopUnit(unit: string, env: Record<string, string>, deadlineMs?: number): Promise<void> {
	const r = await run("systemctl", ["--user", "stop", `${unit}.scope`], env, shutdownTimeout(deadlineMs));
	if (r.code !== 0 && r.code !== NOT_LOADED)
		throw new ScopeError(`systemctl stop ${unit}.scope: exit ${r.code}: ${r.err.trim()}`);
}

export type SystemctlRunner = (
	cmd: string,
	args: string[],
	env: Record<string, string>,
) => Promise<{ code: number | null; out: string; err: string }>;

async function listAttemptUnits(
	attemptId: string,
	env: Record<string, string>,
	runner: SystemctlRunner,
): Promise<{ unit: string; active: string }[]> {
	const r = await runner(
		"systemctl",
		["--user", "list-units", "--all", "--plain", "--no-legend", `band-${attemptId}-*`],
		env,
	);
	if (r.code !== 0) throw new ScopeError(`systemctl list-units: exit ${r.code}: ${r.err.trim()}`);
	return r.out
		.split("\n")
		.map((l) => l.trim().split(/\s+/))
		.filter((f) => f[0]?.endsWith(".scope"))
		.map((f) => ({ unit: f[0], active: f[2] ?? "" }));
}

/** Stops every unit of an attempt, then checks none is still running; any failure throws ScopeError. */
export async function stopAttemptUnits(
	attemptId: string,
	env: Record<string, string>,
	runner: SystemctlRunner = run,
): Promise<string[]> {
	const units = (await listAttemptUnits(attemptId, env, runner)).map((u) => u.unit);
	for (const u of units) {
		const r = await runner("systemctl", ["--user", "stop", u], env);
		if (r.code !== 0 && r.code !== NOT_LOADED)
			throw new ScopeError(`systemctl stop ${u}: exit ${r.code}: ${r.err.trim()}`);
	}
	const left = (await listAttemptUnits(attemptId, env, runner)).filter((u) =>
		["active", "activating", "deactivating", "reloading"].includes(u.active),
	);
	if (left.length > 0) throw new ScopeError(`still running after stop: ${left.map((u) => u.unit).join(", ")}`);
	return units;
}

/** A successful manager sweep establishes unit absence; the submitter also needs an end. */
export function localExecutionSettled(
	events: BandEvent[],
	current: { bootId: string; host: string },
	managerConfirmed: boolean,
	consumedUnits: readonly string[] = [],
): boolean {
	const runner = events.find((e) => e.type === "created")?.runner as typeof current | undefined;
	if (
		!managerConfirmed ||
		!controlsSettled(events) ||
		!runner ||
		runner.host !== current.host ||
		!runner.bootId ||
		runner.bootId !== current.bootId
	)
		return false;
	const preflight = events.filter((e) => e.type === "preflight-intent");
	if (
		preflight.length &&
		(preflight.length !== 1 || !events.slice(events.indexOf(preflight[0]) + 1).some((e) => e.type === "preflight"))
	)
		return false;
	const submissions = events.filter((e) => e.type === "review-submit-intent");
	if (
		submissions.length &&
		(submissions.length !== 1 ||
			!events.slice(events.indexOf(submissions[0]) + 1).some((e) => e.type === "scope" && e.role === "review"))
	)
		return false;
	const workspace = events.filter((e) => e.type === "workspace-intent" || e.type === "workspace-result");
	if (
		workspace.length &&
		!(
			workspace.length === 2 &&
			workspace[0].type === "workspace-intent" &&
			workspace[1].type === "workspace-result" &&
			(workspace[1].ok === true || (workspace[1].ok === false && workspace[1].submitted === false))
		)
	)
		return false;
	const scopes = events.filter((e) => e.type === "scope");
	const ended = events.filter((e) => e.type === "scope-ended");
	if (consumedUnits.some((unit) => !scopes.some((e) => e.unit === unit))) return false;
	if (new Set(scopes.map((e) => e.unit)).size !== scopes.length || scopes.length !== ended.length) return false;
	return scopes.every((scope) => {
		const matches = ended.filter((end) => end.unit === scope.unit);
		const exit = matches[0]?.exit as Exit | undefined;
		return (
			matches.length === 1 &&
			events.indexOf(matches[0]) > events.indexOf(scope) &&
			!!exit &&
			(Number.isInteger(exit.code) || typeof exit.signal === "string") &&
			!exit.error &&
			!exit.stopError &&
			!exit.leftover
		);
	});
}

export function userManagerAvailable(env: NodeJS.ProcessEnv): boolean {
	if (!env.XDG_RUNTIME_DIR) return false;
	const r = spawnSync("systemctl", ["--user", "is-system-running"], {
		env: bandEnv(env),
		timeout: SYSTEMCTL_TIMEOUT_MS,
		encoding: "utf8",
	});
	return (
		!r.error &&
		((r.status === 0 && r.stdout.trim() === "running") || (r.status === 1 && r.stdout.trim() === "degraded"))
	);
}

function launch(
	argv: string[],
	spec: SpawnSpec,
	stopFn: (child: ChildProcess) => Promise<void>,
	reap: (child: ChildProcess) => Promise<string | undefined>,
): Running {
	let logFd: number | undefined;
	if (spec.output !== "pipe") logFd = openSync(spec.output.logPath, "a");
	const stdio = spec.output === "pipe" ? (["pipe", "pipe", "pipe"] as const) : (["ignore", logFd, logFd] as const);
	// detached: a new session, so a terminal's signals reach band alone.
	const child = spawn(argv[0], argv.slice(1), {
		cwd: spec.cwd,
		env: spec.env,
		detached: true,
		stdio: stdio as never,
	});
	let timedOut = false;
	let stopped = false;
	let stopError: string | undefined;
	let stopPromise: Promise<void> | undefined;
	// Never rejects: a failed unit stop falls back to the process group, so `done` still resolves,
	// and the attempt's final sweep (stopAttemptUnits) finds whatever the unit still holds.
	const stop = () => {
		stopped = true;
		stopPromise ??= (async () => {
			try {
				await stopFn(child);
			} catch (e) {
				stopError = (e as Error).message;
				if (child.pid !== undefined) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {}
				}
			}
		})();
		return stopPromise;
	};
	const timer =
		spec.timeoutMs === undefined
			? undefined
			: setTimeout(() => {
					timedOut = true;
					void stop();
				}, spec.timeoutMs);
	const done = new Promise<Exit>((resolve) => {
		// The main process exiting does not end the run: its scope can still hold detached children.
		// Those are ended (and checked) before `done` resolves, with the timer still armed meanwhile.
		const finish = async (fields: {
			code: number | null;
			signal: string | null;
			error?: string;
		}) => {
			const leftover = await reap(child);
			if (stopPromise) await stopPromise;
			if (timer) clearTimeout(timer);
			if (logFd !== undefined) closeSync(logFd);
			resolve({
				...fields,
				timedOut,
				stopped,
				...(stopError ? { stopError } : {}),
				...(leftover ? { leftover } : {}),
			});
		};
		child.on("error", (err) => void finish({ code: null, signal: null, error: err.message }));
		child.on("exit", (code, signal) => void finish({ code, signal }));
	});
	return { unit: spec.unit, child, done, stop };
}

export const scopeSpawner: Spawner = (spec) =>
	launch(
		[
			"systemd-run",
			"--user",
			"--scope",
			"--collect",
			"--quiet",
			"--expand-environment=no",
			"--unit",
			spec.unit,
			"-p",
			`TimeoutStopSec=${spec.stopTimeoutSec ?? 10}s`,
			...insideScope(spec.argv),
		],
		spec,
		() => stopUnit(spec.unit, spec.env, spec.stopDeadlineMs),
		async () => {
			try {
				await stopUnit(spec.unit, spec.env, spec.stopDeadlineMs);
			} catch (e) {
				return (e as Error).message;
			}
			const result = await run(
				"systemctl",
				["--user", "is-active", `${spec.unit}.scope`],
				spec.env,
				shutdownTimeout(spec.stopDeadlineMs),
			);
			const state = result.out.trim();
			if (
				((state === "inactive" && (result.code === 3 || result.code === 4)) ||
					(state === "unknown" && result.code === 4)) &&
				result.err.trim() === ""
			)
				return undefined;
			return `systemctl is-active ${spec.unit}.scope: exit ${result.code}: state ${JSON.stringify(state)}: ${result.err.trim()}`;
		},
	);

/** For tests without a user manager: kills the process group instead of a unit. */
export const plainSpawner: Spawner = (spec) => {
	const killGroup = async (child: ChildProcess) => {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	};
	return launch(spec.argv, spec, killGroup, async (child) => {
		await killGroup(child);
		return undefined;
	});
};

/**
 * Every unit is named in a `scope` event before it starts (docs/attempt-record.md#workspace-and-scope-events), so
 * recovery can stop it; a cancel stops it (docs/attempts.md#recovery-and-locks).
 */
export function startInScope(
	a: Attempt,
	spawner: Spawner,
	role: Role,
	spec: Omit<SpawnSpec, "unit"> & { signal?: AbortSignal; expectedUnit?: string },
): Running {
	const { signal, expectedUnit, ...rest } = spec;
	signal?.throwIfAborted();
	const n = a.log.read().events.filter((e) => e.type === "scope" && e.role === role).length + 1;
	const unit = unitName(a.id, role, n);
	if (expectedUnit !== undefined && unit !== expectedUnit)
		throw new ScopeError(`scope unit mismatch: expected ${expectedUnit}, got ${unit}`);
	a.log.append("scope", {
		unit,
		role,
		argv: rest.argv,
		cwd: rest.cwd,
		timeoutMs: rest.timeoutMs ?? null,
	});
	const running = spawner({ ...rest, unit });
	const onAbort = () => void running.stop();
	if (signal) {
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	running.done = running.done
		.then((exit) => {
			a.log.append("scope-ended", { unit, exit });
			return exit;
		})
		.finally(() => signal?.removeEventListener("abort", onAbort));
	return running;
}
