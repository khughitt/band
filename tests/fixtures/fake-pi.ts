// A scripted stand-in for `pi --mode rpc` (pi 1.1.0 protocol: docs/rpc.md, rpc-commands.md, json.md).
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type snapshotRead from "../../src/runtime/snapshot-read.ts";
import { type ReadFixture, proveReads } from "./review-reads.ts";

/** What a worker might do to band's provider configuration in its agent directory (docs/attempt-record.md#provider-configuration). */
type ConfigOp =
	| "rewrite-models"
	| "rewrite-restore-models"
	| "replace-models"
	| "delete-models"
	| "override-models"
	| "transient-auth"
	| "swap-dir";

interface Script {
	sessionId?: string;
	version?: string;
	protocolFrame?: string;
	protocolAt?: "startup" | "prompt";
	modelCost?: unknown;
	// stopReason is the turn's terminal assistant reason (pi's "stop", "length", "toolUse", "error", "aborted").
	turns: { tokens: number; cost: number; text?: string; stopReason?: string }[];
	// Settle as aborted although crew sent no abort, as pi does when its own request was aborted.
	aborted?: boolean;
	// A file written when, and only when, a prompt command arrives.
	promptMarker?: string;
	// A file that receives the prompt text, so a test can hash what was sent.
	promptRecord?: string;
	hangAfterTurns?: number;
	ignoreAbort?: boolean;
	statsMode?: "normal" | "missing-total" | "decreasing" | "cost-decreasing" | "silent" | "fail";
	finalText?: string;
	exitAfterTurns?: number;
	edits?: { path: string; content: string }[];
	commit?: string;
	reportModel?: { provider: string; id: string };
	reportThinking?: string | null;
	omitThinking?: boolean;
	// Fields merged into the reported model, as when pi selected other limits than models.json declares.
	modelOverride?: Record<string, unknown>;
	hangMarker?: string;
	hangState?: boolean;
	startupDelayMs?: number;
	reads?: ReadFixture;
	foreignStats?: boolean;
	duplicateSettled?: boolean;
	snapshotMarker?: "missing" | "extra" | "duplicate" | "no-snippet";
	stateError?: string;
	hangPrompt?: boolean;
	hangFinal?: boolean;
	exitAtSettle?: boolean;
	exitAfterLastStats?: boolean;
	sessionEntries?: object[];
	configOps?: ConfigOp[];
}

const arg = (name: string) => {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
};
const scriptPath = process.env.FAKE_PI_SCRIPTS
	? (JSON.parse(process.env.FAKE_PI_SCRIPTS) as Record<string, string>)[`${arg("--provider")}/${arg("--model")}`]
	: process.env.FAKE_PI_SCRIPT;

function loadScript(file: string): { script: Script; sessionId: string } {
	const parsed = JSON.parse(readFileSync(file, "utf8")) as Script | { sequence: Script[] };
	if ("sequence" in parsed && Array.isArray(parsed.sequence)) {
		const idxFile = `${file}.index`;
		const idx = (() => {
			try {
				return Number(readFileSync(idxFile, "utf8").trim());
			} catch {
				return 0;
			}
		})();
		writeFileSync(idxFile, `${idx + 1}\n`);
		const item = parsed.sequence[idx];
		if (!item) {
			process.stderr.write(`fake-pi: no script at sequence index ${idx}\n`);
			process.exit(2);
		}
		return { script: item, sessionId: item.sessionId ?? `fake-session-${idx + 1}` };
	}
	const single = parsed as Script;
	return { script: single, sessionId: single.sessionId ?? "fake-session" };
}

