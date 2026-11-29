// The scientific worker speaks only the command protocol of its authenticated endpoint.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

export const scienceCommands = ["next", "run", "assess", "verify", "belief"] as const;
export type ScienceArgs = { command: string; inputs: Record<string, string | number | string[]> };

export function invocation(task: number) {
	if (!Number.isSafeInteger(task) || task < 0) throw new Error("invalid pi task");
	return `pi-t${task}`;
}

export function scienceInputs(args: ScienceArgs, scratch: string) {
	if (!scienceCommands.some((command) => command === args.command)) throw new Error("unknown research command");
	const inputs = { ...args.inputs };
	if (args.command === "run" || args.command === "verify") {
		inputs.code = join(scratch, "analysis");
		inputs.cores ??= 1;
	}
	if (args.command === "next") inputs.limit ??= 1;
	return inputs;
}

export function inputDigest(inputs: ScienceArgs["inputs"]) {
	const canonical = JSON.stringify(inputs, Object.keys(inputs).sort()).replace(
		/[\u007f-\uffff]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	return createHash("sha256").update(canonical).digest("hex");
}

export async function scienceRequest(args: ScienceArgs, iid: string) {
	const socket = process.env.VERIFIABLY_ENDPOINT;
	const tokenFile = process.env.VERIFIABLY_TOKEN_FILE;
	const scratch = process.env.VERIFIABLY_SCRATCH;
	if (!socket || !tokenFile || !scratch) throw new Error("research handle is incomplete");
	const token = readFileSync(tokenFile, "ascii");
	if (!/^[\da-f]{64}$/.test(token)) throw new Error("invalid research credential");
	const stream = createConnection(socket);
	try {
		stream.write(
			`${JSON.stringify({
				version: "actor.v1",
				token,
				request: { command: args.command, inputs: scienceInputs(args, scratch), invocation_id: iid },
			})}\n`,
		);
		let reply = "";
		stream.setEncoding("utf8");
		for await (const chunk of stream) {
			reply += chunk;
			if (Buffer.byteLength(reply) > 1_048_576) throw new Error("oversized Science reply");
			if (reply.endsWith("\n")) return JSON.parse(reply);
		}
		throw new Error("incomplete Science reply");
	} finally {
		stream.destroy();
	}
}
