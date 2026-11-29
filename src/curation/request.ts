/** The request's band-curation block: which records a curation attempt reads (spec §5). */
import type { Checked } from "../runtime/index.ts";
import { strictJson } from "../strict-json.ts";
import { prefixOf } from "../tasks-cli.ts";

export interface RecordSet {
	targets: string[];
	context: string[];
}

const ID = /^[a-z][a-z0-9]{1,7}-[0-9a-f]{6}$/;
const OPENER = /^```band-curation[ \t]*$/gm;
const BLOCK = /^```band-curation[ \t]*\n([\s\S]*?)\n```[ \t]*$/m;
const KEYS = ["context", "schema", "targets"];

const invalid = (detail: string): Checked<RecordSet> => ({ ok: false, check: "curation-input-invalid", detail });

/** Exactly one block naming canonical ids of the request's own project, each once, never the request. */
export function parseRecordSet(
	body: string,
	request: string,
	bounds: { maxTargets: number; maxRecords: number },
): Checked<RecordSet> {
	const text = body.replace(/\r\n/g, "\n");
	const openers = text.match(OPENER)?.length ?? 0;
	if (openers === 0)
		return { ok: false, check: "curation-input-missing", detail: "the request has no band-curation block" };
	if (openers > 1) return invalid(`the request has ${openers} band-curation blocks; exactly one is allowed`);
	const block = BLOCK.exec(text);
	if (!block) return invalid("the band-curation block is not closed");
	let data: unknown;
	try {
		data = strictJson(block[1]);
	} catch (error) {
		return invalid(`the band-curation block is not valid JSON: ${(error as Error).message}`);
	}
	if (data === null || typeof data !== "object" || Array.isArray(data))
		return invalid("the band-curation block must be a JSON object");
	const o = data as Record<string, unknown>;
	const keys = Object.keys(o).sort();
	if (keys.join(",") !== KEYS.join(","))
		return invalid(`the band-curation block must have exactly the keys ${KEYS.join(", ")}; got ${keys.join(", ")}`);
	if (o.schema !== 1) return invalid(`band-curation schema ${JSON.stringify(o.schema)} is not 1`);
	const lists: Record<"targets" | "context", string[]> = { targets: [], context: [] };
	for (const name of ["targets", "context"] as const) {
		const list = o[name];
		if (!Array.isArray(list) || list.some((x) => typeof x !== "string"))
			return invalid(`band-curation ${name} must be an array of task ids`);
		lists[name] = list as string[];
	}
	const { targets, context } = lists;
	if (targets.length === 0) return invalid("band-curation targets is empty");
	const project = prefixOf(request);
	const seen = new Set<string>();
	for (const id of [...targets, ...context]) {
		if (!ID.test(id)) return invalid(`${JSON.stringify(id)} is not a canonical task id`);
		if (prefixOf(id) !== project) return invalid(`${id} is not a record of the request's project ${project}`);
		if (id === request) return invalid(`${id} is the request itself`);
		if (seen.has(id)) return invalid(`${id} is listed more than once`);
		seen.add(id);
	}
	if (targets.length > bounds.maxTargets)
		return invalid(`${targets.length} targets exceed the kind's ${bounds.maxTargets}`);
	if (seen.size > bounds.maxRecords) return invalid(`${seen.size} records exceed the kind's ${bounds.maxRecords}`);
	return { ok: true, value: { targets, context } };
}