if (process.argv.includes("--version")) {
	const raw = scriptPath ? (JSON.parse(readFileSync(scriptPath, "utf8")) as Script & { sequence?: Script[] }) : null;
	const ver = raw?.sequence ? raw.sequence[0]?.version : raw?.version;
	process.stdout.write(`${ver ?? "1.1.0"}\n`);
	process.exit(0);
}
if (!scriptPath) {
	process.stderr.write("fake-pi: no script for this model\n");
	process.exit(2);
}
const { script, sessionId: fakeSessionId } = loadScript(scriptPath);
// Blocks before reading any RPC, as a cold start on a loaded host does.
if (script.startupDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, script.startupDelayMs);
const sessionFile = join(arg("--session-dir") ?? dirname(scriptPath), "fake.jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
writeFileSync(
	sessionFile,
	`${JSON.stringify({ type: "session", version: 3, id: fakeSessionId, cwd: process.cwd() })}\n`,
);
// A path, or a JSON map from provider/model to a path when worker and reviewer must be recorded apart.
const recordPath = process.env.FAKE_PI_RECORD?.startsWith("{")
	? (JSON.parse(process.env.FAKE_PI_RECORD) as Record<string, string>)[`${arg("--provider")}/${arg("--model")}`]
	: process.env.FAKE_PI_RECORD;
const isJsonlRecord = Boolean(recordPath?.endsWith(".jsonl"));
let jsonlRecorded = false;
function appendJsonlRecord(prompt: string): void {
	if (!recordPath || !isJsonlRecord || jsonlRecorded) return;
	jsonlRecorded = true;
	appendFileSync(
		recordPath,
		`${JSON.stringify({
			sessionId: fakeSessionId,
			roleModel: `${arg("--provider")}/${arg("--model")}`,
			argv: process.argv.slice(2),
			prompt,
		})}\n`,
	);
}
if (recordPath && !isJsonlRecord) {
	writeFileSync(recordPath, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
}
process.on("exit", () => appendJsonlRecord(""));

// pi reports the selected model's declared limits and endpoint from the agent directory's models.json.
function declared(): Record<string, unknown> {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return {};
	try {
		const providers = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers ?? {};
		const def = providers[arg("--provider") ?? ""];
		const model = def?.models?.find((m: { id?: string }) => m.id === arg("--model"));
		if (!model) return {};
		return { baseUrl: def.baseUrl, contextWindow: model.contextWindow, maxTokens: model.maxTokens, cost: model.cost };
	} catch {
		return {};
	}
}

let tokens = 0;
let cost = 0;
let statsCalls = 0;
let running = false;
let aborted = false;
let settledOnce = false;
const out = (r: object) => process.stdout.write(`${JSON.stringify(r)}\n`);
if (arg("-e") && script.snapshotMarker !== "missing") {
	const marker = {
		type: "extension_ui_request",
		method: "notify",
		message: JSON.stringify({
			kind: "band-snapshot-tools",
			tools: script.snapshotMarker === "extra" ? ["snapshot_read", "read"] : ["snapshot_read"],
			promptVisible: script.snapshotMarker !== "no-snippet",
		}),
	};
	out(marker);
	if (script.snapshotMarker === "duplicate") out(marker);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function configOp(op: ConfigOp): Promise<void> {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) throw new Error("fake-pi: configOps need PI_CODING_AGENT_DIR");
	const models = join(dir, "models.json");
	const auth = join(dir, "auth.json");
	// crew seeds both files read-only; a worker writing one in place first makes it writable.
	const userWritable = (path: string) => chmodSync(path, statSync(path).mode | 0o200);
	switch (op) {
		case "rewrite-models":
			userWritable(models);
			writeFileSync(models, '{"providers":{},"x":1}');
			break;
		case "rewrite-restore-models": {
			const original = readFileSync(models);
			userWritable(models);
			writeFileSync(models, '{"providers":{},"x":2}');
			await sleep(20);
			writeFileSync(models, original);
			break;
		}
		case "replace-models": {
			const original = readFileSync(models);
			unlinkSync(models);
			writeFileSync(models, original);
			break;
		}
		case "delete-models":
			unlinkSync(models);
			break;
		case "override-models":
			userWritable(models);
			writeFileSync(models, '{"providers":{"anthropic":{"modelOverrides":{"x":{"cost":{"input":0}}}}}}');
			break;
		case "transient-auth":
			unlinkSync(auth);
			writeFileSync(auth, '{"x":{}}');
			await sleep(20);
			unlinkSync(auth);
			writeFileSync(auth, "{}");
			break;
		case "swap-dir": {
			// Moves only the directory: the seeded files are never opened, written or chmodded.
			const aside = `${dir}.aside`;
			renameSync(dir, aside);
			mkdirSync(dir);
			writeFileSync(models, '{"providers":{},"x":1}');
			writeFileSync(auth, '{"x":{}}');
			await sleep(20);
			rmSync(dir, { recursive: true });
			renameSync(aside, dir);
			break;
		}
	}
}

async function run(packet?: string): Promise<void> {
	if (script.reads) {
		const extensionPath = arg("-e");
		if (!packet || !extensionPath) throw new Error("fixture requires a snapshot extension and packet");
		const loaded: { default: typeof snapshotRead } = await import(pathToFileURL(extensionPath).href);
		const available: Parameters<Parameters<typeof snapshotRead>[0]["registerTool"]>[0][] = [];
		loaded.default({
			registerTool: (tool) => available.push(tool),
			on: () => {},
			getActiveTools: () => ["snapshot_read"],
		});
		const ok = await proveReads(
			Buffer.from(packet),
			script.reads,
			async (path) => {
				const reply = await available[0].execute("read", { file_path: path }, undefined, undefined, undefined);
				return reply.content[0].text;
			},
			false,
		);
		if (!ok) throw new Error("fixture Pi reads differ from pinned bytes");
	}
	running = true;
	for (const op of script.configOps ?? []) await configOp(op);
	for (const entry of script.sessionEntries ?? []) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
	if (script.protocolAt === "prompt") {
		await sleep(30);
		process.stdout.write(`${script.protocolFrame}\n`);
		return;
	}
	for (const e of script.edits ?? []) {
		mkdirSync(dirname(e.path), { recursive: true });
		writeFileSync(e.path, e.content);
	}
	if (script.commit) {
		execFileSync("git", ["add", "-A"]);
		execFileSync("git", ["commit", "-q", "-m", script.commit]);
	}
	out({ type: "agent_start" });
	for (let i = 0; i < script.turns.length; i++) {
		if (aborted) return;
		if (script.hangAfterTurns !== undefined && i >= script.hangAfterTurns) {
			if (script.hangMarker) writeFileSync(script.hangMarker, "hung");
			return;
		}
		const t = script.turns[i];
		out({ type: "turn_start" });
		out({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: t.text ?? "ok" },
		});
		await sleep(30);
		if (aborted) return;
		tokens += t.tokens;
		cost += t.cost;
		out({ type: "turn_end", message: { role: "assistant", stopReason: t.stopReason ?? "stop" }, toolResults: [] });
		if (i < script.turns.length - 1 || script.exitAfterTurns !== undefined) {
			await sleep(30);
			if (aborted) return;
		}
		if (script.exitAfterTurns !== undefined && i + 1 >= script.exitAfterTurns) process.exit(9);
	}
	out({ type: "agent_end", messages: [], willRetry: false });
	out({ type: "agent_settled", aborted: script.aborted === true });
	if (script.duplicateSettled) out({ type: "agent_settled", aborted: false });
	running = false;
	settledOnce = true;
	if (script.exitAtSettle) process.exit(0);
}

function stats(id: unknown): void {
	if (script.hangFinal && settledOnce && statsCalls >= script.turns.length) return;
	if (script.statsMode === "silent") return;
	if (script.exitAfterLastStats && settledOnce && statsCalls >= script.turns.length) process.exit(0);
	statsCalls++;
	if (script.statsMode === "fail") {
		out({ id, type: "response", command: "get_session_stats", success: false, error: "no stats" });
		return;
	}
	const total = script.statsMode === "decreasing" && statsCalls > 1 ? 0 : tokens;
	const reportedCost = script.statsMode === "cost-decreasing" && statsCalls > 1 ? 0.01 * (statsCalls - 1) : cost;
	const t =
		script.statsMode === "missing-total"
			? { input: tokens }
			: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total };
	out({
		id,
		type: "response",
		command: "get_session_stats",
		success: true,
		data: {
			sessionId: script.foreignStats ? "foreign-session" : fakeSessionId,
			sessionFile,
			tokens: t,
			cost: reportedCost,
		},
	});
}

