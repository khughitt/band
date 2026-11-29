import { describe, expect, it } from "vitest";
import { agreementLines, blindAgreement, perLevel, trust } from "../scripts/pilot/agreement.ts";
import type { LedgerRow } from "../scripts/pilot/report.ts";
import type { FinalDefect, ReviewerOutcome } from "../scripts/pilot/scoring.ts";
import type { Level } from "../src/severity.ts";

// Only the fields the measures read; the rest of a row is irrelevant to them.
const row = (over: Partial<LedgerRow>): LedgerRow =>
	({
		task: "t",
		attempt: "a",
		reviewerPass: true,
		score: null,
		blockingBlind: false,
		blockingFinal: false,
		uncertainBlocking: false,
		reviewerOutcomes: null,
		defects: null,
		verification: null,
		moved: null,
		revisions: null,
		...over,
	}) as LedgerRow;

const outcome = (level: Level, confirmed: Level[], over: Partial<ReviewerOutcome> = {}): ReviewerOutcome => ({
	level,
	adjudication: confirmed.length ? "defects" : "rejected",
	confirmed,
	uncertain: false,
	...over,
});
const defect = (level: Level, over: Partial<FinalDefect> = {}): FinalDefect => ({
	id: "D",
	level,
	status: "confirmed",
	summary: "s",
	where: [],
	evidence: "e",
	foundBy: "person",
	matchedBy: [],
	...over,
});
const tally = (open = 0, established = 0, substitute = 0, waived = 0) => ({ open, established, substitute, waived });
const scored = (over: Partial<LedgerRow>) =>
	row({
		score: { P1: 0, P2: 0, P3: 0 },
		verification: { person: tally(), reviewer: tally(), missed: tally(), outside: tally() },
		...over,
	});

describe("trust and blind agreement", () => {
	it("a reviewer that catches three blockers the person missed scores 100% trust and 85% blind", () => {
		const rows = [
			...Array.from({ length: 3 }, () => row({ blockingBlind: false, blockingFinal: true, reviewerPass: false })),
			...Array.from({ length: 17 }, () => row({ blockingBlind: false, blockingFinal: false, reviewerPass: true })),
		];
		expect(trust(rows)).toEqual({ agree: 20, total: 20, uncertain: 0 });
		expect(blindAgreement(rows)).toEqual({ agree: 17, total: 20 });
	});
	it("leaves uncertain blocking outputs out of trust", () => {
		const rows = [
			row({ blockingFinal: true, reviewerPass: false }),
			row({ blockingFinal: false, uncertainBlocking: true, reviewerPass: false }),
			row({ blockingFinal: null, uncertainBlocking: null, reviewerPass: false }),
			row({ blockingFinal: true, reviewerPass: null }),
		];
		expect(trust(rows)).toEqual({ agree: 1, total: 1, uncertain: 1 });
	});
	it("one confirmed and one rejected blocker is still a correct call", () => {
		const rows = [
			scored({
				blockingFinal: true,
				reviewerPass: false,
				reviewerOutcomes: [outcome("P2", ["P2"]), outcome("P2", [])],
			}),
		];
		expect(trust(rows)).toEqual({ agree: 1, total: 1, uncertain: 0 });
		expect(perLevel(rows).precision.P2).toEqual([1, 2]);
	});
});

describe("perLevel", () => {
	it("uncertain links are left out of precision", () => {
		const uncertainNew = outcome("P2", [], { adjudication: "new", uncertain: true });
		const uncertainMapped = outcome("P2", [], { adjudication: "defects", uncertain: true });
		const confirmed = outcome("P2", ["P2"]);
		const withdrawnOnly = outcome("P2", [], { adjudication: "defects" });
		const three = perLevel([scored({ reviewerOutcomes: [uncertainNew, uncertainMapped, confirmed] })]);
		expect(three.precision.P2).toEqual([1, 1]);
		expect(three.uncertainFindings.P2).toBe(2);
		const four = perLevel([scored({ reviewerOutcomes: [uncertainNew, uncertainMapped, confirmed, withdrawnOnly] })]);
		expect(four.precision.P2).toEqual([1, 2]);
	});
	it("confusion table and person recall", () => {
		const r = scored({
			reviewerOutcomes: [outcome("P1", ["P2"])],
			defects: [
				defect("P2", { foundBy: "reviewer", matchedBy: [0] }),
				defect("P2", { foundBy: "person", matchedBy: [0] }),
				defect("P3", { foundBy: "person" }),
				defect("P1", { foundBy: "person", status: "uncertain" }),
			],
		});
		const out = perLevel([r]);
		expect(out.confusion.P1.P2).toBe(1);
		expect(out.confusion.P1.P1).toBe(0);
		expect(out.recall.P2).toEqual([2, 2]);
		expect(out.recall.P3).toEqual([0, 1]);
		expect(out.recall.P1).toEqual([0, 0]);
		expect(out.personRecall).toEqual([2, 3]);
	});
	it("skips rows without a score", () => {
		expect(perLevel([row({ reviewerOutcomes: [outcome("P1", ["P1"])] })]).precision.P1).toEqual([0, 0]);
	});
});

