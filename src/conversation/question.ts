// The question contract shared by the worker that asks and the controller that delivers the answer.

import { isDeepStrictEqual } from "node:util";

const CLASSES = ["clarification", "authorization"] as const;
const ITEM_TYPES = ["boolean", "single", "multi", "text"] as const;
/** Relay clamps a detached question to seven days, so asking for exactly that keeps resends identical. */
export const QUESTION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ITEM_ID = /^[a-z][a-z0-9-]{0,31}$/;

export type Option = { id: string; label: string; description: string | null };
export type Item = {
	id: string;
	header: string;
	prompt: string;
	type: (typeof ITEM_TYPES)[number];
	options: Option[];
	recommended: string | null;
	allowOther: boolean;
	maxLength: number | null;
};
export type AskedQuestion = {
	questionId: string;
	class: (typeof CLASSES)[number];
	items: Item[];
	/** The tool task that asked: a rerun after a crash finds its own question instead of asking twice. */
	taskId: number;
	askedAt: number;
	expiresAt: number;
};
export type Value =
	| { type: "boolean"; value: boolean }
	| { type: "choice"; optionIds: string[] }
	| { type: "other"; text: string }
	| { type: "text"; text: string };
export type Answer = { answerId: string; outcome: "answered" | "declined"; values: Record<string, Value> };
/** A null answer is a question closed without one. */
export type SettledQuestion = AskedQuestion & { answer: Answer | null; settledAt: number };
/** The `band.question` document: conversation-scoped and the only record of whether an answer was accepted. */
export type QuestionState = { pending: AskedQuestion | null; history: SettledQuestion[] };
export const initialState = (): QuestionState => ({ pending: null, history: [] });
export type Settlement = "accepted" | "replayed" | "already-settled" | "unknown";

export type RelayContext = { project: string | null; taskId: string | null };
export type RelayArtifact = { ref: string; revision: string };
export const MAX_CLARIFICATION_PROMPT_LENGTH = 900;

/** Validates a single bounded free-text clarification prompt from a revision critic before wrapping it in an item. */
export function parseClarificationPrompt(value: unknown): string {
	if (typeof value !== "string") refuse("clarification prompt must be a string");
	const trimmed = value.trim();
	const chars = [...trimmed];
	if (chars.length < 1 || chars.length > MAX_CLARIFICATION_PROMPT_LENGTH)
		refuse(`clarification prompt must be 1 to ${MAX_CLARIFICATION_PROMPT_LENGTH} characters`);
	for (const ch of chars) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 32 && ch !== "\n" && ch !== "\t") refuse("clarification prompt contains control characters");
	}
	return trimmed;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, min: number, max: number): value is string =>
	typeof value === "string" && [...value].length >= min && [...value].length <= max;
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

function refuse(message: string): never {
	throw new Error(`invalid question: ${message}`);
}

function parseOption(value: unknown): Option {
	if (!isRecord(value) || typeof value.id !== "string" || !ITEM_ID.test(value.id)) refuse("option id");
	const description = value.description ?? null;
	if (!text(value.label, 1, 80) || !(description === null || text(description, 0, 400))) refuse("option text");
	return { id: value.id, label: value.label, description };
}

function parseItem(value: unknown): Item {
	if (!isRecord(value) || typeof value.id !== "string" || !ITEM_ID.test(value.id)) refuse("item id");
	if (!text(value.header, 1, 16)) refuse("header must be 1 to 16 characters");
	if (!text(value.prompt, 1, 1000)) refuse("prompt must be 1 to 1000 characters");
	const type = ITEM_TYPES.find((known) => known === value.type) ?? refuse("item type");
	const choice = type === "single" || type === "multi";
	if (value.options !== undefined && !Array.isArray(value.options)) refuse("options");
	const options = (value.options ?? []).map(parseOption);
	if (choice ? options.length < 2 || options.length > 4 : options.length > 0)
		refuse("single and multi take 2 to 4 options; other types take none");
	if (new Set(options.map((option) => option.id)).size !== options.length) refuse("duplicate option id");
	const recommended = value.recommended ?? null;
	if (recommended !== null && !options.some((option) => option.id === recommended)) refuse("recommended");
	const allowOther = value.allowOther ?? false;
	if (typeof allowOther !== "boolean" || (allowOther && !choice)) refuse("allowOther needs options");
	return {
		id: value.id,
		header: value.header,
		prompt: value.prompt,
		type,
		options,
		recommended: recommended as string | null,
		allowOther,
		maxLength: type === "text" ? 2000 : null,
	};
}

/** The model's `ask_question` arguments, bounded as relay bounds a message. */
export function parseAsk(value: unknown): Pick<AskedQuestion, "class" | "items"> {
	if (!isRecord(value) || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 4)
		refuse("1 to 4 items");
	const items = value.items.map(parseItem);
	if (new Set(items.map((item) => item.id)).size !== items.length) refuse("duplicate item id");
	const named = value.class ?? "clarification";
	return { class: CLASSES.find((known) => known === named) ?? refuse("class"), items };
}

