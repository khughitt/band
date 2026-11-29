// Relay's inbox through its CLI. Relay owns the question's state. This adapter only asks, reads and takes.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureCommand } from "../capture.ts";
import type { relayQuestion } from "./question.ts";

const TIMEOUT_MS = 20_000;

export type InboxEntry = {
	state: string;
	answer: { answerId: string; outcome: string; values: unknown; artifactRevision?: string | null } | null;
};
export type Inbox = {
	ask(message: ReturnType<typeof relayQuestion>): Promise<InboxEntry>;
	/** Null when relay no longer holds the entry: it prunes closed ones after 30 days. */
	show(questionId: string): Promise<InboxEntry | null>;
	take(questionId: string): Promise<InboxEntry | null>;
	withdraw?(questionId: string): Promise<InboxEntry | null>;
};
export type RevisionInbox = Inbox & {
	withdraw(questionId: string): Promise<InboxEntry | null>;
};

/** Relay's one-line stderr envelope, whose detail starts with the error code. */
function refusedAs(stderr: string, code: string): boolean {
	try {
		return String(JSON.parse(stderr).error.detail).startsWith(`${code}:`);
	} catch {
		return false;
	}
}

export function relayInbox(executable: string, env: Record<string, string>, directory: string): RevisionInbox {
	const run = async (id: string, args: string[]): Promise<InboxEntry | null> => {
		const result = await captureCommand(executable, ["inbox", ...args, "--json"], env, TIMEOUT_MS);
		if (result.code === 1 && refusedAs(result.err, "NOT_FOUND")) return null;
		if (result.code !== 0) throw new Error(`relay inbox ${args[0]} failed: ${(result.err || result.out).trim()}`);
		const { entry } = JSON.parse(result.out) as { entry: Record<string, unknown> };
		if (entry?.id !== id || entry.kind !== "question" || typeof entry.state !== "string")
			throw new Error("relay returned another entry");
		const answer = entry.answer as {
			body: { answerId: string; outcome: string; values: unknown; artifactRevision?: string | null };
		} | null;
		return {
			state: entry.state,
			answer: answer
				? {
						answerId: answer.body.answerId,
						outcome: answer.body.outcome,
						values: answer.body.values,
						...(answer.body.artifactRevision === undefined ? {} : { artifactRevision: answer.body.artifactRevision }),
					}
				: null,
		};
	};
	return {
		ask: async (message) => {
			const path = join(directory, `question-${message.id}.json`);
			writeFileSync(path, JSON.stringify(message), { mode: 0o600 });
			const entry = await run(message.id, ["ask", "--file", path]);
			if (!entry) throw new Error("relay did not keep the question");
			return entry;
		},
		show: (id) => run(id, ["show", id]),
		take: (id) => run(id, ["take", id]),
		withdraw: async (id) => {
			const result = await captureCommand(
				executable,
				["inbox", "withdraw", "--reason", "asker", id, "--json"],
				env,
				TIMEOUT_MS,
			);
			if (result.code === 1 && refusedAs(result.err, "NOT_FOUND")) return null;
			if (
				result.code === 1 &&
				["WITHDRAWN", "EXPIRED", "ANSWERED", "UNDELIVERABLE"].some((code) => refusedAs(result.err, code))
			) {
				return run(id, ["show", id]);
			}
			if (result.code !== 0) throw new Error(`relay inbox withdraw failed: ${(result.err || result.out).trim()}`);
			const { entry } = JSON.parse(result.out) as { entry: Record<string, unknown> };
			if (entry?.id !== id || entry.kind !== "question" || typeof entry.state !== "string")
				throw new Error("relay returned another entry");
			return { state: entry.state, answer: null };
		},
	};
}
