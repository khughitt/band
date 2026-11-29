// The frame a controller sends to a worker and the report that comes back.
import type { Readable } from "node:stream";
import { type AskedQuestion, type Settlement, isUuid, parseAsked } from "./question.ts";

/** The database first. SQLite's shared-memory file is rebuilt on open. */
export const STORE_FILES = ["harness.sqlite", "harness.sqlite-wal"] as const;
const HEADER_BYTES = 1024 * 1024;
const STORE_BYTES = 1024 * 1024 * 1024;

export type TurnRequest =
	| { kind: "input"; requestId: string; content: string }
	| { kind: "answer"; questionId: string; answer: unknown }
	| { kind: "resume" };

export type TurnHeader = {
	schema: 1;
	piInstall: string;
	maxTokens?: number;
	science?: { workflow: string; conversationId: string; recovered: unknown[] };
	modelId: string;
	/** Absolute modules whose default export builds a pi-durable extension. */
	extensions: string[];
	/** Questions that ended without an answer since the store was written. */
	closed: string[];
	request: TurnRequest;
	store: { name: string; bytes: number }[];
};

export type ResponseClaim = {
	conversationId: number;
	submissionId: number;
	responseId: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
};

export function parseResponses(value: unknown): ResponseClaim[] {
	if (!Array.isArray(value)) throw new Error("invalid response claims");
	const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
	return value.map((row) => {
		if (
			!row ||
			Object.keys(row).sort().join() !== "conversationId,responseId,submissionId,usage" ||
			!count(row.conversationId) ||
			!count(row.submissionId) ||
			typeof row.responseId !== "string" ||
			!row.responseId
		)
			throw new Error("invalid response identity");
		if (
			row.usage !== null &&
			(!row.usage ||
				Object.keys(row.usage).sort().join() !== "cacheRead,cacheWrite,input,output" ||
				!Object.values(row.usage).every(count))
		)
			throw new Error("invalid response usage");
		return row as ResponseClaim;
	});
}

export type TurnReport = {
	responses?: ResponseClaim[];
	schema: 1;
	settlement: Settlement | null;
	submission: { id: number; status: string } | null;
	question: AskedQuestion | null;
	sessionId: string;
	liveTasks: number;
};

/** One JSON line, then the store's bytes in the order the line names them. Leaves the stream open. */
export async function readFrame(stream: Readable): Promise<{ header: TurnHeader; store: Map<string, Buffer> }> {
	const chunks: Buffer[] = [];
	let received = 0;
	const take = (): Promise<Buffer> =>
		new Promise((resolve, reject) => {
			const settled = (act: () => void) => {
				stream.pause();
				stream.off("data", onData);
				stream.off("end", onEnd);
				stream.off("error", onError);
				act();
			};
			const onData = (chunk: Buffer) => settled(() => resolve(chunk));
			const onEnd = () => settled(() => reject(new Error("turn frame ended early")));
			const onError = (error: Error) => settled(() => reject(error));
			stream.on("data", onData);
			stream.on("end", onEnd);
			stream.on("error", onError);
			stream.resume();
		});
	let newline = -1;
	while (newline === -1) {
		const chunk = await take();
		const at = chunk.indexOf(10);
		if (at !== -1) newline = received + at;
		chunks.push(chunk);
		received += chunk.length;
		if (newline === -1 && received > HEADER_BYTES) throw new Error("turn header exceeds its byte bound");
	}
	const first = Buffer.concat(chunks);
	const header = JSON.parse(first.subarray(0, newline).toString("utf8")) as TurnHeader;
	if (header.schema !== 1) throw new Error("unsupported turn header");
	const total = header.store.reduce((sum, part) => sum + part.bytes, 0);
	if (total > STORE_BYTES) throw new Error("store exceeds its byte bound");
	const rest: Buffer[] = [first.subarray(newline + 1)];
	for (let have = rest[0].length; have < total; ) {
		const chunk = await take();
		rest.push(chunk);
		have += chunk.length;
	}
	const bytes = Buffer.concat(rest);
	if (bytes.length !== total) throw new Error("turn frame carries extra bytes");
	const store = new Map<string, Buffer>();
	let offset = 0;
	for (const part of header.store) {
		if (!STORE_FILES.some((name) => name === part.name)) throw new Error("unknown store file");
		store.set(part.name, bytes.subarray(offset, offset + part.bytes));
		offset += part.bytes;
	}
	return { header, store };
}

/** A worker's report. A confined actor writes it, so every field is checked before anything relies on it. */
export function parseReport(line: string): TurnReport {
	const value = JSON.parse(line) as Record<string, unknown>;
	const invalid = (what: string) => new Error(`invalid turn report: ${what}`);
	if (typeof value !== "object" || value === null || value.schema !== 1) throw invalid("schema");
	const settlements = ["accepted", "replayed", "already-settled", "unknown", null] as const;
	const settlement = settlements.find((known) => known === value.settlement);
	if (settlement === undefined) throw invalid("settlement");
	if (!isUuid(value.sessionId)) throw invalid("session id");
	if (!Number.isSafeInteger(value.liveTasks)) throw invalid("live tasks");
	let submission: TurnReport["submission"] = null;
	if (value.submission !== null) {
		const { id, status } = value.submission as Record<string, unknown>;
		if (!Number.isSafeInteger(id) || typeof status !== "string") throw invalid("submission");
		submission = { id: id as number, status };
	}
	return {
		schema: 1,
		settlement,
		submission,
		question: value.question === null ? null : parseAsked(value.question),
		sessionId: value.sessionId,
		liveTasks: value.liveTasks as number,
		...(value.responses === undefined ? {} : { responses: parseResponses(value.responses) }),
	};
}
