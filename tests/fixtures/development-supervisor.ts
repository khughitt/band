import { spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	type FixtureRequest,
	type FixtureStorage,
	allocateFixture,
	developmentRef,
	fixturePaths,
	fixtureRun,
	makeDevelopmentSource,
	publishFixture,
	sha256,
} from "./development-receipts.ts";

export type FixtureRow = {
	run: string;
	allocated: boolean;
	outcome: string;
	dispositionSha256: string | null;
	leftover: string[];
};

/** What the controlled issuer answers to `delegation report`, kept in control/issuer.json. */
export type FixtureIssuer = {
	grantDigest: string;
	storage: FixtureStorage;
	closed: null | "expired" | "revoked" | "containment";
	startsLeft: number;
	row: null | FixtureRow;
	/** linger: answer, close stdout, then wait a second; unexecutable-after-report: answer, then drop the execute bit. */
	fault?:
		| "exit2"
		| "garbage"
		| "oversized"
		| "hang"
		| "extra-field"
		| "two-rows"
		| "interrupt-parent"
		| "linger"
		| "unexecutable-after-report";
	/** What `run close` publishes. */
	close?: null | "quarantined" | "unwired";
	/** Pad the grant so the reply with no row is exactly this long. */
	replyBytes?: number;
	/** Overrides for the row's printed fields, to build producer-shaped extremes. */
	rowFields?: Record<string, unknown>;
	/** The attempt the row belongs to; unset, it answers for any attempt. */
	rowAttempt?: string;
	/** Changes a delegated `run` applies to the issuer, such as a revocation or a later fault. */
	afterRun?: Partial<FixtureIssuer>;
	/** The store a delegated run's grant.json names, when it differs from the issuer's. */
	receiptStorage?: FixtureStorage;
};

export type FixtureCall = {
	command: "run" | "stop" | "report" | "close";
	args: string[];
	pid: number;
	cwd: string;
	env: Record<string, string>;
};

export function writeIssuer(control: string, issuer: FixtureIssuer): void {
	writeFileSync(join(control, "issuer.json"), JSON.stringify(issuer));
}

