import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { type Manifest, WORKERS, loadManifest } from "../scripts/pilot/manifest.ts";
import {
	type Round1Row,
	loadRetrospective,
	readRound1Ledger,
	reportName,
	retrospectiveReport,
	retrospectiveScores,
} from "../scripts/pilot/retrospective.ts";
import { REPLAY_DEFINITION, loadReplayDefinition } from "../scripts/replay/definition.ts";
import type { Level } from "../src/severity.ts";
import { realRecords, realRecordsPath, recordsUnavailable } from "./helpers/records.ts";

// The frozen round-1 data lives in band's records; without them the cases that read it skip, naming why.
let unavailable: string | undefined;
const records = (relative: string): string => {
	const reason = recordsUnavailable(relative);
	unavailable ??= reason;
	return reason === undefined ? realRecordsPath(relative) : "";
};
const JSONL = records("docs/reports/2026-10-18-cheap-model-pilot-round-1.jsonl");
const MANIFEST = records("docs/reports/cheap-model-pilot/round-1.json");
const ANNOTATION = records("docs/reports/cheap-model-pilot/round-1-severity-retrospective.json");
const REPORT = records("docs/reports/2026-10-18-cheap-model-pilot-round-1-severity-retrospective.md");
unavailable ??= recordsUnavailable(REPLAY_DEFINITION);
const because = unavailable ? ` (${unavailable})` : "";
// A synthetic row in the frozen ledger's schema-1 shape, for the cases that only need a line to mutate.
const LEDGER_LINE = JSON.stringify({
	pathFormat: "pilot-paths-v1",
	task: "p0-000001",
	project: "p0",
	complexity: "low",
	set: "judged",
	attempt: "01M".padEnd(26, "0"),
	model: "fixture/model",
	family: "fixture",
	thinking: "high",
	base: "a".repeat(40),
	end: "completed",
	class: "counted",
	checksExit: 0,
	review: "judged",
	reviewerPass: true,
	findings: { Critical: 0, Important: 0, Minor: 0 },
	verdict: "passed",
	mergeable: true,
	merged: false,
	verdictSeen: 0,
	namesSeen: 0,
	flagged: false,
	include: null,
	instructions: { worker: true, reviewer: true },
	tokens: 1000,
	usd: 0.01,
	charge: 0.02,
	overshoot: null,
	limitUsd: false,
	wallSeconds: 60,
});
const AT = "2026-10-16T12:00:00.000Z";

// One judged set: A merged; B reviewed with one Important finding; C retained; D stopped at its token limit, unreviewed.
const NOTE = [
	"A=yes B=no C=yes D=no",
	"",
	"- A (yes): It works, but the message repeats the word value.",
	"- B (no): Its checks exit\u00a01 on the new test,\nand the guard is skipped.",
	"- C (yes): Correct. The old parser it calls still drops tabs.",
	"- D (no): It stopped before writing the test and leaves the flag unread.",
].join("\n");
const LABELS = { A: "a-A", B: "a-B", C: "a-C", D: "a-D" };
const manifest: Manifest = {
	round: 1,
	startedAt: AT,
	seed: 7,
	approvedAt: AT,
	keyUsageAtStart: 0,
	candidates: [
		{
			id: "t-1",
			project: "p",
			root: "/p",
			title: "Fix",
			complexity: "low",
			excluded: null,
			screen: null,
			baseline: null,
		},
	],
	tasks: [
		{
			id: "t-1",
			project: "p",
			root: "/p",
			row: 0,
			snapshot: { title: "Fix", body: "" },
			admittedAt: AT,
			base: null,
			labels: LABELS,
			judgment: { mergeable: { A: true, B: false, C: true, D: false }, merged: "A", note: NOTE, at: AT },
			left: null,
			handbackAt: null,
			replaces: null,
		},
	],
	attempts: [],
};
const bytes = Buffer.from(JSON.stringify(manifest));
const sha = createHash("sha256").update(bytes).digest("hex");

