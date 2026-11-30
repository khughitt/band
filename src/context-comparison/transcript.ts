import { isDeepStrictEqual } from "node:util";

export type PiEntry = Record<string, unknown>;

export interface PiTranscript {
	cwd: string | null;
	entries: PiEntry[];
	problem?: string;
}

export function asObject(value: unknown): PiEntry | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as PiEntry) : null;
}

/** Preserve the verified prefix of a partial trace and expose its discontinuity to every consumer. */
export function parsePiTranscript(bytes: Buffer | null, expectedId: string | null): PiTranscript {
	if (!bytes || !expectedId) return { cwd: null, entries: [], problem: "no confirmed Pi session" };
	const entries: PiEntry[] = [];
	let cwd: string | null = null;
	const seen = new Map<string, PiEntry>();
	try {
		const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
		const complete = lines.pop() === "";
		for (const [index, line] of lines.entries()) {
			const entry = asObject(JSON.parse(line));
			if (!entry) throw new Error(`invalid session entry at line ${index + 1}`);
			if (index === 0) {
				if (
					entry.type !== "session" ||
					entry.version !== 3 ||
					entry.id !== expectedId ||
					typeof entry.cwd !== "string" ||
					!entry.cwd.startsWith("/")
				) {
					throw new Error("persisted Pi session identity or format mismatch");
				}
				cwd = entry.cwd;
				continue;
			}
			if (typeof entry.type !== "string" || typeof entry.id !== "string" || !entry.id) {
				throw new Error(`session entry has no type or id at line ${index + 1}`);
			}
			const previous = seen.get(entry.id);
			if (previous) {
				if (!isDeepStrictEqual(previous, entry)) throw new Error(`conflicting session entry ${entry.id}`);
				continue;
			}
			seen.set(entry.id, entry);
			entries.push(entry);
		}
		if (!complete) throw new Error("truncated Pi session");
		if (cwd === null) throw new Error("missing Pi session header");
		return { cwd, entries };
	} catch (error) {
		return { cwd, entries, problem: (error as Error).message };
	}
}
