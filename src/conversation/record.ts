// A conversation's directory: its definition, event log, lock and imported stores.
import { randomUUID } from "node:crypto";
import {
	constants,
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { syncDirectoryEntries } from "../attempts.ts";
import { type BandEvent, EventLog } from "../events.ts";
import { tryLock } from "../lock.ts";
import { type Launch, type Opened, requireLaunch } from "./launch.ts";
import type { RelayContext } from "./question.ts";
import { STORE_FILES } from "./turn.ts";

const STORE_BYTES = 1024 * 1024 * 1024;

export type Definition = {
	schema: 1;
	conversationId?: string;
	/** A versioned pi install holding `package.json` and `node_modules`. */
	piInstall: string;
	modelId: string;
	extensions: string[];
	launch: Launch;
	context: RelayContext;
};

export type ConversationRecord = { dir: string; definition: Definition; log: EventLog };

/** Nothing about who may write or spend comes from an answer: the launch is fixed here, before the first turn. */
export function createConversation(dir: string, definition: Definition): void {
	requireLaunch(definition.launch);
	if (![definition.piInstall, ...definition.extensions].every(isAbsolute))
		throw new Error("pi install and extension paths must be absolute");
	const { project, taskId } = definition.context;
	if (project !== null && typeof project !== "string") throw new Error("invalid context project");
	if (taskId !== null && !/^[a-z0-9-]+-[0-9a-f]{6}$/.test(taskId)) throw new Error("invalid context task id");
	let fixed = definition;
	if (definition.launch.kind === "autonomy" && definition.launch.research) {
		if (definition.extensions.length) throw new Error("research workers use the fixed science and question extensions");
		fixed = { ...definition, conversationId: randomUUID() };
	}
	mkdirSync(dir, { mode: 0o700 });
	writeFileSync(join(dir, "definition.json"), `${JSON.stringify(fixed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
	new EventLog(join(dir, "events.jsonl")).append("created");
	syncDirectoryEntries(dir);
}

export async function withConversation<T>(dir: string, use: (record: ConversationRecord) => Promise<T>): Promise<T> {
	const lock = tryLock(join(dir, "lock"));
	if (!lock) throw new Error("another process is running this conversation");
	try {
		const definition = JSON.parse(readFileSync(join(dir, "definition.json"), "utf8")) as Definition;
		if (definition.schema !== 1) throw new Error("unsupported conversation definition");
		const log = new EventLog(join(dir, "events.jsonl"));
		log.repairTornTail();
		return await use({ dir, definition, log });
	} finally {
		lock.release();
	}
}

const storeDirectory = (dir: string, turn: number) => join(dir, "stores", String(turn));

export function latest<T extends string>(events: BandEvent[], type: T): BandEvent | undefined {
	return events.findLast((event) => event.type === type);
}

/** The store the next turn starts from: the last one imported, or empty before the first turn. */
export function readStore(dir: string, events: BandEvent[]): { name: string; bytes: Buffer }[] {
	const imported = latest(events, "store");
	if (!imported) return [];
	return STORE_FILES.flatMap((name) => {
		const path = join(storeDirectory(dir, imported.turn as number), name);
		return existsSync(path) ? [{ name, bytes: readFileSync(path) }] : [];
	});
}

/** One regular, singly linked file. The actor wrote it, so nothing else is followed or opened. */
function readOwned(path: string): Buffer | null {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > STORE_BYTES) throw new Error("unusable store file");
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

/**
 * Copies the ended turn's store out of its scratch. A worker that never landed one changed nothing, so the previous
 * store stands. Any other absence could hide effects the previous store knows nothing about, so it refuses.
 */
export function importStore(record: ConversationRecord, turn: number, opened: Opened, reported: boolean): void {
	const { events } = record.log.read();
	if (events.some((event) => event.type === "store" && event.turn === turn)) return;
	const missing = (what: string) => new Error(`turn ${turn}'s ${what} is missing; reconcile it, then acknowledge it`);
	if (!existsSync(opened.scratch)) throw missing("scratch");
	const source = join(opened.scratch, "conversation");
	const stat = lstatSync(source, { throwIfNoEntry: false });
	if (!stat) {
		if (reported) throw missing("store");
		return;
	}
	if (!stat.isDirectory()) throw new Error("unusable store directory");
	const target = storeDirectory(record.dir, turn);
	const staged = `${target}.staged`;
	rmSync(staged, { recursive: true, force: true });
	// A rename that landed without its event is redone from the same scratch.
	rmSync(target, { recursive: true, force: true });
	mkdirSync(staged, { recursive: true, mode: 0o700 });
	for (const name of STORE_FILES) {
		const bytes = readOwned(join(source, name));
		if (!bytes) {
			if (name !== STORE_FILES[0]) continue;
			if (reported || latest(events, "store")) throw missing("store");
			// Landed for a first turn, but ended before SQLite created the file.
			return;
		}
		const fd = openSync(join(staged, name), "wx", 0o600);
		writeFileSync(fd, bytes);
		fsyncSync(fd);
		closeSync(fd);
	}
	renameSync(staged, target);
	syncDirectoryEntries(target);
	record.log.append("store", { turn });
}