const row = (label: keyof typeof LABELS, i: number, over: Partial<Round1Row> = {}): Round1Row => ({
	attempt: LABELS[label],
	task: "t-1",
	project: "p",
	complexity: "low",
	model: WORKERS[i],
	family: "",
	set: "judged",
	class: "counted",
	end: "completed",
	checksExit: 0,
	review: "judged",
	findings: { P1: 0, P2: 0, P3: 0 },
	mergeable: manifest.tasks[0].judgment?.mergeable[label] ?? null,
	merged: label === "A",
	include: null,
	flagged: false,
	verdictSeen: 0,
	namesSeen: 0,
	limitUsd: false,
	charge: 0.1,
	...over,
});
const rows: Round1Row[] = [
	row("A", 3, { findings: { P1: 0, P2: 0, P3: 1 } }),
	row("B", 0, { findings: { P1: 0, P2: 1, P3: 0 } }),
	row("C", 1, { findings: { P1: 0, P2: 1, P3: 0 } }),
	row("D", 2, { end: "limit", review: "not-reached" }),
];

const noted = (level: Level, quote: string) => ({
	level,
	status: "confirmed",
	summary: `a ${level} the note names`,
	where: [],
	quote,
});
const found = "a P3 the reviewer found";
const output = (label: string, over: Record<string, unknown>) => ({
	task: "t-1",
	label,
	named: "some",
	retained: false,
	defects: [],
	reviewer: [],
	verification: [],
	...over,
});
const OUTPUTS: Record<string, Record<string, unknown>> = {
	"a-A": output("A", {
		defects: [noted("P3", "the message repeats the word value")],
		reviewer: [
			{ finding: 0, new: { level: "P3", status: "confirmed", summary: found, where: [], evidence: "finding 0" } },
		],
	}),
	"a-B": output("B", {
		defects: [noted("P2", "Its checks exit 1 on the new test, and the guard is skipped")],
		reviewer: [{ finding: 0, defects: ["B1"] }],
	}),
	"a-C": output("C", {
		named: "none",
		retained: true,
		reviewer: [{ finding: 0, preexisting: "the parser drops tabs" }],
	}),
	"a-D": output("D", { defects: [noted("P2", "leaves the flag unread")] }),
};
function annotation(outputs: Record<string, Record<string, unknown> | undefined> = {}, over = {}) {
	const merged = { ...OUTPUTS };
	for (const [attempt, o] of Object.entries(outputs)) {
		if (o === undefined) delete merged[attempt];
		else merged[attempt] = { ...(merged[attempt] ?? {}), ...o };
	}
	return {
		kind: "retrospective",
		round: 1,
		manifestSha256: sha,
		spec: "docs/specs/2026-10-18-severity-scoring-design.md",
		at: "2026-10-19T09:00:00.000Z",
		drafted: "claude-code/claude-opus-5-5",
		outputs: merged,
		...over,
	};
}
const load = (json: unknown) => loadRetrospective(json, bytes, manifest, rows);

