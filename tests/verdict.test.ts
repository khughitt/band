import { describe, expect, it } from "vitest";
import type { Change } from "../src/adapters/tasks/change.ts";
import type { ReviewResult } from "../src/review.ts";
import type { Level } from "../src/severity.ts";
import { decideDocumentVerdict, decideVerdict } from "../src/verdict.ts";

const change = (over: Partial<Change> = {}): Change => ({
	hasChange: true,
	diff: "+x",
	diffStat: "",
	diffShape: [],
	paths: ["a"],
	head: "h",
	tree: "t",
	uncommittedDigest: null,
	touchesTasks: false,
	digest: "d",
	...over,
});
const ok = { exit: { code: 0, signal: null, timedOut: false, stopped: false } };
const clean: Extract<ReviewResult, { ok: true }> = {
	ok: true,
	findings: [],
	unverified: [],
	verdict: "fine",
	session: null as never,
	providerConfig: null,
	local: { before: null, after: null },
	effortLookup: { status: "inactive" },
};
const base = {
	change: change(),
	workerStop: "settled" as const,
	checks: ok,
	review: clean,
	reviewerModel: "openai/gpt-6.1",
};

describe("decideVerdict", () => {
	it("passes with passing checks, a clean review and no tasks/ change", () => {
		expect(decideVerdict(base)).toEqual({
			outcome: "passed",
			reasons: [],
			judges: ["checks (observed, band)", "review (inferred, openai/gpt-6.1)"],
		});
	});
	it("is incomplete without a change, however the worker stopped", () => {
		expect(
			decideVerdict({
				...base,
				change: change({ hasChange: false }),
				workerStop: "limit:tokens",
				checks: null,
				review: null,
			}).outcome,
		).toBe("incomplete");
	});
	it("explains stale checks when they erase the deliverable while keeping the verdict incomplete", () => {
		expect(
			decideVerdict({ ...base, change: change({ hasChange: false, paths: [] }), treeChangedByChecks: ["a"] }),
		).toMatchObject({ outcome: "incomplete", reasons: ["checks changed the tree: a"] });
	});
	it("fails an unreadable change and a tree the checks changed", () => {
		expect(decideVerdict({ ...base, changeError: "git add -A: exit 128" })).toEqual({
			outcome: "not-passed",
			reasons: ["change unreadable: git add -A: exit 128"],
			judges: [],
		});
		expect(decideVerdict({ ...base, treeChangedByChecks: ["tasks/b.md"] }).reasons).toEqual([
			"checks changed the tree: tasks/b.md",
		]);
	});
	it("fails when a phase left processes that could not be ended", () => {
		expect(
			decideVerdict({
				...base,
				leftovers: ["scope band-x-checks-1 still active"],
			}).reasons,
		).toEqual(["processes left running: scope band-x-checks-1 still active"]);
	});
	it("fails on a tasks/ breach even with passing checks and a clean review", () => {
		expect(decideVerdict({ ...base, change: change({ touchesTasks: true }) })).toMatchObject({
			outcome: "not-passed",
			reasons: ["tasks-breach"],
		});
	});
	it("fails on checks, a review finding, an unparseable review, a worker limit, or a cancel", () => {
		expect(decideVerdict({ ...base, checks: { exit: { ...ok.exit, code: 1 } } }).reasons).toEqual([
			"checks failed (exit 1)",
		]);
		expect(
			decideVerdict({
				...base,
				checks: { exit: { ...ok.exit, code: null, timedOut: true } },
			}).reasons,
		).toEqual(["checks reached their ceiling"]);
		const withFindings = (severity: Level): Extract<ReviewResult, { ok: true }> => ({
			...clean,
			findings: [{ severity, file: "a", line: 1, summary: "s", fix: "f" }],
		});
		expect(decideVerdict({ ...base, review: withFindings("P2") }).reasons).toEqual(["review: 0 P1, 1 P2"]);
		expect(decideVerdict({ ...base, review: withFindings("P3") }).outcome).toBe("passed");
		const pending = decideVerdict({ ...base, review: { ...clean, unverified: [{ requirement: "r", evidence: "e" }] } });
		expect(pending).toMatchObject({ outcome: "not-passed", reasons: ["review: 1 unverified"] });
		expect(
			decideVerdict({
				...base,
				review: { ...withFindings("P1"), unverified: [{ requirement: "r", evidence: "e" }] },
			}).reasons,
		).toEqual(["review: 1 P1, 0 P2", "review: 1 unverified"]);
		expect(
			decideVerdict({
				...base,
				review: {
					ok: false,
					reason: "review unparseable: no block",
					session: null,
					providerConfig: null,
					local: { before: null, after: null },
					effortLookup: { status: "inactive" },
				},
			}).reasons,
		).toEqual(["review unparseable: no block"]);
		expect(decideVerdict({ ...base, workerStop: "limit:usd", review: null }).reasons).toEqual([
			"worker stopped: limit:usd",
		]);
		expect(
			decideVerdict({
				...base,
				workerStop: "cancelled",
				checks: null,
				review: null,
			}).reasons,
		).toEqual(["cancelled"]);
		expect(decideVerdict({ ...base, cancelled: true, review: null }).reasons).toEqual(["cancelled"]);
		const stoppedByCancel = {
			exit: { code: null, signal: "SIGKILL", timedOut: false, stopped: true },
		};
		expect(
			decideVerdict({
				...base,
				cancelled: true,
				checks: stoppedByCancel,
				review: null,
			}),
		).toEqual({ outcome: "not-passed", reasons: ["cancelled"], judges: [] });
	});
});

