import { isAbsolute } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
	type DevelopmentResult,
	actorFault,
	declineDevelopment,
	developmentAttemptsRoot,
	developmentResult,
	inspectDevelopment,
	isDevelopmentAttemptId,
	isObjectId,
	isSha256,
	reconcileDevelopment,
	runDevelopment,
} from "../development/index.ts";
import { relayEnv } from "../environment.ts";
import { type Launcher, heldDetail, relayLauncher, reportOf } from "../quiet-host.ts";

export const DEVELOPMENT_USAGE = `  band development run --autonomy <absolute-executable> --repository <local-path> --base <full-oid> --deadline <seconds> [--fail-after-bundle]
  band development run --autonomy <absolute-executable> --repository <local-path> --base <full-oid> --deadline <seconds> --delegation <id> --grant-digest <sha256> -- <actor argv...>
  band development inspect <attempt-id>
  band development reconcile <attempt-id>
  band development decline <attempt-id> --candidate-sha256 <digest>`;

const runOptions = {
	autonomy: { type: "string" },
	repository: { type: "string" },
	base: { type: "string" },
	deadline: { type: "string" },
	"fail-after-bundle": { type: "boolean" },
	delegation: { type: "string" },
	"grant-digest": { type: "string" },
} as const;

function requireUniqueOptions(tokens: readonly { kind: string; name?: string }[]) {
	const seen = new Set<string>();
	for (const { kind, name } of tokens) {
		if (kind === "option-terminator") throw new Error("development accepts only the documented arguments");
		if (name === undefined) continue;
		if (seen.has(name)) throw new Error(`duplicate --${name}`);
		seen.add(name);
	}
}

async function developmentRun(args: string[], stateRoot: string, launcher: Launcher): Promise<DevelopmentResult> {
	// Everything after the first `--` is the granted command, passed to Autonomy untouched.
	const split = args.indexOf("--");
	const options = split === -1 ? args : args.slice(0, split);
	const actor = split === -1 ? null : args.slice(split + 1);
	const { values, tokens } = parseArgs({ args: options, options: runOptions, tokens: true });
	requireUniqueOptions(tokens);
	const { autonomy, repository, base, deadline, delegation } = values;
	const grantDigest = values["grant-digest"];
	const delegated = delegation !== undefined || grantDigest !== undefined || actor !== null;
	if (delegated) {
		if (delegation === undefined || grantDigest === undefined || actor === null)
			throw new Error("--delegation, --grant-digest and the granted command after -- go together");
		if (values["fail-after-bundle"]) throw new Error("--fail-after-bundle belongs to the supervised fixture run");
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(delegation)) throw new Error("--delegation must match [A-Za-z0-9_-]{1,64}");
		if (!isSha256(grantDigest)) throw new Error("--grant-digest must be 64 lowercase hex digits");
		const fault = actorFault(actor);
		if (fault) throw new Error(fault);
	}
	const deadlineSeconds = Number(deadline);
	if (
		!autonomy ||
		!isAbsolute(autonomy) ||
		!repository ||
		!isObjectId(base) ||
		!Number.isFinite(deadlineSeconds) ||
		deadlineSeconds <= 0
	)
		throw new Error("select an absolute --autonomy, local --repository, full lowercase --base and positive --deadline");
	const launch = await launcher.enter(
		`band development run ${repository}${delegated ? ` --delegation ${delegation}` : ""}`,
	);
	if (launch.state === "held") return developmentResult({ reason: "held", detail: heldDetail(launch) });
	if (launch.state === "refused") return developmentResult({ reason: "refused", detail: `quiet-host: ${launch.code}` });
	if (launch.state === "cancelled")
		return developmentResult({ reason: "cancelled", detail: "quiet-host: cancelled during launch admission" });
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	let leave: string;
	let result: DevelopmentResult;
	try {
		result = await runDevelopment(
			{
				autonomy,
				repository,
				base,
				deadlineSeconds,
				failAfterBundle: values["fail-after-bundle"] ?? false,
				...(delegated && delegation && grantDigest && actor
					? { delegation: { id: delegation, grantDigest, attempt: "" }, actor }
					: {}),
			},
			stateRoot,
			controller.signal,
		);
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
		leave = await launcher.leave(launch.id);
	}
	return { ...result, launch: reportOf(launch, leave) };
}

/** `run` asks Relay launch admission first (docs/attempts.md#quiet-host-holds); the other commands start no work. */
export async function developmentMain(
	args: string[],
	env: NodeJS.ProcessEnv,
	launcher: Launcher = relayLauncher({ relayBin: null, env: relayEnv(env), pid: process.pid }),
): Promise<number> {
	const [command, ...rest] = args;
	const stateRoot = developmentAttemptsRoot(env);
	let result: DevelopmentResult;
	try {
		if (command === "run") {
			result = await developmentRun(rest, stateRoot, launcher);
		} else if (command === "inspect" || command === "decline" || command === "reconcile") {
			const options: ParseArgsOptionsConfig =
				command === "decline" ? ({ "candidate-sha256": { type: "string" } } as const) : {};
			const { positionals, values, tokens } = parseArgs({ args: rest, options, allowPositionals: true, tokens: true });
			requireUniqueOptions(tokens);
			const [id] = positionals;
			if (positionals.length !== 1 || !isDevelopmentAttemptId(id))
				throw new Error("select one development attempt ULID");
			if (command === "inspect") result = await inspectDevelopment(stateRoot, id);
			else if (command === "reconcile") result = await reconcileDevelopment(stateRoot, id);
			else {
				const digest = values["candidate-sha256"];
				if (!isSha256(digest)) throw new Error("supply the candidate receipt SHA-256 with --candidate-sha256");
				result = await declineDevelopment(stateRoot, id, digest);
			}
		} else {
			throw new Error("select development run, inspect, reconcile or decline");
		}
	} catch (error) {
		result = developmentResult({ reason: "invalid-input", detail: (error as Error).message.slice(0, 1024) });
	}
	const { reason } = result;
	await new Promise<void>((resolve, reject) => {
		process.stdout.write(`${JSON.stringify(result)}\n`, (error) => (error ? reject(error) : resolve()));
	});
	if (reason === "invalid-input") return 2;
	if (reason === "unfinished" || reason === "unverifiable") return 1;
	if (command === "inspect") return result.ended ? 0 : 1;
	if (command === "decline") return reason === "declined" ? 0 : 2;
	if (reason === "cancelled") return 130;
	if (reason === "quarantined") return 3;
	if (reason === "unwired") return 4;
	if (reason === "idle") return 5;
	if (reason === "not-allocated") return 6;
	if (reason === "held") return 7;
	if (reason === "refused") return 2;
	return result.eligible ? 0 : 1;
}
