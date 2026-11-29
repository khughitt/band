import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newManifest } from "../scripts/pilot/manifest.ts";
import { parsePortableJson } from "../scripts/pilot/paths.ts";
import type { AttemptRecord } from "../scripts/pilot/records.ts";
import {
	type LedgerRow,
	analyze,
	decide,
	ledger,
	spending,
	summaryTables,
	tables,
	writeLedger,
} from "../scripts/pilot/report.ts";
import { labelFacts, parseAdjudication, parseBlind } from "../scripts/pilot/scoring.ts";
import { tmpDir } from "./helpers/tmp.ts";

const B = "openrouter/anthropic/claude-sonnet-5.5";
const G = "openrouter/z-ai/glm-5.3-flash";

describe("decide", () => {
	it("applies 6 of 8 within one of the baseline, 75% of fewer sets, and inconclusive below six", () => {
		expect(decide(6, 7, 8)).toBe("advance");
		expect(decide(6, 8, 8)).toBe("hold");
		expect(decide(5, 5, 8)).toBe("hold");
		expect(decide(5, 5, 6)).toBe("advance");
		expect(decide(4, 5, 6)).toBe("hold");
		expect(decide(5, 5, 5)).toBe("inconclusive");
	});
});

const row = (over: Partial<LedgerRow>): LedgerRow => ({
	schema: 2,
	task: "p-1",
	project: "p",
	complexity: "low",
	set: "judged",
	attempt: "01J",
	label: null,
	model: G,
	family: "zhipu/glm",
	thinking: "high",
	base: "b",
	end: "completed",
	class: "counted",
	checksExit: 0,
	checks: "exit 0",
	checksFailed: false,
	review: "judged",
	reviewerPass: true,
	reviewer: { P1: 0, P2: 0, P3: 0 },
	unverified: 0,
	reviewerModel: "rev/m",
	reviewerThinking: "high",
	workerStop: "settled",
	uncommitted: false,
	verdict: "passed",
	mergeable: true,
	merged: false,
	verdictSeen: 0,
	namesSeen: 0,
	flagged: false,
	include: null,
	instructions: { worker: true, reviewer: true },
	tokens: 10,
	usd: 0.1,
	workerUsageComplete: null,
	charge: 0.2,
	overshoot: null,
	limitUsd: false,
	wallSeconds: 60,
	score: null,
	scoreReason: null,
	uncertain: null,
	verification: null,
	preexisting: null,
	pending: null,
	blockingBlind: null,
	blockingFinal: null,
	uncertainBlocking: null,
	reviewerOutcomes: null,
	defects: null,
	blindDefects: null,
	moved: null,
	revisions: null,
	retained: false,
	...over,
	// Without scoring the blind judgment is the judgment itself.
	mergeableBlind:
		"mergeableBlind" in over ? (over.mergeableBlind ?? null) : "mergeable" in over ? (over.mergeable ?? null) : true,
});
/** One task's pair: the model's attempt and the baseline's. */
const pair = (task: string, model: Partial<LedgerRow>, baseline: Partial<LedgerRow> = {}) => [
	row({ task, attempt: `${task}-g`, ...model }),
	row({ task, attempt: `${task}-b`, model: B, family: "anthropic/claude", ...baseline }),
];

describe("analyze", () => {
	it("compares each model with the baseline on matching tasks only, dropping a task where either attempt is excluded", () => {
		const rows = [
			...pair("t1", {}),
			...pair("t2", { flagged: true, verdictSeen: 1 }),
			...pair("t3", {}, { flagged: true, namesSeen: 1 }),
			...pair("t4", { mergeable: false }),
		];
		const all = analyze(rows, () => false).find((r) => r.model === G);
		expect(all).toMatchObject({ sets: 4, mergeable: 3, baselineMergeable: 4 });
		const clean = analyze(rows, (r) => r.flagged).find((r) => r.model === G);
		expect(clean).toMatchObject({ sets: 2, mergeable: 1, baselineMergeable: 2 });
	});
	it("leaves out sets that left the round and attempts that were not counted", () => {
		const rows = [
			...pair("t1", {}),
			...pair("t2", { set: "left: instructions changed" }),
			row({ task: "t3", class: "rerun:cancelled" }),
		];
		expect(analyze(rows, () => false).find((r) => r.model === G)).toMatchObject({ sets: 1 });
	});
});

