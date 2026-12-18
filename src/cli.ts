import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { attemptsRoot } from "./attempts.ts";
import { initializeSupervised } from "./commands/admission.ts";
import { ARTIFACT_REVIEW_USAGE, artifactReviewMain, artifactReviewOptions } from "./commands/artifact-review.ts";
import { DEVELOPMENT_USAGE, developmentMain } from "./commands/development.ts";
import { resolveMain } from "./commands/resolve.ts";
import { REVISION_USAGE, revisionCancelMain, revisionResumeMain } from "./commands/revision.ts";
import { scienceActionMain } from "./commands/science-action.ts";
import { loadPolicy } from "./config.ts";
import { bandEnv, relayEnv, which } from "./environment.ts";
import { harnessFactsReader } from "./facts.ts";
import type { Overrides } from "./grant.ts";
import { loreLauncher } from "./lore.ts";
import { relayLauncher } from "./quiet-host.ts";
import { type RecoveryDeps, recoverAll } from "./recovery.ts";
import { publicationCapability } from "./resolution/index.ts";
import { type RunDeps, bandRun } from "./run.ts";
import { scopeSpawner, stopAttemptUnits } from "./scopes.ts";
import { runSweep } from "./sweep-run.ts";
import { TasksCli, UnregisteredProjectError, runCommand } from "./tasks-cli.ts";

const USAGE = `usage:
  band run <task-id> [--kind code-xs] [--retry <decision-id>] [--model provider/model] [--review-route NAME] [--base <rev>] [--review any-change] [--max-usd N] [--max-tokens N] [--max-wall-seconds N]
${REVISION_USAGE}
  band resolve inspect|reconcile|repair <task-id> [--action <kind>]
  band resolve record <file> [--action <kind>]
  band science-action start DIR BRIEF.json | resume DIR | deliver DIR RELAY
  band admission init
  band recover
  band sweep [--policy <path>] [--project <prefix>]...
  ${ARTIFACT_REVIEW_USAGE}
  ${DEVELOPMENT_USAGE.trimStart()}`;

