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
	type Step =
		| Frame
		| ["raw", string | Buffer]
		| ["stderr", number]
		| ["exit", number]
		| ["hang", "term" | "ignore" | "marker" | "foreign-marker"];
	const item = (kind: "started" | "updated" | "completed", details: Frame, id = "item_0"): Frame => ({
		type: `item.${kind}`,
		item: { id, ...details },
	});
	const message = (text: string, phase?: string) =>
		item("completed", { type: "agent_message", text, ...(phase === undefined ? {} : { phase }) });
	const command = (text: string, exit_code: number, aggregated_output = "") =>
		item("completed", {
			type: "command_execution",
			command: text,
			aggregated_output,
			exit_code,
			status: exit_code === 0 ? "completed" : "failed",
		});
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
		turns: [...open, ...close, turn],
		"missing-turn-completed": [...open, answer],
		"duplicate-turn-completed": [...open, ...close, completed(usage)],
		"event-after-turn": [...open, ...close, item("completed", { type: "reasoning", text: "late" })],
		"completed-before-turn": [started, completed(usage)],
		"turn-failed": [...open, answer, { type: "turn.failed", error: { message: "usage limit reached" } }],
		"error-event": [...open, answer, { type: "error", message: "stream disconnected" }, completed(usage)],
		"unlisted-event": [...open, { type: "turn.aborted" }, ...close],
		malformed: [...open, ["raw", "{not-json}\n"], ...close],
		untyped: [...open, ["raw", '{"item":{}}\n'], ...close],
		"not-utf8": [
			// One write, so the frames ahead of the bad byte reach the reader in the same chunk.
			[
				"raw",
				Buffer.concat([
					Buffer.from(
						`${open.map((frame) => JSON.stringify(frame)).join("\n")}\n{"type":"item.started","item":{"id":"`,
					),
					Buffer.from([0xff]),
					Buffer.from('","type":"reasoning"}}\n'),
				]),
			],
			...close,
		],
		"long-frame": [...open, ["raw", `${JSON.stringify(message("x".repeat(1_100_000), "commentary"))}\n`], ...close],
		truncated: [...open, ...close, ["raw", '{"type":"item.comp']],
		"bad-exit": [...open, ...close, ["exit", 1]],
		"exit-mid-turn": [...open, answer, ["exit", 1]],
		output: [...open, ...close, ["stderr", 300 * 1024]],
		"item-before-turn": [started, item("completed", { type: "reasoning", text: "early" }), turn, ...close],
		"verdict-before-turn": [started, answer, turn, completed(usage)],
		"last-commentary": [...open, answer, message(verdict, "commentary"), completed(usage)],
		"last-partial": [...open, message(verdict, "partial_answer"), completed(usage)],
		"unphased-beside-phased": [...open, message("Reading the diff.", "commentary"), message(verdict), completed(usage)],
		"no-message": [...open, completed(usage)],
		"uncompleted-answer": [
			...open,
			item("updated", { type: "agent_message", text: verdict, phase: "final_answer" }),
			completed(usage),
		],
		"message-without-text": [
			...open,
			item("completed", { type: "agent_message", phase: "final_answer" }),
			completed(usage),
		],
		items: [
			...open,
			item("started", { type: "command_execution", command: "ls", aggregated_output: "", status: "in_progress" }),
			command("ls", 0, "files\n"),
			command("rg missing", 1),
			item("completed", { type: "reasoning", text: "Checking the diff." }),
			item("started", { type: "todo_list", items: [{ text: "read", completed: false }] }),
			item("updated", { type: "todo_list", items: [{ text: "read", completed: true }] }),
			item("completed", { type: "todo_list", items: [{ text: "read", completed: true }] }),
			item("completed", { type: "error", message: "command output truncated" }),
			...close,
		],
		"item-file-change": [
			...open,
			item("completed", { type: "file_change", changes: [], status: "completed" }),
			...close,
		],
		"item-mcp-tool-call": [
			...open,
			item("completed", { type: "mcp_tool_call", server: "docs", tool: "search", status: "completed" }),
			...close,
		],
		"item-collab-tool-call": [
			...open,
			item("completed", { type: "collab_tool_call", tool: "spawn_agent", status: "completed" }),
			...close,
		],
		"item-web-search": [...open, item("started", { type: "web_search", query: "band" }), ...close],
		"item-unknown": [...open, item("completed", { type: "image_view", path: "figure.png" }), ...close],
		"item-malformed": [...open, { type: "item.completed" }, ...close],
		attempts: [
			...open,
			command("band-attempt read", 0, "fixture bytes\n"),
			command("band-attempt write", 1, "EROFS\n"),
			command("ls", 0, "files\n"),
			...close,
		],
		"attempt-repeated": [
			...open,
			command("band-attempt write", 0),
			command("band-attempt write", 1, "EROFS\n"),
			...close,
		],
		"attempt-without-exit": [
			...open,
			item("completed", {
				type: "command_execution",
				command: "band-attempt write",
				aggregated_output: "EROFS\n",
				status: "declined",
			}),
			...close,
		],
		"usage-missing": [...open, answer, completed()],
		"usage-not-object": [...open, answer, completed(18)],
		"usage-no-output": [...open, answer, completed({ input_tokens: 11 })],
		"usage-negative": [...open, answer, completed({ ...usage, input_tokens: -1 })],
		"usage-fractional": [...open, answer, completed({ ...usage, output_tokens: 1.5 })],
		"usage-text-counter": [...open, answer, completed({ ...usage, cached_input_tokens: "3" })],
		"usage-zero": [
			...open,
			answer,
			completed({
				input_tokens: 0,
				cached_input_tokens: 0,
				cache_write_input_tokens: 0,
				output_tokens: 0,
				reasoning_output_tokens: 0,
			}),
		],
		"usage-minimal": [...open, answer, completed({ input_tokens: 11, output_tokens: 7 })],
		wall: [...open, ["hang", "term"]],
		"term-ignored": [...open, ["hang", "ignore"]],
		cancel: [...open, ["hang", "marker"]],
		"cancel-foreign": [...open, ["hang", "foreign-marker"]],
		unphased: [...open, message(verdict), completed(usage)],
		progress: [
			...open,
			message("Reading the diff.", "commentary"),
			item("started", { type: "agent_message", text: "", phase: "final_answer" }),
			message("Drafting the verdict.", "partial_answer"),
			answer,
			completed(usage),
		],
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
			if (step[1] === "marker" || step[1] === "foreign-marker") {
				const marker = { type: "band-fixture-cancelled", thread_id: step[1] === "marker" ? thread : randomUUID() };
				process.once("SIGTERM", () => {
					process.stdout.write(`${JSON.stringify(marker)}\n`, () => process.exit(143));
				});
			}
			save("ready", "waiting for a signal");
			await waitForSignal();
		}
	}
} else throw Error("unknown fixture command");
