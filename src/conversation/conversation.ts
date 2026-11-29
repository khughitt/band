// Yield and resume: run a turn, post its question, and deliver the answer to a fresh turn.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type RunnerIdentity, isRunning } from "../attempts.ts";
import type { BandEvent } from "../events.ts";
import { reconcileResearch } from "./governed.ts";
import type { Inbox } from "./inbox.ts";
import { type Opened, type TurnEnd, launchTurn, readReceipt } from "./launch.ts";
import { type AskedQuestion, type Settlement, answerRequestId, relayQuestion } from "./question.ts";
import { type ConversationRecord, importStore, latest, readStore, withConversation } from "./record.ts";
import type { TurnReport, TurnRequest } from "./turn.ts";

/** Autonomy's exit for a refusal before any run exists. */
const AUTONOMY_REFUSED = 2;

export type TurnResult = TurnEnd & { runId: string | null };
export type Delivery =
	| { state: "no-question" | "waiting" }
	| { state: "closed"; reason: string }
	| { state: "delivered" | "rejected"; settlement: Settlement; turn: TurnResult }
	| { state: "unfinished"; turn: TurnResult };

const ended = (events: BandEvent[], turn: number) =>
	events.find((event) => event.type === "turn-ended" && event.turn === turn);

function lastReport(events: BandEvent[]): TurnReport | null {
	const reported = events.findLast(
		(event) => (event.type === "turn-ended" || event.type === "turn-recovered") && event.report,
	);
	return reported ? (reported.report as TurnReport) : null;
}

const acknowledged = (events: BandEvent[], turn: unknown) =>
	events.some((event) => event.type === "acknowledged" && event.turn === turn);

/** Closes the books on a turn whose controller died. Refuses while its effects are still undecided. */
function reconcile(record: ConversationRecord): void {
	const { events } = record.log.read();
	const launched = latest(events, "turn-launch");
	if (!launched || ended(events, launched.turn as number)) return;
	const turn = launched.turn as number;
	const started = events.find((event) => event.type === "turn-started" && event.turn === turn);
	if (started && isRunning(started.worker as RunnerIdentity)) throw new Error(`turn ${turn} is still running`);
	const opening = events.find((event) => event.type === "turn-opened" && event.turn === turn);
	const opened = opening?.opened as Opened | undefined;
	if (!opened && record.definition.launch.kind === "autonomy" && !acknowledged(events, turn))
		throw new Error(`turn ${turn} may have opened an unrecorded autonomy run; check its runs, then acknowledge it`);
	const receipt = opened?.run ? readReceipt(opened.run) : null;
	if (opened?.run && !receipt)
		throw new Error(`autonomy run ${opened.run.id} has no verdict; close it with autonomy run close ${opened.run.id}`);
	// Acknowledging a turn whose store is gone continues from the previous one.
	if (opened && !(acknowledged(events, turn) && !existsSync(opened.scratch))) importStore(record, turn, opened, false);
	record.log.append("turn-ended", { turn, recovered: true, report: null, receipt, runId: opened?.run?.id ?? null });
}

/** A run that did not close clean is a person's to reconcile with its source before this conversation continues. */
function requireClean(events: BandEvent[]): void {
	const last = latest(events, "turn-ended");
	if (!last?.runId || acknowledged(events, last.turn)) return;
	const receipt = last.receipt as { disposition: string } | null;
	if (receipt?.disposition !== "clean")
		throw new Error(
			`autonomy run ${last.runId} ended ${receipt?.disposition ?? "without a verdict"}; reconcile it, then acknowledge it`,
		);
}

/**
 * A person's statement that they reconciled the latest turn with its source. It releases only a verdict that was not
 * clean, a run that was never recorded, or a store that is gone. A worker still running or a run still without a
 * verdict refuses as before.
 */
export function acknowledgeTurn(dir: string, turn: number, reason: string): Promise<void> {
	return withConversation(dir, async ({ log }) => {
		if (!reason.trim()) throw new Error("an acknowledgement needs its reason");
		if (latest(log.read().events, "turn-launch")?.turn !== turn)
			throw new Error("only the latest turn can be acknowledged");
		log.append("acknowledged", { turn, reason });
	});
}

