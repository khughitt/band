import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { requireLaunch } from "../src/conversation/launch.ts";
import {
	type AskedQuestion,
	QUESTION_LIFETIME_MS,
	type QuestionState,
	answerText,
	close,
	parseAsk,
	parseAsked,
	parseClarificationPrompt,
	relayQuestion,
	settle,
} from "../src/conversation/question.ts";
import { parseReport, readFrame } from "../src/conversation/turn.ts";

const questionId = "0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01";
const sessionId = "01a204fd-fb1c-7677-8bcc-055679ddb104";
const answerId = "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa";
const items = [
	{
		id: "layer",
		header: "Layer",
		prompt: "Which layer?",
		type: "single",
		options: [
			{ id: "causal", label: "Causal" },
			{ id: "statistical", label: "Statistical" },
		],
	},
	{ id: "why", header: "Why", prompt: "Why?", type: "text" },
];
const asked = (): AskedQuestion => ({
	questionId,
	...parseAsk({ items }),
	taskId: 12,
	askedAt: 1_800_000_000_000,
	expiresAt: 1_800_000_000_000 + QUESTION_LIFETIME_MS,
});
const answer = (layer = "causal") => ({
	answerId,
	outcome: "answered",
	values: { layer: { type: "choice", optionIds: [layer] }, why: { type: "text", text: "the plan says so" } },
});

describe("ask_question arguments", () => {
	it("fills the optional fields relay requires", () => {
		const parsed = parseAsk({ items });
		expect(parsed.class).toBe("clarification");
		expect(parsed.items[0]).toMatchObject({ recommended: null, allowOther: false, maxLength: null });
		expect(parsed.items[0].options[0]).toEqual({ id: "causal", label: "Causal", description: null });
		expect(parsed.items[1]).toMatchObject({ options: [], maxLength: 2000 });
	});

	it.each([
		["no items", { items: [] }],
		["five items", { items: Array(5).fill(items[1]) }],
		["a duplicate item", { items: [items[1], items[1]] }],
		["a long header", { items: [{ ...items[1], header: "x".repeat(17) }] }],
		["one option", { items: [{ ...items[0], options: items[0].options?.slice(1) }] }],
		["options on text", { items: [{ ...items[0], type: "text" }] }],
		["an unknown recommendation", { items: [{ ...items[0], recommended: "other" }] }],
		["a local class", { class: "artifact-review", items }],
	])("refuses %s", (_name, value) => {
		expect(() => parseAsk(value)).toThrow("invalid question");
	});
});

describe("settling an answer", () => {
	const state = (): QuestionState => ({ pending: asked(), history: [] });

	it("accepts once, recognises the same answer again and rejects any other", () => {
		const doc = state();
		expect(settle(doc, questionId, answer(), 5)).toBe("accepted");
		expect(doc.pending).toBeNull();
		expect(doc.history).toEqual([{ ...asked(), answer: answer(), settledAt: 5 }]);
		expect(settle(doc, questionId, answer(), 6)).toBe("replayed");
		expect(settle(doc, questionId, answer("statistical"), 6)).toBe("already-settled");
		expect(settle(doc, questionId, { ...answer(), answerId: questionId }, 6)).toBe("already-settled");
		expect(settle(doc, questionId, answer("misfit"), 6)).toBe("already-settled");
		expect(doc.history).toHaveLength(1);
	});

	it("retires a closed question so a late answer changes nothing", () => {
		const doc = state();
		close(doc, [answerId], 5);
		expect(doc).toEqual(state());
		close(doc, [questionId], 5);
		expect(doc).toEqual({ pending: null, history: [{ ...asked(), answer: null, settledAt: 5 }] });
		expect(settle(doc, questionId, answer(), 6)).toBe("already-settled");
	});

	it("rejects an answer to a question it never asked", () => {
		const doc = state();
		expect(settle(doc, answerId, answer(), 5)).toBe("unknown");
		expect(doc).toEqual(state());
	});

	it.each([
		["a missing item", { ...answer(), values: { layer: answer().values.layer } }],
		["an extra item", { ...answer(), values: { ...answer().values, extra: { type: "text", text: "" } } }],
		["an unknown option", answer("other")],
		[
			"free text it did not allow",
			{ ...answer(), values: { ...answer().values, layer: { type: "other", text: "x" } } },
		],
		["values when declined", { ...answer(), outcome: "declined" }],
	])("leaves the question open on %s", (_name, value) => {
		const doc = state();
		expect(() => settle(doc, questionId, value, 5)).toThrow("invalid question");
		expect(doc).toEqual(state());
	});

	it("says an authorization answer grants nothing", () => {
		const declined = { answerId, outcome: "declined" as const, values: {} };
		expect(answerText(asked(), declined)).not.toContain("authority");
		expect(answerText({ ...asked(), class: "authorization" }, declined)).toContain("grants no authority");
	});
});

