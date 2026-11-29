import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	type FrozenInput,
	type FrozenTask,
	MAX_PROPOSAL_BYTES,
	type Proposal,
	type ProposalDocument,
	proposalDocument,
	readProposal,
	renderProposal,
} from "../src/curation/index.ts";
import { canonicalJson } from "../src/request.ts";

const task = (id: string, over: Partial<FrozenTask> = {}): FrozenTask => ({
	id,
	title: `Title of ${id}`,
	body: `Body of ${id}.`,
	status: "open",
	priority: 2,
	process: null,
	size: null,
	complexity: null,
	parent: null,
	tags: [],
	depends: [],
	needs: [],
	origin: null,
	created: "2026-11-01T00:00:00Z",
	updated: "2026-11-02T00:00:00Z",
	notes: [],
	...over,
});

const frozen = (targets: string[], context: string[], tasks: FrozenTask[]): FrozenInput => ({
	schema: 1,
	format: "curation-input/1",
	project: "tst",
	request: { ref: "tst-aaaaaa", id: "req-1" },
	targets,
	context,
	records: tasks.map((t) => ({ id: t.id, revision: `rev-${t.id}`, task: t })),
});

const TARGET = task("tst-000001", {
	title: "Tidy the fixture loader",
	body: "The loader reads twice.\nIt should read once 🎉 and stop.",
	complexity: "low",
	depends: ["tst-000003"],
	notes: [{ at: "2026-11-03T00:00:00Z", by: "agent", text: "Seen again in CI" }],
});
const INPUT = frozen(
	["tst-000001"],
	["tst-000002", "tst-000003", "tst-000004"],
	[
		TARGET,
		task("tst-000002"),
		task("tst-000003"),
		task("tst-000004", { long_title: "The original sentence title", tldr: "A short summary" }),
	],
);

const QUOTE = { record: "tst-000001", quote: "reads twice" };
const NOTE = { op: "note", text: "Checked against the loader." };
const DROP = { op: "drop", reason: "Superseded by tst-000002." };
const set = (field: string, from: unknown, to: unknown) => ({ op: "set", field, from, to });
const rec = (over: Record<string, unknown> = {}) => ({
	id: "tst-000001",
	verdict: "keep",
	reason: "Still needed.",
	evidence: [],
	operations: [],
	...over,
});
const change = (operations: unknown[], evidence: unknown[] = [QUOTE]) =>
	rec({ verdict: "change", evidence, operations });
const prop = (...records: unknown[]) => ({ schema: 1, summary: "One record reviewed.", records });
const fence = (json: string) => `\`\`\`band-proposal\n${json}\n\`\`\`\n`;
const reply = (p: unknown, before = "Here is my proposal.\n\n") => `${before}${fence(JSON.stringify(p))}`;