describe("retrospective annotation", () => {
	it("accepts a quote that differs only in whitespace, including a non-breaking space", () => {
		const r = load(annotation({ "a-B": { defects: [noted("P2", "checks  exit 1")] } }));
		expect(r.outputs["a-B"].defects[0].quote).toBe("checks  exit 1");
		// The default quote spans the note's non-breaking space and its line break.
		expect(load(annotation()).outputs["a-B"].defects).toHaveLength(1);
	});

	it("refuses a paraphrase", () => {
		expect(() => load(annotation({ "a-B": { defects: [noted("P2", "its checks fail")] } }))).toThrow(
			/^a-B .*defect B1 quotes text that is not in the note/,
		);
	});

	it("refuses a wrong manifest hash", () => {
		expect(() => load(annotation({}, { manifestSha256: "0".repeat(64) }))).toThrow(/SHA256/);
		expect(() => loadRetrospective(annotation(), Buffer.from("{}"), manifest, rows)).toThrow(/SHA256/);
	});

	it("refuses a note defect without a quote", () => {
		for (const quote of ["", " \u00a0"])
			expect(() => load(annotation({ "a-B": { defects: [noted("P2", quote)] } }))).toThrow(
				/^a-B .*defect B1 has no quote/,
			);
	});

	it("refuses a reviewer finding index beyond the ledger's count, and a missing adjudication", () => {
		const beyond = [
			{ finding: 0, defects: ["B1"] },
			{ finding: 1, defects: ["B1"] },
		];
		expect(() => load(annotation({ "a-B": { reviewer: beyond } }))).toThrow(
			/^a-B .*reviewer finding 1 does not exist; the review has 1/,
		);
		const unreviewed = [{ finding: 0, rejected: "the reviewer never ran" }];
		expect(() => load(annotation({ "a-D": { reviewer: unreviewed } }))).toThrow(
			/^a-D .*reviewer finding 0 does not exist; the review has 0/,
		);
		expect(() => load(annotation({ "a-B": { reviewer: [] } }))).toThrow(/^a-B .*reviewer finding 0 not adjudicated$/);
	});

	it("refuses an attempt outside the counted outputs, a missing output, and `named` that disagrees with the list", () => {
		expect(() => load(annotation({ "a-X": output("A", {}) }))).toThrow(/^a-X: not a counted output of a judged set/);
		expect(() => load(annotation({ "a-C": undefined }))).toThrow(/^a-C: missing from the retrospective/);
		expect(() => load(annotation({ "a-C": { named: "some" } }))).toThrow(/^a-C .*named some but lists no defect/);
		expect(() => load(annotation({ "a-A": { named: "none" } }))).toThrow(/^a-A .*named none but lists 1 defect/);
	});

	it("refuses a frozen yes that a confirmed P1 or P2 or an open item contradicts, and leaves a frozen no alone", () => {
		const item = (resolution: unknown) => ({
			id: "p0",
			requirement: "Run it on both hosts",
			source: "person",
			resolution,
		});
		const fromNote = { "a-A": { defects: [noted("P2", "the message repeats the word value")] } };
		expect(() => load(annotation(fromNote))).toThrow(/^a-A \(t-1 A\): mergeable yes with a confirmed P2 \(A1\)$/);
		const fromReviewer = {
			"a-A": {
				reviewer: [
					{ finding: 0, new: { level: "P1", status: "confirmed", summary: found, where: [], evidence: "finding 0" } },
				],
			},
		};
		expect(() => load(annotation(fromReviewer))).toThrow(/^a-A \(t-1 A\): mergeable yes with a confirmed P1 \(A2\)$/);
		expect(() => load(annotation({ "a-A": { verification: [item(null)] } }))).toThrow(
			/^a-A \(t-1 A\): mergeable yes with open verification item p0$/,
		);
		const resolved = { kind: "established", detail: "ran it on both" };
		expect(load(annotation({ "a-A": { verification: [item(resolved)] } })).outputs["a-A"].verification).toHaveLength(1);
		// An uncertain P2 does not contradict a yes; a frozen no is never checked (round 1's counts are lower bounds).
		const uncertain = { ...noted("P2", "the message repeats the word value"), status: "uncertain" };
		expect(load(annotation({ "a-A": { defects: [uncertain] } })).outputs["a-A"].defects).toHaveLength(1);
		expect(load(annotation({ "a-D": { named: "none", defects: [] } })).outputs["a-D"].defects).toEqual([]);
	});

	it("refuses a verification item sourced to round 1's reviewer, which raised none", () => {
		const item = { id: "r0", requirement: "Run it on both hosts", source: "reviewer", resolution: null };
		expect(() => load(annotation({ "a-B": { verification: [item] } }))).toThrow(
			/^a-B \(t-1 B\): item r0: source must be person; round 1's reviewer raised no unverified items$/,
		);
	});

	it.skipIf(unavailable)(`reads the committed schema-1 ledger through the old-label mapping${because}`, () => {
		const ledger = readRound1Ledger(readFileSync(JSONL, "utf8"));
		expect(ledger).toHaveLength(36);
		const p2 = (rs: Round1Row[]) => rs.reduce((n, r) => n + r.findings.P2, 0);
		expect(p2(ledger.filter((r) => r.set === "judged"))).toBe(5);
		const reviewed = ledger.filter((r) => r.review === "judged");
		expect(reviewed).toHaveLength(26);
		expect(p2(reviewed)).toBe(6);
	});

	it("accepts the unmutated schema-1 row, so each rejection below is its one field's", () => {
		expect(readRound1Ledger(LEDGER_LINE)).toHaveLength(1);
	});

	it.each([
		["findings", { Important: "1" }],
		["findings", { Important: -1 }],
		["findings", { Important: 1.5 }],
		["attempt", 1],
		["model", false],
		["end", 1],
		["checksExit", "0"],
		["merged", "false"],
		["mergeable", 1],
		["include", "yes"],
		["flagged", null],
		["charge", "0.1"],
		["verdictSeen", "0"],
		["namesSeen", 0.5],
		["limitUsd", "false"],
	])("rejects an invalid schema-1 %s field (%j)", (field, value) => {
		const first = JSON.parse(LEDGER_LINE);
		first[field as string] = value;
		expect(() => readRound1Ledger(JSON.stringify(first))).toThrow(/ledger line 1:/);
	});

	it("refuses a duplicate reviewer adjudication through the retrospective reader", () => {
		const reviewer = [
			{ finding: 0, defects: ["B1"] },
			{ finding: 0, defects: ["B1"] },
		];
		expect(() => load(annotation({ "a-B": { reviewer } }))).toThrow(/reviewer finding 0 adjudicated twice/);
	});

	it("the report says it is not measured blind and lists filing candidates only for merged or retained outputs", () => {
		const r = load(annotation());
		expect(reportName(r)).toBe("2026-10-19-cheap-model-pilot-round-1-severity-retrospective.md");
		const md = retrospectiveReport(r, manifest, rows);
		expect(md.startsWith("# Retrospective (round 1, not measured blind)\n")).toBe(true);
		expect(md).toContain("round 1 never asked the person to list non-blocking flaws");
		expect(md).toContain("its reviewer never used Minor");
		expect(md).toContain("claude-code/claude-opus-5-5");
		// The control (A's model) first; D was never reviewed, so it is unscored and its note's defects follow as one look.
		expect(md).toContain("| t-1 | 0/0/2 P3 | 0/1/0 P2 | 0/0/0 clean | unscored: not reviewed |");
		expect(md).toContain(
			[
				"### Unscored outputs (one look: the person's record alone)",
				"",
				`- t-1 D ${WORKERS[2]} a-D (unscored: not reviewed)`,
				"  - D1 P2 confirmed: a P2 the note names",
				"",
			].join("\n"),
		);
		expect(md).toContain("paired against the control");
		// A's model is the control: its spend per output without P1 or P2 sits beside the candidates'.
		expect(md).toContain(`| ${WORKERS[3]} (control) | ${Array(13).fill("—").join(" | ")} | US$0.1000 |`);
		const filing = md.slice(md.indexOf("## Filing candidates"));
		expect(filing).toContain("- t-1 a-A A1 P3: a P3 the note names");
		// The reviewer's new defect continues the label's ids after the note's.
		expect(filing).toContain("- t-1 a-A A2 P3: a P3 the reviewer found");
		// Round 1's findings carry no text, so the person's reason stands alone beside the finding's index.
		expect(filing).toContain("- t-1 a-C pre-existing (finding 0): the parser drops tabs");
		expect(filing).not.toContain("a-B");
		expect(filing).not.toContain("a-D");
	});
});

