import { describe, expect, it } from "vitest";
import { type PairVerdict, pairVerdict, perTaskTable, severitySummary, worst } from "../scripts/pilot/compare.ts";
import type { LedgerRow } from "../scripts/pilot/report.ts";
import type { LevelCounts } from "../src/severity.ts";

const B = "openrouter/anthropic/claude-sonnet-5.5";
const G = "openrouter/z-ai/glm-5.3-flash";
const v = (p1: number, p2: number, p3: number): LevelCounts => ({ P1: p1, P2: p2, P3: p3 });
const side = (score: LevelCounts | null, uncertain: LevelCounts | null = v(0, 0, 0)) => ({ score, uncertain });
const verdict = (c: LevelCounts, k: LevelCounts, cu?: LevelCounts, ku?: LevelCounts): PairVerdict =>
	pairVerdict(side(c, cu), side(k, ku));

/** A counted, judged ledger row with the severity fields a scored round fills. */
const row = (over: Partial<LedgerRow>): LedgerRow =>
	({
		task: "t1",
		attempt: "a",
		model: G,
		class: "counted",
		set: "judged",
		checksExit: 0,
		checks: "exit 0",
		checksFailed: false,
		uncommitted: false,
		include: null,
		mergeable: true,
		score: v(0, 0, 0),
		scoreReason: null,
		uncertain: v(0, 0, 0),
		pending: false,
		charge: 0,
		...over,
	}) as LedgerRow;
const duo = (task: string, model: Partial<LedgerRow>, control: Partial<LedgerRow> = {}) => [
	row({ task, attempt: `${task}-g`, ...model }),
	row({ task, attempt: `${task}-b`, model: B, ...control }),
];

describe("worst", () => {
	it("names the highest level present", () => {
		expect([v(0, 0, 0), v(0, 0, 2), v(0, 1, 2), v(1, 0, 0)].map(worst)).toEqual(["clean", "P3", "P2", "P1"]);
	});
});

describe("pairVerdict", () => {
	it("pairs by Pareto, with mixed", () => {
		expect(verdict(v(0, 1, 0), v(0, 2, 0))).toBe("better");
		expect(verdict(v(0, 1, 2), v(0, 2, 0))).toBe("mixed");
		expect(verdict(v(0, 2, 0), v(0, 2, 0))).toBe("same");
		expect(verdict(v(1, 0, 0), v(0, 0, 0))).toBe("worse");
	});
	it("is uncertain when an uncertain count could flip a sign", () => {
		expect(verdict(v(0, 1, 0), v(0, 2, 0), v(0, 1, 0))).toBe("uncertain");
		expect(verdict(v(0, 1, 0), v(0, 2, 0), v(0, 0, 1))).toBe("uncertain");
		expect(verdict(v(0, 1, 0), v(0, 1, 0), v(0, 1, 0))).toBe("uncertain");
		expect(verdict(v(0, 1, 0), v(0, 1, 0), v(0, 0, 0), v(0, 0, 1))).toBe("uncertain");
	});
	it("stays better when no uncertain count can cross zero", () => {
		expect(verdict(v(0, 0, 0), v(0, 2, 0), v(0, 1, 0))).toBe("better");
	});
	it("never compares an unscored output", () => {
		expect(pairVerdict(side(null, null), side(v(0, 0, 0)))).toBe("not comparable");
		expect(pairVerdict(side(v(0, 0, 0)), side(null, null))).toBe("not comparable");
	});
});

describe("severitySummary", () => {
	const spent = new Map([[G, 1.2]]);
	const rows = [
		...duo("t1", { score: v(0, 1, 0) }, { score: v(0, 2, 0) }),
		...duo("t2", { score: v(0, 0, 1) }, { score: null, uncertain: null, scoreReason: "review failed" }),
		...duo("t3", { score: v(1, 0, 0), include: false }, { score: v(0, 0, 0) }),
	];
	it("totals cover the same scored pairs", () => {
		const s = severitySummary(rows, (r) => r.include === false, spent).find((x) => x.model === G);
		expect(s).toMatchObject({
			paired: 2,
			scoredPairs: 1,
			totals: { model: v(0, 1, 0), control: v(0, 2, 0) },
			verdicts: { better: 1, "not comparable": 1 },
			worst: { control: { P2: 1, unscored: 1 }, model: { P2: 1, P3: 1 } },
		});
		const all = severitySummary(rows, () => false, spent).find((x) => x.model === G);
		expect(all).toMatchObject({ paired: 3, scoredPairs: 2, totals: { model: v(1, 1, 0), control: v(0, 2, 0) } });
	});
	it("counts pending noes apart and costs per unblocked output", () => {
		const s = severitySummary(
			[
				...duo("t1", { score: v(0, 0, 1) }, { pending: true, mergeable: false }),
				...duo("t2", { score: v(0, 1, 0), pending: true, mergeable: false }),
				...duo("t3", { score: v(0, 0, 0) }),
			],
			() => false,
			spent,
		).find((x) => x.model === G);
		expect(s?.pending).toEqual({ model: 1, control: 1 });
		expect(s?.costPerUnblocked).toBeCloseTo(0.6);
		const none = severitySummary(duo("t1", { score: v(0, 1, 0) }), () => false, spent).find((x) => x.model === G);
		expect(none?.costPerUnblocked).toBeNull();
	});
});

describe("perTaskTable", () => {
	it("puts the control first and shows uncertain counts, flags and unscored reasons", () => {
		const out = perTaskTable([
			...duo(
				"t1",
				{
					score: v(0, 1, 0),
					uncommitted: true,
					checksExit: 1,
					checks: "exit 1",
					checksFailed: true,
					uncertain: v(0, 0, 2),
					pending: true,
				},
				{ score: v(0, 0, 0) },
			),
			...duo(
				"t2",
				{ score: null, uncertain: null, scoreReason: "no change", uncommitted: true },
				{ score: v(1, 0, 0) },
			),
			...duo(
				"t3",
				{ checksExit: null, checks: "reached their ceiling", checksFailed: true },
				{ checksExit: null, checks: "not run", checksFailed: null },
			),
		]);
		expect(out[0]).toMatch(
			/^\| Task \| openrouter\/anthropic\/claude-sonnet-5\.5 \| openrouter\/z-ai\/glm-5\.3-flash \|/,
		);
		expect(out[2]).toContain("| 0/0/0 clean | 0/1/0 P2 +0/0/2 uncertain (uncommitted, checks failed, pending no) |");
		expect(out[3]).toContain("| 1/0/0 P1 | unscored: no change |");
		expect(out[4]).toContain("| 0/0/0 clean | 0/0/0 clean (checks hit their ceiling) |");
	});
});