describe("readProposal accepts", () => {
	const accepted: [string, unknown][] = [
		["keep with no operations", prop(rec())],
		["unclear with no operations", prop(rec({ verdict: "unclear" }))],
		[
			"change with set, note, depend and create",
			prop(
				change([
					set("title", "Tidy the fixture loader", "Read fixtures once"),
					set("priority", 2, 0),
					set("complexity", "low", null),
					set("process", null, "direct"),
					NOTE,
					{ op: "depend", on: "tst-000002" },
					{ op: "create", title: "Split the loader", body: "First line.\n\tIndented second.", parent: "tst-000001" },
					{ op: "create", title: "Top level", body: "Body.", parent: null },
				]),
			),
		],
		["drop", prop(rec({ verdict: "drop", evidence: [QUOTE], operations: [DROP] }))],
		["a quote from the title", prop(change([NOTE], [{ record: "tst-000001", quote: "fixture loader" }]))],
		["a quote from the body across a line", prop(change([NOTE], [{ record: "tst-000001", quote: "twice.\nIt" }]))],
		["a quote from a note", prop(change([NOTE], [{ record: "tst-000001", quote: "again in CI" }]))],
		[
			"curation quote may cite long_title or tldr",
			prop(
				change(
					[NOTE],
					[
						{ record: "tst-000004", quote: "original sentence" },
						{ record: "tst-000004", quote: "short summary" },
					],
				),
			),
		],
		["a quote from a context record", prop(change([NOTE], [{ record: "tst-000002", quote: "Body of" }]))],
		[
			"field evidence",
			prop(
				change(
					[NOTE],
					[
						{ record: "tst-000001", field: "priority", value: 2 },
						{ record: "tst-000001", field: "depends", value: ["tst-000003"] },
						{ record: "tst-000001", field: "size", value: null },
						{ record: "tst-000001", field: "notes", value: TARGET.notes },
					],
				),
			),
		],
		["an emoji quote", prop(change([NOTE], [{ record: "tst-000001", quote: "once 🎉 and" }]))],
		["size with from null", prop(change([set("size", null, "xs")]))],
		["a title of 200 emoji", prop(change([set("title", "Tidy the fixture loader", "🎉".repeat(200))]))],
		["a note of 2000 scalar values", prop(change([{ op: "note", text: "🎉".repeat(2000) }]))],
	];
	it.each(accepted)("%s", (_, p) => {
		expect(readProposal(reply(p), INPUT)).toEqual({ state: "valid", proposal: p });
	});

	it("a CRLF reply", () => {
		const p = prop(rec());
		expect(readProposal(reply(p).replace(/\n/g, "\r\n"), INPUT)).toEqual({ state: "valid", proposal: p });
	});

	it("a reply with no prose before the block", () => {
		const p = prop(rec());
		expect(readProposal(reply(p, ""), INPUT)).toEqual({ state: "valid", proposal: p });
	});

	it("trailing blank lines and spaces", () => {
		const p = prop(rec());
		expect(readProposal(`${reply(p)}\n\n  \n\t\n`, INPUT)).toEqual({ state: "valid", proposal: p });
	});

	it("a fence-like string inside a JSON value, pretty-printed", () => {
		const p = prop(
			rec({
				verdict: "change",
				reason: "Says ```band-proposal``` inline.",
				evidence: [QUOTE],
				operations: [{ op: "create", title: "Fences", body: "Before\n```band-proposal\n{}\n```", parent: null }],
			}),
		);
		const text = `Prose.\n${fence(JSON.stringify(p, null, 2))}`;
		expect(readProposal(text, INPUT)).toEqual({ state: "valid", proposal: p });
	});
});

describe("readProposal is absent", () => {
	it.each([
		["null", null],
		["an empty reply", ""],
		["prose only", "I could not decide.\n"],
		["a fence not at the start of a line", "Use a ```band-proposal block next time.\n"],
	])("for %s", (_, text) => {
		expect(readProposal(text, INPUT)).toEqual({ state: "absent" });
	});
});

