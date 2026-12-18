import { describe, expect, it } from "vitest";
import type { AttemptRecord } from "../scripts/pilot/records.ts";
import {
	type BlindScore,
	type LabelFacts,
	finalScore,
	labelFacts,
	parseAdjudication,
	parseBlind,
} from "../scripts/pilot/scoring.ts";
import type { Finding } from "../src/findings.ts";
import type { Level } from "../src/severity.ts";

const AT = "2026-10-18T12:00:00.000Z";
const tree = { head: "h0", uncommittedDigest: null };
const facts = (over: Partial<LabelFacts> = {}): LabelFacts => ({
	attempt: "01JA",
	hasChange: true,
	uncommitted: false,
	checksFailed: false,
	review: "judged",
	findings: [],
	unverified: [],
	...over,
});
const unreviewed = { review: "not-reached", findings: null, unverified: null } as const;
const defect = (level: Level, status = "confirmed") => ({
	level,
	status,
	summary: `a ${level} defect`,
	where: [{ file: "src/a.ts", line: 3 }],
	evidence: "hunk @@ -1 +1 @@",
});
const finding = (severity: Level, line = 3): Finding => ({ severity, file: "src/a.ts", line, summary: "f", fix: "x" });
const item = (resolution: unknown = null) => ({ requirement: "Verify from a task worktree", resolution });
const established = { kind: "established", detail: "ran it in the worktree" };
const pending = (defects: string[]) => ({ defects, why: "checking whether the race is reachable" });
const tally = (open = 0, established = 0, substitute = 0, waived = 0) => ({ open, established, substitute, waived });

function judge(labels: Record<string, Record<string, unknown>>, f: Record<string, LabelFacts> = { A: facts() }) {
	const full = Object.fromEntries(
		Object.entries(labels).map(([l, over]) => [
			l,
			{ mergeable: true, defects: [], verification: [], preexisting: [], ...over },
		]),
	);
	const trees = Object.fromEntries(Object.keys(f).map((l) => [l, tree]));
	return parseBlind({ drafted: null, note: null, labels: full }, f, trees);
}
const blindA = (over: Record<string, unknown>, f = facts()) => judge({ A: over }, { A: f }).scores;
function adjudicate(over: Record<string, unknown>, blind: Record<string, BlindScore>, f = facts()) {
	const label = { reviewer: [], verification: [], revise: [], mergeable: blind.A.mergeable, mergeableWhy: null };
	return parseAdjudication({ drafted: null, labels: { A: { ...label, ...over } } }, blind, { A: f }, AT);
}

