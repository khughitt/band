/** The worker's band-proposal reply, checked against the frozen records, and the document it becomes (spec §6). */
import type { DocumentEnvelope, RevisionEnvelopeExpectation } from "../document.ts";
import { strictJson } from "../strict-json.ts";
import type { FrozenInput, FrozenTask, SealedInput } from "./input.ts";

export type Evidence = { record: string; quote: string } | { record: string; field: string; value: unknown };
export type Operation =
	| {
			op: "set";
			field: "title" | "priority" | "size" | "complexity" | "process";
			from: string | number | null;
			to: string | number | null;
	  }
	| { op: "note"; text: string }
	| { op: "depend"; on: string }
	| { op: "create"; title: string; body: string; parent: string | null }
	| { op: "drop"; reason: string };
export interface ProposalRecord {
	id: string;
	verdict: "keep" | "change" | "drop" | "unclear";
	reason: string;
	evidence: Evidence[];
	operations: Operation[];
}
export interface Proposal {
	schema: 1;
	summary: string;
	records: ProposalRecord[];
}
/** One fault: the target it concerns (null above the records) and the path inside that record or the reply. */
export interface Problem {
	record: string | null;
	path: string;
	detail: string;
}
export type ProposalRead =
	| { state: "absent" }
	| { state: "invalid"; problems: Problem[] }
	| { state: "valid"; proposal: Proposal };
export type ProposalDocument = DocumentEnvelope & {
	format: "curation-proposal/1";
	summary: string;
	records: (ProposalRecord & { revision: string })[];
};

/** The ceiling on the block's JSON, in UTF-8 bytes. */
export const MAX_PROPOSAL_BYTES = 65_536;

const OPENER = "```band-proposal";
const OPENING_LINE = /^```band-proposal[ \t]*$/;
const CLOSING_LINE = /^```[ \t]*$/;
const PROPOSAL_KEYS = ["records", "schema", "summary"];
const RECORD_KEYS = ["evidence", "id", "operations", "reason", "verdict"];
const VERDICTS = ["keep", "change", "drop", "unclear"];
const OPERATION_KEYS: Record<Operation["op"], string[]> = {
	set: ["field", "from", "op", "to"],
	note: ["op", "text"],
	depend: ["on", "op"],
	create: ["body", "op", "parent", "title"],
	drop: ["op", "reason"],
};
const SET_FIELDS = ["title", "priority", "size", "complexity", "process"];
const MAX_TITLE = 200;
const MAX_NOTE = 2_000;
// Control characters (C0, DEL, C1); a body may also hold tab and newline.
const CONTROL = /\p{Cc}/u;
const BODY_CONTROL = /[^\P{Cc}\t\n]/u;

type Json = Record<string, unknown>;
type Report = (path: string, detail: string) => void;

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const scalars = (s: string) => [...s].length;
/** A value named in a problem: primitives as JSON, never a deep structure that could exhaust the stack. */
const show = (v: unknown) => (Array.isArray(v) ? "an array" : isObject(v) ? "an object" : JSON.stringify(v));

/** Why `v` is not one non-empty line of at most `max` scalar values, or null when it is. */
function lineFault(v: unknown, max = Number.POSITIVE_INFINITY): string | null {
	if (typeof v !== "string") return `must be a string, got ${show(v)}`;
	if (!v.isWellFormed()) return "holds a lone surrogate";
	if (CONTROL.test(v)) return "must be one line without control characters";
	if (v.trim() === "") return "must not be empty";
	if (scalars(v) > max) return `has ${scalars(v)} Unicode scalar values; at most ${max} are allowed`;
	return null;
}

function bodyFault(v: unknown): string | null {
	if (typeof v !== "string") return `must be a string, got ${show(v)}`;
	if (!v.isWellFormed()) return "holds a lone surrogate";
	if (BODY_CONTROL.test(v)) return "holds a control character other than tab or newline";
	if (v.trim() === "") return "must not be empty";
	return null;
}

/** Why `to` is outside the field's domain (`tasks edit` at 0.4.0), or null. */
function domainFault(field: string, to: unknown): string | null {
	const among = (values: (string | null)[]) =>
		values.includes(to as string | null) ? null : `must be one of ${values.map(show).join(", ")}; got ${show(to)}`;
	switch (field) {
		case "title":
			return lineFault(to, MAX_TITLE);
		case "priority":
			return Number.isInteger(to) && (to as number) >= 0 && (to as number) <= 4
				? null
				: `must be an integer from 0 to 4; got ${show(to)}`;
		case "size":
			return among(["xs", "s", "m", "l", "xl"]);
		case "complexity":
			return among(["low", "mid", "high", null]);
		default:
			return among(["direct", "planned", null]);
	}
}