describe("readProposal refuses", () => {
	const ok = reply(prop(rec()));
	const bad = reply(prop(rec({ verdict: "maybe" })));
	const refusals: [string, string | null, string, string][] = [
		["two blocks, the second valid", null, "$", `${bad}\n${ok}`],
		["two blocks, the first valid", null, "$", `${ok}\n${bad}`],
		["prose after the block", null, "$", `${ok}\nThat is all.\n`],
		["a second fenced block of another kind after it", null, "$", `${ok}\n\`\`\`json\n{}\n\`\`\`\n`],
		["an unclosed block", null, "$", `Here.\n\`\`\`band-proposal\n${JSON.stringify(prop(rec()))}\n`],
		["text on the opening fence line", null, "$", `\`\`\`band-proposal json\n${JSON.stringify(prop(rec()))}\n\`\`\`\n`],
		["not JSON", null, "$", fence("{schema: 1}")],
		[
			"a repeated key",
			null,
			"$",
			fence(`{"schema":1,"summary":"a","summary":"b","records":${JSON.stringify([rec()])}}`),
		],
		["an unknown key", "tst-000001", "note", reply(prop(rec({ note: "extra" })))],
		["over 64 KiB", null, "$", reply(prop(rec({ reason: "x".repeat(MAX_PROPOSAL_BYTES) })))],
		["a missing target", null, "records", reply(prop())],
		["a target twice", "tst-000001", "id", reply(prop(rec(), rec()))],
		["a context id as a target", "tst-000002", "id", reply(prop(rec(), rec({ id: "tst-000002" })))],
		["keep with an operation", "tst-000001", "operations", reply(prop(rec({ operations: [NOTE] })))],
		["change without operations", "tst-000001", "operations", reply(prop(change([])))],
		["change with a drop", "tst-000001", "operations[0]", reply(prop(change([DROP])))],
		[
			"drop with two operations",
			"tst-000001",
			"operations",
			reply(prop(rec({ verdict: "drop", evidence: [QUOTE], operations: [DROP, DROP] }))),
		],
		["change without evidence", "tst-000001", "evidence", reply(prop(change([NOTE], [])))],
		[
			"a quote not in the record",
			"tst-000001",
			"evidence[0].quote",
			reply(prop(change([NOTE], [{ record: "tst-000001", quote: "reads thrice" }]))),
		],
		[
			"an empty quote",
			"tst-000001",
			"evidence[0].quote",
			reply(prop(change([NOTE], [{ record: "tst-000001", quote: "" }]))),
		],
		[
			"evidence outside the set",
			"tst-000001",
			"evidence[0].record",
			reply(prop(change([NOTE], [{ record: "tst-000009", quote: "Body" }]))),
		],
		[
			"a wrong field value",
			"tst-000001",
			"evidence[0].value",
			reply(prop(change([NOTE], [{ record: "tst-000001", field: "priority", value: 3 }]))),
		],
		["a wrong from", "tst-000001", "operations[0].from", reply(prop(change([set("priority", 3, 1)])))],
		["to equal to from", "tst-000001", "operations[0].to", reply(prop(change([set("priority", 2, 2)])))],
		['priority "1"', "tst-000001", "operations[0].to", reply(prop(change([set("priority", 2, "1")])))],
		["priority 5", "tst-000001", "operations[0].to", reply(prop(change([set("priority", 2, 5)])))],
		["size null", "tst-000001", "operations[0].to", reply(prop(change([set("size", null, null)])))],
		["size xxl", "tst-000001", "operations[0].to", reply(prop(change([set("size", null, "xxl")])))],
		["complexity medium", "tst-000001", "operations[0].to", reply(prop(change([set("complexity", "low", "medium")])))],
		["process flow", "tst-000001", "operations[0].to", reply(prop(change([set("process", null, "flow")])))],
		[
			"title of 201 scalar values (200 emoji accepted)",
			"tst-000001",
			"operations[0].to",
			reply(prop(change([set("title", "Tidy the fixture loader", `${"🎉".repeat(200)}a`)]))),
		],
		[
			"a title with a newline",
			"tst-000001",
			"operations[0].to",
			reply(prop(change([set("title", "Tidy the fixture loader", "Two\nlines")]))),
		],
		[
			"one field set twice",
			"tst-000001",
			"operations[1].field",
			reply(prop(change([set("priority", 2, 1), set("priority", 2, 0)]))),
		],
		[
			"a field outside the list",
			"tst-000001",
			"operations[0].field",
			reply(prop(change([set("status", "open", "done")]))),
		],
		["a two-line note", "tst-000001", "operations[0].text", reply(prop(change([{ op: "note", text: "One\ntwo" }])))],
		["depend on itself", "tst-000001", "operations[0].on", reply(prop(change([{ op: "depend", on: "tst-000001" }])))],
		[
			"depend on an unfrozen id",
			"tst-000001",
			"operations[0].on",
			reply(prop(change([{ op: "depend", on: "tst-000009" }]))),
		],
		[
			"depend on an existing dependency",
			"tst-000001",
			"operations[0].on",
			reply(prop(change([{ op: "depend", on: "tst-000003" }]))),
		],
		[
			"the same depend twice",
			"tst-000001",
			"operations[1].on",
			reply(
				prop(
					change([
						{ op: "depend", on: "tst-000002" },
						{ op: "depend", on: "tst-000002" },
					]),
				),
			),
		],
		[
			"create under an unfrozen parent",
			"tst-000001",
			"operations[0].parent",
			reply(prop(change([{ op: "create", title: "New", body: "Body.", parent: "tst-000009" }]))),
		],
		[
			"an empty drop reason",
			"tst-000001",
			"operations[0].reason",
			reply(prop(rec({ verdict: "drop", evidence: [QUOTE], operations: [{ op: "drop", reason: "" }] }))),
		],
		[
			"a control character in a body",
			"tst-000001",
			"operations[0].body",
			reply(prop(change([{ op: "create", title: "New", body: "Bell\u0007here", parent: null }]))),
		],
	];
	it.each(refusals)("%s", (_, record, path, text) => {
		expect(readProposal(text, INPUT)).toEqual({
			state: "invalid",
			problems: [expect.objectContaining({ record, path })],
		});
	});

	it("reports two independent faults as two problems", () => {
		const text = reply(prop(change([set("priority", 3, 1)], [{ record: "tst-000001", quote: "reads thrice" }])));
		const read = readProposal(text, INPUT);
		expect(read).toEqual({
			state: "invalid",
			problems: [
				expect.objectContaining({ record: "tst-000001", path: "evidence[0].quote" }),
				expect.objectContaining({ record: "tst-000001", path: "operations[0].from" }),
			],
		});
	});

	it("counts the ceiling in UTF-8 bytes, not code units", () => {
		// 3-byte characters: about 22k code units, over 64 KiB as UTF-8.
		const text = reply(prop(rec({ reason: "€".repeat(22_000) })));
		expect(readProposal(text, INPUT)).toEqual({
			state: "invalid",
			problems: [expect.objectContaining({ record: null, path: "$" })],
		});
	});

	it("refuses a deeply nested field value without exhausting the stack", () => {
		const deep = "[".repeat(30_000) + "]".repeat(30_000);
		const json = JSON.stringify(prop(change([NOTE], [{ record: "tst-000001", field: "depends", value: 0 }])));
		const text = fence(json.replace('"value":0', `"value":${deep}`));
		expect(readProposal(text, INPUT)).toEqual({
			state: "invalid",
			problems: [expect.objectContaining({ record: "tst-000001", path: "evidence[0].value" })],
		});
	});

	it("never matches half of a surrogate pair", () => {
		const text = reply(prop(change([NOTE], [{ record: "tst-000001", quote: "\ud83c" }])));
		expect(readProposal(text, INPUT)).toMatchObject({ state: "invalid" });
	});
});

