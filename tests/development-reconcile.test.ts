import { expect, it } from "vitest";
import type { IssuerAnswer, IssuerOutcome, IssuerReport } from "../src/development/issuer.ts";
import type { ReceiptPin } from "../src/development/receipts.ts";
import { type Evidence, type Outcome, decide, decideLocal, reported } from "../src/development/reconcile.ts";

const run = "a".repeat(32);
const other = "b".repeat(32);
const digest = "d".repeat(64);
const storeA = { path: "/operator/delegations/a", device: 2049, inode: 42 };
const storeB = { path: "/operator/delegations/b", device: 2049, inode: 43 };
const verdictSha = "2".repeat(64);
const verdict: ReceiptPin = {
	runId: run,
	disposition: "clean",
	dispositionSha256: verdictSha,
	grantSha256: "3".repeat(64),
	candidateSha256: "4".repeat(64),
};

function evidence(overrides: Partial<Evidence> = {}): Evidence {
	return {
		attempt: "01KMB0000000000000000000AA",
		header: "none",
		runId: null,
		terminal: { kind: "absent" },
		issuerProof: false,
		observed: null,
		cancellation: null,
		pin: { grantDigest: digest, storage: storeA },
		...overrides,
	};
}

const proved = (overrides: Partial<Evidence> = {}) => evidence({ header: "proved", runId: run, ...overrides });
const verified = (overrides: Partial<Evidence> = {}) =>
	proved({ terminal: { kind: "verified", pin: verdict }, ...overrides });
const invalidHeader = (overrides: Partial<Evidence> = {}) => evidence({ header: "invalid", ...overrides });

function report(start: IssuerReport["start"], overrides: Partial<IssuerReport> = {}): IssuerAnswer {
	return {
		report: {
			sha256: "1".repeat(64),
			grantDigest: digest,
			storage: storeA,
			closed: null,
			startsLeft: 2,
			start,
			...overrides,
		},
		replyBytes: 4096,
	};
}

function row(outcome: IssuerOutcome, runId = run, sha?: string | null): IssuerReport["start"] {
	const settled = ["clean", "idle", "quarantined", "unwired"].includes(outcome);
	return {
		run: runId,
		allocated: outcome !== "not-allocated",
		outcome,
		dispositionSha256: sha !== undefined ? sha : settled ? verdictSha : null,
		leftover: outcome === "not-allocated" ? ["/attempt/state/runs/x", "/attempt/cache/scratch/x"] : [],
	};
}

const unavailable: IssuerAnswer = { unavailable: "delegation report exited 2" };
const otherDigest = report(null, { grantDigest: "e".repeat(64) });
const otherStore = report(null, { storage: storeB });
const empty = report(null);
const pinnedRow = (outcome: IssuerOutcome, runId = run, sha?: string | null) => report(row(outcome, runId, sha));
const exit2 = { supervisorExit: 2, escalated: false, failure: null };

const end = (reason: string, start: string, detail: unknown = expect.any(String)): Outcome =>
	({ kind: "end", reason, start, detail }) as Outcome;
const wait = (start: string): Outcome => ({ kind: "wait", start, detail: expect.any(String) }) as Outcome;