describe.skipIf(unavailable)(`the committed round-1 annotation${because}`, () => {
	// The retrospective prints no path, so stand-in anchors for every project the frozen manifest names decode it.
	function frozen() {
		const bytes = readFileSync(MANIFEST);
		const names = [...bytes.toString("utf8").matchAll(/\$\{(?:project|parent|worktrees|storage):([^}]+)\}/g)];
		const each = (dir: string) => Object.fromEntries(names.map(([, name]) => [name, `/${dir}/${name}`]));
		const locations = { projects: each("p"), worktrees: each("w"), storage: each("s"), state: "/state", home: "/home" };
		const manifest = loadManifest(MANIFEST, locations);
		const rows = readRound1Ledger(readFileSync(JSONL, "utf8"));
		const r = loadRetrospective(JSON.parse(readFileSync(ANNOTATION, "utf8")), bytes, manifest, rows);
		return { r, manifest, rows };
	}
	const output = (r: ReturnType<typeof frozen>["r"], task: string, label: string) => {
		const o = Object.values(r.outputs).find((x) => x.task === task && x.label === label);
		if (!o) throw new Error(`${task} ${label}: not in the annotation`);
		return o;
	};
	const levels = (o: ReturnType<typeof output>) => o.defects.map((d) => `${d.level} ${d.status}`);
	function frozenCases() {
		const { controls, caseTask, verification, requiredLevels } = loadReplayDefinition(realRecords());
		const fixtureTask = controls["ena-short-list"].task;
		const scopeTask = Object.keys(verification).find((task) => task !== caseTask);
		const confirmedTask = Object.keys(requiredLevels)
			.map((key) => key.split(":")[0])
			.find((task) => task !== fixtureTask && task !== scopeTask);
		if (!scopeTask || !confirmedTask) throw new Error("missing frozen annotation cases");
		return { fixtureTask, scopeTask, caseTask, confirmedTask };
	}

	it("preserves the recorded levels and verification outcomes across the four calibration tasks", () => {
		const { r } = frozen();
		const { fixtureTask, scopeTask, caseTask, confirmedTask } = frozenCases();
		expect(r.manifestSha256).toBe("acded579479921006891b8dab45a5cfb106469170357127a85613e58ab79e47e");
		// A P2 for the missing fixture.
		const quarry = output(r, fixtureTask, "A");
		expect(levels(quarry)).toEqual(["P2 confirmed"]);
		expect(quarry.defects[0].summary).toContain("fixture");
		expect(quarry.verification).toEqual([]);
		// A P2 for scope, plus a verification item.
		const autonomy = output(r, scopeTask, "C");
		expect(levels(autonomy)).toEqual(["P2 confirmed", "P3 confirmed", "P3 confirmed"]);
		expect(autonomy.defects[0].summary).toMatch(/^unrequested scope/);
		expect(autonomy.verification.map((v) => [v.id, v.source, v.resolution?.kind])).toEqual([
			["p0", "person", "established"],
		]);
		// Only a verification item blocks acceptance in this case.
		for (const label of ["A", "B", "C", "D"]) {
			const trans = output(r, caseTask, label);
			expect(trans.defects.every((d) => d.level === "P3")).toBe(true);
			expect(trans.verification.map((v) => [v.id, v.source, v.resolution?.kind])).toEqual([
				["p0", "person", "substitute"],
			]);
		}
		expect([output(r, caseTask, "A").named, output(r, caseTask, "C").named]).toEqual(["none", "none"]);
		// The reviewer's one finding confirms the P2.
		const tasks = output(r, confirmedTask, "C");
		expect(levels(tasks)).toEqual(["P2 confirmed"]);
		expect(tasks.reviewer).toEqual([{ finding: 0, defects: ["C1"] }]);
		expect(tasks.verification).toEqual([]);
	});

	it("counts every item of E as missed, since round 1's reviewer raised none", () => {
		const { r, manifest, rows } = frozen();
		const scores = retrospectiveScores(r, manifest, rows);
		for (const s of scores.values()) {
			const { open, established, substitute } = s.verification.person;
			expect(s.verification.missed).toEqual({ open, established, substitute, waived: 0 });
			expect(s.verification.outside).toEqual({ open: 0, established: 0, substitute: 0, waived: 0 });
		}
		const { scopeTask } = frozenCases();
		const [scopeC] = Object.entries(r.outputs).find(([, o]) => o.task === scopeTask && o.label === "C") ?? [];
		expect(scores.get(scopeC ?? "")?.verification.missed.established).toBe(1);
	});

	it("reproduces the committed retrospective report byte for byte", () => {
		const { r, manifest, rows } = frozen();
		expect(reportName(r)).toBe(basename(REPORT));
		expect(retrospectiveReport(r, manifest, rows)).toBe(readFileSync(REPORT, "utf8"));
	});
});
