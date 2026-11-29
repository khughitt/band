// Read projections of the pinned pi 1.1.0 store inside the actor or the inspection sandbox.
import { DatabaseSync } from "node:sqlite";
import type { ResponseClaim } from "./turn.ts";

export function lastEntry(database: string): number {
	const db = new DatabaseSync(database, { readOnly: true });
	try {
		const row = db.prepare("SELECT coalesce(max(id),0) AS id FROM entries").get();
		return Number(row?.id);
	} finally {
		db.close();
	}
}

export function responsesAfter(database: string, start: number): ResponseClaim[] {
	const db = new DatabaseSync(database, { readOnly: true });
	try {
		const entries = db.prepare("SELECT id, conversation_id, record FROM entries WHERE id > ? ORDER BY id");
		const inputs = db.prepare(`SELECT id FROM submissions WHERE conversation_id = ?
			AND json_extract(record, '$.type') = 'input' AND json_extract(record, '$.entry') <= ?
			ORDER BY json_extract(record, '$.entry') DESC LIMIT 1`);
		const responses: ResponseClaim[] = [];
		for (const row of entries.iterate(start)) {
			const entry = JSON.parse(String(row.record));
			for (const message of entry.model ?? []) {
				if (message.role !== "assistant" || !message.responseId) continue;
				const owner = inputs.get(row.conversation_id, row.id);
				if (!owner) throw new Error("provider response has no recorded input submission");
				const u = message.usage;
				responses.push({
					conversationId: Number(row.conversation_id),
					submissionId: Number(owner.id),
					responseId: message.responseId,
					usage: u ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite } : null,
				});
			}
		}
		return responses;
	} finally {
		db.close();
	}
}
