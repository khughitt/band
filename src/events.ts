import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";

export interface BandEvent {
	type: string;
	at: string;
	[field: string]: unknown;
}

/** The exact bytes EventLog.append writes for one event: its JSON and a newline. */
export function eventLine(event: BandEvent): Buffer {
	return Buffer.from(`${JSON.stringify(event)}\n`);
}

/** An attempt's append-only record: one JSON object per line, fsynced as it is written (docs/attempt-record.md#event-log). */
export class EventLog {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	/** Bytes after the last newline: what a crash mid-append leaves behind. */
	private tornTail(): Buffer | null {
		if (!existsSync(this.path)) return null;
		const bytes = readFileSync(this.path);
		const end = bytes.lastIndexOf(0x0a) + 1;
		return end === bytes.length ? null : bytes.subarray(end);
	}

	/** Appending after a torn tail would glue the new event onto the fragment, so it refuses (docs/attempt-record.md#event-log). */
	append(type: string, fields: Record<string, unknown> = {}): BandEvent {
		if ("type" in fields || "at" in fields) throw new Error(`event ${type}: fields "type" and "at" are reserved`);
		if (this.tornTail())
			throw new Error(`${this.path}: a torn last line; repairTornTail() under the attempt's lock first`);
		const event: BandEvent = { type, at: new Date().toISOString(), ...fields };
		const bytes = eventLine(event);
		const fd = openSync(this.path, "a");
		try {
			let written = 0;
			while (written < bytes.length) {
				const count = writeSync(fd, bytes, written, bytes.length - written);
				if (count === 0) throw new Error(`${this.path}: event write made no progress`);
				written += count;
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return event;
	}

	/** Drops a torn last line and returns its text, or null when there is none. Only the lock holder may call it. */
	repairTornTail(): string | null {
		const torn = this.tornTail();
		if (!torn) return null;
		const fd = openSync(this.path, "r+");
		try {
			ftruncateSync(fd, readFileSync(this.path).length - torn.length);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return torn.toString("utf8");
	}

	/** A crash mid-append can leave a last line without its newline: that line is dropped and reported. */
	read(): { events: BandEvent[]; tornTail: boolean } {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], tornTail: false };
			throw error;
		}
		return this.parse(text);
	}

	/** Parse a snapshot already read under the caller's ownership and byte constraints. */
	parse(text: string): { events: BandEvent[]; tornTail: boolean } {
		const parts = text.split("\n");
		const tornTail = parts[parts.length - 1] !== "";
		const complete = parts.slice(0, -1);
		const events = complete.map((line, i) => {
			try {
				const event: unknown = JSON.parse(line);
				if (
					typeof event !== "object" ||
					event === null ||
					Array.isArray(event) ||
					!("type" in event) ||
					typeof event.type !== "string" ||
					!("at" in event) ||
					typeof event.at !== "string"
				)
					throw new Error("invalid event");
				return event as BandEvent;
			} catch {
				throw new Error(`${this.path}:${i + 1}: not a JSON event`);
			}
		});
		return { events, tornTail };
	}
}