describe("spending", () => {
	it("charges a model for every attempt it made, a cancelled rerun included", () => {
		const rows = [
			row({ attempt: "a", class: "rerun:cancelled", charge: 1, mergeable: null }),
			row({ attempt: "b", charge: 0.1 }),
		];
		expect(spending(rows).get(G)).toBeCloseTo(1.1);
	});
});

describe("tables", () => {
	it("reports agreement over judged attempts only, false passes, reviewer failures, the three analyses and spend", () => {
		const out = tables(
			[
				...pair("t1", { reviewerPass: true, mergeable: false }),
				row({
					task: "t2",
					attempt: "t2-g",
					review: "not-reached",
					reviewerPass: null,
					mergeable: false,
					verdict: "not-passed",
				}),
				row({
					task: "t3",
					attempt: "t3-g",
					review: "failed",
					reviewerPass: null,
					mergeable: true,
					verdict: "not-passed",
				}),
				row({
					task: "t4",
					attempt: "t4-g",
					class: "rerun:cancelled",
					charge: 1,
					mergeable: null,
					review: "not-reached",
					reviewerPass: null,
				}),
			],
			{ catalog: 1.2, key: 1.3 },
		);
		expect(out).toContain("continuity (round-1 population): agreement 1/2 (50%)");
		expect(out).toContain("band verdict over all valid attempts: agreement 2/4");
		expect(out).toContain("false pass: t1 attempt t1-g");
		expect(out).toContain("reviewer failure: t3 attempt t3-g");
		expect(out).toContain("### All valid attempts");
		expect(out).toContain("### Flagged attempts excluded");
		expect(out).toContain("### As the person decided");
		expect(out).toContain("catalog estimate US$1.2000; key usage US$1.3000");
		expect(out).toMatch(/openrouter\/z-ai\/glm-5\.3-flash \| US\$1\.6000/);
	});
});

it("builds the ledger from evidence and human decisions, retaining charges from a cancelled rerun", () => {
	const m = newManifest(1, new Date("2026-10-15T00:00:00Z"));
	m.tasks.push({
		id: "p-1",
		project: "p",
		root: "/r",
		row: 0,
		snapshot: { title: "Fix", body: "" },
		admittedAt: m.startedAt,
		base: "base",
		labels: { A: "counted" },
		judgment: { mergeable: { A: true }, merged: "A", note: null, at: m.startedAt },
		left: null,
		handbackAt: null,
		replaces: null,
	});
	m.attempts.push({
		attemptId: "counted",
		task: "p-1",
		model: G,
		audit: { verdictSeen: ["passed"], namesSeen: ["earlier"] },
		instructions: { worker: true, reviewer: true },
		inclusion: { include: false, reason: "exposed" },
		repair: null,
	});
	const records: AttemptRecord[] = ["cancelled", "counted"].map((id, i) => ({
		id,
		task: "p-1",
		dir: "/attempt",
		createdAt: m.startedAt,
		events: [
			{
				type: "preflight",
				at: m.startedAt,
				grant: { worker: { id: G }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } },
			},
			{ type: "runtime-started", at: m.startedAt, model: G, usdEnforced: true, thinkingLevel: "high" },
			// The cancelled attempt is a newer record with completeness evidence; the counted one predates it.
			{
				type: "runtime-ended",
				at: m.startedAt,
				stop: i ? "settled" : "cancelled",
				usage: { tokens: 10, usd: 0.2 },
				...(i ? {} : { usageComplete: false }),
			},
			{ type: "verdict", at: m.startedAt, outcome: "passed" },
			{ type: "ended", at: "2026-10-15T00:01:00Z", reason: i ? "completed" : "cancelled" },
		],
	}));
	const rows = ledger(m, records);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toMatchObject({
		class: "rerun:cancelled",
		label: null,
		charge: 0.2,
		mergeable: null,
		merged: false,
		workerUsageComplete: false,
	});
	expect(rows[1].workerUsageComplete).toBeNull();
	expect(rows[1]).toMatchObject({
		task: "p-1",
		set: "judged",
		class: "counted",
		label: "A",
		model: G,
		family: "zhipu/glm",
		mergeable: true,
		merged: true,
		flagged: true,
		verdictSeen: 1,
		namesSeen: 1,
		include: false,
		instructions: { worker: true, reviewer: true },
		tokens: 10,
		charge: 0.2,
		wallSeconds: 60,
	});
	expect(spending(rows).get(G)).toBe(0.4);
});

