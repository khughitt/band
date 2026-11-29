import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type RunnerIdentity, processIdentity } from "../attempts.ts";
import { captureCommand } from "../capture.ts";
import { type DevelopmentRequest, discoverRun, isRunId, strictRecord } from "./receipts.ts";
import { DEVELOPMENT_REF } from "./receiver.ts";

const ACTOR = [
	"set -eu",
	"export GIT_AUTHOR_NAME=Band GIT_AUTHOR_EMAIL=band@example.invalid GIT_AUTHOR_DATE=2000-01-01T00:00:00Z",
	"export GIT_COMMITTER_NAME=Band GIT_COMMITTER_EMAIL=band@example.invalid GIT_COMMITTER_DATE=2000-01-01T00:00:00Z",
	"git commit --allow-empty -m 'Band offline development fixture' >&2",
	'git bundle create "$VERIFIABLY_DEVELOPMENT_BUNDLE" "$VERIFIABLY_DEVELOPMENT_BASE..$VERIFIABLY_DEVELOPMENT_REF"',
	'exit "$1"',
].join("\n");

const FRAME_BYTES = 64 * 1024;
const DIAGNOSTIC_BYTES = 8192;
const EXIT_DRAIN_SECONDS = 1;
export type Cancellation = "operator" | "supervision-timeout";
export type Timing = {
	overheadSeconds: number;
	stopGraceSeconds: number;
	termGraceSeconds: number;
	stopTimeoutMs: number;
};
/** What the launch tells its caller, in order: the durable marker, the supervisor's identity, its run, a cancellation. */
export type LaunchEvents = {
	/** Called immediately before the spawn; a throw launches nothing. */
	onLaunching?(): void;
	/** Called immediately after the spawn with the supervisor's process identity. */
	onSupervisor?(identity: RunnerIdentity): void;
	onRun(runId: string): void;
	onCancel(cause: Cancellation): void;
};
export type LaunchObservation = {
	runId: string | null;
	supervisorExit: number | null;
	cancellation: Cancellation | null;
	escalated: boolean;
	failure: string | null;
	stopProblem: string | null;
};

const normalTiming: Timing = { overheadSeconds: 120, stopGraceSeconds: 80, termGraceSeconds: 5, stopTimeoutMs: 20_000 };
const now = () => performance.now() / 1000;

function frameReports(stream: Readable, receive: (bytes: Buffer) => void, refuse: (message: string) => void) {
	let suffix = Buffer.alloc(0);
	let refused = false;
	stream.on("data", (chunk: Buffer) => {
		for (let offset = 0; offset < chunk.length && !refused; ) {
			const newline = chunk.indexOf(10, offset);
			const end = newline === -1 ? chunk.length : newline;
			if (suffix.length + end - offset > FRAME_BYTES) {
				refused = true;
				refuse("Autonomy report frame exceeds its byte bound");
				break;
			}
			suffix = Buffer.concat([suffix, chunk.subarray(offset, end)]);
			if (newline === -1) break;
			receive(suffix);
			suffix = Buffer.alloc(0);
			offset = newline + 1;
		}
	});
	stream.on("end", () => {
		if (!refused && suffix.length) refuse("Autonomy report contains an incomplete frame");
	});
	stream.on("error", () => refuse("Autonomy report channel failed"));
}

/** The supervisor's argv: the granted command verbatim under a delegation, else the fixed fixture actor. */
function supervisorArgs(request: DevelopmentRequest): string[] {
	const delegation = request.delegation ?? null;
	const common = [
		"--repository",
		request.repository,
		"--base",
		request.base,
		"--deadline",
		String(request.deadlineSeconds),
		"--report-fd",
		"3",
		"--",
	];
	if (delegation === null)
		return [
			"run",
			"--development",
			...common,
			"/usr/bin/sh",
			"-c",
			ACTOR,
			"band-development",
			request.failAfterBundle ? "1" : "0",
		];
	if (!delegation.id || !request.actor?.length) throw new Error("a delegated launch needs its delegation ID and actor");
	return [
		"run",
		"--development",
		"--delegation",
		delegation.id,
		"--attempt",
		delegation.attempt,
		...common,
		...request.actor,
	];
}

