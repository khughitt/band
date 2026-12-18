import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cliMain } from "../src/cli.ts";
import { scienceActionMain } from "../src/commands/science-action.ts";
import { createConversation } from "../src/conversation/index.ts";
import { EventLog } from "../src/events.ts";
import { type CurationAttempt, curationAttempt, keepAll, reply } from "./helpers/curation.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { tmpDir } from "./helpers/tmp.ts";

const openFixtures: CurationAttempt[] = [];
afterEach(async () => {
	for (const g of openFixtures.splice(0)) await g.close();
});

const reviewBlock = (payload: Record<string, unknown>) =>
	`Checked proposal.\n\n\`\`\`band-review\n${JSON.stringify(payload)}\n\`\`\``;

interface RelayCall {
	argv: string[];
	stateDir: string | null;
	leaked: string | null;
}

function writeRecordingRelay(binDir: string, storeFile: string, logFile: string): string {
	const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  argv: args,
  stateDir: process.env.RELAY_STATE_DIR ?? null,
  leaked: process.env.BAND_TEST_SECRET ?? null,
}) + "\\n");
if (args[0] === "quiet-host") {
  if (args[1] === "enter") { console.log(JSON.stringify({ state: "admitted", id: args[2] })); process.exit(0); }
  if (args[1] === "leave") { console.log(JSON.stringify({ state: "ended", end: "left" })); process.exit(0); }
}
if (args[0] !== "inbox") { console.error("unexpected subcommand"); process.exit(2); }
if (args[1] === "--help" || args[1] === "help") { console.log("usage: relay inbox ask|show|take|withdraw"); process.exit(0); }
const storePath = ${JSON.stringify(storeFile)};
const load = () => fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {};
const save = (d) => fs.writeFileSync(storePath, JSON.stringify(d, null, 2));
const sub = args[1];
const store = load();
const notFound = (id) => { console.error(JSON.stringify({ error: { detail: "NOT_FOUND: " + id } })); process.exit(1); };
if (sub === "ask") {
  const msg = JSON.parse(fs.readFileSync(args[args.indexOf("--file") + 1], "utf8"));
  if (!store[msg.id]) store[msg.id] = { id: msg.id, kind: "question", state: "pending", message: msg, answer: null };
  save(store);
  console.log(JSON.stringify({ entry: store[msg.id] }));
  process.exit(0);
}
if (sub === "show") {
  const id = args[2];
  if (!store[id]) notFound(id);
  console.log(JSON.stringify({ entry: store[id] }));
  process.exit(0);
}
if (sub === "withdraw") {
  const id = args[args.indexOf("--reason") + 2];
  if (!store[id]) notFound(id);
  if (store[id].state === "pending") store[id].state = "withdrawn";
  save(store);
  console.log(JSON.stringify({ entry: store[id] }));
  process.exit(0);
}
process.exit(2);
`;
	const target = join(binDir, "relay");
	writeFileSync(target, script);
	chmodSync(target, 0o755);
	return target;
}

function readCalls(logFile: string): RelayCall[] {
	if (!existsSync(logFile)) return [];
	return readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as RelayCall);
}

function enableRevision(policyPath: string): void {
	const text = readFileSync(policyPath, "utf8")
		.replace('document_kinds = ["curation-proposal"]', 'document_kinds = ["curation-proposal", "curation-revision"]')
		.replace(/^execution_cap = .*$/m, "execution_cap = 1")
		.replace(/^interactive_reserve = .*$/m, "interactive_reserve = 0");
	writeFileSync(
		policyPath,
		[
			text,
			"",
			"[sources.tasks.revision.curation-revision]",
			"max_launches = 4",
			"tokens = 2000000",
			"wall_seconds = 2400",
			'question_route = "operator-inbox"',
			"",
		].join("\n"),
	);
}

async function setupWaitingAttempt() {
	const g = await curationAttempt();
	openFixtures.push(g);
	enableRevision(g.policyPath);

	const binDir = join(g.dir, "relay-bin");
	mkdirSync(binDir, { recursive: true });
	const storeFile = join(g.dir, "relay-store.json");
	const logFile = join(g.dir, "relay-calls.jsonl");
	const relayBin = writeRecordingRelay(binDir, storeFile, logFile);
	const relayStateDir = join(g.dir, "custom-relay-state");

	g.scriptSequence("worker", [
		{ sessionId: "w1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g.targets)) },
	]);
	g.scriptSequence("reviewer", [
		{
			sessionId: "r1",
			turns: [{ tokens: 9, cost: 0 }],
			finalText: reviewBlock({
				findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Ambiguous", fix: "Clarify" }],
				unverified: [],
				verdict: "needs answer",
				clarification: "Keep both records?",
			}),
		},
	]);

	const env: NodeJS.ProcessEnv = {
		...g.deps.env,
		PATH: `${binDir}:${g.deps.env.PATH ?? ""}`,
		RELAY_STATE_DIR: relayStateDir,
		BAND_TEST_SECRET: "must-not-leak",
	};
	const runDeps = { ...g.deps, env, relayBin, launch: recordingLauncher() };

	let runOut = "";
	let runErr = "";
	const runCode = await cliMain(["run", g.request, "--kind", "curation-revision"], {
		env,
		policyPath: g.policyPath,
		attemptsRoot: g.deps.attemptsRoot,
		runDeps,
		stdout: (s) => {
			runOut += s;
		},
		stderr: (s) => {
			runErr += s;
		},
	});
	expect(runCode, runErr || runOut).toBe(0);
	const attemptId = (JSON.parse(runOut) as { attemptId: string }).attemptId;
	return { g, attemptId, env, runDeps, logFile, relayStateDir, relayBin };
}

describe("Relay inbox calls keep RELAY_STATE_DIR and drop unrelated variables", () => {
	it("passes RELAY_STATE_DIR on band run, band resume and band cancel", async () => {
		const { g, attemptId, env, runDeps, logFile, relayStateDir } = await setupWaitingAttempt();

		const probeCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "--help");
		expect(probeCalls).toHaveLength(1);
		expect(probeCalls[0]).toMatchObject({ stateDir: relayStateDir, leaked: null });

		const askCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "ask");
		expect(askCalls).toHaveLength(1);
		expect(askCalls[0]).toMatchObject({ stateDir: relayStateDir, leaked: null });

		const resumeCode = await cliMain(["resume", attemptId], {
			env,
			policyPath: g.policyPath,
			attemptsRoot: g.deps.attemptsRoot,
			runDeps,
			stdout: () => {},
			stderr: () => {},
		});
		expect(resumeCode).toBe(0);
		const showCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "show");
		expect(showCalls.length).toBeGreaterThanOrEqual(1);
		for (const c of showCalls) expect(c).toMatchObject({ stateDir: relayStateDir, leaked: null });

		const cancelCode = await cliMain(["cancel", attemptId], {
			env,
			policyPath: g.policyPath,
			attemptsRoot: g.deps.attemptsRoot,
			runDeps,
			stdout: () => {},
			stderr: () => {},
		});
		expect(cancelCode).toBe(0);
		const withdrawCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "withdraw");
		expect(withdrawCalls).toHaveLength(1);
		expect(withdrawCalls[0]).toMatchObject({ stateDir: relayStateDir, leaked: null });
	});

	it("passes RELAY_STATE_DIR when band recover withdraws an expired revision question", async () => {
		const { g, attemptId, env, runDeps, logFile, relayStateDir } = await setupWaitingAttempt();

		let recOut = "";
		let recErr = "";
		const recCode = await cliMain(["recover"], {
			env,
			policyPath: g.policyPath,
			attemptsRoot: g.deps.attemptsRoot,
			runDeps,
			now: () => Date.now() + 30 * 86_400_000,
			stdout: (s) => {
				recOut += s;
			},
			stderr: (s) => {
				recErr += s;
			},
		});
		expect(recCode, recErr || recOut).toBe(0);
		const recovered = recOut
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { id: string; ended: string | null });
		expect(recovered.find((r) => r.id === attemptId)).toMatchObject({ ended: "interrupted" });
		const withdrawCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "withdraw");
		expect(withdrawCalls).toHaveLength(1);
		expect(withdrawCalls[0]).toMatchObject({ stateDir: relayStateDir, leaked: null });
	});

	it("passes RELAY_STATE_DIR and strips secrets in science-action deliver", async () => {
		const root = tmpDir("band-sci-relay-");
		const convDir = join(root, "conv");
		const binDir = join(root, "bin");
		mkdirSync(binDir, { recursive: true });
		const logFile = join(root, "relay-calls.jsonl");
		const relayBin = writeRecordingRelay(binDir, join(root, "relay-store.json"), logFile);
		const relayStateDir = join(root, "custom-relay-state");

		createConversation(convDir, {
			schema: 1,
			piInstall: root,
			modelId: "claude-haiku-5-5",
			extensions: [],
			launch: { kind: "direct", modelUrl: "http://127.0.0.1:1", deadlineSeconds: 60 },
			context: { project: "band", taskId: "band-000001" },
		});
		const qId = "11111111-2222-4333-8444-555555555555";
		const askedAt = 1_800_000_000_000;
		const log = new EventLog(join(convDir, "events.jsonl"));
		log.append("turn-ended", {
			turn: 1,
			report: {
				sessionId: "s1",
				question: {
					questionId: qId,
					taskId: 1,
					kind: "choice",
					title: "Clarify",
					prompt: "Choose?",
					choices: [{ id: "a", label: "A" }],
					askedAt,
					expiresAt: askedAt + 7 * 24 * 60 * 60 * 1000,
				},
			},
		});
		log.append("published", { questionId: qId });

		const sciEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH ?? "",
			HOME: root,
			RELAY_STATE_DIR: relayStateDir,
			BAND_TEST_SECRET: "must-not-leak",
		};
		const res = await scienceActionMain(["deliver", convDir, relayBin], recordingLauncher(), sciEnv);
		expect(res).toMatchObject({ state: "closed", reason: "pruned" });
		const showCalls = readCalls(logFile).filter((c) => c.argv[0] === "inbox" && c.argv[1] === "show");
		expect(showCalls).toHaveLength(1);
		expect(showCalls[0]).toMatchObject({ stateDir: relayStateDir, leaked: null });
	});
});