/**
 * Equality of a frozen value and a parsed JSON value, as canonical JSON would judge it. It walks the frozen
 * value's own shape, so a deeply nested model value is refused at the frozen depth instead of exhausting the stack.
 */
function sameJson(frozen: unknown, value: unknown): boolean {
	if (Array.isArray(frozen))
		return Array.isArray(value) && value.length === frozen.length && frozen.every((x, i) => sameJson(x, value[i]));
	if (isObject(frozen)) {
		if (!isObject(value)) return false;
		const keys = Object.keys(frozen);
		return (
			keys.length === Object.keys(value).length &&
			keys.every((k) => Object.hasOwn(value, k) && sameJson(frozen[k], value[k]))
		);
	}
	return frozen === value;
}

/** Reports every unknown and every missing key; true when the object has exactly `keys`. */
function closedKeys(o: Json, keys: string[], report: Report): boolean {
	let ok = true;
	for (const k of Object.keys(o))
		if (!keys.includes(k)) {
			report(k, "is not a known key");
			ok = false;
		}
	for (const k of keys)
		if (!Object.hasOwn(o, k)) {
			report(k, "is missing");
			ok = false;
		}
	return ok;
}

/** The JSON of the reply's one block, or why there is none or it is malformed. */
function blockOf(reply: string): { state: "absent" } | { state: "invalid"; detail: string } | { json: string } {
	const lines = reply.replace(/\r\n/g, "\n").trimEnd().split("\n");
	const openers = lines.flatMap((line, i) => (line.startsWith(OPENER) ? [i] : []));
	if (openers.length === 0) return { state: "absent" };
	if (openers.length > 1)
		return { state: "invalid", detail: `the reply has ${openers.length} band-proposal blocks; exactly one is allowed` };
	const at = openers[0];
	if (!OPENING_LINE.test(lines[at]))
		return { state: "invalid", detail: "the band-proposal opening line holds more than the fence" };
	const close = lines.findIndex((line, i) => i > at && CLOSING_LINE.test(line));
	if (close === -1) return { state: "invalid", detail: "the band-proposal block is not closed" };
	if (close !== lines.length - 1)
		return { state: "invalid", detail: "text follows the band-proposal block; the block must end the reply" };
	return { json: lines.slice(at + 1, close).join("\n") };
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Whether `q` occurs in `text` at least once starting and ending on extended grapheme cluster boundaries. */
function wholeSubstring(text: string, q: string): boolean {
	let at = text.indexOf(q);
	if (at === -1) return false;
	const bounds = new Set([...GRAPHEMES.segment(text)].map((g) => g.index));
	bounds.add(text.length);
	for (; at !== -1; at = text.indexOf(q, at + 1)) if (bounds.has(at) && bounds.has(at + q.length)) return true;
	return false;
}

function checkEvidence(e: unknown, task: (id: string) => FrozenTask | undefined, report: Report): void {
	if (!isObject(e)) {
		report("", `must be an object, got ${show(e)}`);
		return;
	}
	const at: Report = (key, detail) => report(`.${key}`, detail);
	const kind = Object.hasOwn(e, "quote") ? "quote" : Object.hasOwn(e, "field") ? "field" : null;
	if (kind === null) {
		report("", "must hold either a quote or a field and value");
		return;
	}
	if (!closedKeys(e, kind === "quote" ? ["quote", "record"] : ["field", "record", "value"], at)) return;
	const cited = typeof e.record === "string" ? task(e.record) : undefined;
	if (!cited) {
		at("record", `${show(e.record)} is not a frozen record`);
		return;
	}
	if (kind === "quote") {
		const q = e.quote;
		if (typeof q !== "string" || q === "") {
			at("quote", "must be a non-empty string");
			return;
		}
		if (!q.isWellFormed()) {
			at("quote", "holds a lone surrogate");
			return;
		}
		const texts = [
			cited.title,
			...(cited.long_title !== undefined ? [cited.long_title] : []),
			...(cited.tldr !== undefined ? [cited.tldr] : []),
			cited.body,
			...cited.notes.map((n) => n.text),
		];
		if (!texts.some((t) => wholeSubstring(t, q)))
			at(
				"quote",
				`is not an exact substring of ${cited.id}'s title, long title, tldr, body or one note on whole characters`,
			);
		return;
	}
	if (typeof e.field !== "string" || !Object.hasOwn(cited, e.field)) {
		at("field", `${show(e.field)} is not a frozen field`);
		return;
	}
	if (!sameJson(cited[e.field as keyof FrozenTask], e.value))
		at("value", `does not equal ${cited.id}'s frozen ${e.field}`);
}

interface RecordScope {
	task: FrozenTask;
	frozen: Set<string>;
	fieldsSet: Set<string>;
	dependsOn: Set<string>;
}

function checkOperation(o: unknown, s: RecordScope, report: Report): void {
	if (!isObject(o)) {
		report("", `must be an object, got ${show(o)}`);
		return;
	}
	const at: Report = (key, detail) => report(`.${key}`, detail);
	const op = o.op;
	if (typeof op !== "string" || !Object.hasOwn(OPERATION_KEYS, op)) {
		at("op", `${show(op)} is not one of ${Object.keys(OPERATION_KEYS).join(", ")}`);
		return;
	}
	if (!closedKeys(o, OPERATION_KEYS[op as Operation["op"]], at)) return;
	const fault = (key: string, detail: string | null) => {
		if (detail !== null) at(key, detail);
	};
	switch (op as Operation["op"]) {
		case "set": {
			const field = o.field;
			if (typeof field !== "string" || !SET_FIELDS.includes(field)) {
				at("field", `${show(field)} is not one of ${SET_FIELDS.join(", ")}`);
				return;
			}
			if (s.fieldsSet.has(field)) {
				at("field", `${field} is set more than once`);
				return;
			}
			s.fieldsSet.add(field);
			const current = s.task[field as keyof FrozenTask];
			if (!sameJson(current, o.from)) at("from", `${show(o.from)} is not the frozen ${field} ${show(current)}`);
			const outside = domainFault(field, o.to);
			if (outside !== null) {
				at("to", outside);
				return;
			}
			if (sameJson(current, o.to)) at("to", `equals the frozen ${field}`);
			return;
		}
		case "note": {
			fault("text", lineFault(o.text, MAX_NOTE));
			return;
		}
		case "depend": {
			const on = o.on;
			if (typeof on !== "string" || !s.frozen.has(on)) {
				at("on", `${show(on)} is not a frozen record`);
				return;
			}
			if (on === s.task.id) {
				at("on", "a record cannot depend on itself");
				return;
			}
			if (s.task.depends.includes(on)) {
				at("on", `${s.task.id} already depends on ${on}`);
				return;
			}
			if (s.dependsOn.has(on)) {
				at("on", `the dependency on ${on} is proposed more than once`);
				return;
			}
			s.dependsOn.add(on);
			return;
		}
		case "create":
			fault("title", lineFault(o.title, MAX_TITLE));
			fault("body", bodyFault(o.body));
			if (o.parent !== null && (typeof o.parent !== "string" || !s.frozen.has(o.parent)))
				at("parent", `${show(o.parent)} is neither null nor a frozen record`);
			return;
		case "drop": {
			fault("reason", lineFault(o.reason));
			return;
		}
	}
}

/** The verdict table: which operations each verdict carries. */
function checkVerdict(verdict: string, operations: unknown[], report: Report): void {
	const isDrop = (o: unknown) => isObject(o) && o.op === "drop";
	if (verdict === "keep" || verdict === "unclear") {
		if (operations.length > 0) report("operations", `${verdict} carries no operations`);
	} else if (verdict === "change") {
		if (operations.length === 0) report("operations", "change needs at least one operation");
		operations.forEach((o, i) => {
			if (isDrop(o)) report(`operations[${i}]`, "change cannot carry a drop");
		});
	} else if (operations.length !== 1) report("operations", "drop carries exactly one drop operation");
	else if (!isDrop(operations[0])) report("operations[0]", "drop carries exactly one drop operation");
}

function checkRecord(r: Json, input: FrozenInput, report: Report): void {
	if (!closedKeys(r, RECORD_KEYS, report)) return;
	const byId = new Map(input.records.map((x) => [x.id, x.task]));
	const task = byId.get(r.id as string);
	if (!task) throw new Error(`target ${String(r.id)} is not among the frozen records`);
	const verdict = r.verdict;
	const verdictOk = typeof verdict === "string" && VERDICTS.includes(verdict);
	if (!verdictOk) report("verdict", `${show(verdict)} is not one of ${VERDICTS.join(", ")}`);
	const reason = lineFault(r.reason);
	if (reason !== null) report("reason", reason);
	if (!Array.isArray(r.evidence)) report("evidence", "must be an array");
	else {
		r.evidence.forEach((e, i) => {
			checkEvidence(
				e,
				(id) => byId.get(id),
				(path, detail) => report(`evidence[${i}]${path}`, detail),
			);
		});
		if ((verdict === "change" || verdict === "drop") && r.evidence.length === 0)
			report("evidence", `${verdict} needs at least one item of evidence`);
	}
	if (!Array.isArray(r.operations)) {
		report("operations", "must be an array");
		return;
	}
	const scope: RecordScope = { task, frozen: new Set(byId.keys()), fieldsSet: new Set(), dependsOn: new Set() };
	r.operations.forEach((o, i) => {
		checkOperation(o, scope, (path, detail) => report(`operations[${i}]${path}`, detail));
	});
	if (verdictOk) checkVerdict(verdict, r.operations, report);
}

function checkProposal(data: unknown, input: FrozenInput): Problem[] {
	const problems: Problem[] = [];
	const top: Report = (path, detail) => problems.push({ record: null, path, detail });
	if (!isObject(data)) {
		top("$", "the band-proposal block must be a JSON object");
		return problems;
	}
	if (!closedKeys(data, PROPOSAL_KEYS, top)) return problems;
	if (data.schema !== 1) top("schema", `${show(data.schema)} is not 1`);
	const summary = lineFault(data.summary);
	if (summary !== null) top("summary", summary);
	if (!Array.isArray(data.records)) {
		top("records", "must be an array");
		return problems;
	}
	const targets = new Set(input.targets);
	const context = new Set(input.context);
	const seen = new Set<string>();
	data.records.forEach((r, i) => {
		if (!isObject(r)) {
			top(`records[${i}]`, `must be an object, got ${show(r)}`);
			return;
		}
		if (typeof r.id !== "string") {
			top(`records[${i}].id`, `must be a target id, got ${show(r.id)}`);
			return;
		}
		const id = r.id;
		const report: Report = (path, detail) => problems.push({ record: id, path, detail });
		if (!targets.has(id)) {
			report("id", context.has(id) ? `${id} is a context record, not a target` : `${id} is not a target`);
			return;
		}
		if (seen.has(id)) {
			report("id", `${id} has more than one record`);
			return;
		}
		seen.add(id);
		checkRecord(r, input, report);
	});
	for (const t of input.targets) if (!seen.has(t)) top("records", `target ${t} has no record`);
	return problems;
}

/**
 * Reads only the reply: its one band-proposal block must end it. Every fault is listed with its record and
 * path; model text never throws and never makes this choose between blocks.
 */
export function readProposal(reply: string | null, input: FrozenInput): ProposalRead {
	if (reply === null) return { state: "absent" };
	const block = blockOf(reply);
	if ("state" in block)
		return block.state === "absent"
			? block
			: { state: "invalid", problems: [{ record: null, path: "$", detail: block.detail }] };
	const invalid = (detail: string): ProposalRead => ({
		state: "invalid",
		problems: [{ record: null, path: "$", detail }],
	});
	const bytes = Buffer.byteLength(block.json, "utf8");
	if (bytes > MAX_PROPOSAL_BYTES)
		return invalid(`the band-proposal block is ${bytes} bytes; at most ${MAX_PROPOSAL_BYTES} are allowed`);
	let data: unknown;
	try {
		data = strictJson(block.json);
	} catch (error) {
		return invalid(`the band-proposal block is not valid JSON: ${error instanceof Error ? error.message : error}`);
	}
	const problems = checkProposal(data, input);
	return problems.length > 0 ? { state: "invalid", problems } : { state: "valid", proposal: data as Proposal };
}

/** The sealed form of a valid proposal: the frozen input's identity and each target's revision, in target order. */
export function proposalDocument(i: {
	attempt: string;
	sealed: SealedInput;
	proposal: Proposal;
	revision?: RevisionEnvelopeExpectation;
}): ProposalDocument {
	const { input, digest } = i.sealed;
	const revisions = new Map(input.records.map((r) => [r.id, r.revision]));
	const byId = new Map(i.proposal.records.map((r) => [r.id, r]));
	let lineage: Pick<DocumentEnvelope, "round" | "previousDigest" | "previousReviewDigest"> = {};
	if (i.revision !== undefined) {
		if (i.revision.round === 1) lineage = { round: 1 };
		else {
			if (!/^[a-f0-9]{64}$/.test(i.revision.previousDigest) || !/^[a-f0-9]{64}$/.test(i.revision.previousReviewDigest))
				throw new Error("round-2 proposal requires SHA-256 previousDigest and previousReviewDigest");
			lineage = {
				round: 2,
				previousDigest: i.revision.previousDigest,
				previousReviewDigest: i.revision.previousReviewDigest,
			};
		}
	}
	return {
		schema: 1,
		format: "curation-proposal/1",
		attempt: i.attempt,
		project: input.project,
		request: input.request,
		inputDigest: digest,
		...lineage,
		summary: i.proposal.summary,
		records: input.targets.map((id) => {
			const record = byId.get(id);
			const revision = revisions.get(id);
			if (!record || revision === undefined) throw new Error(`the proposal has no record or revision for ${id}`);
			return { ...record, revision };
		}),
	};
}
