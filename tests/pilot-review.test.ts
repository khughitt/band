import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKERS } from "../scripts/pilot/manifest.ts";
import type { AttemptRecord } from "../scripts/pilot/records.ts";
import { assignLabels, findingsView, judgeable, packetEntry, parseJudgment, reveal } from "../scripts/pilot/review.ts";
import { createWorkspace, resolveAttemptBases } from "../src/adapters/tasks/workspace.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { makeProject } from "./helpers/tasks-project.ts";

const labels = { A: "01JA", B: "01JB", C: "01JC", D: "01JD" };

describe("assignLabels", () => {
	it("labels four attempts A–D in a seeded order", () => {
		const one = assignLabels(["1", "2", "3", "4"], 9);
		expect(Object.keys(one)).toEqual(["A", "B", "C", "D"]);
		expect(new Set(Object.values(one))).toEqual(new Set(["1", "2", "3", "4"]));
		expect(assignLabels(["1", "2", "3", "4"], 9)).toEqual(one);
		expect(() => assignLabels(["1", "2"], 9)).toThrow(/four/);
	});
});

describe("parseJudgment", () => {
	it("records every label, an optional merge of a mergeable label, and a note", () => {
		expect(parseJudgment(["A=yes", "B=no", "C=no", "D=yes", "--merged", "D", "--note", "D is tidier"], labels)).toEqual(
			{
				mergeable: { A: true, B: false, C: false, D: true },
				merged: "D",
				note: "D is tidier",
			},
		);
		expect(parseJudgment(["A=no", "B=no", "C=no", "D=no"], labels)).toMatchObject({ merged: null, note: null });
	});
	it("refuses missing, unknown, invalid, non-mergeable, or valueless input", () => {
		expect(() => parseJudgment(["A=yes", "B=no", "C=no"], labels)).toThrow(/D/);
		expect(() => parseJudgment(["A=yes", "B=no", "C=no", "D=no", "E=yes"], labels)).toThrow(/E/);
		expect(() => parseJudgment(["A=maybe", "B=no", "C=no", "D=no"], labels)).toThrow(/maybe/);
		expect(() => parseJudgment(["A=yes", "B=no", "C=no", "D=no", "--merged", "B"], labels)).toThrow(/B/);
		expect(() => parseJudgment(["A=no", "B=no", "C=no", "D=no", "--merged"], labels)).toThrow(/--merged/);
		expect(() => parseJudgment(["A=no", "B=no", "C=no", "D=no", "--note"], labels)).toThrow(/--note/);
	});
});