async function turn(record: ConversationRecord, request: TurnRequest, signal: AbortSignal): Promise<TurnResult> {
	signal.throwIfAborted();
	reconcile(record);
	requireClean(record.log.read().events);
	const { definition, log } = record;
	const launch = definition.launch;
	const governed = launch.kind === "autonomy" && launch.research ? { ...launch, research: launch.research } : null;
	if (governed && !definition.conversationId) throw new Error("missing research identity");
	const previous = governed ? reconcileResearch(record, governed, true) : null;
	const { events } = record.log.read();
	const pending = governed && openQuestion(events);
	if (pending && (request.kind !== "answer" || request.questionId !== pending.asked.questionId))
		throw new Error("research conversation is waiting for its bound question");
	if (governed && request.kind === "answer" && !pending) throw new Error("research question already closed");
	if (governed && Date.now() >= governed.research.expires * 1000) throw new Error("research grant expired");
	const number = events.filter((event) => event.type === "turn-launch").length + 1;
	const direct = definition.launch.kind === "direct";
	const scratch = direct ? join(record.dir, "turns", String(number)) : null;
	if (scratch) mkdirSync(scratch, { recursive: true, mode: 0o700 });
	const store = readStore(record.dir, events);
	log.append("turn-launch", {
		turn: number,
		request: request.kind,
		requestId:
			request.kind === "input"
				? request.requestId
				: request.kind === "answer"
					? answerRequestId(request.questionId)
					: null,
		answerId: request.kind === "answer" ? ((request.answer as { answerId?: string })?.answerId ?? null) : null,
		questionId: request.kind === "answer" ? request.questionId : null,
		launch: definition.launch.kind,
	});
	let opened: Opened | null = null;
	const end = await launchTurn(
		definition.launch,
		{
			schema: 1,
			piInstall: definition.piInstall,
			modelId: definition.modelId,
			...(governed && definition.conversationId
				? {
						maxTokens: governed.research.maxTokens,
						science: {
							workflow: governed.research.workflow,
							conversationId: definition.conversationId,
							recovered: previous?.recovered ?? [],
						},
					}
				: {}),
			extensions: definition.extensions,
			closed: events.flatMap((event) => (event.type === "closed" ? [event.questionId as string] : [])),
			request,
			store: store.map(({ name, bytes }) => ({ name, bytes: bytes.length })),
		},
		store.map(({ bytes }) => bytes),
		scratch,
		signal,
		(worker) => log.append("turn-started", { turn: number, worker }),
		(value) => {
			opened = value;
			log.append("turn-opened", { turn: number, opened: value });
		},
		previous?.provider,
	);
	const where = opened as Opened | null;
	const run = where?.run ?? null;
	if (!direct && end.started && !where && end.exitCode !== AUTONOMY_REFUSED)
		throw new Error(`autonomy ended without reporting a run: ${end.stderr.trim()}`);
	// Left unended, so the next operation reconciles it once autonomy has a verdict.
	if (run && !end.receipt) throw new Error(`autonomy run ${run.id} ended without a verdict: ${end.stderr.trim()}`);
	if (where) importStore(record, number, where, end.report !== null);
	const before = lastReport(events);
	const moved = before && end.report && before.sessionId !== end.report.sessionId;
	const report = moved ? null : end.report;
	const failure = moved ? "the conversation's provider session changed" : end.failure;
	const result: TurnResult = { ...end, report, failure, runId: run?.id ?? null };
	log.append("turn-ended", { turn: number, ...result });
	if (governed && run) reconcileResearch(record, governed, false);
	return result;
}

export function runTurn(dir: string, request: TurnRequest, signal: AbortSignal): Promise<TurnResult> {
	return withConversation(dir, (record) => turn(record, request, signal));
}

const marked = (events: BandEvent[], type: string, questionId: string) =>
	events.some((event) => event.type === type && event.questionId === questionId);

/** Questions an ended turn settled. Read from the turn itself, so no crash can separate the two. */
function settledQuestions(events: BandEvent[]): string[] {
	return events.flatMap((event) => {
		if (event.type !== "turn-launch" || !event.questionId) return [];
		const report = (ended(events, event.turn as number)?.report ??
			events.find((e) => e.type === "turn-recovered" && e.turn === event.turn)?.report) as TurnReport | undefined;
		return report?.settlement === "accepted" || report?.settlement === "replayed" ? [event.questionId as string] : [];
	});
}

function openQuestion(events: BandEvent[]): { asked: AskedQuestion; sessionId: string } | null {
	const report = lastReport(events);
	if (!report?.question) return null;
	// One answer settles a question once, whatever a later report claims.
	const { questionId } = report.question;
	if (marked(events, "closed", questionId) || settledQuestions(events).includes(questionId)) return null;
	return { asked: report.question, sessionId: report.sessionId };
}

async function post(record: ConversationRecord, inbox: Inbox) {
	const { launch } = record.definition;
	if (launch.kind === "autonomy" && launch.research)
		reconcileResearch(record, { ...launch, research: launch.research }, false);
	const { events } = record.log.read();
	const open = openQuestion(events);
	if (open && !marked(events, "published", open.asked.questionId)) {
		await inbox.ask(relayQuestion(open.asked, open.sessionId, record.definition.context));
		record.log.append("published", { questionId: open.asked.questionId });
	}
	return open;
}

/** Posts the open question to relay. Safe to repeat: the message is identical and keyed by the question. */
export function publishQuestion(dir: string, inbox: Inbox): Promise<AskedQuestion | null> {
	return withConversation(dir, async (record) => {
		reconcile(record);
		return (await post(record, inbox))?.asked ?? null;
	});
}

/** Confirms receipt of every posted question whose settlement a turn reported. */
async function takeSettled({ log }: ConversationRecord, inbox: Inbox): Promise<void> {
	const { events } = log.read();
	for (const questionId of settledQuestions(events)) {
		if (!marked(events, "published", questionId) || marked(events, "taken", questionId)) continue;
		const entry = await inbox.take(questionId);
		log.append("taken", { questionId, pruned: entry === null });
	}
}

/**
 * Relay's copy is taken only after the conversation's store recorded the settlement, so a crash at any point leaves
 * an answer that the next delivery reads again and the store recognises.
 */
export function deliverAnswer(dir: string, inbox: Inbox, signal: AbortSignal): Promise<Delivery> {
	return withConversation(dir, async (record) => {
		const { log } = record;
		reconcile(record);
		await takeSettled(record, inbox);
		const open = await post(record, inbox);
		if (!open) return { state: "no-question" };
		const { questionId } = open.asked;
		const entry = await inbox.show(questionId);
		if (!entry?.answer) {
			const reason = entry?.state ?? "pruned";
			if (entry && reason !== "expired" && reason !== "withdrawn") return { state: "waiting" };
			log.append("closed", { questionId, reason });
			return { state: "closed", reason };
		}
		const { answerId, outcome, values } = entry.answer;
		const answer = { answerId, outcome, values };
		const result = await turn(record, { kind: "answer", questionId, answer }, signal);
		const settlement = result.report?.settlement;
		if (!settlement) return { state: "unfinished", turn: result };
		if (settlement !== "accepted" && settlement !== "replayed") return { state: "rejected", settlement, turn: result };
		await takeSettled(record, inbox);
		return { state: "delivered", settlement, turn: result };
	});
}
