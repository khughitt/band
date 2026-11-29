// Runs one worker turn, directly or as the actor of a fresh autonomy run.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { type RunnerIdentity, processIdentity } from "../attempts.ts";
import { type TurnHeader, type TurnReport, parseReport } from "./turn.ts";

const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));
const LINE_BYTES = 1024 * 1024;
const DIAGNOSTIC_BYTES = 8192;
const DISPOSITIONS = ["clean", "quarantined", "unwired"] as const;

export type DirectLaunch = { kind: "direct"; modelUrl: string; deadlineSeconds: number };
export type AutonomyLaunch = {
	kind: "autonomy";
	research?: { allowance: string; maxTokens: number; workflow: string; expires: number };
	executable: string;
	tier: string;
	routes: string[];
	modelRoute: string;
	deadlineSeconds: number;
	leaseSeconds: number;
	/** Read-only runtime paths beyond node, this source directory and the pi install. */
	toolchain: string[];
	/** The operator's environment for autonomy: its XDG homes, PATH and SCIENCE_CONFIG. */
	env: Record<string, string>;
};
export type Launch = DirectLaunch | AutonomyLaunch;

export type Opened = { scratch: string; run: { id: string; dir: string } | null };
export type Receipt = { disposition: (typeof DISPOSITIONS)[number]; sha256: string };
export type TurnEnd = {
	/** False when the program never started, so it can have done nothing. */
	started: boolean;
	exitCode: number | null;
	signal: string | null;
	report: TurnReport | null;
	receipt: Receipt | null;
	failure: string | null;
	stderr: string;
};

/** The worker sends only a placeholder key, so a direct turn may reach nothing but a loopback model endpoint. */
export function requireLaunch(launch: Launch): void {
	if (!(launch.deadlineSeconds > 0 && Number.isFinite(launch.deadlineSeconds))) throw new Error("invalid deadline");
	if (launch.kind === "direct") {
		const url = new URL(launch.modelUrl);
		if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname))
			throw new Error("a direct turn needs a loopback http model URL");
	} else if (
		launch.research &&
		(!/^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/.test(launch.research.allowance) ||
			!isAbsolute(launch.research.workflow) ||
			!Number.isSafeInteger(launch.research.maxTokens) ||
			launch.research.maxTokens <= 0 ||
			!Number.isSafeInteger(launch.research.expires))
	)
		throw new Error("invalid research definition");
	else if (![launch.executable, ...launch.toolchain].every(isAbsolute))
		throw new Error("autonomy executable and toolchain paths must be absolute");
}