const policyPathOf = (env: NodeJS.ProcessEnv) =>
	join(env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config"), "band", "policy.toml");

async function flowsTrialsDir(env: NodeJS.ProcessEnv, tasksBin: string, bandRoot: string): Promise<string | null> {
	try {
		return join(
			await new TasksCli({ bin: tasksBin, cwd: bandRoot, env: bandEnv(env) }).projectRoot("flows"),
			"evals",
			"trials",
		);
	} catch (error) {
		if (!(error instanceof UnregisteredProjectError)) throw error;
		return null;
	}
}

async function deps(env: NodeJS.ProcessEnv): Promise<RunDeps> {
	const bandRoot = dirname(dirname(fileURLToPath(import.meta.url)));
	const PATH = env.PATH ?? "";
	const tasksBin = which("tasks", PATH);
	const piHome = join(env.HOME ?? "", ".pi", "agent", "AGENTS.md");
	const trialsDir = await flowsTrialsDir(env, tasksBin, bandRoot);
	return {
		env,
		spawner: scopeSpawner,
		pi: which("pi", PATH),
		tasksBin,
		reviewEffort: join(env.HOME ?? "", ".agents", "bin", "review-effort"),
		readFact: harnessFactsReader(join(env.HOME ?? "", ".agents", "bin", "harness-facts"), bandEnv(env)),
		attemptsRoot: attemptsRoot(env),
		graceMs: 10_000,
		profile: async (root) => {
			const childEnv = bandEnv(env);
			const r = await runCommand(childEnv)(loreLauncher(tasksBin, childEnv), ["profile", "session"], root);
			if (r.code !== 0) throw new Error(`profile: ${r.err || `exit ${r.code}`}`);
			return r.out.trim();
		},
		globalInstructions: piHome,
		trialsDir,
		bandRoot,
		stopUnits: stopAttemptUnits,
		launch: relayLauncher({ relayBin: null, env: relayEnv(env), pid: process.pid }),
	};
}

export interface CliIo {
	env?: NodeJS.ProcessEnv;
	policyPath?: string;
	attemptsRoot?: string;
	now?: () => number;
	runDeps?: RunDeps;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
}

export async function cliMain(argv: string[], io: CliIo = {}): Promise<number> {
	const env = io.env ?? process.env;
	const out = io.stdout ?? ((text: string) => console.log(text));
	const err = io.stderr ?? ((text: string) => console.error(text));
	const rootAttempts = io.attemptsRoot ?? attemptsRoot(env);
	const resolvedPolicyPath = io.policyPath ?? policyPathOf(env);
	const [command, ...rest] = argv;
	if (command === "science-action") {
		const result = await scienceActionMain(rest, undefined, env);
		out(JSON.stringify(result));
		if (result.state === "held") return 7;
		if (result.state === "refused") return 2;
		if (result.state === "cancelled") return 130;
		return "failure" in result && (result.failure || result.exitCode !== 0) ? 1 : 0;
	}
	if (command === "development") return developmentMain(rest, env);
	const bandRoot = io.runDeps?.bandRoot ?? dirname(dirname(fileURLToPath(import.meta.url)));
	if (command === "resume" || command === "cancel") {
		const abort = new AbortController();
		const onSig = () => abort.abort();
		process.once("SIGINT", onSig);
		process.once("SIGTERM", onSig);
		try {
			const ctx = {
				policyPath: resolvedPolicyPath,
				attemptsRoot: rootAttempts,
				bandRoot,
				env,
				signal: abort.signal,
				now: io.now,
				runDeps: io.runDeps,
			};
			const result = command === "resume" ? await revisionResumeMain(rest, ctx) : await revisionCancelMain(rest, ctx);
			out(JSON.stringify(result.output));
			return result.exitCode;
		} finally {
			process.removeListener("SIGINT", onSig);
			process.removeListener("SIGTERM", onSig);
		}
	}
	if (command === "artifact-review") {
		const abort = new AbortController();
		const cancel = () => abort.abort();
		process.once("SIGINT", cancel);
		process.once("SIGTERM", cancel);
		try {
			const options = artifactReviewOptions(resolvedPolicyPath, join(bandRoot, "kinds", "artifact-review.toml"), env);
			const result = await artifactReviewMain(rest, options, abort.signal);
			out(JSON.stringify(result.output));
			return result.exitCode;
		} finally {
			process.removeListener("SIGINT", cancel);
			process.removeListener("SIGTERM", cancel);
		}
	}
	if (command === "admission") {
		if (rest.length !== 1 || rest[0] !== "init") {
			err(USAGE);
			return 2;
		}
		try {
			const safeEnv = bandEnv(env);
			const result = await initializeSupervised(resolvedPolicyPath, {
				attemptsRoot: rootAttempts,
				tasksBin: io.runDeps?.tasksBin ?? which("tasks", env.PATH ?? ""),
				callerCwd: process.cwd(),
				env: safeEnv,
				run: runCommand(safeEnv),
				action: null,
			});
			out(JSON.stringify(result));
			return 0;
		} catch (error) {
			out(JSON.stringify({ check: "admission-init", detail: (error as Error).message }));
			return 2;
		}
	}
	if (command === "resolve") {
		const safeEnv = bandEnv(env);
		const policyPath = resolvedPolicyPath;
		const r = await resolveMain(rest, {
			attemptsRoot: rootAttempts,
			tasksBin: io.runDeps?.tasksBin ?? which("tasks", env.PATH ?? ""),
			callerCwd: process.cwd(),
			env: safeEnv,
			run: runCommand(safeEnv),
			action: null,
			reviewCap: existsSync(policyPath) ? loadPolicy(policyPath).tasks.reviewCap : null,
			retryConfig: { bandRoot, policyPath },
			now: io.now,
		});
		out(JSON.stringify(r.output, null, 2));
		return r.exitCode;
	}
	if (command === "recover") {
		if (rest.length) {
			err(USAGE);
			return 2;
		}
		const tasksBin = io.runDeps?.tasksBin ?? which("tasks", env.PATH ?? "");
		const safeEnv = bandEnv(env);
		const d: RecoveryDeps = {
			policyPath: resolvedPolicyPath,
			env,
			tasksBin,
			now: io.now,
			inbox: io.runDeps?.inbox,
			stopUnits: io.runDeps?.stopUnits ?? stopAttemptUnits,
			publication: publicationCapability({
				attemptsRoot: rootAttempts,
				tasksBin,
				callerCwd: process.cwd(),
				env: safeEnv,
				run: runCommand(safeEnv),
				action: null,
				retryConfig: { bandRoot, policyPath: resolvedPolicyPath },
			}),
		};
		const recovered = await recoverAll(rootAttempts, d);
		for (const r of recovered) out(JSON.stringify(r));
		return recovered.some((r) => r.error !== undefined || r.issues?.some((i) => i.check === "admission-held")) ? 1 : 0;
	}
	if (command === "sweep") {
		let projects: string[];
		let policyPath = resolvedPolicyPath;
		try {
			const parsed = parseArgs({
				args: rest,
				options: { policy: { type: "string" }, project: { type: "string", multiple: true } },
			});
			projects = parsed.values.project ?? [];
			if (parsed.values.policy !== undefined) policyPath = resolve(parsed.values.policy);
		} catch (error) {
			err(`band: ${(error as Error).message}\n${USAGE}`);
			return 2;
		}
		if (!existsSync(policyPath)) {
			err(`band: no policy at ${policyPath}; copy policy.example.toml there and edit it`);
			return 2;
		}
		try {
			const tasksBin = io.runDeps?.tasksBin ?? which("tasks", env.PATH ?? "");
			const nowFn = io.now;
			const { report, exitCode } = await runSweep(
				{ policyPath, projects },
				{
					env,
					tasksBin,
					bandRoot,
					attemptsRoot: rootAttempts,
					trialsDir: await flowsTrialsDir(env, tasksBin, bandRoot),
					now: nowFn ? () => new Date(nowFn()) : () => new Date(),
				},
			);
			out(JSON.stringify(report, null, 2));
			return exitCode;
		} catch (error) {
			err(`band: ${(error as Error).message}`);
			return 2;
		}
	}
	if (command !== "run") {
		err(USAGE);
		return 2;
	}
	const options = {
		kind: { type: "string" },
		retry: { type: "string" },
		model: { type: "string" },
		"review-route": { type: "string" },
		base: { type: "string" },
		review: { type: "string" },
		"max-usd": { type: "string" },
		"max-tokens": { type: "string" },
		"max-wall-seconds": { type: "string" },
	} as const;
	let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: rest, allowPositionals: true, options });
	} catch (error) {
		err(`band: ${(error as Error).message}\n${USAGE}`);
		return 2;
	}
	const { values, positionals } = parsed;
	if (positionals.length !== 1) {
		err(USAGE);
		return 2;
	}
	if (values["review-route"] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(values["review-route"])) {
		err("band: --review-route needs a named policy alias");
		return 2;
	}
	if (values.review !== undefined && values.review !== "any-change") {
		err("band: --review must be any-change");
		return 2;
	}
	const num = (v: string | undefined, name: string) => {
		if (v === undefined) return undefined;
		const n = Number(v);
		if (!(n > 0) || !Number.isFinite(n)) throw new Error(`--${name} must be a positive number`);
		return n;
	};
	let budget: Overrides["budget"];
	try {
		budget = Object.fromEntries(
			Object.entries({
				usd: num(values["max-usd"], "max-usd"),
				tokens: num(values["max-tokens"], "max-tokens"),
				wallSeconds: num(values["max-wall-seconds"], "max-wall-seconds"),
			}).filter(([, v]) => v !== undefined),
		);
	} catch (error) {
		err(`band: ${(error as Error).message}`);
		return 2;
	}
	const policyPath = resolvedPolicyPath;
	if (!existsSync(policyPath)) {
		err(`band: no policy at ${policyPath}; copy policy.example.toml there and edit it`);
		return 2;
	}
	const ac = new AbortController();
	let signals = 0;
	const onSignal = () => {
		signals++;
		if (signals > 1) process.exit(130);
		err("band: cancelling the attempt; a second signal exits at once");
		ac.abort();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	let d: RunDeps;
	try {
		d = io.runDeps ?? (await deps(env));
	} catch (error) {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		err(`band: preflight: ${(error as Error).message}`);
		return 2;
	}
	try {
		const r = await bandRun(
			{
				taskId: positionals[0],
				kind: values.kind,
				retry: values.retry,
				policyPath,
				overrides: {
					model: values.model,
					reviewRoute: values["review-route"],
					budget,
					...(values.base !== undefined ? { base: values.base } : {}),
					...(values.review !== undefined ? { review: values.review as "any-change" } : {}),
				},
				signal: ac.signal,
			},
			d,
		);
		out(JSON.stringify(r));
		return r.exitCode;
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
	}
}

if (import.meta.main) {
	cliMain(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(e) => {
			console.error(`band: ${(e as Error).message}`);
			process.exit(1);
		},
	);
}