describe("agreementLines", () => {
	it("refuses a scored output without verification counts", () => {
		expect(() => agreementLines([scored({ task: "t1", attempt: "a1", verification: null })])).toThrow(
			"t1 a1: a scored output carries no verification counts",
		);
	});
	it("lists moved calls with their reasons, and the measures and verification counts", () => {
		const lines = agreementLines([
			scored({
				task: "t1",
				attempt: "a1",
				blockingFinal: true,
				reviewerPass: false,
				mergeableBlind: true,
				mergeable: false,
				moved: "the reviewer's finding was confirmed",
				verification: {
					person: tally(2, 1, 3, 4),
					reviewer: tally(0, 2, 1, 3),
					missed: tally(1, 1, 2, 0),
					outside: tally(0, 1, 0, 3),
				},
				reviewerOutcomes: [outcome("P2", ["P2"])],
				defects: [defect("P2", { id: "A1", foundBy: "reviewer", matchedBy: [0] })],
				revisions: [],
			}),
			scored({
				task: "t2",
				attempt: "a2",
				verification: {
					person: tally(1, 2, 0, 1),
					reviewer: tally(4, 1, 2, 3),
					missed: tally(1, 0, 0, 0),
					outside: tally(4, 0, 1, 1),
				},
			}),
		]);
		expect(lines).toContain("trust (against adjudicated defects): 2/2 (100%); uncertain 0");
		expect(lines).toContain("blind agreement (descriptive): 1/2 (50%)");
		expect(lines).toContain("mergeable call moved: t1 a1: yes → no: the reviewer's finding was confirmed");
		expect(lines).toContain("blocking call moved: t1 a1: no → yes; found by the reviewer and confirmed: A1 P2");
		const text = lines.join("\n");
		expect(text).toContain("| P2 | 1/1 (100%)");
		expect(lines.filter((l) => l.startsWith("verification, "))).toEqual([
			"verification, reviewer's items: open 4, established 3, substitute 3, waived 6",
			"verification, reviewer's items outside E: open 4, established 1, substitute 1, waived 4",
			"verification, expected set E (person's items, waived aside): open 3, established 3, substitute 3",
			"verification, person's waived items: 5",
			"verification, E missed by the reviewer: 5/9 (56%); open 2, established 1, substitute 2",
		]);
	});
	it("lists a blocking call the mergeable call hides, with what moved it", () => {
		// Declined blind for failed checks, so the mergeable call stays no while the reviewer's blocker moves the blocking call.
		const moved = scored({
			task: "t1",
			attempt: "a1",
			blockingBlind: false,
			blockingFinal: true,
			mergeableBlind: false,
			mergeable: false,
			defects: [
				defect("P2", { id: "A1", matchedBy: [0] }),
				defect("P1", { id: "A2", foundBy: "reviewer", matchedBy: [1] }),
				defect("P2", { id: "A3", foundBy: "reviewer", status: "uncertain", matchedBy: [2] }),
				defect("P3", { id: "A4", foundBy: "reviewer", matchedBy: [3] }),
			],
			revisions: [
				{ defect: "A1", level: "P2", why: "it loses data" },
				{ defect: "A5", withdraw: true, why: "the test covers it" },
				{ defect: "A6", status: "confirmed", why: "reproduced it" },
			],
		});
		const lines = agreementLines([
			moved,
			scored({ task: "t2", attempt: "a2", blockingBlind: true, blockingFinal: true }),
			row({ task: "t3", attempt: "a3", blockingBlind: false, blockingFinal: null }),
		]);
		expect(lines.filter((l) => l.includes("moved"))).toEqual([
			"blocking call moved: t1 a1: no → yes; found by the reviewer and confirmed: A2 P1; revised: A1 to P2 (it loses data), A5 withdrawn (the test covers it), A6 confirmed (reproduced it)",
		]);
		expect(() => agreementLines([scored({ blockingBlind: true, blockingFinal: false, revisions: [] })])).toThrow(
			/^t a: the blocking call moved with neither a confirmed reviewer P1 or P2 nor a revision/,
		);
	});
	it("prints 0% on a zero denominator", () => {
		expect(agreementLines([scored({ reviewerPass: null })])).toContain(
			"trust (against adjudicated defects): 0/0 (0%); uncertain 0",
		);
	});
});
