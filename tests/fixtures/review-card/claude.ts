// Scripted Claude stream for the offline qualification card.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (key: string) => {
	const index = args.indexOf(key);
	if (index < 0 || !args[index + 1]) throw Error(`missing fixture option ${key}`);
	return args[index + 1];
};
const session = flag("--session-id");
const model = flag("--model");
const effort = flag("--effort");
const maxTurns = Number(flag("--max-turns"));
if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw Error("invalid fixture turn bound");
const config = process.env.CLAUDE_CONFIG_DIR;
if (!config || process.env.PATH !== "/usr/bin:/bin") throw Error("invalid fixture environment");
const output = join(config, session);
const scenario = readFileSync(join(output, "scenario"), "utf8").trim();
const emit = (event: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ session_id: session, ...event })}\n`);
const wait = ["cancel", "wall", "descendant", "lost-ack"].includes(scenario);
if (wait) {
	process.once("SIGTERM", () => {
		process.stdout.write(`${JSON.stringify({ session_id: session, type: "band-fixture-cancelled" })}\n`, () =>
			process.exit(143),
		);
	});
}
if (scenario === "lost-ack") {
	writeFileSync(join(output, "ready"), "waiting before acknowledgement");
	setInterval(() => {}, 1000);
} else {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	writeFileSync(join(output, "packet"), Buffer.concat(chunks));
	writeFileSync(join(output, "argv.json"), JSON.stringify(args));
	emit({ type: "system", subtype: "init", model, tools: ["Read"] });
	emit({ type: "api-request", output_config: { effort } });
	if (scenario === "descendant") {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", LANG: "C.UTF-8" },
			stdio: "ignore",
		});
		writeFileSync(join(output, "descendant"), String(child.pid));
		child.unref();
	}
	if (wait) {
		writeFileSync(join(output, "ready"), "waiting after init");
		setInterval(() => {}, 1000);
	} else if (scenario === "turns") {
		for (let turn = 0; turn < maxTurns; turn++) {
			emit({ type: "assistant", message: { id: String(turn), model } });
		}
		emit({ type: "result", subtype: "error_max_turns", is_error: true });
	} else {
		const fence = String.fromCharCode(96).repeat(3);
		emit({
			type: "result",
			subtype: "success",
			is_error: false,
			result: `${fence}band-review\n{"verdict":"pass","findings":[],"unverified":[]}\n${fence}`,
		});
		if (scenario === "output") process.stderr.write(Buffer.alloc(300 * 1024, 97));
	}
}