it("excludes the whole matched pair when the person excludes either side", () => {
	const rows = [...pair("t1", { include: false }), ...pair("t2", {}, { include: false }), ...pair("t3", {})];
	expect(analyze(rows, (r) => r.include === false).find((r) => r.model === G)).toMatchObject({
		sets: 1,
		mergeable: 1,
		baselineMergeable: 1,
	});
});

it("shows all four reviewer/person agreement cells using only valid judged attempts", () => {
	const out = tables(
		[
			row({ reviewerPass: true, mergeable: true }),
			...Array.from({ length: 2 }, () => row({ reviewerPass: true, mergeable: false })),
			...Array.from({ length: 3 }, () => row({ reviewerPass: false, mergeable: true })),
			...Array.from({ length: 4 }, () => row({ reviewerPass: false, mergeable: false })),
			row({ set: "left: instructions changed" }),
			row({ set: "open" }),
			row({ class: "rerun:cancelled" }),
			row({ review: "failed", reviewerPass: null }),
			row({ review: "not-reached", reviewerPass: null }),
			row({ mergeable: null }),
		],
		{ catalog: 0, key: null },
	);
	expect(out).toContain("| Reviewer | Person: mergeable | Person: not mergeable |");
	expect(out).toContain("| Pass | 1 | 2 |");
	expect(out).toContain("| Fail | 3 | 4 |");
	expect(out).toContain("continuity (round-1 population): agreement 5/10 (50%)");
});

it("writes portable ledger evidence using the same marked roundtrip contract as manifests", () => {
	const path = join(tmpDir(), "ledger.jsonl");
	const locations = {
		projects: { p: "/srv/project" },
		storage: { p: "/srv/storage/p" },
		state: "/srv/state",
		home: "/srv/operator",
	};
	const original = row({
		set: "left: /srv/project/check failed in /srv/storage/p; ls /srv; literal ${parent:p} ${storage:p} ${state}",
		overshoot: { diagnostic: "/srv/state/attempt/log", literal: "$$ ${project:p}" },
	});
	writeLedger(path, [original], locations);
	const saved = readFileSync(path, "utf8");
	expect(saved).not.toContain("/srv/project");
	expect(saved).not.toContain("/srv/state");
	expect(saved).not.toContain("/srv/storage/p");
	expect(parsePortableJson(saved, locations)).toEqual(original);
	expect(
		parsePortableJson(saved, {
			...locations,
			projects: { p: "/new/project" },
			storage: { p: "/new/storage/p" },
			state: "/new/state",
		}),
	).toMatchObject({
		set: "left: /new/project/check failed in /new/storage/p; ls /new; literal ${parent:p} ${storage:p} ${state}",
		overshoot: { diagnostic: "/new/state/attempt/log", literal: "$$ ${project:p}" },
	});
});

