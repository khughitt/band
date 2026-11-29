// The whole wait, offline: the pinned pi-durable, a scripted loopback model and an in-memory relay.
import { spawn } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	type Definition,
	type Inbox,
	type InboxEntry,
	type Launch,
	acknowledgeTurn,
	createConversation,
	deliverAnswer,
	publishQuestion,
	runTurn,
} from "../src/conversation/index.ts";
import { launchTurn } from "../src/conversation/launch.ts";
import { readStore } from "../src/conversation/record.ts";
import { type BandEvent, EventLog } from "../src/events.ts";
import { type ModelReply, callText, scriptedModel } from "./helpers/conversation.ts";
import { tmpDir } from "./helpers/tmp.ts";

const piInstall = join(process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi"), "1.1.0");
const installed = existsSync(join(piInstall, "node_modules/@earendil-works/pi-durable/package.json"));
const extension = new URL("./fixtures/conversation-extension.mjs", import.meta.url).pathname;
const supervisor = new URL("./fixtures/conversation-autonomy.ts", import.meta.url).href;
const none = new AbortController().signal;

const layer = {
	id: "layer",
	header: "Layer",
	prompt: "Which layer?",
	type: "single",
	options: [
		{ id: "causal", label: "Causal" },
		{ id: "statistical", label: "Statistical" },
	],
};
const ask: ModelReply = { tool: "ask_question", input: { items: [layer] } };
const answered = (option = "causal") => ({
	answerId: "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa",
	outcome: "answered",
	values: { layer: { type: "choice", optionIds: [option] } },
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeInbox() {
	const entries = new Map<string, InboxEntry & { message: unknown }>();
	const calls: string[] = [];
	const entry = (id: string) => {
		const found = entries.get(id);
		if (!found) throw new Error("no such entry");
		return found;
	};
	const inbox: Inbox = {
		async ask(message) {
			calls.push("ask");
			const saved = entries.get(message.id);
			if (saved) expect(message).toEqual(saved.message);
			else entries.set(message.id, { message, state: "pending", answer: null });
			return entry(message.id);
		},
		async show(id) {
			calls.push("show");
			return entries.get(id) ?? null;
		},
		async take(id) {
			calls.push("take");
			const found = entries.get(id);
			if (!found) return null;
			if (!found.answer) throw new Error("NOT_ANSWERED");
			found.state = "consumed";
			return found;
		},
	};
	const only = () => {
		expect(entries.size).toBe(1);
		return [...entries.keys()][0];
	};
	const respond = (value: InboxEntry["answer"], state = "answered") =>
		Object.assign(entry(only()), { state, answer: value });
	return { inbox, entries, calls, only, respond };
}

async function conversation(replies: ModelReply[], launch?: (root: string, url: string) => Launch) {
	const root = tmpDir("band-conversation-");
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const model = await scriptedModel(replies);
	cleanups.push(() => model.close());
	const dir = join(root, "c");
	const definition: Definition = {
		schema: 1,
		piInstall,
		modelId: "claude-haiku-5-5",
		extensions: launch ? [extension] : [],
		launch: launch?.(root, model.url) ?? { kind: "direct", modelUrl: model.url, deadlineSeconds: 60 },
		context: { project: "band", taskId: "band-000001" },
	};
	createConversation(dir, definition);
	const events = () => new EventLog(join(dir, "events.jsonl")).read().events;
	return {
		root,
		dir,
		model,
		events,
		start: () => runTurn(dir, { kind: "input", requestId: "start", content: "Go." }, none),
	};
}

const of = (events: BandEvent[], type: string) => events.filter((event) => event.type === type);

/** Every process whose environment or command line names this conversation's files. */
function livingUnder(root: string): string[] {
	return readdirSync("/proc").filter((pid) => {
		if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return false;
		try {
			return ["cmdline", "environ"].some((name) => readFileSync(`/proc/${pid}/${name}`, "utf8").includes(root));
		} catch {
			return false;
		}
	});
}

describe.skipIf(!installed)("a conversation over the pinned pi-durable", () => {
	it("waits with nothing running, then resumes from the answer with its transcript intact", async () => {
		const { root, dir, model, events, start } = await conversation([ask, { text: "Using causal." }]);
		const relay = fakeInbox();
		const first = await start();
		expect(first).toMatchObject({ exitCode: 0, stderr: "", failure: null, report: { settlement: null, liveTasks: 0 } });
		expect(model.calls).toHaveLength(1);
		const asked = await publishQuestion(dir, relay.inbox);
		expect(asked).toEqual(first.report?.question);
		await publishQuestion(dir, relay.inbox);
		expect(relay.calls).toEqual(["ask"]);

		expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "waiting" });
		expect(livingUnder(root)).toEqual([]);

		relay.respond(answered());
		const delivery = await deliverAnswer(dir, relay.inbox, none);
		expect(delivery).toMatchObject({ state: "delivered", settlement: "accepted" });
		if (delivery.state !== "delivered") throw new Error("unreachable");
		expect(delivery.turn.report).toMatchObject({ question: null, liveTasks: 0, submission: { status: "done" } });
		expect(delivery.turn.report?.sessionId).toBe(first.report?.sessionId);
		expect(relay.entries.get(relay.only())?.state).toBe("consumed");

		const resumed = model.calls[1].messages.filter((message) => message.role !== "system");
		expect(resumed.map((message) => message.role)).toEqual(["user", "assistant", "user", "user"]);
		expect(callText(resumed[0])).toBe("Go.");
		const tail = callText(resumed[3]);
		expect(tail).toContain(`"questionId":"${asked?.questionId}"`);
		expect(tail).toContain('"optionIds":["causal"]');
		expect(new Set(model.keys)).toEqual(new Set(["band-placeholder"]));
		expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "no-question" });
		expect(model.calls).toHaveLength(2);
		expect(of(events(), "taken")).toHaveLength(1);
		expect(livingUnder(root)).toEqual([]);
	});

	it("rejects other and unknown answers at the document and deduplicates the same one by request", async () => {
		const { dir, model, start } = await conversation([ask, { text: "Using causal." }]);
		const questionId = (await start()).report?.question?.questionId ?? "";
		const send = (id: string, answer: unknown) => runTurn(dir, { kind: "answer", questionId: id, answer }, none);
		const unknown = await send("0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01", answered());
		expect(unknown.report).toMatchObject({ settlement: "unknown", submission: null, question: { questionId } });
		const accepted = await send(questionId, answered());
		expect(accepted.report?.settlement).toBe("accepted");
		const other = await send(questionId, answered("statistical"));
		expect(other.report).toMatchObject({ settlement: "already-settled", submission: null });
		const same = await send(questionId, answered());
		expect(same.report?.settlement).toBe("replayed");
		expect(same.report?.submission).toEqual(accepted.report?.submission);
		expect(model.calls).toHaveLength(2);
	});

	it("leaves the question open when the answer does not fit it", async () => {
		const { dir, model, start } = await conversation([ask]);
		const relay = fakeInbox();
		await start();
		await publishQuestion(dir, relay.inbox);
		relay.respond(answered("other"));
		const delivery = await deliverAnswer(dir, relay.inbox, none);
		expect(delivery).toMatchObject({ state: "unfinished", turn: { exitCode: 1, report: null } });
		expect(relay.entries.get(relay.only())?.state).toBe("answered");
		expect(model.calls).toHaveLength(1);
	});

	it("reports a first turn that asks nothing", async () => {
		const { start } = await conversation([{ text: "Nothing to ask." }]);
		const report = (await start()).report;
		expect(report).toMatchObject({ question: null, submission: { status: "done" }, liveTasks: 0 });
		expect(report?.responses).toEqual([
			{
				conversationId: 1,
				submissionId: report?.submission?.id,
				responseId: "msg_0",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			},
		]);
	});

	it("joins a root and its child to separate durable submissions", async () => {
		const { start, model } = await conversation(
			[{ tool: "consult_child", input: {} }, { text: "Child answer." }, { text: "Done." }],
			(_dir, modelUrl) => ({ kind: "direct", modelUrl, deadlineSeconds: 30 }),
		);
		const { report } = await start();
		expect(model.calls).toHaveLength(3);
		const claims = report?.responses ?? [];
		expect(claims.map((c) => c.responseId)).toEqual(["msg_0", "msg_1", "msg_2"]);
		expect(claims[1].conversationId).not.toBe(claims[0].conversationId);
		expect(claims[1].submissionId).not.toBe(claims[0].submissionId);
	});

	it("flushes an interrupted submission before exiting on SIGTERM", async () => {
		const { root, model, events, start } = await conversation([{ text: "Partial", hold: true }]);
		const running = start();
		for (let tries = 0; !model.calls.length && tries < 400; tries++) await delay(25);
		expect(model.calls).toHaveLength(1);
		const worker = of(events(), "turn-started")[0].worker as { pid: number };
		process.kill(worker.pid, "SIGTERM");
		const result = await running;
		expect(result.exitCode).toBe(0);
		expect(result.report).toMatchObject({ submission: { status: "unanswered" }, liveTasks: 0 });
		expect(livingUnder(root)).toEqual([]);
	});

	it("closes instead of resuming when SIGTERM interrupts the recovery submission", async () => {
		const { root, dir, model, events, start } = await conversation([
			{ text: "First." },
			{ text: "Recovered", hold: true },
		]);
		const first = await start();
		const store = readStore(dir, events());
		const scratch = join(root, "recovery");
		const workflow = join(root, "workflow");
		mkdirSync(workflow);
		const result = await launchTurn(
			{ kind: "direct", modelUrl: model.url, deadlineSeconds: 15 },
			{
				schema: 1,
				piInstall,
				modelId: "claude-haiku-5-5",
				request: { kind: "resume" },
				closed: [],
				extensions: [new URL("./fixtures/interrupt-recovery.mjs", import.meta.url).pathname],
				science: {
					workflow,
					conversationId: "512b02da-ccbe-47cd-bd24-2a9d2f62c5f5",
					recovered: [{ invocation: "pi-t1" }],
				},
				store: store.map(({ name, bytes }) => ({ name, bytes: bytes.length })),
			},
			store.map(({ bytes }) => bytes),
			scratch,
			none,
			() => {},
			() => {},
		);
		expect(readFileSync(join(scratch, "cut.log"), "utf8").trim().split("\n")).toEqual(["cut", "close"]);
		expect(result).toMatchObject({ exitCode: 0, report: { sessionId: first.report?.sessionId, liveTasks: 0 } });
		expect(livingUnder(root)).toEqual([]);
	});

	it("starts nothing when it is cancelled first", async () => {
		const { dir, model, events } = await conversation([{ text: "Never." }]);
		const request = { kind: "input", requestId: "start", content: "Go." } as const;
		await expect(runTurn(dir, request, AbortSignal.abort())).rejects.toThrow("aborted");
		expect(of(events(), "turn-launch")).toEqual([]);
		expect(model.calls).toEqual([]);
	});

	it("keeps its model after a first turn died before the conversation existed", async () => {
		const { dir, events, start } = await conversation([{ text: "First." }]);
		const log = new EventLog(join(dir, "events.jsonl"));
		const opened = { scratch: join(dir, "turns", "1"), run: null };
		mkdirSync(join(opened.scratch, "conversation"), { recursive: true });
		const database = new DatabaseSync(join(opened.scratch, "conversation", "harness.sqlite"));
		database.exec("PRAGMA journal_mode = WAL");
		database.close();
		log.append("turn-launch", { turn: 1, request: "input", questionId: null, launch: "direct" });
		log.append("turn-opened", { turn: 1, opened });
		expect((await start()).report?.submission?.status).toBe("done");
		expect(of(events(), "turn-ended")[0]).toMatchObject({ turn: 1, recovered: true });
	});

	it("refuses to fall back when a turn's scratch is gone, until a person acknowledges it", async () => {
		const { dir, start } = await conversation([ask, { text: "Using causal." }]);
		const questionId = (await start()).report?.question?.questionId ?? "";
		await runTurn(dir, { kind: "answer", questionId, answer: answered() }, none);
		const log = new EventLog(join(dir, "events.jsonl"));
		const lost = log.read().events.filter((event) => !(event.turn === 2 && /^(turn-ended|store)$/.test(event.type)));
		writeFileSync(log.path, lost.map((event) => `${JSON.stringify(event)}\n`).join(""));
		rmSync(join(dir, "turns", "2"), { recursive: true });
		await expect(runTurn(dir, { kind: "resume" }, none)).rejects.toThrow("scratch is missing");
		await expect(acknowledgeTurn(dir, 2, " ")).rejects.toThrow("reason");
		await expect(acknowledgeTurn(dir, 1, "wrong turn")).rejects.toThrow("latest turn");
		await acknowledgeTurn(dir, 2, "no effect found in the source");
		expect((await runTurn(dir, { kind: "resume" }, none)).report?.question?.questionId).toBe(questionId);
	});

	it.each(["expired", "withdrawn", "pruned"])(
		"starts no turn when the question is %s, and can ask again",
		async (state) => {
			const { dir, model, start } = await conversation([ask, ask]);
			const relay = fakeInbox();
			await start();
			await publishQuestion(dir, relay.inbox);
			relay.respond(null, state);
			const closedId = relay.only();
			if (state === "pruned") relay.entries.clear();
			expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "closed", reason: state });
			expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "no-question" });
			expect(model.calls).toHaveLength(1);
			const next = await runTurn(dir, { kind: "input", requestId: "again", content: "Ask again." }, none);
			expect(next.report?.question?.questionId).not.toBe(closedId);
			expect(next.report?.question).not.toBeNull();
		},
	);

	it("takes an answer whose settlement outlived the controller", async () => {
		const { dir, model, events, start } = await conversation([ask, { text: "Using causal." }]);
		const relay = fakeInbox();
		await start();
		await publishQuestion(dir, relay.inbox);
		relay.respond(answered());
		const { take } = relay.inbox;
		relay.inbox.take = async () => {
			throw new Error("relay is gone");
		};
		await expect(deliverAnswer(dir, relay.inbox, none)).rejects.toThrow("relay is gone");
		relay.inbox.take = take;
		expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "no-question" });
		expect(of(events(), "taken")).toHaveLength(1);
		expect(relay.entries.get(relay.only())?.state).toBe("consumed");
		expect(model.calls).toHaveLength(2);
	});

	it("runs one turn per answer, even when a report names the settled question again", async () => {
		const { dir, model, events, start } = await conversation([ask, { text: "Using causal." }]);
		const relay = fakeInbox();
		const { report } = await start();
		await publishQuestion(dir, relay.inbox);
		relay.respond(answered());
		await deliverAnswer(dir, relay.inbox, none);
		const forged = events().map((event) =>
			event.type === "turn-ended" && event.turn === 2
				? { ...event, report: { ...(event.report as object), question: report?.question } }
				: event,
		);
		writeFileSync(join(dir, "events.jsonl"), forged.map((event) => `${JSON.stringify(event)}\n`).join(""));
		expect(await deliverAnswer(dir, relay.inbox, none)).toEqual({ state: "no-question" });
		expect(of(events(), "turn-launch")).toHaveLength(2);
		expect(model.calls).toHaveLength(2);
	});

	it("allows one open question and ends the run once it is asked", async () => {
		const again = { tool: "ask_question", input: { items: [{ ...layer, id: "second" }] } };
		const { model, start } = await conversation([{ ...ask, also: again } as ModelReply, { text: "Waiting." }]);
		const { report } = await start();
		expect(["layer", "second"]).toContain(report?.question?.items[0].id);
		expect(JSON.stringify(model.calls[1].messages)).toContain("a question is already open");
	});

	it("kills the worker with its controller and continues the turn in the next one", async () => {
		const { root, dir, model, events } = await conversation([{ text: "Half a", hold: true }, ask]);
		const script = [
			`const { runTurn } = await import(${JSON.stringify(new URL("../src/conversation/index.ts", import.meta.url).href)});`,
			`await runTurn(${JSON.stringify(dir)}, { kind: "input", requestId: "start", content: "Go." }, new AbortController().signal);`,
		].join("\n");
		const controller = spawn(process.execPath, ["--input-type=module", "-e", script], {
			env: { PATH: process.env.PATH ?? "", HOME: root },
			stdio: "ignore",
		});
		for (let tries = 0; model.calls.length === 0 && tries < 600; tries++) await delay(25);
		expect(model.calls).toHaveLength(1);
		controller.kill("SIGKILL");
		for (let tries = 0; livingUnder(root).length > 0 && tries < 200; tries++) await delay(25);
		expect(livingUnder(root)).toEqual([]);
		const resumed = await runTurn(dir, { kind: "resume" }, none);
		expect(resumed.report).toMatchObject({ settlement: null, question: { items: [{ id: "layer" }] } });
		expect(of(events(), "turn-ended")[0]).toMatchObject({ turn: 1, recovered: true });
		expect(model.calls).toHaveLength(2);
	});

	it("stops a turn at its deadline", async () => {
		const { dir, model } = await conversation([{ text: "Half a", hold: true }], (_root, modelUrl) => ({
			kind: "direct",
			modelUrl,
			deadlineSeconds: 3,
		}));
		const end = await runTurn(dir, { kind: "input", requestId: "start", content: "Go." }, none);
		expect(end).toMatchObject({ report: null, signal: "SIGKILL", failure: "turn passed its deadline" });
		expect(model.calls).toHaveLength(1);
	});

	it.each(["symlink", "hardlink"])("refuses a store the actor replaced with a %s", async (kind) => {
		const { root, dir, start } = await conversation([ask]);
		await start();
		const scratch = join(dir, "turns", "1", "conversation", "harness.sqlite");
		rmSync(scratch);
		writeFileSync(join(root, "host-file"), "secret");
		(kind === "symlink" ? symlinkSync : linkSync)(join(root, "host-file"), scratch);
		const log = new EventLog(join(dir, "events.jsonl"));
		const kept = log.read().events.filter((event) => event.type !== "turn-ended" && event.type !== "store");
		writeFileSync(log.path, kept.map((event) => `${JSON.stringify(event)}\n`).join(""));
		await expect(runTurn(dir, { kind: "resume" }, none)).rejects.toThrow(/ELOOP|unusable store file/);
	});
});

