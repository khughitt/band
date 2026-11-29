// Offline controller and participant subprocesses for the Flows integration.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Native, Participant } from "../../src/admission/index.ts";
import type { ArtifactRuntime } from "../../src/artifact-review/index.ts";
import { sha256 } from "../../src/artifact-review/input.ts";
import { captureCommand } from "../../src/capture.ts";
import { artifactReviewMain, artifactReviewOptions } from "../../src/commands/artifact-review.ts";
import { type Snapshot, prepareReviewSnapshot } from "../../src/runtime/index.ts";

type Config = {
	root: string;
	kind: string;
	policy: string;
	repository: string;
	task: string;
	mode: "mutate" | "hold" | "hold-admission" | "ordinary";
	tasksBin: string;
	verdictPath?: string;
};
type Inputs = {
	participant: Participant;
	packet: string;
	role: string;
	rubric: string;
	specialist: { digest: string; bytes: string } | null;
	snapshot: Snapshot;
	reads: string[];
};
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

// These keys come from the test's explicitly isolated controller environment.
const env = {
	PATH: process.env.PATH ?? "",
	HOME: process.env.HOME ?? "",
	USER: "band-artifact-fixture",
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? "",
	XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
};
const [mode, configPath, ...args] = process.argv.slice(2);
const config = json<Config>(configPath);

async function participant(input: Inputs) {
	const { slot, route, effort } = input.participant;
	const note = "review: impl round 2 — verdict: revise; findings: Important 1; reviewer: codex";
	const tasks = (bin: string, ...argv: string[]) =>
		spawnSync(bin, argv, { env, cwd: process.cwd(), encoding: "utf8", timeout: 5_000 });
	const wrapperRead = tasks("tasks", "show", config.task, "--json").status;
	const wrapperWrite = tasks("tasks", "note", config.task, "wrapper mutation should be refused").status;
	const index = json<{ entries: { path: string; readPath?: string; sha256?: string }[] }>(input.snapshot.manifestPath);
	const readPaths = input.reads.filter((path) => {
		const entry = index.entries.find((e) => e.path === path);
		return entry?.readPath && sha256(readFileSync(join(input.snapshot.root, entry.readPath))) === entry.sha256;
	});
	if (config.mode === "mutate" && slot === "lead") {
		const git = (...argv: string[]) =>
			spawnSync("/usr/bin/git", argv, {
				env,
				cwd: process.cwd(),
				encoding: "utf8",
				timeout: 5_000,
			}).stdout.trim();
		if (
			git("rev-parse", "--show-toplevel") !== config.repository ||
			git("rev-parse", "--absolute-git-dir") !== join(config.repository, ".git")
		)
			throw Error("tracker fixture escaped its test repository");
		const write = tasks(config.tasksBin, "note", config.task, note);
		if (write.status !== 0 || JSON.parse(write.stdout).id !== config.task)
			throw Error("real isolated tracker writer did not commit the mutation");
	}
	const packetDigest = sha256(Buffer.from(input.packet, "base64"));
	const roleDigest = sha256(Buffer.from(input.role, "base64"));
	const rubricDigest = sha256(Buffer.from(input.rubric, "base64"));
	const specialistDigest = input.specialist ? sha256(Buffer.from(input.specialist.bytes, "base64")) : null;
	if (input.specialist && specialistDigest !== input.specialist.digest) throw Error("specialist handoff differs");
	const native: Native = { session: randomUUID(), model: route.model, effort };
	writeFileSync(
		join(config.root, `${slot}.evidence.json`),
		JSON.stringify({ native, packetDigest, roleDigest, rubricDigest, wrapperRead, wrapperWrite, readPaths }),
		{ flag: "wx" },
	);
	writeFileSync(join(config.root, `${slot}.started`), "", { flag: "wx" });
	if (config.mode === "hold") {
		const until = Date.now() + 9_000;
		while (!existsSync(join(config.root, "release")) && Date.now() < until) await delay(25);
	}
	const output =
		slot === "testEvidenceSpecialist"
			? Buffer.from("fixture test evidence")
			: config.verdictPath
				? readFileSync(config.verdictPath)
				: Buffer.from(
						specialistDigest ? `fixture verdict citing ${specialistDigest}. No disagreements.` : "fixture verdict",
					);
	console.log(JSON.stringify({ native, output: output.toString("base64"), readPaths, specialistDigest }));
}