describe("quote evidence matches whole characters", () => {
	// "Café" with the accent as a combining mark (U+0301), and a ZWJ family emoji.
	const CAFE = "Cafe\u0301";
	const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
	const input = frozen(
		["tst-000001"],
		[],
		[task("tst-000001", { title: `${CAFE} menu`, body: `A ${FAMILY} came.`, notes: [] })],
	);
	const quoting = (quote: string) => reply(prop(change([NOTE], [{ record: "tst-000001", quote }])));

	it.each([
		["the whole combining sequence", CAFE],
		["a span ending after the combining mark", `${CAFE} me`],
		["the whole ZWJ sequence", FAMILY],
		["a span around the ZWJ sequence", `A ${FAMILY} came`],
	])("accepts %s", (_, quote) => {
		expect(readProposal(quoting(quote), input)).toMatchObject({ state: "valid" });
	});

	it("accepts a quote whose split occurrence is followed by a whole one", () => {
		const twice = frozen(["tst-000001"], [], [task("tst-000001", { title: `${CAFE} or Cafe`, notes: [] })]);
		expect(readProposal(quoting("Cafe"), twice)).toMatchObject({ state: "valid" });
	});

	it.each([
		["a quote dropping the combining mark", "Cafe"],
		["a quote starting at the combining mark", "\u0301 menu"],
		["a quote ending inside the ZWJ sequence", "\u{1F468}\u200D\u{1F469}"],
		["one person of the ZWJ sequence", "\u{1F468}"],
	])("refuses %s", (_, quote) => {
		expect(readProposal(quoting(quote), input)).toEqual({
			state: "invalid",
			problems: [expect.objectContaining({ record: "tst-000001", path: "evidence[0].quote" })],
		});
	});
});

