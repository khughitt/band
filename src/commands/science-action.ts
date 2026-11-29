import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Definition, createConversation, deliverAnswer, relayInbox, runTurn } from "../conversation/index.ts";

export async function scienceActionMain(args: string[]) {
	const stop = new AbortController();
	const abort = () => stop.abort();
	process.on("SIGTERM", abort);
	process.on("SIGINT", abort);
	try {
		return await execute(args, stop.signal);
	} finally {
		process.off("SIGTERM", abort);
		process.off("SIGINT", abort);
	}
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