export function readIssuer(control: string): FixtureIssuer | null {
	const path = join(control, "issuer.json");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

export function calls(control: string): FixtureCall[] {
	const path = join(control, "calls.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** Python's json.dumps defaults: ", " and ": " separators, ASCII output with \\uXXXX escapes. */
export function pythonJson(value: unknown): string {
	if (value === null || typeof value !== "object")
		return typeof value === "string"
			? JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
			: JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
	return `{${Object.entries(value)
		.map(([key, entry]) => `${pythonJson(key)}: ${pythonJson(entry)}`)
		.join(", ")}}`;
}

/** The producer's start row, as `delegation report` prints it. */
export function issuerRow(attemptDir: string, attempt: string, row: FixtureRow, fields: Record<string, unknown> = {}) {
	return {
		ordinal: 1,
		attempt,
		run: row.run,
		at: 1764201600,
		roots: {
			state: join(attemptDir, "state", "verifiably-autonomy"),
			cache: join(attemptDir, "cache", "verifiably-autonomy"),
		},
		repository: "repo",
		actor: "default",
		base: "0".repeat(40),
		deadline_seconds: 2,
		caller: {
			unit: "band-crew.service",
			cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/band-crew.service",
			invocation_id: "0123456789abcdef0123456789abcdef",
		},
		allocated: row.allocated,
		outcome: row.outcome,
		disposition_sha256: row.dispositionSha256,
		leftover: row.leftover,
		...fields,
	};
}

/** The producer's whole reply for one attempt, final newline included. */
export function issuerReply(attemptDir: string, attempt: string, issuer: FixtureIssuer): string {
	const reply = (pad: string, starts: unknown[]) => {
		const top: Record<string, unknown> = {
			grant: { version: 1, model: null, pad },
			grant_digest: issuer.grantDigest,
			storage: issuer.storage,
			closed: issuer.closed,
			starts_left: issuer.startsLeft,
			starts,
		};
		if (issuer.fault === "extra-field") top.future = true;
		return `${pythonJson(top)}\n`;
	};
	let pad = "";
	if (issuer.replyBytes !== undefined) {
		const room = issuer.replyBytes - Buffer.byteLength(reply("", []));
		if (room < 0) throw new Error("fixture reply cannot be that short");
		pad = "x".repeat(room);
	}
	if (issuer.fault === "oversized") pad = "x".repeat(1024 * 1024 + 1);
	const visible = issuer.row && (issuer.rowAttempt === undefined || issuer.rowAttempt === attempt);
	const row = visible && issuer.row ? [issuerRow(attemptDir, attempt, issuer.row, issuer.rowFields)] : [];
	const starts = issuer.fault === "two-rows" && issuer.row ? [...row, { ...row[0], ordinal: 2 }] : row;
	return reply(pad, starts);
}

function requestFromHeader(attemptDir: string, storage: FixtureStorage | undefined): FixtureRequest {
	const header = JSON.parse(readFileSync(join(fixturePaths(attemptDir).directory, "run.json"), "utf8"));
	return {
		autonomy: "",
		repository: header.repository,
		base: header.base,
		deadlineSeconds: header.deadline_seconds,
		failAfterBundle: false,
		delegation: header.delegation
			? {
					id: header.delegation.id,
					grantDigest: header.delegation.grant_digest,
					attempt: header.delegation.attempt,
					storage,
				}
			: null,
	};
}

export function makeSupervisorFixture(root: string, scenario: string, failAfterBundle = false) {
	const source = makeDevelopmentSource(root);
	const control = join(root, "control");
	mkdirSync(control);
	const autonomy = join(control, "autonomy.mjs");
	writeFileSync(
		autonomy,
		`#!${process.execPath}\nimport { runFixtureSupervisor } from ${JSON.stringify(import.meta.url)};\nawait runFixtureSupervisor();\n`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(control, "control.json"),
		JSON.stringify({
			scenario,
			baseBundle: source.baseBundle,
			candidateBundle: source.candidateBundle,
			tip: source.tip,
		}),
	);
	const request = { autonomy, repository: source.repository, base: source.base, deadlineSeconds: 2, failAfterBundle };
	return { root, source, control, request, stateRoot: join(root, "band-state", "development-attempts") };
}

type FixtureConfig = { scenario: string; baseBundle: string; candidateBundle: string; tip: string };

/** A delegated `run`: Autonomy's start row, kept in issuer.json, follows what the run does. */
async function delegatedRun(control: string, config: FixtureConfig, attemptDir: string, args: string[]) {
	const value = (key: string) => args[args.indexOf(key) + 1];
	const issuer = readIssuer(control);
	if (!issuer) throw new Error("fixture issuer is not configured");
	const attempt = value("--attempt");
	const request: FixtureRequest = {
		autonomy: process.argv[1],
		repository: value("--repository"),
		base: value("--base"),
		deadlineSeconds: Number(value("--deadline")),
		failAfterBundle: false,
		delegation: {
			id: value("--delegation"),
			attempt,
			grantDigest: issuer.grantDigest,
			storage: issuer.receiptStorage ?? issuer.storage,
		},
	};
	writeFileSync(join(control, "started.json"), JSON.stringify({ args, pid: process.pid, env: process.env }));
	const change = (update: (current: FixtureIssuer) => Partial<FixtureIssuer>) => {
		const current = readIssuer(control) as FixtureIssuer;
		writeIssuer(control, { ...current, ...current.afterRun, ...update(current) });
	};
	const consume = (row: FixtureRow) =>
		change((current) => ({ row, rowAttempt: attempt, startsLeft: current.startsLeft - 1 }));
	const { directory, scratch } = fixturePaths(attemptDir);
	const unsettled = (outcome: string, allocated: boolean): FixtureRow => ({
		run: fixtureRun,
		allocated,
		outcome,
		dispositionSha256: null,
		leftover: outcome === "not-allocated" ? [directory, scratch] : [],
	});
	if (config.scenario === "refuse") {
		change(() => ({}));
		process.exitCode = 2;
		return;
	}
	if (config.scenario === "not-allocated") {
		consume(unsettled("not-allocated", false));
		process.exitCode = 2;
		return;
	}
	const reportFd = Number(value("--report-fd"));
	const report = (line: unknown) => writeFileSync(reportFd, `${JSON.stringify(line)}\n`);
	allocateFixture(attemptDir, request);
	report({
		run: fixtureRun,
		run_dir: directory,
		scratch,
		mode: "development",
		base: request.base,
		ref: developmentRef,
		bundle_path: "/run/va/outputs/candidate.bundle",
		no_candidate_path: "/run/va/outputs/no-candidate.json",
	});
	if (config.scenario === "kill-after-header") {
		// The supervisor dies after publishing the run header and before marking the start; Band dies with it.
		consume(unsettled("not-allocated", false));
		process.kill(process.ppid, "SIGKILL");
		return;
	}
	if (config.scenario === "unfinished") {
		consume(unsettled("unfinished", true));
		process.exitCode = 1;
		return;
	}
	const disposition = config.scenario === "idle" ? "idle" : "clean";
	publishFixture(attemptDir, request, config, disposition);
	if (config.scenario === "damaged-candidate") appendFileSync(join(directory, "candidate.json"), "x");
	consume({
		run: fixtureRun,
		allocated: true,
		outcome: disposition,
		dispositionSha256: sha256(readFileSync(join(directory, "disposition.json"))),
		leftover: [],
	});
	const status = disposition === "idle" ? 5 : 0;
	report({ mode: "development", run: fixtureRun, disposition, exit: status });
	process.exitCode = status;
}

export async function runFixtureSupervisor() {
	const control = dirname(process.argv[1]);
	const config = JSON.parse(readFileSync(join(control, "control.json"), "utf8")) as {
		scenario: string;
		baseBundle: string;
		candidateBundle: string;
		tip: string;
	};
	const args = process.argv.slice(2);
	const state = process.env.XDG_STATE_HOME;
	if (!state) throw new Error("fixture needs the private state directory");
	const attemptDir = dirname(state);
	const command = args[0] === "delegation" ? "report" : args[1] === "stop" || args[1] === "close" ? args[1] : "run";
	appendFileSync(
		join(control, "calls.jsonl"),
		`${JSON.stringify({ command, args, pid: process.pid, cwd: process.cwd(), env: process.env })}\n`,
	);

	if (command === "report") {
		const issuer = readIssuer(control);
		if (!issuer) throw new Error("fixture issuer is not configured");
		if (issuer.fault === "exit2") {
			process.stderr.write("autonomy: refused: delegation-unavailable: fixture\n");
			process.exitCode = 2;
			return;
		}
		if (issuer.fault === "hang") {
			await setTimeout(60_000);
			return;
		}
		if (issuer.fault === "interrupt-parent") {
			// The whole reply arrives first, then the operator interrupts before Band reads the exit.
			writeSync(1, issuerReply(attemptDir, args[args.indexOf("--attempt") + 1], issuer));
			closeSync(1);
			await setTimeout(200);
			process.kill(process.ppid, "SIGINT");
			await setTimeout(300);
			return;
		}
		if (issuer.fault === "linger") {
			writeSync(1, issuerReply(attemptDir, args[args.indexOf("--attempt") + 1], issuer));
			closeSync(1);
			await setTimeout(1_000);
			return;
		}
		if (issuer.fault === "garbage") {
			process.stdout.write("not a report\n");
			return;
		}
		process.stdout.write(issuerReply(attemptDir, args[args.indexOf("--attempt") + 1], issuer));
		if (issuer.fault === "unexecutable-after-report") chmodSync(process.argv[1], 0o600);
		return;
	}
	if (command === "close") {
		const issuer = readIssuer(control);
		const verdict = issuer?.close ?? "quarantined";
		const { directory } = publishFixture(attemptDir, requestFromHeader(attemptDir, issuer?.storage), config, verdict);
		if (issuer?.row?.run === args[2] && issuer.row.outcome === "unfinished") {
			issuer.row = {
				...issuer.row,
				outcome: verdict,
				dispositionSha256: sha256(readFileSync(join(directory, "disposition.json"))),
			};
			writeIssuer(control, issuer);
		}
		process.exitCode = verdict === "unwired" ? 4 : 3;
		return;
	}

	if (command === "run" && args.includes("--delegation")) {
		await delegatedRun(control, config, attemptDir, args);
		return;
	}
	if (command === "stop") {
		writeFileSync(join(control, "stop.json"), JSON.stringify({ args, pid: process.pid, env: process.env }), {
			flag: "wx",
		});
		if (config.scenario === "ignore-stop") await setTimeout(4_000);
	} else {
		const value = (key: string) => args[args.indexOf(key) + 1];
		const request = {
			autonomy: process.argv[1],
			repository: value("--repository"),
			base: value("--base"),
			deadlineSeconds: Number(value("--deadline")),
			failAfterBundle: args.at(-1) === "1",
		};
		const reportFd = Number(value("--report-fd"));
		const report = (line: unknown) => writeFileSync(reportFd, `${JSON.stringify(line)}\n`);
		const { directory, scratch } = fixturePaths(attemptDir);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(join(control, "started.json"), JSON.stringify({ args, pid: process.pid, env: process.env }));
		const waitFor = async (name: string) => {
			const until = Date.now() + 5_000;
			while (!existsSync(join(control, name)) && Date.now() < until) await setTimeout(20);
		};
		if (config.scenario === "before-report") await waitFor("allocate");
		allocateFixture(attemptDir, request);
		if (config.scenario === "two-runs") mkdirSync(join(dirname(directory), "b".repeat(32)), { mode: 0o700 });
		const opening = {
			run: fixtureRun,
			run_dir: directory,
			scratch,
			mode: "development",
			base: request.base,
			ref: developmentRef,
			bundle_path: "/run/va/outputs/candidate.bundle",
			no_candidate_path: "/run/va/outputs/no-candidate.json",
		};
		process.stdout.write(`${JSON.stringify({ ...opening, run: "f".repeat(32) })}\n`);
		if (config.scenario === "conflict") report({ ...opening, run_dir: scratch });
		else if (config.scenario === "oversized") writeFileSync(reportFd, `${"x".repeat(65_537)}\n`);
		else if (!["no-report", "before-report"].includes(config.scenario)) report(opening);
		writeFileSync(join(control, "allocated"), "");
		if (["before-report", "wait-stop", "stop-clean"].includes(config.scenario)) await waitFor("stop.json");
		if (config.scenario === "ignore-stop") await setTimeout(5_000);
		const disposition =
			request.failAfterBundle || ["before-report", "wait-stop"].includes(config.scenario)
				? "quarantined"
				: config.scenario === "idle"
					? "idle"
					: "clean";
		if (!["unfinished", "inherited-pipe"].includes(config.scenario))
			publishFixture(attemptDir, request, config, disposition);
		const status = { clean: 0, idle: 5, quarantined: 3 }[disposition];
		if (!["no-report", "before-report"].includes(config.scenario))
			report({ mode: "development", run: fixtureRun, disposition, exit: status });
		if (config.scenario === "inherited-pipe") {
			const tail = spawn(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					'import { writeFileSync } from "node:fs"; setTimeout(() => writeFileSync(process.argv[1], ""), 3000);',
					join(control, "pipe-holder-ended"),
				],
				{
					env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? attemptDir },
					stdio: ["ignore", "inherit", "ignore"],
				},
			);
			tail.unref();
		}
		writeFileSync(join(control, "completed"), "");
		process.exitCode = config.scenario === "exit-mismatch" ? 1 : status;
	}
}