describe("severity tables", () => {
	const none = {
		score: null,
		scoreReason: null,
		uncertain: null,
		verification: null,
		preexisting: null,
		pending: null,
		blockingBlind: null,
		blockingFinal: null,
		uncertainBlocking: null,
		reviewerOutcomes: null,
		defects: null,
		blindDefects: null,
		moved: null,
		revisions: null,
		retained: false,
	};
	const defect = (id: string, level: "P1" | "P2" | "P3", status: "confirmed" | "uncertain" = "confirmed") => ({
		id,
		level,
		status,
		summary: `${id} summary`,
		where: [],
		evidence: "e",
		foundBy: "person" as const,
		matchedBy: [],
	});
	const scored = (over: Partial<LedgerRow>) =>
		row({
			...none,
			score: { P1: 0, P2: 1, P3: 0 },
			uncertain: { P1: 0, P2: 0, P3: 0 },
			pending: false,
			verification: {
				person: { open: 0, established: 0, substitute: 0, waived: 0 },
				reviewer: { open: 0, established: 0, substitute: 0, waived: 0 },
				missed: { open: 0, established: 0, substitute: 0, waived: 0 },
				outside: { open: 0, established: 0, substitute: 0, waived: 0 },
			},
			uncommitted: true,
			...over,
		});

	it("adds the severity section and its per-task cell on scored rows", () => {
		const out = tables([scored({ task: "t1", attempt: "t1-g" }), scored({ task: "t1", attempt: "t1-b", model: B })], {
			catalog: 0,
			key: null,
		});
		expect(out.indexOf("## Decisions")).toBeLessThan(out.indexOf("## Severity"));
		expect(out).toContain("0/1/0 P2 (uncommitted)");
		expect(out).toContain("| Task | openrouter/anthropic/claude-sonnet-5.5 |");
	});
	it("adds the agreement lines after the continuity row on scored rows only", () => {
		const out = tables([scored({ task: "t1", attempt: "t1-g" })], { catalog: 0, key: null });
		expect(out.indexOf("## Reviewer continuity")).toBeLessThan(out.indexOf("trust (against adjudicated defects)"));
		const plain = tables([...pair("t1", { ...none }, { ...none })], { catalog: 0, key: null });
		expect(plain).not.toContain("trust (against");
	});
	it("adds neither section on round-1-shaped rows", () => {
		const out = tables([...pair("t1", { ...none }, { ...none })], { catalog: 0, key: null });
		expect(out).not.toContain("## Severity");
		expect(out).not.toContain("## Filing candidates");
	});
	it("lists confirmed defects and pre-existing observations of merged or retained outputs only", () => {
		const out = tables(
			[
				scored({
					task: "t1",
					attempt: "t1-g",
					merged: true,
					defects: [defect("A2", "P3"), defect("A3", "P2", "uncertain")],
					preexisting: [
						{ summary: "old flaw", where: [], finding: null },
						{ summary: "the parser drops tabs (present at the branch point)", where: [], finding: 2 },
					],
				}),
				scored({ task: "t2", attempt: "t2-g", defects: [defect("B1", "P2")] }),
				scored({ task: "t3", attempt: "t3-g", retained: true, defects: [defect("C1", "P1")] }),
			],
			{ catalog: 0, key: null },
		);
		expect(out).toContain("## Filing candidates");
		expect(out).toContain("- t1 t1-g A2 P3: A2 summary");
		expect(out).toContain("- t1 t1-g pre-existing: old flaw");
		expect(out).toContain("- t1 t1-g pre-existing (finding 2): the parser drops tabs (present at the branch point)");
		expect(out).toContain("- t3 t3-g C1 P1: C1 summary");
		expect(out).not.toContain("A3");
		expect(out).not.toContain("B1");
	});
	it("gives the control's spend per output without P1 or P2 beside the candidates', in each analysis", () => {
		const rows = [
			scored({ task: "t1", attempt: "t1-g", score: { P1: 0, P2: 0, P3: 1 }, charge: 0.3 }),
			scored({ task: "t1", attempt: "t1-b", model: B, score: { P1: 0, P2: 0, P3: 2 }, charge: 0.5, flagged: true }),
			scored({ task: "t2", attempt: "t2-b", model: B, score: { P1: 0, P2: 1, P3: 0 }, charge: 0.3 }),
		];
		const out = summaryTables(rows, spending(rows));
		// The per-model summary, with no aggregate score: the one single-axis figure covers the control too; its pairing columns do not apply.
		const control = (cost: string) => `| ${B} (control) | ${Array(13).fill("—").join(" | ")} | ${cost} |`;
		const firstRows = out.flatMap((line, i) => (out[i - 1]?.startsWith("| --- |") ? [line] : []));
		expect(firstRows).toEqual([control("US$0.8000"), control("—"), control("US$0.8000")]);
		expect(out).toContainEqual(
			expect.stringMatching(/^\| openrouter\/z-ai\/glm-5\.3-flash \| 1 \| .* \| US\$0\.3000 \|$/),
		);
	});
	it("lists the blind record of an unscored output as one look, by task, label, model and attempt", () => {
		const out = tables(
			[
				scored({ task: "t1", attempt: "t1-b", model: B, label: "A" }),
				scored({
					task: "t1",
					attempt: "t1-g",
					label: "C",
					review: "failed",
					reviewerPass: null,
					score: null,
					scoreReason: "review failed",
					blindDefects: [defect("C1", "P1"), defect("C2", "P3", "uncertain")],
				}),
				scored({ task: "t2", attempt: "t2-g", label: "B", score: null, scoreReason: "not reviewed", blindDefects: [] }),
				scored({ task: "t3", attempt: "t3-g", score: null, scoreReason: "set not judged", uncertain: null }),
			],
			{ catalog: 0, key: null },
		);
		// What each output records: the per-task cell gives only the reason; the blind defects follow, labelled as one look.
		expect(out).toContain(
			[
				"### Unscored outputs (one look: the person's record alone)",
				"",
				`- t1 C ${G} t1-g (unscored: review failed)`,
				"  - C1 P1 confirmed: C1 summary",
				"  - C2 P3 uncertain: C2 summary",
				`- t2 B ${G} t2-g (unscored: not reviewed): no defect recorded`,
				"",
			].join("\n"),
		);
		expect(out).not.toContain("t3-g (unscored");
	});
	it("lists an unscored output's blind defects as recorded, with adjudication's revisions marked beneath", () => {
		const out = tables(
			[
				scored({ task: "t1", attempt: "t1-b", model: B, label: "B" }),
				scored({
					task: "t1",
					attempt: "t1-g",
					label: "A",
					score: null,
					scoreReason: "not reviewed",
					blindDefects: [defect("A1", "P2"), defect("A2", "P3")],
					defects: [defect("A1", "P1")],
					revisions: [
						{ defect: "A1", level: "P1", why: "it loses data" },
						{ defect: "A2", withdraw: true, why: "the old code did the same" },
					],
				}),
			],
			{ catalog: 0, key: null },
		);
		expect(out).toContain(
			[
				`- t1 A ${G} t1-g (unscored: not reviewed)`,
				"  - A1 P2 confirmed: A1 summary",
				"    - revised at adjudication: to P1 (it loses data)",
				"  - A2 P3 confirmed: A2 summary",
				"    - withdrawn at adjudication (the old code did the same)",
				"",
			].join("\n"),
		);
	});
	it("fills the ledger's finals from the adjudication on a scored manifest and leaves round-1 shapes null", () => {
		const m = newManifest(1, new Date("2026-10-15T00:00:00Z"));
		const base = {
			id: "p-1",
			project: "p",
			root: "/r",
			row: 0,
			snapshot: { title: "Fix", body: "" },
			admittedAt: m.startedAt,
			base: "base",
			labels: { A: "x" },
			left: null,
			handbackAt: null,
			replaces: null,
		};
		const judgment = { mergeable: { A: false }, merged: null, note: null, at: m.startedAt };
		m.tasks.push({ ...base, judgment });
		const rec: AttemptRecord = {
			id: "x",
			task: "p-1",
			dir: "/attempt",
			createdAt: m.startedAt,
			events: [
				{
					type: "preflight",
					at: m.startedAt,
					grant: { worker: { id: G }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } },
				},
				{ type: "runtime-started", at: m.startedAt, model: G, usdEnforced: true, thinkingLevel: "high" },
				{ type: "runtime-ended", at: m.startedAt, stop: "settled", usage: { tokens: 10, usd: 0.2 } },
				{ type: "change", at: m.startedAt, hasChange: false, uncommittedDigest: null },
				{ type: "ended", at: "2026-10-15T00:01:00Z", reason: "completed" },
			],
		};
		const old = ledger(m, [rec])[0];
		expect(old).toMatchObject({ score: null, scoreReason: null, defects: null, retained: false, mergeable: false });

		m.scoring = "severity";
		const unadjudicated = ledger(m, [rec])[0];
		expect(unadjudicated).toMatchObject({
			mergeable: null,
			mergeableBlind: false,
			scoreReason: "no change",
			defects: null,
		});
	});

	it("tells checks that never ran, hit their ceiling, took a signal or failed apart", () => {
		const at = "2026-10-18T12:00:00.000Z";
		const m = newManifest(1, new Date(at));
		m.tasks.push({
			id: "p-1",
			project: "p",
			root: "/r",
			row: 0,
			snapshot: { title: "Fix", body: "" },
			admittedAt: at,
			base: "base",
			labels: null,
			judgment: null,
			left: null,
			handbackAt: null,
			replaces: null,
		});
		const exits = [null, { code: null, timedOut: true }, { code: null, signal: "SIGTERM" }, { code: 1 }];
		const records = exits.map(
			(exit, i): AttemptRecord => ({
				id: `r${i}`,
				task: "p-1",
				dir: "/attempt",
				createdAt: at,
				events: [
					{ type: "preflight", at, grant: { worker: { id: G }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } } },
					{ type: "change", at, hasChange: true, uncommittedDigest: null },
					...(exit ? [{ type: "checks", at, exit }] : []),
					{ type: "ended", at, reason: "completed" },
				] as AttemptRecord["events"],
			}),
		);
		const rows = ledger(m, records);
		expect(rows.map((r) => [r.checks, r.checksFailed, r.checksExit])).toEqual([
			["not run", null, null],
			["reached their ceiling", true, null],
			["signal SIGTERM", true, null],
			["exit 1", true, 1],
		]);
	});

	it("gives a counted output of an unlabelled set its unscored reason on a scored manifest only", () => {
		const at = "2026-10-18T12:00:00.000Z";
		const m = newManifest(1, new Date(at));
		m.tasks.push({
			id: "p-1",
			project: "p",
			root: "/r",
			row: 0,
			snapshot: { title: "Fix", body: "" },
			admittedAt: at,
			base: "base",
			labels: null,
			judgment: null,
			left: null,
			handbackAt: null,
			replaces: null,
		});
		const rec: AttemptRecord = {
			id: "x",
			task: "p-1",
			dir: "/attempt",
			createdAt: at,
			events: [
				{ type: "preflight", at, grant: { worker: { id: G }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } } },
				{ type: "runtime-started", at, model: G, usdEnforced: true, thinkingLevel: "high" },
				{ type: "runtime-ended", at, stop: "settled", usage: { tokens: 10, usd: 0.2 } },
				{ type: "change", at, hasChange: true, uncommittedDigest: null },
				{ type: "checks", at, exit: { code: 0 } },
				{ type: "review-started", at, model: "rev/m", thinkingLevel: "high" },
				{ type: "review", at, ok: true, findings: [], unverified: [] },
				{ type: "verdict", at, outcome: "passed", reasons: [] },
				{ type: "ended", at, reason: "completed" },
			] as AttemptRecord["events"],
		};
		// Round 1's shape: no scoring, so nothing severity-derived.
		expect(ledger(m, [rec])[0]).toMatchObject({ set: "open", class: "counted", score: null, scoreReason: null });
		m.round = 2;
		m.scoring = "severity";
		const rows = ledger(m, [rec]);
		expect(rows[0]).toMatchObject({ label: null, score: null, scoreReason: "set not judged", defects: null });
		expect(tables(rows, { catalog: 0, key: null })).toContain("| p-1 | — | unscored: set not judged | — | — |");
		// A row that is not counted stays unscored without a reason, as round 1's do.
		const rerun = { ...rec, id: "y", events: rec.events.filter((e) => e.type !== "verdict") };
		expect(ledger(m, [rerun])[0]).toMatchObject({ class: "rerun:no-verdict", scoreReason: null });
		const unreadable = {
			...rec,
			id: "z",
			events: rec.events.map((e) =>
				e.type === "verdict" ? { ...e, outcome: "not-passed", reasons: ["change unreadable: git status failed"] } : e,
			),
		};
		expect(ledger(m, [unreadable])[0]).toMatchObject({ class: "rerun:change-unreadable", scoreReason: null });
	});

	it("scores a severity round through finalScore, before and after adjudication", () => {
		const at = "2026-10-18T12:00:00.000Z";
		const m = newManifest(1, new Date(at));
		m.round = 2;
		m.scoring = "severity";
		const record = (id: string): AttemptRecord => ({
			id,
			task: "p-1",
			dir: "/attempt",
			createdAt: at,
			events: [
				{ type: "preflight", at, grant: { worker: { id: G }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } } },
				{ type: "runtime-started", at, model: G, usdEnforced: true, thinkingLevel: "high" },
				{ type: "runtime-ended", at, stop: "settled", usage: { tokens: 10, usd: 0.2 } },
				{ type: "change", at, hasChange: true, uncommittedDigest: null },
				{ type: "checks", at, exit: { code: 0 } },
				{ type: "review-started", at, model: "rev/m", thinkingLevel: "high" },
				{
					type: "review",
					at,
					ok: true,
					findings: [{ severity: "P3", file: "src/a.ts", line: 3, summary: "f", fix: "x" }],
					unverified: [],
				},
				{ type: "ended", at, reason: "completed" },
			] as AttemptRecord["events"],
		});
		const records = ["ra", "rb", "rc"].map(record);
		const facts = { A: labelFacts(records[0]), B: labelFacts(records[1]) };
		const defect = (level: string, status: string) => ({
			level,
			status,
			summary: `a ${level} ${status} defect`,
			where: [{ file: "src/a.ts", line: 3 }],
			evidence: "hunk",
		});
		const tree = { head: "h0", uncommittedDigest: null };
		const blind = parseBlind(
			{
				drafted: null,
				note: null,
				labels: {
					A: {
						mergeable: false,
						defects: [defect("P2", "confirmed"), defect("P3", "uncertain")],
						verification: [],
						preexisting: [],
					},
					B: { mergeable: true, defects: [], verification: [], preexisting: [] },
				},
			},
			facts,
			{ A: tree, B: tree },
		);
		const why = "the P2 is a P3 once the caller is read";
		const adjudication = parseAdjudication(
			{
				drafted: null,
				labels: {
					A: {
						reviewer: [{ finding: 0, defects: ["A1"] }],
						verification: [],
						revise: [{ defect: "A1", level: "P3", why }],
						mergeable: true,
						mergeableWhy: why,
					},
					B: {
						reviewer: [{ finding: 0, rejected: "not a defect" }],
						verification: [],
						revise: [],
						mergeable: true,
						mergeableWhy: null,
					},
				},
			},
			blind.scores,
			facts,
			at,
		);
		m.tasks.push({
			id: "p-1",
			project: "p",
			root: "/r",
			row: 0,
			snapshot: { title: "Fix", body: "" },
			admittedAt: at,
			base: "base",
			// C has no blind score: its set was judged without it.
			labels: { A: "ra", B: "rb", C: "rc" },
			judgment: { mergeable: { A: false, B: true }, merged: null, note: null, at, scores: blind.scores },
			left: null,
			handbackAt: null,
			replaces: null,
			adjudication,
		});

		const [a, b, c] = ledger(m, records);
		expect([a.label, b.label, c.label]).toEqual(["A", "B", "C"]);
		expect([a.mergeable, a.mergeableBlind]).toEqual([true, false]);
		expect(a.score).toEqual({ P1: 0, P2: 0, P3: 1 });
		expect(a.uncertain).toEqual({ P1: 0, P2: 0, P3: 1 });
		expect(a.scoreReason).toBeNull();
		expect(a.moved).toBe(why);
		expect(a.defects?.map((d) => [d.id, d.level, d.status])).toEqual([
			["A1", "P3", "confirmed"],
			["A2", "P3", "uncertain"],
		]);
		expect(a.reviewerOutcomes).toHaveLength(1);
		expect([a.blockingBlind, a.blockingFinal]).toEqual([true, false]);
		expect(a.revisions).toEqual([{ defect: "A1", level: "P3", why }]);
		// The blind record stays as the person made it.
		expect(a.blindDefects).toEqual(blind.scores.A.defects);
		expect(a.blindDefects?.[0].level).toBe("P2");
		expect(b).toMatchObject({ mergeable: true, mergeableBlind: true, score: { P1: 0, P2: 0, P3: 0 }, moved: null });
		expect(b.revisions).toEqual([]);
		expect(c).toMatchObject({ mergeable: null, mergeableBlind: null, score: null, scoreReason: "set not judged" });
		for (const k of [
			"uncertain",
			"verification",
			"preexisting",
			"pending",
			"uncertainBlocking",
			"defects",
			"blindDefects",
			"revisions",
		] as const)
			expect(c[k]).toBeNull();
		// Reviewer agreement under scoring: each moved call is listed with what moved it.
		const out = tables([a, b, c], { catalog: 0, key: null });
		expect(out).toContain(`blocking call moved: p-1 ra: yes → no; revised: A1 to P3 (${why})`);
		expect(out).toContain(`mergeable call moved: p-1 ra: no → yes: ${why}`);

		m.tasks[0].adjudication = undefined;
		const [pa, , pc] = ledger(m, records);
		expect(pa).toMatchObject({ mergeable: null, mergeableBlind: false, score: null, scoreReason: "not adjudicated" });
		expect(pa.uncertain).toEqual({ P1: 0, P2: 0, P3: 1 });
		expect(pa.defects).toHaveLength(2);
		expect(pa.revisions).toBeNull();
		expect(pc.defects).toBeNull();
	});
});
