// Scripted Codex process for the offline qualification card: `login status` and one `exec` stream per scenario.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The namespace binds the slot at the fixed path; a portable backend names it in the one variable it adds.
const slot = process.env.BAND_FIXTURE_SLOT ?? "/run/band-slot";
const args = process.argv.slice(2);
const save = (name: string, contents: string | Buffer) => writeFileSync(join(slot, name), contents);
const scenarioFile = join(slot, "scenario");
const scenario = existsSync(scenarioFile) ? readFileSync(scenarioFile, "utf8").trim() : null;
const waitForSignal = () => new Promise<never>(() => setInterval(() => {}, 1000));
save("argv.json", JSON.stringify(args));
save("env.json", JSON.stringify(process.env));

if (args.length === 2 && args[0] === "login" && args[1] === "status") {
	// The fixture's pinned line; the adapter holds the same text as `codexLoggedInLine`.
	const loggedIn = "Logged in using ChatGPT";
	switch (scenario ?? "success") {
		case "success":
			console.log(loggedIn);
			break;
		case "status-unknown":
			console.log("Logged in using an API key");
			break;
		case "status-failed":
			console.log("Not logged in");
			process.exitCode = 1;
			break;
		case "status-flood":
			process.stdout.write(Buffer.alloc(8192, 97));
			break;
		case "status-slow":
			await new Promise((resolve) => setTimeout(resolve, 500));
			console.log(loggedIn);
			break;
		case "status-hang":
			save("ready", "waiting in login status");
			await waitForSignal();
			break;
		default:
			throw Error("unknown fixture status scenario");
	}
} else if (args[0] === "exec") {
	if (scenario === null) throw Error("missing fixture scenario");
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	save("stdin", Buffer.concat(chunks));
	const thread = randomUUID();
	save("thread-id", thread);

	type Frame = Record<string, unknown>;
	// A step is a frame written as one JSON line, or an operation on the process.
	type Step = Frame | ["raw", string] | ["stderr", number] | ["exit", number] | ["hang", "term" | "ignore" | "marker"];
	const item = (kind: "started" | "updated" | "completed", details: Frame, id = "item_0"): Frame => ({
		type: `item.${kind}`,
		item: { id, ...details },
	});
	const message = (text: string, phase?: string) =>
		item("completed", { type: "agent_message", text, ...(phase === undefined ? {} : { phase }) });
	const fence = String.fromCharCode(96).repeat(3);
	const verdict = `${fence}band-review\n{"verdict":"pass","findings":[],"unverified":[]}\n${fence}`;
	const started: Frame = { type: "thread.started", thread_id: thread };
	const turn: Frame = { type: "turn.started" };
	const usage = {
		input_tokens: 11,
		cached_input_tokens: 3,
		cache_write_input_tokens: 2,
		output_tokens: 7,
		reasoning_output_tokens: 5,
	};
	const completed = (counters?: unknown): Frame => ({
		type: "turn.completed",
		...(counters === undefined ? {} : { usage: counters }),
	});
	const answer = message(verdict, "final_answer");
	const open = [started, turn];
	const close = [answer, completed(usage)];
	const scripts: Record<string, Step[]> = {
		success: [...open, ...close],
		"thread-not-uuid": [{ type: "thread.started", thread_id: "thread-1" }, turn, ...close],
		"exit-before-id": [],
		"lost-ack": [["hang", "term"]],
		"duplicate-thread": [started, started, turn, ...close],
		"contradictory-id": [started, { ...turn, thread_id: randomUUID() }, ...close],
		"event-before-id": [turn, started, ...close],
	};
	const script = scripts[scenario];
	if (!script) throw Error("unknown fixture scenario");
	for (const step of script) {
		if (!Array.isArray(step)) process.stdout.write(`${JSON.stringify(step)}\n`);
		else if (step[0] === "raw") process.stdout.write(step[1]);
		else if (step[0] === "stderr") process.stderr.write(Buffer.alloc(step[1], 97));
		else if (step[0] === "exit") process.exitCode = step[1];
		else {
			if (step[1] === "ignore") process.on("SIGTERM", () => {});
			if (step[1] === "marker")
				process.once("SIGTERM", () => {
					process.stdout.write(`${JSON.stringify({ type: "band-fixture-cancelled", thread_id: thread })}\n`, () =>
						process.exit(143),
					);
				});
			save("ready", "waiting for a signal");
			await waitForSignal();
		}
	}
} else throw Error("unknown fixture command");