/** A question read back from a worker's report, which a confined actor could have forged. */
export function parseAsked(value: unknown): AskedQuestion {
	if (!isRecord(value) || !isUuid(value.questionId)) refuse("questionId");
	if (!Number.isSafeInteger(value.taskId) || !isTime(value.askedAt)) refuse("identity");
	if (value.expiresAt !== value.askedAt + QUESTION_LIFETIME_MS) refuse("lifetime");
	return {
		questionId: value.questionId,
		...parseAsk(value),
		taskId: value.taskId as number,
		askedAt: value.askedAt,
		expiresAt: value.expiresAt,
	};
}

function parseValue(item: Item, value: unknown): Value {
	const mismatch = () => refuse(`answer for ${item.id} does not fit its item`);
	if (!isRecord(value)) return mismatch();
	if (item.type === "boolean" && value.type === "boolean" && typeof value.value === "boolean")
		return { type: "boolean", value: value.value };
	if (item.type === "text" && value.type === "text" && text(value.text, 0, item.maxLength ?? 2000))
		return { type: "text", text: value.text };
	if (item.allowOther && value.type === "other" && text(value.text, 1, 2000))
		return { type: "other", text: value.text };
	if ((item.type === "single" || item.type === "multi") && value.type === "choice" && Array.isArray(value.optionIds)) {
		const ids = value.optionIds;
		const known = ids.every((id) => item.options.some((option) => option.id === id));
		const count = item.type === "single" ? ids.length === 1 : ids.length > 0 && new Set(ids).size === ids.length;
		if (known && count) return { type: "choice", optionIds: ids };
	}
	return mismatch();
}

/** The typed answer to `question`, in item order: every item when answered, none when declined. */
export function parseAnswer(question: AskedQuestion, value: unknown): Answer {
	if (!isRecord(value) || !isUuid(value.answerId) || !isRecord(value.values)) refuse("answer");
	const { answerId, outcome, values } = value;
	if (outcome !== "answered" && outcome !== "declined") refuse("answer outcome");
	const expected = outcome === "answered" ? question.items : [];
	const keys = Object.keys(values);
	if (keys.length !== expected.length) refuse("answer must supply every item and nothing else");
	return {
		answerId,
		outcome,
		values: Object.fromEntries(expected.map((item) => [item.id, parseValue(item, values[item.id])])),
	};
}

/**
 * Settle an answer inside the caller's document transaction. An identical answer is a redelivery after a crash, so it
 * reports `replayed` and the caller may resubmit under the same request ID. Any other answer changes nothing.
 */
export function settle(state: QuestionState, questionId: string, answer: unknown, settledAt: number): Settlement {
	const { pending } = state;
	if (pending?.questionId === questionId) {
		state.history.push({ ...pending, answer: parseAnswer(pending, answer), settledAt });
		state.pending = null;
		return "accepted";
	}
	const settled = state.history.find((question) => question.questionId === questionId);
	if (!settled) return "unknown";
	return isDeepStrictEqual(answer, settled.answer) ? "replayed" : "already-settled";
}

/** Retires questions relay closed, so the model may ask again. A late answer is then `already-settled`. */
export function close(state: QuestionState, closed: readonly string[], settledAt: number): void {
	const { pending } = state;
	if (!pending || !closed.includes(pending.questionId)) return;
	state.history.push({ ...pending, answer: null, settledAt });
	state.pending = null;
}

export const answerRequestId = (questionId: string) => `answer:${questionId}`;

/** The user turn that carries a settled answer back to the model. */
export function answerText(question: AskedQuestion, answer: Answer): string {
	const limit =
		question.class === "authorization" ? " This answer grants no authority beyond your existing limits." : "";
	const result = { questionId: question.questionId, outcome: answer.outcome, values: answer.values };
	return `Answer to your question: ${JSON.stringify(result)}${limit}`;
}

/** Relay's detached question message. Every field is fixed at ask time, so a resend is identical. */
export function relayQuestion(
	question: AskedQuestion,
	sessionId: string,
	context: RelayContext,
	options?: { artifact?: RelayArtifact | null },
) {
	return {
		schema: 1,
		id: question.questionId,
		kind: "question",
		correlationId: question.questionId,
		from: { kind: "agent", agentId: `pi:${sessionId}` },
		to: { kind: "user" },
		createdAt: question.askedAt,
		context: { project: context.project, taskId: context.taskId, cwd: null },
		body: {
			class: question.class,
			expiresAt: question.expiresAt,
			native: null,
			artifact: options?.artifact ?? null,
			supersedes: null,
			items: question.items,
		},
	};
}