// A clean exit code cannot erase failed signal/error/stop/cleanup evidence.
describe("check completion evidence", () => {
	it.each([
		[{ signal: "SIGTERM" }, "checks failed (signal SIGTERM)"],
		[{ error: "spawn failed" }, "checks failed (error: spawn failed)"],
		[{ stopped: true }, "checks failed (stopped)"],
		[{ stopError: "manager unavailable" }, "checks failed (stop failed: manager unavailable)"],
		[{ leftover: "scope still active" }, "checks failed (processes left running: scope still active)"],
	])("rejects code zero with %j", (fields, reason) => {
		expect(decideVerdict({ ...base, checks: { exit: { ...ok.exit, ...fields } } })).toEqual({
			outcome: "not-passed",
			reasons: [reason],
			judges: baseJudges,
		});
	});
	it("keeps no-change precedence even after failed checks or leftover processes", () => {
		expect(
			decideVerdict({
				...base,
				change: change({ hasChange: false }),
				checks: { exit: { ...ok.exit, error: "failed" } },
				leftovers: ["still running"],
			}).outcome,
		).toBe("incomplete");
	});
	it("does not pass without both judges and ignores minor findings", () => {
		expect(decideVerdict({ ...base, checks: null }).outcome).toBe("not-passed");
		expect(decideVerdict({ ...base, review: null }).outcome).toBe("not-passed");
		expect(
			decideVerdict({
				...base,
				review: { ...clean, findings: [{ severity: "P3", file: "a", line: null, summary: "s", fix: "f" }] },
			}).outcome,
		).toBe("passed");
	});
	it("retains an explicit reviewer session failure", () => {
		expect(
			decideVerdict({
				...base,
				review: {
					ok: false,
					reason: "review stopped: usage-unavailable (stats call failed)",
					session: null,
					providerConfig: null,
					local: { before: null, after: null },
					effortLookup: { status: "inactive" },
				},
			}).reasons,
		).toEqual(["review stopped: usage-unavailable (stats call failed)"]);
	});
});
const baseJudges = ["checks (observed, band)", "review (inferred, openai/gpt-6.1)"];

it("refuses stale review coverage even when the reviewer removes the whole deliverable", () => {
	expect(
		decideVerdict({ ...base, change: change({ hasChange: false, paths: [] }), treeChangedByReview: true }),
	).toMatchObject({ outcome: "not-passed", reasons: ["review coverage stale: subject changed after agent review"] });
});

describe("provider configuration", () => {
	const reason = "provider configuration changed: worker models.json: bytes changed";
	it("a provider configuration change makes the verdict not-passed", () => {
		const v = decideVerdict({ ...base, providerConfigChanges: ["worker models.json: bytes changed"] });
		expect(v.outcome).toBe("not-passed");
		expect(v.reasons).toContain(reason);
	});
	it("a provider configuration change with no change in the tree is not-passed, not incomplete", () => {
		const v = decideVerdict({
			...base,
			change: change({ hasChange: false, paths: [] }),
			checks: null,
			review: null,
			providerConfigChanges: ["worker models.json: bytes changed"],
		});
		expect(v).toMatchObject({ outcome: "not-passed", reasons: [reason] });
	});
	it("joins changes from both roles and leaves an unchanged configuration passing", () => {
		expect(
			decideVerdict({
				...base,
				providerConfigChanges: ["worker models.json: bytes changed", "reviewer auth.json: missing"],
			}).reasons,
		).toEqual(["provider configuration changed: worker models.json: bytes changed; reviewer auth.json: missing"]);
		expect(decideVerdict({ ...base, providerConfigChanges: [] }).outcome).toBe("passed");
	});
});

describe("local postcheck failures", () => {
	const failure = "worker local-identity: ollama/qwen3:8b: 0 loaded models match qwen3:8b; exactly one must";
	const reason = `local model observation after the session: ${failure}`;
	it("fail an otherwise passing verdict", () => {
		const v = decideVerdict({ ...base, localPostcheckFailures: [failure] });
		expect(v).toMatchObject({ outcome: "not-passed", reasons: [reason] });
	});
	it("fail an empty diff rather than leaving it incomplete", () => {
		const v = decideVerdict({
			...base,
			change: change({ hasChange: false, paths: [] }),
			checks: null,
			review: null,
			localPostcheckFailures: [failure],
		});
		expect(v).toMatchObject({ outcome: "not-passed", reasons: [reason] });
	});
	it("leave a verdict unchanged when empty", () => {
		expect(decideVerdict({ ...base, localPostcheckFailures: [] }).outcome).toBe("passed");
	});
});