describe("packetEntry", () => {
	it("shows committed, uncommitted, and untracked work, then compares it to the reviewed snapshot", async () => {
		const p = await makeProject();
		const run = runCommand(p.env);
		const r = await createWorkspace(p.root, "tst-r", "01J00000000000000000REVIEW", run, await freshBases(p.root, run));
		if (!r.ok) throw new Error(r.detail);
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", r.ws.path, ...args], { env: p.env, encoding: "utf8" }).trim();
		expect(git("rev-parse", "--show-toplevel")).toBe(r.ws.path);
		expect(git("rev-parse", "--absolute-git-dir")).toBe(join(p.root, ".git", "worktrees", r.ws.name));
		writeFileSync(join(r.ws.path, "a.txt"), "committed content\n");
		writeFileSync(join(r.ws.path, "b.txt"), "committed version\n");
		git("add", "a.txt", "b.txt");
		git("commit", "-q", "-m", "feat: add tracked files");
		writeFileSync(join(r.ws.path, "b.txt"), "tracked modification\n");
		writeFileSync(join(r.ws.path, "c.txt"), "untracked content\n");
		const head = git("rev-parse", "HEAD");
		const rec = (uncommittedDigest: string | null): AttemptRecord => ({
			id: "01J00000000000000000REVIEW",
			dir: "/x",
			task: "tst-r",
			createdAt: "t",
			events: [
				{ type: "workspace", at: "t", ...r.ws },
				{ type: "runtime-ended", at: "t", stop: "limit:tokens" },
				{ type: "checks", at: "t", exit: { code: 0 } },
				{ type: "change-after-checks", at: "t", head, uncommittedDigest },
			],
		});
		const e = await packetEntry("A", rec("wrong"), run);
		expect(e.diff).toContain("+committed content\n");
		expect(e.diff).toContain("+tracked modification\n");
		expect(e.diff).toContain("+untracked content\n");
		expect(e.uncommitted).toBe(true);
		expect(e.matchesReviewed).toBe(false);
		expect(e.head).toBe(head);
		expect(e.uncommittedDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(e.workerStop).toBe("limit:tokens");
		expect((await packetEntry("A", rec(e.uncommittedDigest), run)).matchesReviewed).toBe(true);
	});
});

describe("judgeable", () => {
	const task = {
		id: "t",
		project: "p",
		root: "/r",
		row: 0,
		snapshot: { title: "T", body: "" },
		admittedAt: "t",
		base: "b",
		labels: null,
		judgment: null,
		left: null,
		handbackAt: null,
		replaces: null,
	};
	const four = WORKERS.map(
		(model, i) =>
			({
				id: String(i + 1),
				dir: "/x",
				task: "t",
				createdAt: "t",
				events: [{ type: "created", at: "t", request: { overrides: { model } } }],
			}) as AttemptRecord,
	);
	const notes = four.map((r) => ({
		attemptId: r.id,
		task: "t",
		model: "m",
		audit: { verdictSeen: [], namesSeen: [] },
		instructions: { worker: true, reviewer: true },
		inclusion: null,
		repair: null,
	}));
	it("allows one audited attempt per worker and refuses stopped, incomplete, unaudited, changed, or duplicated sets", () => {
		expect(judgeable(task, four, notes)).toBeNull();
		expect(judgeable({ ...task, left: { reason: "instructions changed", at: "t" } }, four, notes)).toMatch(
			/stopped: instructions changed/,
		);
		expect(judgeable(task, four.slice(0, 3), notes)).toMatch(/3 of 4/);
		expect(judgeable(task, four, notes.slice(1))).toMatch(/1 .*unaudited/);
		expect(
			judgeable(task, four, [{ ...notes[0], instructions: { worker: true, reviewer: false } }, ...notes.slice(1)]),
		).toMatch(/instructions/);
		const duplicate = [
			...four.slice(0, 3),
			{
				...four[3],
				events: [{ type: "created", at: "t", request: { overrides: { model: WORKERS[0] } } }],
			} as AttemptRecord,
		];
		expect(judgeable(task, duplicate, notes)).toMatch(/worker models/);
	});
});

describe("reveal", () => {
	it("maps each label to its model and reviewer verdict", () => {
		const rec = (id: string, model: string, ok: boolean): AttemptRecord => ({
			id,
			dir: "/x",
			task: "t",
			createdAt: "t",
			events: [
				{ type: "runtime-started", at: "t", model },
				{
					type: "review",
					at: "t",
					ok,
					findings: [],
					verdict: ok ? "fine" : undefined,
					reason: ok ? undefined : "budget",
				},
			],
		});
		const lines = reveal({ A: "1", B: "2" } as Record<string, string>, [
			rec("1", "m/one", true),
			rec("2", "m/two", false),
		]);
		expect(lines).toEqual(["A: m/one — review judged, pass", "B: m/two — review failed"]);
	});
});

describe("findingsView", () => {
	it("lists each label's reviewer findings and unverified items by index, with no model names", () => {
		const rec = (id: string, events: AttemptRecord["events"]): AttemptRecord => ({
			id,
			dir: "/x",
			task: "t",
			createdAt: "t",
			events: [{ type: "runtime-started", at: "t", model: `m/model-${id}` }, ...events],
		});
		const records = [
			rec("1", [
				{
					type: "review",
					at: "t",
					ok: true,
					findings: [
						{ severity: "P2", file: "src/a.ts", line: 4, summary: "drops the error", fix: "rethrow it" },
						{ severity: "Minor", file: "README.md", line: null, summary: "a typo", fix: "spell it" },
					],
					unverified: [{ requirement: "Runs on both hosts", evidence: "one host's log only" }],
					verdict: "two findings",
				},
			]),
			rec("2", [{ type: "review", at: "t", ok: false, reason: "budget" }]),
			rec("3", []),
		];
		const person = {
			A: [
				{ id: "p0", requirement: "Runs on one host", source: "person" as const, resolution: null },
				{
					id: "p1",
					requirement: "Lint passes",
					source: "person" as const,
					resolution: { kind: "waived" as const, detail: "no lint here" },
				},
			],
			B: [],
			C: [],
		};
		const lines = findingsView({ A: "1", B: "2", C: "3" }, records, person);
		expect(lines).toEqual([
			"A: review judged — 2 findings, 1 unverified",
			"  [0] P2 src/a.ts:4 — drops the error (fix: rethrow it)",
			"  [1] P3 README.md:- — a typo (fix: spell it)",
			'  r0 "Runs on both hosts" — evidence: one host\'s log only',
			'  p0 "Runs on one host" — open',
			'  p1 "Lint passes" — waived',
			"B: review failed",
			"C: review not-reached",
		]);
		expect(lines.join("\n")).not.toContain("m/model");
		expect(() => findingsView({ A: "1" }, records, {})).toThrow(/^A: no blind score$/);
	});
});

async function freshBases(root: string, run: import("../src/tasks-cli.ts").Run) {
	const r = await resolveAttemptBases(root, null, null, run);
	if (!r.ok) throw new Error(r.issues.map((i) => i.detail).join("; "));
	return r.value;
}