describe("blind scores", () => {
	it("assigns defect and item ids in order", () => {
		const f = { A: facts(), B: facts({ attempt: "01JB" }) };
		const r = judge(
			{
				A: { mergeable: false, defects: [defect("P2"), defect("P3")], verification: [item(established)] },
				B: { defects: [defect("P3")], verification: [item(established)] },
			},
			f,
		);
		expect(r.scores.A.defects.map((d) => [d.id, d.foundBy])).toEqual([
			["A1", "person"],
			["A2", "person"],
		]);
		expect(r.scores.A.verification).toEqual([
			{ id: "p0", requirement: "Verify from a task worktree", source: "person", resolution: established },
		]);
		expect(r.scores.B.defects.map((d) => d.id)).toEqual(["B1"]);
		expect(r.scores.B.verification.map((v) => v.id)).toEqual(["p0"]);
		expect([r.scores.B.attempt, r.scores.B.tree, r.note, r.drafted]).toEqual(["01JB", tree, null, null]);
	});

	it("refuses a missing or unknown label", () => {
		const f = { A: facts(), B: facts(), C: facts(), D: facts() };
		expect(() => judge({ A: {}, B: {}, C: {} }, f)).toThrow(/^D: /);
		expect(() => judge({ A: {}, B: {}, C: {}, D: {}, E: {} }, f)).toThrow(/^E: /);
		const two = { A: facts(), B: facts() };
		const blind = judge({ A: {}, B: {} }, two).scores;
		const label = { reviewer: [], verification: [], revise: [], mergeable: true, mergeableWhy: null };
		expect(() => parseAdjudication({ drafted: null, labels: { A: label } }, blind, two, AT)).toThrow(/^B: /);
	});

	it("refuses prototype names outside the set", () => {
		expect(() => judge({ A: {}, toString: {} })).toThrow(/^toString: not a label/);
	});

	it("requires labels to be own properties", () => {
		const label = { mergeable: true, defects: [], verification: [], preexisting: [] };
		expect(() =>
			parseBlind({ drafted: null, note: null, labels: Object.create({ A: label }) }, { A: facts() }, { A: tree }),
		).toThrow(/^A: missing from the judgment/);
	});

	it("mergeable yes refuses a confirmed P2, uncommitted work or an open item", () => {
		expect(() => blindA({ defects: [defect("P2")] })).toThrow(/^A: mergeable yes/);
		expect(() => blindA({}, facts({ uncommitted: true }))).toThrow(/^A: mergeable yes/);
		expect(() => blindA({ verification: [item()] })).toThrow(/^A: mergeable yes/);
		expect(blindA({}, facts({ checksFailed: true })).A.mergeable).toBe(true);
		expect(blindA({ defects: [defect("P3"), defect("P2", "uncertain")] }).A.defects).toHaveLength(2);
		// Adjudication checks the state it leaves: a raised level and an open reviewer item.
		const p3 = blindA({ defects: [defect("P3")] });
		expect(() => adjudicate({ revise: [{ defect: "A1", level: "P2", why: "it loses data" }] }, p3)).toThrow(
			/^A: mergeable yes/,
		);
		const f = facts({ unverified: [{ requirement: "Run it twice", evidence: "a second run" }] });
		const yes = blindA({}, f);
		expect(() => adjudicate({ verification: [{ item: "r0", resolution: null }] }, yes, f)).toThrow(/^A: mergeable yes/);
	});

	it("mergeable no needs a basis", () => {
		expect(() => blindA({ mergeable: false })).toThrow(/^A: mergeable no/);
		expect(() => blindA({ mergeable: false, defects: [defect("P3")] })).toThrow(/^A: mergeable no/);
		const cases: [Record<string, unknown>, LabelFacts][] = [
			[{ defects: [defect("P1")] }, facts()],
			[{}, facts({ uncommitted: true })],
			[{}, facts({ checksFailed: true })],
			[{ verification: [item()] }, facts()],
			[{}, facts({ hasChange: false, ...unreviewed })],
		];
		for (const [over, f] of cases) expect(blindA({ mergeable: false, ...over }, f).A.mergeable).toBe(false);
	});

	it("a pending no names uncertain P1/P2 only", () => {
		const ok = blindA({ mergeable: false, defects: [defect("P2", "uncertain")], pending: pending(["A1"]) });
		expect(ok.A.pending).toEqual(pending(["A1"]));
		expect(() => blindA({ mergeable: false, defects: [defect("P3", "uncertain")], pending: pending(["A1"]) })).toThrow(
			/^A: pending defect A1 is P3/,
		);
		expect(() => blindA({ mergeable: false, defects: [defect("P2")], pending: pending(["A1"]) })).toThrow(
			/^A: pending defect A1 is confirmed/,
		);
		const withdraw = { revise: [{ defect: "A1", withdraw: true, why: "the race cannot happen" }] };
		expect(() => adjudicate(withdraw, ok)).toThrow(/^A: mergeable no/);
		expect(() => adjudicate({ ...withdraw, pending: pending(["A1"]) }, ok)).toThrow(/^A: pending names withdrawn/);
	});

	it("refuses pending with a yes", () => {
		expect(() => blindA({ defects: [defect("P2", "uncertain")], pending: pending(["A1"]) })).toThrow(
			/^A: pending is recorded only with a no/,
		);
	});

	it("refuses a yes without a change", () => {
		expect(() => blindA({}, facts({ hasChange: false }))).toThrow(/^A: mergeable yes with no change/);
	});
});