let buf = "";
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let nl = buf.indexOf("\n");
	while (nl !== -1) {
		const line = buf.slice(0, nl);
		buf = buf.slice(nl + 1);
		nl = buf.indexOf("\n");
		const cmd = JSON.parse(line) as { id?: string; type: string; message?: string };
		switch (cmd.type) {
			case "prompt":
				appendJsonlRecord(cmd.message ?? "");
				if (script.promptMarker) writeFileSync(script.promptMarker, "prompted");
				if (script.promptRecord) writeFileSync(script.promptRecord, cmd.message ?? "");
				if (script.hangPrompt) break;
				out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
				void run(cmd.message);
				break;
			case "abort":
				if (script.ignoreAbort) break;
				aborted = true;
				// pi ends an interrupted turn as aborted (zero usage) before settling.
				if (running) out({ type: "turn_end", message: { role: "assistant", stopReason: "aborted" }, toolResults: [] });
				if (running) out({ type: "agent_settled", aborted: true });
				running = false;
				out({ id: cmd.id, type: "response", command: "abort", success: true });
				break;
			case "get_session_stats":
				stats(cmd.id);
				break;
			case "get_state":
				if (script.hangState) break;
				out({
					id: cmd.id,
					type: "response",
					command: "get_state",
					success: script.stateError === undefined,
					error: script.stateError,
					data: {
						sessionId: fakeSessionId,
						sessionFile,
						isStreaming: running,
						...(script.omitThinking
							? {}
							: {
									thinkingLevel: Object.hasOwn(script, "reportThinking")
										? script.reportThinking
										: (arg("--thinking") ?? null),
								}),
						model: {
							...(script.reportModel ?? { provider: arg("--provider") ?? "p", id: arg("--model") ?? "m" }),
							...declared(),
							...script.modelOverride,
							cost: Object.hasOwn(script, "modelCost")
								? script.modelCost
								: (declared().cost ?? { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
						},
					},
				});
				break;
			case "get_last_assistant_text":
				if (script.hangFinal && settledOnce) break;
				out({
					id: cmd.id,
					type: "response",
					command: "get_last_assistant_text",
					success: true,
					data: { text: script.finalText ?? null },
				});
				break;
			default:
				out({ id: cmd.id, type: "response", command: cmd.type, success: false, error: `unknown command ${cmd.type}` });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
if (script.protocolAt === "startup") process.stdout.write(`${script.protocolFrame}\n`);