const cells: [name: string, e: Evidence, answer: IssuerAnswer, closeTried: boolean, want: Outcome][] = [
	["no run, unavailable", evidence(), unavailable, false, wait("unknown")],
	["no run, another digest", evidence(), otherDigest, false, wait("unknown")],
	["no run, another store", evidence(), otherStore, false, wait("unknown")],
	["no run, pinned empty, no exit", evidence(), empty, false, end("unverifiable", "unused")],
	["no run, pinned empty, saw exit 2", evidence({ observed: exit2 }), empty, false, end("refused", "unused")],
	["no run, pinned not-allocated", evidence(), pinnedRow("not-allocated"), false, end("not-allocated", "consumed")],
	["no run, pinned running", evidence(), pinnedRow("running"), false, wait("consumed")],
	["no run, pinned unfinished", evidence(), pinnedRow("unfinished"), false, wait("consumed")],
	["no run, pinned verdict row", evidence(), pinnedRow("clean"), false, end("unverifiable", "consumed")],
	["invalid header only, unavailable", invalidHeader(), unavailable, false, wait("unknown")],
	["invalid header only, another store", invalidHeader(), otherStore, false, wait("unknown")],
	["invalid header only, pinned empty", invalidHeader(), empty, false, end("unverifiable", "unused")],
	[
		"invalid header, exit 2, pinned empty",
		invalidHeader({ observed: exit2 }),
		empty,
		false,
		end("unverifiable", "unused"),
	],
	[
		"invalid header, pinned not-allocated",
		invalidHeader(),
		pinnedRow("not-allocated"),
		false,
		end("unverifiable", "consumed"),
	],
	["invalid header, pinned running", invalidHeader(), pinnedRow("running"), false, wait("consumed")],
	[
		"invalid header, pinned verdict row",
		invalidHeader(),
		pinnedRow("quarantined"),
		false,
		end("unverifiable", "consumed"),
	],
	["header, unavailable", proved(), unavailable, false, wait("consumed")],
	["header, another digest", proved(), otherDigest, false, wait("consumed")],
	["header, another store", proved(), otherStore, false, wait("consumed")],
	["header, pinned empty", proved(), empty, false, wait("consumed")],
	[
		"header, pinned not-allocated same run",
		proved(),
		pinnedRow("not-allocated"),
		false,
		end("not-allocated", "consumed"),
	],
	[
		"header, pinned not-allocated other run",
		proved(),
		pinnedRow("not-allocated", other),
		false,
		end("unverifiable", "consumed"),
	],
	["header, pinned running", proved(), pinnedRow("running"), false, wait("consumed")],
	["header, pinned running other run", proved(), pinnedRow("running", other), false, wait("consumed")],
	[
		"header, pinned unfinished, close not tried",
		proved(),
		pinnedRow("unfinished"),
		false,
		{ kind: "close", runId: run },
	],
	["header, pinned unfinished, close tried", proved(), pinnedRow("unfinished"), true, wait("consumed")],
	["header, pinned unfinished other run", proved(), pinnedRow("unfinished", other), false, wait("consumed")],
	["header, pinned verdict row", proved(), pinnedRow("clean"), false, end("unverifiable", "consumed")],
	["header, pinned verdict row other run", proved(), pinnedRow("idle", other), false, end("unverifiable", "consumed")],
	["verdict, unavailable", verified(), unavailable, false, wait("consumed")],
	["verdict, another digest", verified(), otherDigest, false, wait("consumed")],
	["verdict, another store", verified(), otherStore, false, wait("consumed")],
	["verdict, pinned empty", verified(), empty, false, end("unverifiable", "consumed")],
	["verdict, equal row, no observation", verified(), pinnedRow("clean"), false, end("settled", "consumed", null)],
	[
		"verdict, disagreeing settled row",
		verified(),
		pinnedRow("clean", run, "9".repeat(64)),
		false,
		end("unverifiable", "consumed"),
	],
	["verdict, another outcome", verified(), pinnedRow("quarantined"), false, end("unverifiable", "consumed")],
	["verdict, not-allocated same run", verified(), pinnedRow("not-allocated"), false, end("unverifiable", "consumed")],
	["verdict, pinned running", verified(), pinnedRow("running"), false, wait("consumed")],
	["verdict, pinned unfinished", verified(), pinnedRow("unfinished"), false, wait("consumed")],
	["verdict, equal row for another run", verified(), pinnedRow("clean", other), false, end("unverifiable", "consumed")],
	["verdict, running other run", verified(), pinnedRow("running", other), false, wait("consumed")],
];

it.each(cells)("%s", (_name, e, answer, closeTried, want) => expect(decide(e, answer, closeTried)).toEqual(want));

it("settles locally without the issuer", () => {
	const agreeing = { supervisorExit: 0, escalated: false, failure: null };
	expect(decideLocal(verified({ observed: agreeing }))).toEqual(end("settled", "consumed", null));
	for (const observed of [
		{ supervisorExit: 1, escalated: false, failure: null },
		{ supervisorExit: 0, escalated: false, failure: "report channel failed" },
		{ supervisorExit: 0, escalated: true, failure: null },
		{ supervisorExit: null, escalated: true, failure: null },
	])
		expect(decideLocal(verified({ observed }))).toEqual(end("unverifiable", "consumed"));
	expect(decideLocal(proved({ terminal: { kind: "invalid", detail: "bad", otherStore: null } }))).toEqual(
		end("unverifiable", "consumed"),
	);
	const elsewhere = decideLocal(proved({ terminal: { kind: "invalid", detail: "bad", otherStore: storeB } }));
	expect(elsewhere).toEqual(end("unverifiable", "consumed", expect.stringContaining(storeB.path)));
	expect(decideLocal(verified())).toBeNull();
	expect(decideLocal(proved())).toBeNull();
	expect(decideLocal(evidence())).toBeNull();
	expect(decideLocal(invalidHeader())).toBeNull();
});

const answers: [string, IssuerAnswer][] = [
	["unavailable", unavailable],
	["another digest", otherDigest],
	["another store", otherStore],
	["pinned empty", empty],
	...(["not-allocated", "running", "unfinished", "clean", "quarantined"] as const).flatMap(
		(outcome): [string, IssuerAnswer][] => [
			[`pinned ${outcome}`, pinnedRow(outcome)],
			[`pinned ${outcome} other run`, pinnedRow(outcome, other)],
		],
	),
];