describe("adjudication", () => {
	it("requires every reviewer verification item to be adjudicated", () => {
		const f = facts({ unverified: [{ requirement: "Run it twice", evidence: "only once so far" }] });
		const blind = blindA({}, f);
		expect(() => adjudicate({}, blind, f)).toThrow(/^A: reviewer item r0 not adjudicated$/);
	});

	it("refuses no-op revisions", () => {
		const blind = blindA({ defects: [defect("P3")] });
		expect(() => adjudicate({ revise: [{ defect: "A1", level: "P3", why: "unchanged" }] }, blind)).toThrow(
			/^A: revision of A1: A1 is already P3$/,
		);
		expect(() => adjudicate({ revise: [{ defect: "A1", status: "confirmed", why: "unchanged" }] }, blind)).toThrow(
			/^A: revision of A1: A1 is already confirmed$/,
		);
	});

	it("refuses duplicate revisions of the same kind", () => {
		const blind = blindA({ defects: [defect("P3")] });
		expect(() =>
			adjudicate(
				{
					revise: [
						{ defect: "A1", level: "P2", why: "reachable" },
						{ defect: "A1", level: "P1", why: "worse" },
					],
				},
				blind,
			),
		).toThrow(/^A: revision of A1: a second level revision$/);
	});
	it("adjudication covers every reviewer finding once", () => {
		const f = facts({ findings: [finding("P2"), finding("P3")] });
		const blind = blindA({ mergeable: false, defects: [defect("P2")] }, f);
		const run = (reviewer: unknown[]) => () => adjudicate({ reviewer }, blind, f);
		expect(run([{ finding: 0, defects: ["A1"] }])).toThrow(/^A: reviewer finding 1 not adjudicated$/);
		expect(
			run([
				{ finding: 0, defects: ["A1"] },
				{ finding: 0, rejected: "no" },
				{ finding: 1, rejected: "no" },
			]),
		).toThrow(/^A: reviewer finding 0 adjudicated twice$/);
		expect(
			run([
				{ finding: 0, defects: ["A1"] },
				{ finding: 1, rejected: "no" },
				{ finding: 5, rejected: "no" },
			]),
		).toThrow(/^A: reviewer finding 5 does not exist/);
		expect(
			run([
				{ finding: 0, defects: ["A9"] },
				{ finding: 1, rejected: "no" },
			]),
		).toThrow(/^A: reviewer finding 0 names unknown defect A9$/);
		expect(
			run([
				{ finding: 0, defects: ["A1"], rejected: "no" },
				{ finding: 1, rejected: "no" },
			]),
		).toThrow(/^A: reviewer finding 0 needs exactly one of/);
	});

	it("maps merges, splits, new and rejected findings", () => {
		const f = facts({ findings: [finding("P2"), finding("P1"), finding("P2"), finding("P3"), finding("P2")] });
		const blind = blindA({ mergeable: false, defects: [defect("P2"), defect("P3")] }, f);
		const adj = adjudicate(
			{
				reviewer: [
					{ finding: 0, defects: ["A1"] },
					{ finding: 1, defects: ["A1"] },
					{ finding: 2, defects: ["A1", "A2"] },
					{ finding: 3, new: defect("P3") },
					{ finding: 4, rejected: "the content matches main; only the layout changed" },
				],
			},
			blind,
			f,
		);
		expect(adj.at).toBe(AT);
		const s = finalScore(blind.A, adj.labels.A, f);
		expect(s.reviewer).toEqual([
			{ level: "P2", adjudication: "defects", confirmed: ["P2"], uncertain: false },
			{ level: "P1", adjudication: "defects", confirmed: ["P2"], uncertain: false },
			{ level: "P2", adjudication: "defects", confirmed: ["P2", "P3"], uncertain: false },
			{ level: "P3", adjudication: "new", confirmed: ["P3"], uncertain: false },
			{ level: "P2", adjudication: "rejected", confirmed: [], uncertain: false },
		]);
		expect(s.defects.map((d) => [d.id, d.foundBy, d.matchedBy])).toEqual([
			["A1", "person", [0, 1, 2]],
			["A2", "person", [2]],
			["A3", "reviewer", [3]],
		]);
		expect(s.score).toEqual({ P1: 0, P2: 1, P3: 2 });
		expect([s.scoreReason, s.blockingBlind, s.blockingFinal]).toEqual([null, true, true]);
	});

	it("final call change needs a reason", () => {
		const blind = blindA({ mergeable: false, verification: [item()] });
		const resolve = { verification: [{ item: "p0", resolution: established }], mergeable: true };
		expect(() => adjudicate(resolve, blind)).toThrow(/^A: the final call differs from the blind call/);
		const why = "the check passed in the task worktree";
		const adj = adjudicate({ ...resolve, mergeableWhy: why }, blind);
		const s = finalScore(blind.A, adj.labels.A, facts());
		expect([s.moved, s.mergeableBlind, s.mergeable]).toEqual([why, false, true]);
		expect(s.verification.person).toEqual({ open: 0, established: 1, substitute: 0, waived: 0 });
		expect(() => adjudicate({ mergeableWhy: why }, blind)).toThrow(/^A: mergeableWhy is given/);
	});

	it("finalScore never zero-fills", () => {
		const blind = blindA({
			mergeable: false,
			defects: [defect("P3"), defect("P2", "uncertain"), defect("P2")],
			pending: pending(["A2"]),
		});
		expect(finalScore(blind.A, null, facts())).toMatchObject({
			score: null,
			scoreReason: "not adjudicated",
			mergeable: null,
		});
		const adj = adjudicate({ revise: [{ defect: "A3", withdraw: true, why: "the test covers it" }] }, blind);
		const s = finalScore(blind.A, adj.labels.A, facts());
		expect(s.score).toEqual({ P1: 0, P2: 0, P3: 1 });
		expect(s.uncertain).toEqual({ P1: 0, P2: 1, P3: 0 });
		expect(s.defects.map((d) => d.id)).toEqual(["A1", "A2"]);
		expect(finalScore(blind.A, adj.labels.A, facts(unreviewed))).toMatchObject({
			score: null,
			scoreReason: "not reviewed",
		});
		expect(finalScore(null, null, facts())).toMatchObject({
			score: null,
			scoreReason: "set not judged",
			mergeableBlind: null,
			blockingBlind: null,
			blockingFinal: null,
		});
		expect(finalScore(null, null, facts({ hasChange: false })).scoreReason).toBe("no change");
		const failed = facts({ review: "failed", findings: null, unverified: null });
		expect(finalScore(null, null, failed).scoreReason).toBe("review failed");
	});

	it("derives pending, blocking, pre-existing and reviewer certainty from the final state", () => {
		const f = facts({
			findings: [finding("P1"), finding("P2"), finding("P3", 9), finding("P2")],
			unverified: [{ requirement: "Run it twice", evidence: "a second run" }],
		});
		const old = { summary: "an old off-by-one", where: [{ file: "src/b.ts", line: null }] };
		const blind = blindA(
			{
				mergeable: false,
				defects: [defect("P1", "uncertain"), defect("P3"), defect("P2", "uncertain")],
				preexisting: [old],
				pending: pending(["A1", "A3"]),
			},
			f,
		);
		const label = {
			reviewer: [
				{ finding: 0, defects: ["A1"] },
				{ finding: 1, defects: ["A2", "A3"] },
				{ finding: 2, preexisting: "present at the branch point" },
				{ finding: 3, new: defect("P2", "uncertain") },
			],
			verification: [{ item: "r0", resolution: { kind: "waived", detail: "one run is the contract" } }],
		};
		const s = finalScore(blind.A, adjudicate(label, blind, f).labels.A, f);
		expect(s.reviewer?.map((o) => [o.adjudication, o.confirmed, o.uncertain])).toEqual([
			["defects", [], true],
			["defects", ["P3"], false],
			["preexisting", [], false],
			["new", [], true],
		]);
		// Filing defects, ruling R26: a reviewer finding the person calls pre-existing is filed by its own summary and index.
		expect(s.preexisting).toEqual([
			{ ...old, finding: null },
			{ summary: "f (present at the branch point)", where: [{ file: "src/a.ts", line: 9 }], finding: 2 },
		]);
		const bare = facts({ findings: [{ severity: "P3", file: "src/a.ts", line: null, summary: "", fix: "" }] });
		const quiet = blindA({}, bare);
		const placeholder = adjudicate({ reviewer: [{ finding: 0, preexisting: "already on main" }] }, quiet, bare);
		expect(finalScore(quiet.A, placeholder.labels.A, bare).preexisting).toEqual([
			{ summary: "already on main", where: [{ file: "src/a.ts", line: null }], finding: 0 },
		]);
		expect(s.verification.reviewer).toEqual({ open: 0, established: 0, substitute: 0, waived: 1 });
		expect([s.pending, s.uncertainBlocking, s.blockingBlind, s.blockingFinal]).toEqual([true, true, false, false]);
		expect(s.uncertain).toEqual({ P1: 1, P2: 2, P3: 0 });

		// A confirmed P1 makes the call blocking whatever the uncertain P2s turn out to be (reviewer agreement's "depends on").
		const confirm = { revise: [{ defect: "A1", status: "confirmed", why: "reproduced the race" }] };
		const c = finalScore(blind.A, adjudicate({ ...label, ...confirm }, blind, f).labels.A, f);
		expect(c.reviewer?.[0]).toEqual({ level: "P1", adjudication: "defects", confirmed: ["P1"], uncertain: false });
		expect(c.uncertain.P2).toBe(2);
		expect([c.pending, c.uncertainBlocking, c.blockingFinal, c.retained]).toEqual([false, false, true, false]);
	});

	it("counts the items of E no reviewer item names, and the reviewer's items naming no item of E", () => {
		const waived = { kind: "waived", detail: "the change touches no host" };
		const substitute = { kind: "substitute", detail: "both targets exist" };
		const f = facts({
			unverified: ["Run it", "Run it on both hosts", "Lint it"].map((requirement) => ({ requirement, evidence: "e" })),
		});
		// p0 established, p1 substitute, p2 waived, p3 open: E is p0, p1 and p3.
		const blind = blindA(
			{ mergeable: false, verification: [item(established), item(substitute), item(waived), item(null)] },
			f,
		);
		const link = (r0: string[], r1: string[]) =>
			adjudicate(
				{
					verification: [
						{ item: "r0", resolution: established, same: r0 },
						{ item: "r1", resolution: established, same: r1 },
						{ item: "r2", resolution: waived },
					],
				},
				blind,
				f,
			).labels.A;
		// r1 names only the waived p2, so it is outside E with r2.
		expect(finalScore(blind.A, link(["p0"], ["p2"]), f).verification).toEqual({
			person: tally(1, 1, 1, 1),
			reviewer: tally(0, 2, 0, 1),
			missed: tally(1, 0, 1, 0),
			outside: tally(0, 1, 0, 1),
		});
		// Two reviewer items naming p0: p0 leaves the missed tally once, and both are inside E.
		expect(finalScore(blind.A, link(["p0"], ["p0"]), f).verification).toMatchObject({
			missed: tally(1, 0, 1, 0),
			outside: tally(0, 0, 0, 1),
		});
		// Not adjudicated: every item of E is missed and every reviewer item is outside E.
		expect(finalScore(blind.A, null, f).verification).toMatchObject({
			missed: tally(1, 1, 1, 0),
			outside: tally(3, 0, 0, 0),
		});
	});

	it("reads E from the settled items: a person item waived at adjudication leaves E", () => {
		const waived = { kind: "waived", detail: "the change touches no host" };
		const f = facts({ unverified: [{ requirement: "Run it on both hosts", evidence: "one host's log" }] });
		const blind = blindA({ mergeable: false, verification: [item(null)] }, f);
		const adj = adjudicate(
			{
				verification: [
					{ item: "r0", resolution: established, same: ["p0"] },
					{ item: "p0", resolution: waived },
				],
				mergeable: true,
				mergeableWhy: "p0 needs no check",
			},
			blind,
			f,
		).labels.A;
		expect(finalScore(blind.A, adj, f).verification).toEqual({
			person: tally(0, 0, 0, 1),
			reviewer: tally(0, 1, 0, 0),
			missed: tally(),
			outside: tally(0, 1, 0, 0),
		});
	});

	it("an uncertain P1 or P2 leaves the blocking call uncertain only while no confirmed one blocks", () => {
		const f = facts({ checksFailed: true });
		const open = blindA({ mergeable: false, defects: [defect("P2", "uncertain"), defect("P3")] }, f);
		const s = finalScore(open.A, adjudicate({}, open, f).labels.A, f);
		expect([s.pending, s.blockingFinal, s.uncertainBlocking]).toEqual([false, false, true]);
		const settled = blindA({ mergeable: false, defects: [defect("P2", "uncertain"), defect("P1")] }, f);
		const b = finalScore(settled.A, adjudicate({}, settled, f).labels.A, f);
		expect([b.pending, b.blockingFinal, b.uncertainBlocking]).toEqual([false, true, false]);
	});
});