describe("decideDocumentVerdict", () => {
	const doc = {
		proposal: { state: "valid" } as const,
		workerStop: "settled" as const,
		review: clean,
		reviewerModel: "openai/gpt-6.1",
		cancelled: false,
		leftovers: [],
		providerConfigChanges: [],
		localPostcheckFailures: [],
	};
	const absent = { ...doc, proposal: { state: "absent" } as const, review: null };
	const checksJudge = "proposal checks (observed, band)";
	const reviewJudge = "review (inferred, openai/gpt-6.1)";
	const failed = (reason: string): ReviewResult => ({
		ok: false,
		reason,
		session: null,
		providerConfig: null,
		local: { before: null, after: null },
		effortLookup: { status: "not-applicable" },
	});

	it("is incomplete when a settled worker left no block, with no reasons and no checks judge", () => {
		expect(decideDocumentVerdict(absent)).toEqual({ outcome: "incomplete", reasons: [], judges: [] });
	});
	it("fails a missing block when the attempt was cancelled", () => {
		expect(decideDocumentVerdict({ ...absent, cancelled: true })).toEqual({
			outcome: "not-passed",
			reasons: ["cancelled"],
			judges: [],
		});
	});
	it("fails a missing block after configuration or local drift", () => {
		expect(decideDocumentVerdict({ ...absent, providerConfigChanges: ["worker models.json: bytes changed"] })).toEqual({
			outcome: "not-passed",
			reasons: ["provider configuration changed: worker models.json: bytes changed"],
			judges: [],
		});
		expect(decideDocumentVerdict({ ...absent, localPostcheckFailures: ["worker local-identity: gone"] })).toEqual({
			outcome: "not-passed",
			reasons: ["local model observation after the session: worker local-identity: gone"],
			judges: [],
		});
	});
	it.each([
		["limit:wall", "worker stopped: limit:wall"],
		["cancelled", "cancelled"],
		["errored", "worker stopped: errored"],
	] as const)("fails a missing block from a worker that stopped %s", (workerStop, reason) => {
		expect(decideDocumentVerdict({ ...absent, workerStop })).toEqual({
			outcome: "not-passed",
			reasons: [reason],
			judges: [],
		});
	});
	it("fails an invalid proposal under the proposal checks judge", () => {
		expect(decideDocumentVerdict({ ...doc, proposal: { state: "invalid", problems: 2 }, review: null })).toEqual({
			outcome: "not-passed",
			reasons: ["proposal invalid: 2 problems"],
			judges: [checksJudge],
		});
	});
	it("passes a valid proposal with a clean review under both judges", () => {
		expect(decideDocumentVerdict(doc)).toEqual({ outcome: "passed", reasons: [], judges: [checksJudge, reviewJudge] });
	});
	it("fails a valid proposal on a P2, an unverified item, a failed or stale review, or a leftover", () => {
		const finding = (severity: Level): ReviewResult => ({
			...clean,
			findings: [{ severity, file: "tst-000001", line: null, summary: "s", fix: "f" }],
		});
		expect(decideDocumentVerdict({ ...doc, review: finding("P2") })).toEqual({
			outcome: "not-passed",
			reasons: ["review: 0 P1, 1 P2"],
			judges: [checksJudge, reviewJudge],
		});
		expect(
			decideDocumentVerdict({ ...doc, review: { ...clean, unverified: [{ requirement: "r", evidence: "e" }] } }),
		).toMatchObject({ outcome: "not-passed", reasons: ["review: 1 unverified"] });
		expect(decideDocumentVerdict({ ...doc, review: failed("review stopped: errored") })).toMatchObject({
			outcome: "not-passed",
			reasons: ["review stopped: errored"],
		});
		expect(decideDocumentVerdict({ ...doc, review: failed("review coverage stale") })).toMatchObject({
			outcome: "not-passed",
			reasons: ["review coverage stale"],
		});
		expect(decideDocumentVerdict({ ...doc, leftovers: ["scope band-x-review-1 still active"] })).toMatchObject({
			outcome: "not-passed",
			reasons: ["processes left running: scope band-x-review-1 still active"],
		});
		expect(decideDocumentVerdict({ ...doc, review: finding("P3") })).toEqual({
			outcome: "passed",
			reasons: [],
			judges: [checksJudge, reviewJudge],
		});
	});
	it("fails a valid proposal with no review, naming the worker's stop", () => {
		expect(decideDocumentVerdict({ ...doc, workerStop: "limit:tokens", review: null })).toEqual({
			outcome: "not-passed",
			reasons: ["worker stopped: limit:tokens"],
			judges: [checksJudge],
		});
		expect(decideDocumentVerdict({ ...doc, cancelled: true, review: null })).toMatchObject({
			outcome: "not-passed",
			reasons: ["cancelled"],
		});
	});
});