describe("a frozen record holding a band-proposal fence", () => {
	const embedded = fence(JSON.stringify(prop(rec({ verdict: "maybe" }))));
	const input = frozen(["tst-000001"], [], [task("tst-000001", { body: `Old reply:\n${embedded}` })]);

	it("is never parsed: no reply is absent", () => {
		expect(readProposal(null, input)).toEqual({ state: "absent" });
	});

	it("is never parsed: only the reply's block counts", () => {
		const p = prop(rec());
		expect(readProposal(reply(p), input)).toEqual({ state: "valid", proposal: p });
	});
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sealed = (input: FrozenInput) => {
	const bytes = Buffer.from(canonicalJson(input), "utf8");
	return { input, bytes, digest: sha(bytes) };
};

describe("proposalDocument", () => {
	it("orders records by target and adds each revision", () => {
		const input = frozen(
			["tst-000004", "tst-000001"],
			["tst-000002"],
			[task("tst-000004"), TARGET, task("tst-000002")],
		);
		const s = sealed(input);
		const first = rec({ id: "tst-000001" });
		const second = rec({ id: "tst-000004", verdict: "unclear" });
		const proposal = prop(first, second) as Proposal;
		expect(proposalDocument({ attempt: "att-1", sealed: s, proposal })).toEqual({
			schema: 1,
			format: "curation-proposal/1",
			attempt: "att-1",
			project: "tst",
			request: { ref: "tst-aaaaaa", id: "req-1" },
			inputDigest: s.digest,
			summary: "One record reviewed.",
			records: [
				{ ...second, revision: "rev-tst-000004" },
				{ ...first, revision: "rev-tst-000001" },
			],
		});
	});
});

describe("renderProposal", () => {
	const doc: ProposalDocument = {
		schema: 1,
		format: "curation-proposal/1",
		attempt: "att-render",
		project: "tst",
		request: { ref: "tst-aaaaaa", id: "req-1" },
		inputDigest: "d".repeat(64),
		summary: "Four records reviewed.",
		records: [
			{
				id: "tst-000001",
				revision: "rev-1",
				verdict: "change",
				reason: "Loader | reads twice.",
				evidence: [
					{ record: "tst-000001", quote: "reads | twice" },
					{ record: "tst-000001", field: "priority", value: 2 },
				],
				operations: [
					{ op: "set", field: "priority", from: 2, to: 1 },
					{ op: "note", text: "Checked the loader." },
					{ op: "depend", on: "tst-000002" },
					{ op: "create", title: "Split loader", body: "Line one.\nLine two.", parent: "tst-000001" },
				],
			},
			{ id: "tst-000002", revision: "rev-2", verdict: "keep", reason: "Still open.", evidence: [], operations: [] },
			{
				id: "tst-000003",
				revision: "rev-3",
				verdict: "drop",
				reason: "Done elsewhere.",
				evidence: [{ record: "tst-000003", quote: "done in" }],
				operations: [{ op: "drop", reason: "Finished by tst-000002." }],
			},
			{
				id: "tst-000004",
				revision: "rev-4",
				verdict: "unclear",
				reason: "Needs the spec.",
				evidence: [],
				operations: [],
			},
		],
	};
	const text = renderProposal(doc);

	it("starts with the attempt id and names the input digest", () => {
		expect(text.split("\n")[0]).toContain("att-render");
		expect(text).toContain("d".repeat(64));
	});

	it("shows every verdict, reason, quote and operation", () => {
		for (const s of [
			"change",
			"keep",
			"drop",
			"unclear",
			"Still open.",
			"Done elsewhere.",
			"Needs the spec.",
			"Four records reviewed.",
			"done in",
			"priority",
			"Checked the loader.",
			"tst-000002",
			"Split loader",
			"Line one.",
			"Line two.",
			"Finished by tst-000002.",
			"rev-1",
		])
			expect(text).toContain(s);
	});

	it("escapes | in table cells", () => {
		expect(text).toContain("Loader \\| reads twice.");
		expect(text).toContain("reads \\| twice");
		expect(text).not.toContain("Loader | reads");
	});
});