it("projects the question onto relay's detached message", () => {
	const message = relayQuestion(asked(), sessionId, { project: "band", taskId: "band-000001" });
	expect(message).toMatchObject({
		schema: 1,
		id: questionId,
		kind: "question",
		correlationId: questionId,
		from: { kind: "agent", agentId: `pi:${sessionId}` },
		to: { kind: "user" },
		createdAt: asked().askedAt,
		context: { project: "band", taskId: "band-000001", cwd: null },
		body: { native: null, artifact: null, supersedes: null, expiresAt: asked().expiresAt },
	});
	expect(relayQuestion(asked(), sessionId, { project: "band", taskId: "band-000001" })).toEqual(message);
});

describe("a worker's report", () => {
	const report = { schema: 1, settlement: null, submission: null, question: asked(), sessionId, liveTasks: 0 };

	it("is read back field by field", () => {
		expect(parseReport(JSON.stringify({ ...report, extra: "ignored" }))).toEqual(report);
	});

	it.each([
		["a longer lifetime", { question: { ...asked(), expiresAt: asked().expiresAt + 1 } }],
		["a non-UUID question", { question: { ...asked(), questionId: "../../x" } }],
		["a session that is no UUID", { sessionId: "claude-code:x" }],
		["an invented settlement", { settlement: "granted" }],
	])("is refused with %s", (_name, change) => {
		expect(() => parseReport(JSON.stringify({ ...report, ...change }))).toThrow("invalid");
	});

	it("bounds the question it names", () => {
		expect(() => parseAsked({ ...asked(), items: [{ ...items[1], prompt: "x".repeat(1001) }] })).toThrow("prompt");
	});
});

describe("the turn frame", () => {
	const header = {
		schema: 1,
		piInstall: "/pi",
		modelId: "m",
		extensions: [],
		request: { kind: "resume" },
		store: [
			{ name: "harness.sqlite", bytes: 5 },
			{ name: "harness.sqlite-wal", bytes: 3 },
		],
	};

	it("splits the store out of any chunking and leaves the stream open", async () => {
		const stream = new PassThrough();
		const frame = readFrame(stream);
		const bytes = Buffer.from(`${JSON.stringify(header)}\nhelloWAL`);
		for (const byte of bytes) stream.write(Buffer.from([byte]));
		const { store } = await frame;
		expect([...store].map(([name, part]) => [name, part.toString()])).toEqual([
			["harness.sqlite", "hello"],
			["harness.sqlite-wal", "WAL"],
		]);
		expect(stream.readableEnded).toBe(false);
	});

	it.each([
		["ends early", `${JSON.stringify(header)}\nhel`, "ended early"],
		["carries more", `${JSON.stringify(header)}\nhelloWALmore`, "extra bytes"],
		["names another file", `${JSON.stringify({ ...header, store: [{ name: "../x", bytes: 1 }] })}\nx`, "unknown store"],
	])("is refused when it %s", async (_name, text, message) => {
		const stream = new PassThrough();
		const frame = readFrame(stream);
		stream.end(text);
		await expect(frame).rejects.toThrow(message);
	});
});

it.each(["https://api.anthropic.com", "http://example.com", "http://127.0.0.1.example.com"])(
	"a direct turn cannot reach %s",
	(modelUrl) => {
		expect(() => requireLaunch({ kind: "direct", modelUrl, deadlineSeconds: 1 })).toThrow("loopback");
	},
);

describe("revision clarification question helpers", () => {
	it("validates a single bounded clarification prompt and embeds artifact binding in relayQuestion", () => {
		const text = parseClarificationPrompt("  Did you intend to drop the shelved target or keep it?  ");
		expect(text).toBe("Did you intend to drop the shelved target or keep it?");
		expect(() => parseClarificationPrompt("   ")).toThrow("invalid question");
		expect(() => parseClarificationPrompt("x".repeat(950))).toThrow("invalid question");
		expect(() => parseClarificationPrompt("bad\u0007bell")).toThrow("invalid question");

		const artifact = { ref: "attempt:01JATTEMPT/proposal-1.json", revision: "a".repeat(64) };
		const msg = relayQuestion(asked(), sessionId, { project: "band", taskId: "band-000001" }, { artifact });
		expect(msg.to).toEqual({ kind: "user" });
		expect(msg.body.artifact).toEqual(artifact);
		expect(msg.body.expiresAt).toBe(asked().askedAt + QUESTION_LIFETIME_MS);
	});
});