export async function launchDevelopment(
	attemptDir: string,
	request: DevelopmentRequest,
	env: Record<string, string>,
	signal: AbortSignal,
	events: LaunchEvents,
	timing = normalTiming,
): Promise<LaunchObservation> {
	const { onRun, onCancel } = events;
	const args = supervisorArgs(request);
	events.onLaunching?.();
	const child = spawn(request.autonomy, args, {
		cwd: attemptDir,
		env,
		stdio: ["ignore", "pipe", "pipe", "pipe"],
		detached: true,
	});
	const deadline = now() + request.deadlineSeconds + timing.overheadSeconds;
	let wake: (() => void) | undefined;
	let exited = false;
	let drainUntil: number | null = null;
	let closed = false;
	let supervisorExit: number | null = null;
	let escalated = false;
	let failure: string | null = null;
	let stopProblem: string | null = null;
	let cancellation: Cancellation | null = null;
	let runId: string | null = null;
	let opening: string | null = null;
	let closing: string | null = null;
	let stopUntil: number | null = null;
	let stop: Promise<void> | null = null;
	const reaped = new Promise<void>((resolve) => {
		child.once("exit", (code) => {
			exited = true;
			drainUntil = now() + EXIT_DRAIN_SECONDS;
			supervisorExit = code;
			wake?.();
			resolve();
		});
		child.once("error", (error) => {
			failure ??= error.message;
			exited = true;
			drainUntil = now() + EXIT_DRAIN_SECONDS;
			wake?.();
			resolve();
		});
	});
	child.once("close", () => {
		closed = true;
		wake?.();
	});
	const wait = (seconds: number) =>
		new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				wake = undefined;
				resolve();
			};
			const timer = setTimeout(
				finish,
				Math.max(1, Math.min(2_147_483_647, Math.ceil(Math.min(seconds, 2_147_483) * 1000))),
			);
			wake = finish;
		});
	const reportProblem = (message: string) => {
		failure ??= message;
		wake?.();
	};
	const record = (event: () => void) => {
		try {
			event();
		} catch (error) {
			reportProblem((error as Error).message);
		}
	};
	const observe = (allocating: boolean) =>
		record(() => {
			const discovered = discoverRun(attemptDir, request, allocating);
			if (runId !== null && discovered !== runId) throw new Error("private Autonomy run identity changed");
			if (discovered !== null && runId === null) {
				runId = discovered;
				onRun(discovered);
			}
			if ((opening !== null && opening !== runId) || (closing !== null && closing !== runId))
				throw new Error("Autonomy report conflicts with the private allocation");
		});
	const cancel = (cause: Cancellation) => {
		if (cancellation !== null) return;
		cancellation = cause;
		record(() => onCancel(cause));
		wake?.();
	};
	if (child.pid !== undefined && events.onSupervisor) {
		const { pid } = child;
		const onSupervisor = events.onSupervisor;
		record(() => onSupervisor(processIdentity(pid)));
	}
	const onAbort = () => cancel("operator");
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();

	let diagnostics = Buffer.alloc(0);
	if (!child.stdout || !child.stderr) reportProblem("Autonomy actor channels unavailable");
	child.stdout?.resume();
	child.stdout?.on("error", () => reportProblem("Autonomy stdout failed"));
	child.stderr?.on("data", (chunk: Buffer) => {
		if (diagnostics.length < DIAGNOSTIC_BYTES)
			diagnostics = Buffer.concat([diagnostics, chunk.subarray(0, DIAGNOSTIC_BYTES - diagnostics.length)]);
	});
	child.stderr?.on("error", () => reportProblem("Autonomy stderr failed"));
	const report = child.stdio[3];
	if (!(report instanceof Readable)) reportProblem("Autonomy report channel unavailable");
	else
		frameReports(
			report,
			(bytes) =>
				record(() => {
					const data = strictRecord(bytes, "Autonomy report");
					if (!isRunId(data.run) || data.mode !== "development") throw new Error("invalid Autonomy report identity");
					if ("exit" in data) {
						if (
							closing !== null ||
							!Number.isInteger(data.exit) ||
							!["clean", "idle", "quarantined", "unwired"].some((value) => value === data.disposition)
						)
							throw new Error("invalid Autonomy closing report");
						closing = data.run;
					} else {
						if (
							opening !== null ||
							closing !== null ||
							data.base !== request.base ||
							data.ref !== DEVELOPMENT_REF ||
							data.run_dir !== join(attemptDir, "state", "verifiably-autonomy", "runs", data.run) ||
							data.scratch !== join(attemptDir, "cache", "verifiably-autonomy", "scratch", data.run) ||
							data.bundle_path !== "/run/va/outputs/candidate.bundle" ||
							data.no_candidate_path !== "/run/va/outputs/no-candidate.json"
						)
							throw new Error("invalid Autonomy opening report");
						opening = data.run;
					}
					observe(true);
					wake?.();
				}),
			reportProblem,
		);

	try {
		while (!closed) {
			if (drainUntil !== null) {
				const remaining = drainUntil - now();
				if (remaining <= 0) {
					reportProblem("Autonomy supervisor exited with a held output or report pipe");
					break;
				}
				await wait(remaining);
				continue;
			}
			if (now() >= deadline) cancel("supervision-timeout");
			if (cancellation !== null) {
				observe(true);
				if (!exited && runId !== null && stopUntil === null) {
					stopUntil = now() + timing.stopGraceSeconds;
					const ownedRun = runId;
					stop = captureCommand(
						request.autonomy,
						["run", "stop", ownedRun],
						env,
						timing.stopTimeoutMs,
						attemptDir,
					).then(
						(result) => {
							if (![0, 3, 4].includes(result.code ?? -1)) stopProblem = "Autonomy stop did not confirm the request";
						},
						() => {
							stopProblem = "Autonomy stop failed";
						},
					);
				}
				if (now() >= (stopUntil ?? deadline)) {
					escalated = true;
					reportProblem("Autonomy did not settle before the supervisor deadline");
					if (!exited) {
						child.kill("SIGTERM");
						const until = now() + timing.termGraceSeconds;
						while (!exited && now() < until) await wait(until - now());
						if (!exited) child.kill("SIGKILL");
					}
					break;
				}
			}
			const remaining = (stopUntil ?? deadline) - now();
			await wait(cancellation === null ? remaining : Math.min(remaining, 0.1));
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		if (!exited) child.kill("SIGKILL");
		if (!closed) for (const stream of child.stdio) stream?.destroy();
		await reaped;
		await stop;
	}
	observe(false);
	if (diagnostics.length)
		record(() => {
			writeFileSync(join(attemptDir, "autonomy-stderr.log"), diagnostics, { mode: 0o600, flag: "wx" });
		});
	return { runId, supervisorExit, cancellation, escalated, failure, stopProblem };
}
