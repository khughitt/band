import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RecordSet, freezeInput, parseRecordSet, recheckInput } from "../src/curation/index.ts";
import { canonicalJson } from "../src/request.ts";
import type { TasksCli } from "../src/tasks-cli.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const REQUEST = "tst-aaaaaa";
const BOUNDS = { maxTargets: 4, maxRecords: 8 };
const block = (json: string) => `Curate these.\n\n\`\`\`band-curation\n${json}\n\`\`\`\n\nDone: verdicts.\n`;
const parse = (json: string) => parseRecordSet(block(json), REQUEST, BOUNDS);
const ids = (n: number, from = 1) =>
	Array.from({ length: n }, (_, i) => `tst-${(from + i).toString(16).padStart(6, "0")}`);
const set = (targets: string[], context: string[] = []) => JSON.stringify({ schema: 1, targets, context });

describe("parseRecordSet", () => {
	it("reads the one band-curation block", () => {
		expect(parse('{"schema":1,"targets":["tst-000001"],"context":[]}')).toEqual({
			ok: true,
			value: { targets: ["tst-000001"], context: [] },
		});
	});

	it("normalizes CRLF before matching the block", () => {
		const body = block(set(["tst-000001"], ["tst-000002"])).replace(/\n/g, "\r\n");
		expect(parseRecordSet(body, REQUEST, BOUNDS)).toEqual({
			ok: true,
			value: { targets: ["tst-000001"], context: ["tst-000002"] },
		});
	});

	it("accepts exactly the kind's counts", () => {
		expect(parse(set(ids(4), ids(4, 5)))).toMatchObject({ ok: true });
	});

	it("refuses a body with no block as curation-input-missing", () => {
		expect(parseRecordSet("no block", REQUEST, BOUNDS)).toMatchObject({ ok: false, check: "curation-input-missing" });
	});

	const invalid: [string, string][] = [
		["two blocks", `${block(set(["tst-000001"]))}${block(set(["tst-000002"]))}`],
		["not JSON", block("{schema: 1}")],
		["an unterminated block", "```band-curation\n{}\n"],
		["a repeated key", block('{"schema":1,"targets":["tst-000001"],"targets":["tst-000002"],"context":[]}')],
		["an unknown key", block('{"schema":1,"targets":["tst-000001"],"context":[],"extra":true}')],
		["a missing context key", block('{"schema":1,"targets":["tst-000001"]}')],
		["schema 2", block('{"schema":2,"targets":["tst-000001"],"context":[]}')],
		["not an object", block('["tst-000001"]')],
		["no targets", block(set([]))],
		["a non-string id", block('{"schema":1,"targets":[1],"context":[]}')],
		["a target listed twice", block(set(["tst-000001", "tst-000001"]))],
		["a context record listed twice", block(set(["tst-000001"], ["tst-000002", "tst-000002"]))],
		["one id in both lists", block(set(["tst-000001"], ["tst-000001"]))],
		["the request itself", block(set([REQUEST]))],
		["the request itself as context", block(set(["tst-000001"], [REQUEST]))],
		["another project's id", block(set(["oth-000001"]))],
		["a malformed id", block(set(["tst-00001"]))],
		["an uppercase id", block(set(["tst-00000A"]))],
		["5 targets of 4", block(set(ids(5)))],
		["9 records of 8", block(set(ids(4), ids(5, 5)))],
	];
	it.each(invalid)("refuses %s as curation-input-invalid", (_, body) => {
		expect(parseRecordSet(body, REQUEST, BOUNDS)).toMatchObject({ ok: false, check: "curation-input-invalid" });
	});
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const tasksIn = (p: TestProject, ...args: string[]) =>
	execFileSync(TASKS_BIN, args, { cwd: p.root, env: p.env, encoding: "utf8" });

describe("freezeInput", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});
	const inputDir = () => {
		const d = tmpDir("band-input-");
		dirs.push(d);
		return d;
	};
	const freeze = (
		p: TestProject,
		set: RecordSet,
		o: { dir?: string; tasks?: Pick<TasksCli, "showNoFetch">; maxBytes?: number } = {},
	) =>
		freezeInput({
			dir: o.dir ?? inputDir(),
			tasks: o.tasks ?? p.tasks,
			trackerDir: join(p.records, "tasks"),
			project: p.prefix,
			request: { ref: "tst-aaaaaa", id: "request-id" },
			set,
			maxBytes: o.maxBytes ?? 1_000_000,
		});

	it("seals the projected records as canonical, exclusive, read-only input.json", async () => {
		const p = await makeProject();
		const outside = await addTask(p, "an outside dependency nobody froze");
		const a = await addTask(p, "first target", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--depends",
			outside,
			"--tag",
			"curate",
			"--priority",
			"1",
			"--origin",
			"user",
			"--body",
			"Do the first thing.",
		]);
		const b = await addTask(p, "second target");
		const c = await addTask(p, "context record", ["--parent", a]);
		tasksIn(p, "note", a, "a note on the first");
		const dir = inputDir();
		const sealed = await freeze(p, { targets: [a, b], context: [c] }, { dir });
		if (!sealed.ok) throw new Error(sealed.detail);
		const bytes = readFileSync(join(dir, "input.json"));
		expect(sealed.value.digest).toBe(sha(bytes));
		expect(sealed.value.bytes.equals(bytes)).toBe(true);
		expect(bytes.toString("utf8")).toBe(canonicalJson(sealed.value.input));
		expect(statSync(join(dir, "input.json")).mode & 0o777).toBe(0o400);
		const input = sealed.value.input;
		expect(input).toMatchObject({
			schema: 1,
			format: "curation-input/1",
			project: "tst",
			request: { ref: "tst-aaaaaa", id: "request-id" },
			targets: [a, b],
			context: [c],
		});
		expect(input.records.map((r) => r.id)).toEqual([a, b, c]);
		expect(input.records[0].revision).toBe(sha(readFileSync(join(p.records, "tasks", `${a}.md`))));
		expect(Object.keys(input.records[0])).toEqual(["id", "revision", "task"]);
		const first = input.records[0].task;
		expect(Object.keys(first).sort()).toEqual(
			[
				"id",
				"title",
				"body",
				"status",
				"priority",
				"process",
				"size",
				"complexity",
				"parent",
				"tags",
				"depends",
				"needs",
				"origin",
				"created",
				"updated",
				"notes",
			].sort(),
		);
		expect(first).toMatchObject({
			id: a,
			title: "first target",
			body: "Do the first thing.",
			status: "todo",
			priority: 1,
			process: "direct",
			size: "xs",
			complexity: "low",
			parent: null,
			tags: ["curate"],
			depends: [outside],
			needs: [],
			origin: "user",
		});
		expect(first.notes.at(-1)).toEqual({ at: expect.any(String), by: expect.any(String), text: "a note on the first" });
		for (const note of first.notes) expect(Object.keys(note).sort()).toEqual(["at", "by", "text"]);
		expect(input.records[2].task).toMatchObject({
			parent: a,
			process: null,
			size: null,
			complexity: null,
			origin: null,
		});
		expect(JSON.stringify(input)).not.toContain(p.root);
		expect(bytes.toString("utf8")).not.toContain("an outside dependency nobody froze");
	});

	it("refuses an id the tracker answers under another id", async () => {
		const p = await makeProject();
		const a = await addTask(p, "asked");
		const other = await addTask(p, "answered");
		const tasks = { showNoFetch: () => p.tasks.showNoFetch(other) };
		expect(await freeze(p, { targets: [a], context: [] }, { tasks })).toMatchObject({
			ok: false,
			check: "curation-input-invalid",
		});
	});

	it("refuses a missing record as curation-input-unreadable", async () => {
		const p = await makeProject();
		const a = await addTask(p, "present");
		expect(await freeze(p, { targets: [a], context: ["tst-0000ff"] })).toMatchObject({
			ok: false,
			check: "curation-input-unreadable",
		});
	});

	it("refuses a record rewritten during the read as curation-input-changed", async () => {
		const p = await makeProject();
		const a = await addTask(p, "moving");
		const tasks = {
			showNoFetch: async (id: string) => {
				const shown = await p.tasks.showNoFetch(id);
				appendFileSync(join(p.records, "tasks", `${id}.md`), "\n");
				return shown;
			},
		};
		const dir = inputDir();
		expect(await freeze(p, { targets: [a], context: [] }, { dir, tasks })).toMatchObject({
			ok: false,
			check: "curation-input-changed",
		});
		expect(existsSync(join(dir, "input.json"))).toBe(false);
	});

	it("refuses input over maxBytes before writing anything", async () => {
		const p = await makeProject();
		const a = await addTask(p, "sized");
		const exact = await freeze(p, { targets: [a], context: [] });
		if (!exact.ok) throw new Error(exact.detail);
		const length = exact.value.bytes.length;
		expect(await freeze(p, { targets: [a], context: [] }, { maxBytes: length })).toMatchObject({ ok: true });
		const dir = inputDir();
		expect(await freeze(p, { targets: [a], context: [] }, { dir, maxBytes: length - 1 })).toMatchObject({
			ok: false,
			check: "curation-input-too-large",
		});
		expect(existsSync(join(dir, "input.json"))).toBe(false);
	});

	it("rechecks each frozen record against its file", async () => {
		const p = await makeProject();
		const a = await addTask(p, "kept");
		const b = await addTask(p, "edited");
		const c = await addTask(p, "removed");
		const trackerDir = join(p.records, "tasks");
		const sealed = await freeze(p, { targets: [a, b], context: [c] });
		if (!sealed.ok) throw new Error(sealed.detail);
		tasksIn(p, "note", b, "changed after the freeze");
		rmSync(join(trackerDir, `${c}.md`));
		expect(recheckInput(sealed.value.input, trackerDir)).toEqual({ [a]: "unchanged", [b]: "changed", [c]: "unknown" });
	});
});