function fixtureRuntime(): ArtifactRuntime {
	let snapshot: Snapshot | undefined;
	return {
		async resolve(name) {
			if (config.mode === "hold-admission") {
				writeFileSync(join(config.root, "route.resolving"), "");
				const until = Date.now() + 5_000;
				while (!existsSync(join(config.root, "route.release")) && Date.now() < until) await delay(25);
				if (!existsSync(join(config.root, "route.release"))) throw Error("timed out waiting for fixture release");
			}
			if (name !== "claude-sonnet-included" && name !== "pi-hyper-readonly") throw Error("fixture route denied");
			return {
				name,
				harness: name === "claude-sonnet-included" ? "claude-code" : "pi",
				model: name === "claude-sonnet-included" ? "claude-sonnet-5-5" : "hyper/fixture",
				digest: sha256(name),
				maxChargeMicros: 0,
			};
		},
		async run(input, start, observe) {
			const { participant, work } = input;
			if (!snapshot) {
				const prepared = await prepareReviewSnapshot(work.repository, work.tree, input.attempt.dir, input.signal);
				if (!prepared.ok) throw Error(prepared.detail);
				snapshot = prepared.value;
			}
			if (!input.tasksShim) throw Error("read-only Tasks wrapper unavailable");
			const packet = input.packet.toString("base64");
			const specialist = input.specialist && {
				digest: input.specialist.digest,
				bytes: input.specialist.bytes.toString("base64"),
			};
			const request: Inputs = {
				participant,
				packet,
				specialist,
				snapshot,
				reads: work.requiredReads,
				role: input.role.toString("base64"),
				rubric: input.rubric.toString("base64"),
			};
			const path = join(input.attempt.dir, `${participant.slot}.fixture.json`);
			writeFileSync(path, JSON.stringify(request), { flag: "wx", mode: 0o400 });
			const reply = await start(() =>
				captureCommand(
					process.execPath,
					[process.argv[1], "participant", configPath, path],
					{ ...env, PATH: `${dirname(input.tasksShim as string)}:${env.PATH}` },
					10_000,
					work.repository,
					config.mode === "hold" ? undefined : input.signal,
				),
			);
			writeFileSync(join(config.root, `${participant.slot}.exited`), "", { flag: "wx" });
			if (reply.code !== 0) throw Error(reply.err || "scripted participant failed");
			const result = JSON.parse(reply.out) as {
				native: Native;
				output: string;
				readPaths: string[];
				specialistDigest: string | null;
			};
			observe(result.native);
			return {
				...result,
				output: Buffer.from(result.output, "base64"),
				drained: config.mode !== "hold",
				usage: { tokens: 0, cashUsd: 0 },
				exit: { code: 0, signal: null, timedOut: false, stopped: false },
			};
		},
		async drain(row) {
			if (existsSync(join(config.root, "interrupt-drain"))) {
				writeFileSync(join(config.root, "drain.started"), "", { flag: "wx" });
				await delay(8_000);
			}
			const active = row.children.filter((p) => p.started && !p.completion);
			const exited = active.map((p) => `${p.slot}.exited`);
			return { drained: exited.every((file) => existsSync(join(config.root, file))), exited };
		},
	};
}

if (mode === "participant") await participant(json<Inputs>(args[0]));
else if (mode === "controller") {
	const options = artifactReviewOptions(config.policy, config.kind, env);
	const clock = join(config.root, "clock");
	const result = await artifactReviewMain(args, {
		...options,
		tasksBin: config.tasksBin,
		runtime: fixtureRuntime(),
		now: () => (existsSync(clock) ? Number(readFileSync(clock, "utf8")) : Date.now()),
	});
	console.log(JSON.stringify(result.output));
	process.exitCode = result.exitCode;
} else throw Error("fixture mode must be controller or participant");