it("keeps a proved header consumed beside an invalid later receipt", () => {
	const broken = proved({ terminal: { kind: "invalid", detail: "bad grant", otherStore: null } });
	for (const [name, answer] of answers) {
		const outcome = decide(broken, answer, false);
		expect(outcome, name).toEqual(end("unverifiable", "consumed"));
	}
});

it("gives an empty pinned report one action per kind of evidence", () => {
	expect(decide(proved(), empty, false)).toEqual(wait("consumed"));
	expect(decide(proved({ issuerProof: true }), empty, false)).toEqual(wait("consumed"));
	expect(decide(verified(), empty, false)).toEqual(end("unverifiable", "consumed"));
	expect(decide(evidence({ issuerProof: true }), empty, false)).toEqual(end("unverifiable", "consumed"));
	expect(decide(evidence(), empty, false)).toEqual(end("unverifiable", "unused"));
	for (const e of [proved(), proved({ issuerProof: true }), verified(), evidence({ issuerProof: true }), evidence()])
		expect(decide(e, empty, false).kind).not.toBe("close");
});

it("keeps issuer proof consumed with no local run", () => {
	const known = evidence({ issuerProof: true });
	expect(decide(known, unavailable, false)).toEqual(wait("consumed"));
	expect(decide(known, otherStore, false)).toEqual(wait("consumed"));
	expect(decide(known, empty, false)).toEqual(end("unverifiable", "consumed"));
	expect(decide(known, pinnedRow("running"), false)).toEqual(wait("consumed"));
	for (const [name, answer] of answers) expect(decide(known, answer, false), name).toMatchObject({ start: "consumed" });
});

it("applies the reason precedence to every ending", () => {
	expect(reported("settled", "operator")).toBe("cancelled");
	expect(reported("unverifiable", "operator")).toBe("cancelled");
	expect(reported("refused", "supervision-timeout")).toBe("unverifiable");
	expect(reported("not-allocated", null)).toBe("not-allocated");
	const agreeing = { supervisorExit: 0, escalated: false, failure: null };
	const endings: [string, Evidence, IssuerAnswer, string][] = [
		["settled by agreeing exit", verified({ observed: agreeing }), unavailable, "consumed"],
		["settled by an equal row", verified(), pinnedRow("clean"), "consumed"],
		["refused", evidence({ observed: exit2 }), empty, "unused"],
		["not-allocated", proved(), pinnedRow("not-allocated"), "consumed"],
	];
	for (const [name, e, answer, start] of endings) {
		expect(decide({ ...e, cancellation: "operator" }, answer, false), name).toMatchObject({
			kind: "end",
			reason: "cancelled",
			start,
		});
		expect(decide({ ...e, cancellation: "supervision-timeout" }, answer, false), name).toMatchObject({
			kind: "end",
			reason: "unverifiable",
			start,
		});
	}
	expect(decide(proved({ cancellation: "operator" }), unavailable, false)).toEqual(wait("consumed"));
});

it("never ends unused beside a proved header and never settles beside a contradiction", () => {
	const contradictions = [
		{ supervisorExit: 1, escalated: false, failure: null },
		{ supervisorExit: 0, escalated: true, failure: null },
		{ supervisorExit: 0, escalated: false, failure: "protocol" },
	];
	for (const [name, e, answer, closeTried] of cells) {
		for (const variant of [
			e,
			{ ...e, issuerProof: true },
			{ ...e, cancellation: "operator" as const },
			{ ...e, cancellation: "supervision-timeout" as const },
			...contradictions.map((observed) => ({ ...e, observed })),
		]) {
			const outcome = decide(variant, answer, closeTried);
			if (variant.header === "proved" || variant.issuerProof)
				expect(outcome, name).not.toMatchObject({ start: "unused" });
			if (variant.cancellation || (variant.observed && variant !== e && variant.observed !== exit2))
				expect(outcome, name).not.toMatchObject({ reason: "settled" });
			if (variant.header === "invalid")
				expect(outcome, name).not.toMatchObject({ reason: expect.stringMatching(/settled|refused|not-allocated/) });
		}
	}
	// A store conflict, a verdict from the pinned store's empty report, is never eligible.
	expect(decide(verified(), empty, false)).not.toMatchObject({ reason: "settled" });
});

it("names attempt run and stores in a store-conflict detail", () => {
	const e = proved();
	for (const answer of [empty, otherStore]) {
		const outcome = decide(e, answer, false);
		if (outcome.kind !== "wait") throw new Error("expected a wait");
		expect(outcome.detail).toContain(e.attempt);
		expect(outcome.detail).toContain(run);
		expect(outcome.detail).toContain(storeA.path);
	}
	const fromB = decide(e, otherStore, false);
	expect(fromB.kind === "wait" && fromB.detail).toContain(storeB.path);
});