describe("same: reviewer items naming the person's items", () => {
	const two = [
		{ requirement: "Run it twice", evidence: "once so far" },
		{ requirement: "Run it on both hosts", evidence: "one host's log" },
	];
	const f = facts({ unverified: two });
	// p0 open, so the blind no rests on it; p1 established.
	const blind = blindA({ mergeable: false, verification: [item(null), item(established)] }, f);
	const entries = (r0: Record<string, unknown>, r1: Record<string, unknown> = {}) => [
		{ item: "r0", resolution: null, ...r0 },
		{ item: "r1", resolution: established, ...r1 },
	];

	it("records a link on the reviewer item's entry, and an entry without one links nothing", () => {
		const adj = adjudicate({ verification: entries({ same: ["p0", "p1"] }) }, blind, f);
		expect(adj.labels.A.verification).toEqual([
			{ item: "r0", resolution: null, same: ["p0", "p1"] },
			{ item: "r1", resolution: established },
		]);
	});
	it("accepts two reviewer items naming one person item", () => {
		const adj = adjudicate({ verification: entries({ same: ["p0"] }, { same: ["p0"] }) }, blind, f);
		expect(adj.labels.A.verification.map((v) => v.same)).toEqual([["p0"], ["p0"]]);
	});
	it("refuses an id outside the label's person items, a repeat, an empty list, and same on a person item", () => {
		const at = (same: unknown) => () => adjudicate({ verification: entries({ same }) }, blind, f);
		expect(at(["p2"])).toThrow(/^A: reviewer item r0: same names p2, which is not one of the person's items$/);
		expect(at(["r1"])).toThrow(/^A: reviewer item r0: same names r1, which is not one of the person's items$/);
		expect(at(["p0", "p0"])).toThrow(/^A: reviewer item r0: same names p0 twice$/);
		expect(at([])).toThrow(/^A: reviewer item r0: same names no item$/);
		const onPerson = [...entries({}), { item: "p0", resolution: established, same: ["p1"] }];
		expect(() => adjudicate({ verification: onPerson }, blind, f)).toThrow(
			/^A: verification item p0: only a reviewer item takes same$/,
		);
	});
	it("copies no resolution: an open reviewer item linked to an established person item refuses a yes", () => {
		const verification = [...entries({ same: ["p1"] }), { item: "p0", resolution: established }];
		expect(() => adjudicate({ verification, mergeable: true, mergeableWhy: "both items hold" }, blind, f)).toThrow(
			/^A: mergeable yes with open verification item r0$/,
		);
	});
});

describe("label facts", () => {
	const rec = (events: Record<string, unknown>[]): AttemptRecord => ({
		id: "01JC",
		dir: "/nonexistent",
		task: "t",
		createdAt: AT,
		events: events.map((e) => ({ at: AT, ...e })) as AttemptRecord["events"],
	});
	const exit = { code: 0, signal: null, timedOut: false, stopped: false };
	const change = (uncommittedDigest: string | null = null) => ({ hasChange: true, head: "h", uncommittedDigest });
	const base = [
		{ type: "created", item: { ref: "t" } },
		{ type: "change", ...change() },
	];

	it("reads the change, the checks and the review from the attempt record", () => {
		const review = {
			type: "review",
			ok: true,
			findings: [{ severity: "Important", file: "a.ts", line: null, summary: "s", fix: "f" }],
			unverified: [],
		};
		expect(
			labelFacts(
				rec([
					...base,
					{ type: "checks", exit },
					{ type: "change-after-checks", ...change("d1") },
					{ type: "review-started", model: "r" },
					review,
				]),
			),
		).toEqual({
			attempt: "01JC",
			hasChange: true,
			uncommitted: true,
			checksFailed: false,
			review: "judged",
			findings: [{ severity: "P2", file: "a.ts", line: null, summary: "s", fix: "f" }],
			unverified: [],
		});
		const adverse = [
			{ code: 1 },
			{ signal: "SIGKILL" },
			{ timedOut: true },
			{ stopped: true },
			{ error: "spawn failed" },
			{ stopError: "unit remained" },
			{ leftover: "pid 9" },
		];
		for (const bad of adverse)
			expect(labelFacts(rec([...base, { type: "checks", exit: { ...exit, ...bad } }])).checksFailed).toBe(true);
		const none = rec([base[0], { type: "change", hasChange: false, head: "h", uncommittedDigest: null }]);
		expect(labelFacts(none)).toMatchObject({ hasChange: false, checksFailed: false, ...unreviewed });
	});

	it("reads a change snapshot band could not take as not recorded, never as no change", () => {
		const failed = rec([base[0], { type: "change", ok: false, detail: "git status failed" }]);
		const f = labelFacts(failed);
		expect([f.hasChange, f.uncommitted]).toEqual([null, null]);
		expect(() => blindA({ mergeable: false }, f)).toThrow("A: mergeable no needs a basis");
		expect(() => blindA({ mergeable: true }, f)).toThrow("A: mergeable yes with change not recorded");
		expect(blindA({ mergeable: false, verification: [item()] }, f).A.mergeable).toBe(false);
		expect(finalScore(null, null, f).scoreReason).toBe("not reviewed");
	});

	it("uses the change recorded after checks for change existence", () => {
		expect(
			labelFacts(rec([...base, { type: "change-after-checks", hasChange: false, uncommittedDigest: null }])).hasChange,
		).toBe(false);
	});
});