describe.skipIf(!installed)("a governed conversation", () => {
	const write: ModelReply = { tool: "governed_write", input: { claim: "PHF19" } };

	const control = (root: string) => JSON.parse(readFileSync(join(root, "control.json"), "utf8"));

	function autonomy(disposition = "clean") {
		return (root: string, modelUrl: string): Launch => {
			const executable = join(root, "autonomy.mjs");
			const body = `#!${process.execPath}\nimport { runFixtureAutonomy } from ${JSON.stringify(supervisor)};\nrunFixtureAutonomy();\n`;
			writeFileSync(executable, body, { mode: 0o700 });
			writeFileSync(join(root, "control.json"), JSON.stringify({ modelUrl, disposition }));
			return {
				kind: "autonomy",
				executable,
				tier: "mints",
				routes: ["proposition=corpus-write"],
				modelRoute: "offline",
				deadlineSeconds: 60,
				leaseSeconds: 10,
				toolchain: ["/opt/extra"],
				env: { PATH: "/usr/bin", HOME: root },
			};
		};
	}

	it("resumes inside a fresh envelope that carries the same conversation", async () => {
		const replies = [ask, write, { text: "Recorded." }];
		const { root, dir, model, events, start } = await conversation(replies, autonomy());
		const relay = fakeInbox();
		const first = await start();
		expect(first).toMatchObject({ exitCode: 0, receipt: { disposition: "clean" } });
		await publishQuestion(dir, relay.inbox);
		expect(livingUnder(root)).toEqual([]);
		relay.respond(answered());
		const delivery = await deliverAnswer(dir, relay.inbox, none);
		expect(delivery).toMatchObject({ state: "delivered", settlement: "accepted" });
		if (delivery.state !== "delivered") throw new Error("unreachable");
		expect(delivery.turn.runId).not.toBe(first.runId);
		expect(delivery.turn.report?.sessionId).toBe(first.report?.sessionId);

		expect(existsSync(join(root, `endpoint-${first.runId}`))).toBe(false);
		const acts = readFileSync(join(root, `endpoint-${delivery.turn.runId}`), "utf8")
			.trim()
			.split("\n");
		expect(acts.map((line) => JSON.parse(line).claim)).toEqual(["PHF19"]);
		expect(JSON.stringify(model.calls[1].messages)).toContain("ask_question");

		const args = JSON.parse(readFileSync(join(root, "args-2.json"), "utf8")) as string[];
		expect(args).toEqual(JSON.parse(readFileSync(join(root, "args-1.json"), "utf8")));
		expect(args.slice(0, 11)).toEqual(
			"run --tier mints --route proposition=corpus-write --model-route offline --lease 10 --deadline 60".split(" "),
		);
		expect(args).not.toContain(dir);
		expect(of(events(), "turn-opened").map((event) => (event.opened as { run: { id: string } }).run.id)).toEqual([
			first.runId,
			delivery.turn.runId,
		]);
	});

	it.each(["quarantined", "unwired"])("continues no further after a %s run", async (disposition) => {
		const { dir, model, start } = await conversation([ask], autonomy(disposition));
		const relay = fakeInbox();
		expect((await start()).receipt?.disposition).toBe(disposition);
		await publishQuestion(dir, relay.inbox);
		relay.respond(answered());
		await expect(deliverAnswer(dir, relay.inbox, none)).rejects.toThrow(`ended ${disposition}`);
		expect(relay.entries.get(relay.only())?.state).toBe("answered");
		expect(model.calls).toHaveLength(1);
	});

	it("waits for autonomy's verdict after the supervisor is lost", async () => {
		const { root, dir, start } = await conversation([ask], autonomy("lost"));
		await expect(start()).rejects.toThrow("ended without a verdict");
		await expect(runTurn(dir, { kind: "resume" }, none)).rejects.toThrow("autonomy run close");
		const run = "1".padStart(32, "0");
		const verdict = { version: 1, run, disposition: "unwired" };
		writeFileSync(join(root, "runs", run, "disposition.json"), JSON.stringify(verdict));
		await expect(runTurn(dir, { kind: "resume" }, none)).rejects.toThrow("ended unwired");
		await acknowledgeTurn(dir, 1, "reconciled with the ledger");
		writeFileSync(join(root, "control.json"), JSON.stringify({ ...control(root), disposition: "clean" }));
		expect((await runTurn(dir, { kind: "resume" }, none)).report?.question).not.toBeNull();
	});

	it("lets a person state that a cancelled launch opened no run", async () => {
		const { root, dir, start } = await conversation([ask], autonomy("dies"));
		await expect(start()).rejects.toThrow("without reporting a run");
		writeFileSync(join(root, "control.json"), JSON.stringify({ ...control(root), disposition: "clean" }));
		const again = () => runTurn(dir, { kind: "input", requestId: "start", content: "Go." }, none);
		await expect(again()).rejects.toThrow("unrecorded autonomy run");
		await acknowledgeTurn(dir, 1, "autonomy lists no run");
		expect((await again()).report?.question).not.toBeNull();
	});

	it("reports a governed first turn that asks nothing", async () => {
		const { root, start } = await conversation([write, { text: "Recorded." }], autonomy());
		const end = await start();
		expect(end).toMatchObject({ receipt: { disposition: "clean" }, report: { question: null } });
		expect(existsSync(join(root, `endpoint-${end.runId}`))).toBe(true);
	});

	it("can be retried after a refusal that opened no run", async () => {
		const { root, dir, start } = await conversation([ask], autonomy("refused"));
		expect(await start()).toMatchObject({ exitCode: 2, runId: null, report: null });
		writeFileSync(join(root, "control.json"), JSON.stringify({ ...control(root), disposition: "clean" }));
		const retried = await runTurn(dir, { kind: "input", requestId: "start", content: "Go." }, none);
		expect(retried.report?.question).not.toBeNull();
	});
});