/** Autonomy's published verdict for a run, or null while it has none. */
export function readReceipt(run: { id: string; dir: string }): Receipt | null {
	let bytes: Buffer;
	try {
		bytes = readFileSync(join(run.dir, "disposition.json"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
	const disposition = DISPOSITIONS.find((known) => known === value.disposition);
	if (value.version !== 1 || value.run !== run.id || !disposition) throw new Error("invalid autonomy disposition");
	return { disposition, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function command(launch: Launch, header: TurnHeader, scratch: string | null, provider?: string) {
	if (launch.kind === "direct") {
		if (!scratch) throw new Error("a direct turn needs its scratch directory");
		return {
			file: process.execPath,
			args: [WORKER],
			env: {
				PATH: dirname(process.execPath),
				HOME: join(scratch, "home"),
				LANG: "C.UTF-8",
				VERIFIABLY_SCRATCH: scratch,
				VERIFIABLY_MODEL_URL: launch.modelUrl,
			},
		};
	}
	const toolchain = [
		...new Set([
			dirname(dirname(process.execPath)),
			dirname(WORKER),
			header.piInstall,
			...header.extensions,
			...launch.toolchain,
			...(launch.research ? [launch.research.workflow] : []),
		]),
	];
	return {
		file: launch.executable,
		args: [
			"run",
			...(launch.research && header.science
				? [
						"--allowance",
						launch.research.allowance,
						"--conversation-id",
						header.science.conversationId,
						...(provider ? ["--provider-session-id", provider] : []),
					]
				: []),
			"--tier",
			launch.tier,
			...launch.routes.flatMap((route) => ["--route", route]),
			"--model-route",
			launch.modelRoute,
			"--lease",
			String(launch.leaseSeconds),
			"--deadline",
			String(launch.deadlineSeconds),
			...toolchain.flatMap((path) => ["--toolchain", path]),
			"--report-fd",
			"3",
			"--",
			process.execPath,
			WORKER,
		],
		env: launch.env,
	};
}

function lines(stream: Readable, receive: (line: string) => void): void {
	let held = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		held += chunk;
		for (let at = held.indexOf("\n"); at !== -1; at = held.indexOf("\n")) {
			receive(held.slice(0, at));
			held = held.slice(at + 1);
		}
		if (held.length > LINE_BYTES) stream.destroy(new Error("line exceeds its byte bound"));
	});
}

function parseOpening(line: string): Opened | null {
	const value = JSON.parse(line) as Record<string, unknown>;
	if ("exit" in value) return null;
	const { run, run_dir: dir, scratch } = value;
	if (typeof run !== "string" || !/^[0-9a-f]{32}$/.test(run)) throw new Error("invalid autonomy run id");
	if (typeof dir !== "string" || typeof scratch !== "string" || !isAbsolute(dir) || !isAbsolute(scratch))
		throw new Error("invalid autonomy opening report");
	return { scratch, run: { id: run, dir } };
}

function kill(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

/**
 * Autonomy gets SIGTERM and its full close window before any SIGKILL: killing it mid-close leaves an orphaned run that
 * refuses the next one. A direct worker has nothing to close.
 */
export async function launchTurn(
	launch: Launch,
	header: TurnHeader,
	store: readonly Buffer[],
	scratch: string | null,
	signal: AbortSignal,
	onStarted: (worker: RunnerIdentity) => void,
	onOpened: (opened: Opened) => void,
	provider?: string,
): Promise<TurnEnd> {
	requireLaunch(launch);
	const { file, args, env } = command(launch, header, scratch, provider);
	if (launch.kind === "direct") mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
	let failure: string | null = null;
	const fail = (error: unknown) => {
		failure ??= error instanceof Error ? error.message : String(error);
	};
	const autonomy = launch.kind === "autonomy";
	const child = spawn(file, args, {
		cwd: scratch ?? "/",
		env,
		stdio: autonomy ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
		detached: true,
	});
	child.on("error", fail);
	const closed = new Promise<[number | null, string | null]>((resolve) => {
		child.once("close", (code, ended) => resolve([code, ended]));
	});
	let opened: Opened | null = null;
	let report: TurnReport | null = null;
	let stderr = "";
	const graceSeconds = autonomy ? 60 : 0;
	let escalate: NodeJS.Timeout | undefined;
	const stop = (reason: string) => {
		if (escalate) return;
		fail(new Error(reason));
		kill(child, autonomy ? "SIGTERM" : "SIGKILL");
		escalate = setTimeout(() => kill(child, "SIGKILL"), graceSeconds * 1000);
	};
	const guarded = (act: () => void) => {
		try {
			act();
		} catch (error) {
			stop(error instanceof Error ? error.message : String(error));
		}
	};
	const deadline = setTimeout(
		() => stop("turn passed its deadline"),
		(launch.deadlineSeconds + (autonomy ? 120 : 0)) * 1000,
	);
	const onAbort = () => stop("turn cancelled");
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();

	const [stdin, stdout, errors, reportFd] = child.stdio as unknown as [Writable, Readable, Readable, Readable?];
	for (const stream of [stdin, stdout, errors, reportFd]) stream?.on("error", fail);
	errors.setEncoding("utf8");
	errors.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(0, DIAGNOSTIC_BYTES);
	});
	lines(stdout, (line) =>
		guarded(() => {
			if (report) throw new Error("the worker reported twice");
			report = parseReport(line);
		}),
	);
	const open = (value: Opened) => {
		opened = value;
		onOpened(value);
	};
	if (reportFd)
		lines(reportFd, (line) =>
			guarded(() => {
				const opening = parseOpening(line);
				if (opening && opened) throw new Error("autonomy opened twice");
				if (opening) open(opening);
			}),
		);
	if (child.pid !== undefined) {
		const pid = child.pid;
		guarded(() => onStarted(processIdentity(pid)));
		if (scratch) guarded(() => open({ scratch, run: null }));
	}
	stdin.write(`${JSON.stringify(header)}\n`);
	for (const bytes of store) stdin.write(bytes);
	// Stdin stays open until the child ends: its close tells the worker this controller is gone.
	try {
		const [exitCode, ended] = await closed;
		const run = (opened as Opened | null)?.run;
		const started = child.pid !== undefined;
		return { started, exitCode, signal: ended, report, receipt: run ? readReceipt(run) : null, failure, stderr };
	} finally {
		clearTimeout(deadline);
		clearTimeout(escalate);
		signal.removeEventListener("abort", onAbort);
		kill(child, "SIGKILL");
		stdin.destroy();
	}
}
