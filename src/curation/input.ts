/** The frozen input: each named record's own facts and revision, sealed before the claim (spec §5). */
import { join } from "node:path";
import { sealFile } from "../document.ts";
import { canonicalJson } from "../request.ts";
import type { Checked } from "../runtime/index.ts";
import { type TaskShow, type TasksCli, TasksError } from "../tasks-cli.ts";
import { claimBasis } from "../tasks-fence.ts";
import type { RecordSet } from "./request.ts";

export interface FrozenTask {
	id: string;
	title: string;
	/** Present only when the record sets it, so earlier frozen inputs keep their bytes. */
	long_title?: string;
	tldr?: string;
	body: string;
	status: string;
	priority: number;
	process: string | null;
	size: string | null;
	complexity: string | null;
	parent: string | null;
	tags: string[];
	depends: string[];
	needs: string[];
	origin: string | null;
	created: string;
	updated: string;
	notes: { at: string; by: string; text: string }[];
}

export interface FrozenInput {
	schema: 1;
	format: "curation-input/1";
	project: string;
	request: { ref: string; id: string | null };
	targets: string[];
	context: string[];
	records: { id: string; revision: string; task: FrozenTask }[];
}

export interface SealedInput {
	input: FrozenInput;
	bytes: Buffer;
	digest: string;
}

export type Recheck = Record<string, "unchanged" | "changed" | "unknown">;

const INPUT = "input.json";
const refuse = (check: string, detail: string): Checked<never> => ({ ok: false, check, detail });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Facts of the record file only: nothing derived from another record or from the host. */
function project(t: TaskShow["task"]): Checked<FrozenTask> {
	if (typeof t.priority !== "number" || typeof t.created !== "string")
		return refuse("curation-input-invalid", `${t.id} has no priority or created date`);
	return {
		ok: true,
		value: {
			id: t.id,
			title: t.title,
			...(t.long_title !== undefined && { long_title: t.long_title }),
			...(t.tldr !== undefined && { tldr: t.tldr }),
			body: t.body,
			status: t.status,
			priority: t.priority,
			process: t.process ?? null,
			size: t.size ?? null,
			complexity: t.complexity ?? null,
			parent: t.parent ?? null,
			tags: t.tags ?? [],
			depends: t.depends ?? [],
			needs: t.needs ?? [],
			origin: t.origin ?? null,
			created: t.created,
			updated: t.updated,
			notes: t.notes.map(({ at, by, text }) => ({ at, by, text })),
		},
	};
}

/** Reads each record once between two revisions of its file, then seals `<dir>/input.json`. */
export async function freezeInput(i: {
	dir: string;
	tasks: Pick<TasksCli, "showNoFetch">;
	trackerDir: string;
	project: string;
	request: { ref: string; id: string | null };
	set: RecordSet;
	maxBytes: number;
}): Promise<Checked<SealedInput>> {
	const records: FrozenInput["records"] = [];
	for (const id of [...i.set.targets, ...i.set.context]) {
		const path = join(i.trackerDir, `${id}.md`);
		let before: string;
		try {
			before = claimBasis(path).digest;
		} catch (error) {
			return refuse("curation-input-unreadable", `${id}: ${message(error)}`);
		}
		let shown: TaskShow;
		try {
			shown = await i.tasks.showNoFetch(id);
		} catch (error) {
			if (error instanceof TasksError) return refuse("curation-input-unreadable", `${id}: ${error.message}`);
			throw error;
		}
		let after: string;
		try {
			after = claimBasis(path).digest;
		} catch (error) {
			return refuse("curation-input-changed", `${id} changed while it was read: ${message(error)}`);
		}
		if (after !== before) return refuse("curation-input-changed", `${id} changed while it was read`);
		if (shown.task.id !== id) return refuse("curation-input-invalid", `${id} is answered as ${shown.task.id}`);
		const task = project(shown.task);
		if (!task.ok) return task;
		records.push({ id, revision: before, task: task.value });
	}
	const input: FrozenInput = {
		schema: 1,
		format: "curation-input/1",
		project: i.project,
		request: i.request,
		targets: i.set.targets,
		context: i.set.context,
		records,
	};
	const bytes = Buffer.from(canonicalJson(input), "utf8");
	if (bytes.length > i.maxBytes)
		return refuse("curation-input-too-large", `the input is ${bytes.length} bytes; the kind allows ${i.maxBytes}`);
	return { ok: true, value: { input, bytes, digest: sealFile(i.dir, INPUT, bytes) } };
}

/** Each frozen record's file against its revision now; any read error is `unknown`, never a match. */
export function recheckInput(input: FrozenInput, trackerDir: string): Recheck {
	const out: Recheck = {};
	for (const r of input.records) {
		try {
			out[r.id] = claimBasis(join(trackerDir, `${r.id}.md`)).digest === r.revision ? "unchanged" : "changed";
		} catch {
			out[r.id] = "unknown";
		}
	}
	return out;
}
