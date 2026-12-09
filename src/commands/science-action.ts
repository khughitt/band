import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Definition, createConversation, deliverAnswer, relayInbox, runTurn } from "../conversation/index.ts";
import { type Launcher, heldDetail, launchEnv, relayLauncher, reportOf } from "../quiet-host.ts";

/** What science-action prints when Relay withholds or refuses its launch; nothing started. */
export type NotLaunched =
	| { state: "held"; detail: string }
	| { state: "refused"; check: "quiet-host"; detail: string }
	| { state: "cancelled"; detail: string };

/** One quiet-host launch spans the operation, whatever turn it starts (docs/attempts.md#quiet-host-holds). */
export async function scienceActionMain(
	args: string[],
	launcher: Launcher = relayLauncher({ relayBin: null, env: launchEnv(process.env), pid: process.pid }),
) {
	const [operation, directory] = args;
	const launch = await launcher.enter(`band science-action ${operation ?? ""} ${directory ?? ""}`.trim());
	if (launch.state === "held") return { state: "held", detail: heldDetail(launch) } satisfies NotLaunched;
	if (launch.state === "refused")
		return { state: "refused", check: "quiet-host", detail: launch.code } satisfies NotLaunched;
	if (launch.state === "cancelled")
		return { state: "cancelled", detail: "quiet-host: cancelled during launch admission" } satisfies NotLaunched;
	const stop = new AbortController();
	const abort = () => stop.abort();
	process.on("SIGTERM", abort);
	process.on("SIGINT", abort);
	let leave: string;
	let result: Awaited<ReturnType<typeof execute>>;
	try {
		result = await execute(args, stop.signal);
	} finally {
		process.off("SIGTERM", abort);
		process.off("SIGINT", abort);
		leave = await launcher.leave(launch.id);
	}
	return { ...result, launch: reportOf(launch, leave) };
}

async function execute(args: string[], signal: AbortSignal) {
	const [operation, directory, file] = args;
	if (!directory) throw new Error("science-action requires a private conversation directory");
	const dir = resolve(directory);
	if (operation === "start" && file && args.length === 3) {
		const { definition, brief } = JSON.parse(readFileSync(file, "utf8")) as { definition: Definition; brief: string };
		if (
			definition.launch.kind !== "autonomy" ||
			!definition.launch.research ||
			typeof brief !== "string" ||
			!brief.trim()
		)
			throw new Error("expected a research definition and public brief");
		createConversation(dir, definition);
		return runTurn(dir, { kind: "input", requestId: "research-brief", content: brief }, signal);
	}
	if (operation === "resume" && args.length === 2) return runTurn(dir, { kind: "resume" }, signal);
	if (operation === "deliver" && file && args.length === 3)
		return deliverAnswer(
			dir,
			relayInbox(
				file,
				Object.fromEntries(
					Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
				),
				dir,
			),
			signal,
		);
	throw new Error("expected science-action start DIR BRIEF.json, resume DIR or deliver DIR RELAY");
}
