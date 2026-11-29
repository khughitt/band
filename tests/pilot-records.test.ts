import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type AttemptRecord,
	charges,
	classify,
	reviewRecord,
	scanAttempts,
	summarize,
} from "../scripts/pilot/records.ts";
import { tmpDir } from "./helpers/tmp.ts";

let n = 0;
const at = () => new Date(Date.UTC(2026, 9, 16, 0, 0, n++)).toISOString();
const grant = (worker: string, workerUsd: number) => ({
	ok: true,
	grant: { worker: { id: worker }, budget: { usd: workerUsd }, reviewBudget: { usd: 0.75 } },
});
function rec(task: string, events: Record<string, unknown>[]): AttemptRecord {
	const full = events.map((e) => ({ at: at(), ...e })) as AttemptRecord["events"];
	return { id: `01J${String(n).padStart(23, "0")}`, dir: "/nonexistent", task, createdAt: full[0].at, events: full };
}
const W = "openrouter/z-ai/glm-5.3-flash";
const created = (task: string) => ({
	type: "created",
	item: { source: "tasks", ref: task },
	request: { overrides: { model: W } },
});
const started = (model = W, usdEnforced: boolean | null = true) => ({
	type: "runtime-started",
	model,
	usdEnforced,
	thinkingLevel: "high",
	sessionFile: "/s.jsonl",
});
const ended = (reason: string) => ({ type: "ended", reason });
const verdict = (outcome: string, reasons: string[] = []) => ({ type: "verdict", outcome, reasons, judges: [] });

describe("charges", () => {
	it("charges nothing before a prompt, the usage once prompted, and the ceiling when prompted usage is unreadable", () => {
		expect(charges(rec("t", [created("t"), { type: "preflight", ok: false }, ended("refused-at-start")]))).toEqual({
			worker: 0,
			reviewer: 0,
		});
		expect(
			charges(
				rec("t", [created("t"), { type: "preflight", ...grant(W, 1) }, started("other/model"), ended("completed")]),
			),
		).toEqual({ worker: 0, reviewer: 0 });
		expect(
			charges(rec("t", [created("t"), { type: "preflight", ...grant(W, 1) }, started(W, null), ended("completed")])),
		).toEqual({ worker: 0, reviewer: 0 });
		const used = rec("t", [
			created("t"),
			{ type: "preflight", ...grant(W, 1) },
			started(),
			{ type: "runtime-ended", stop: "settled", usage: { tokens: 100, usd: 0.12 } },
			{ type: "review-started", model: "r" },
			{ type: "review", ok: true, findings: [], usage: { tokens: 5, usd: 0.3 } },
			verdict("passed"),
			ended("completed"),
		]);
		expect(charges(used)).toEqual({ worker: 0.12, reviewer: 0.3 });
		const unreadable = rec("t", [
			created("t"),
			{ type: "preflight", ...grant(W, 1) },
			started(),
			{ type: "runtime-ended", stop: "usage-unavailable", usage: null },
			{ type: "review-started", model: "r" },
			{ type: "review", ok: false, reason: "x", usage: null },
			ended("limit"),
		]);
		expect(charges(unreadable)).toEqual({ worker: 1, reviewer: 0.75 });
	});
});

describe("classify", () => {
	it("reruns cancelled work however it ended, including after recovery", () => {
		for (const events of [
			[
				created("t"),
				started(),
				{ type: "runtime-ended", stop: "cancelled" },
				verdict("not-passed", ["cancelled"]),
				ended("cancelled"),
			],
			[
				created("t"),
				started(),
				{ type: "runtime-ended", stop: "cancelled" },
				verdict("not-passed", ["cancelled"]),
				ended("interrupted"),
			],
			[
				created("t"),
				started(),
				{ type: "runtime-ended", stop: "settled" },
				verdict("not-passed", ["cancelled"]),
				ended("report-failed"),
			],
		])
			expect(classify(rec("t", events), [])).toEqual({ kind: "rerun", reason: "cancelled" });
	});
	it("reruns attempts with no verdict, counts verdicts, and leaves unfinished ones alone", () => {
		expect(classify(rec("t", [created("t"), ended("refused-at-start")]), [])).toEqual({
			kind: "rerun",
			reason: "no-verdict",
		});
		expect(classify(rec("t", [created("t"), started(), ended("interrupted")]), [])).toEqual({
			kind: "rerun",
			reason: "no-verdict",
		});
		expect(classify(rec("t", [created("t"), started()]), [])).toEqual({ kind: "unfinished" });
		const g = { type: "preflight", ...grant(W, 1) };
		expect(
			classify(
				rec("t", [
					created("t"),
					g,
					started(),
					{ type: "runtime-ended", stop: "limit:tokens", usage: { tokens: 9, usd: 0.1 } },
					verdict("not-passed"),
					ended("limit"),
				]),
				[],
			),
		).toEqual({ kind: "counted" });
		expect(
			classify(
				rec("t", [
					created("t"),
					g,
					started(),
					{ type: "runtime-ended", stop: "settled", usage: { tokens: 9, usd: 0.1 } },
					verdict("passed"),
					ended("interrupted"),
				]),
				[],
			),
		).toEqual({ kind: "counted" });
	});
	it("reruns an unprompted worker, and an error before any usage only once per task and model", () => {
		const g = { type: "preflight", ...grant(W, 1) };
		expect(
			classify(
				rec("t", [
					created("t"),
					g,
					started("other/m"),
					{ type: "runtime-ended", stop: "errored", usage: null },
					verdict("incomplete"),
					ended("runtime-failed"),
				]),
				[],
			),
		).toEqual({ kind: "rerun", reason: "worker-not-prompted" });
		const errored = () =>
			rec("t", [
				created("t"),
				g,
				started(),
				{ type: "runtime-ended", stop: "errored", usage: null },
				verdict("incomplete"),
				ended("runtime-failed"),
			]);
		const first = errored();
		expect(classify(first, [])).toEqual({ kind: "rerun", reason: "errored-before-usage" });
		expect(classify(errored(), [first])).toEqual({ kind: "counted" });
	});
	it("reruns an attempt whose change snapshot band could not read, before or after the checks", () => {
		const g = { type: "preflight", ...grant(W, 1) };
		const worked = { type: "runtime-ended", stop: "settled", usage: { tokens: 9, usd: 0.1 } };
		const unreadable = verdict("not-passed", ["change unreadable: git status: exit 128"]);
		const beforeChecks = rec("t", [
			created("t"),
			g,
			started(),
			worked,
			{ type: "change", ok: false, detail: "git status: exit 128" },
			unreadable,
			ended("completed"),
		]);
		// The second snapshot logs no event: only the verdict reason records it.
		const afterChecks = rec("t", [
			created("t"),
			g,
			started(),
			worked,
			{ type: "change", hasChange: true, head: "h", uncommittedDigest: null },
			{ type: "checks", exit: { code: 0 } },
			unreadable,
			ended("completed"),
		]);
		for (const r of [beforeChecks, afterChecks])
			expect(classify(r, [])).toEqual({ kind: "rerun", reason: "change-unreadable" });
	});
});

describe("scanAttempts and summarize", () => {
	it("finds the pilot's attempts by task and start time, and summarizes one", () => {
		const root = tmpDir();
		const write = (id: string, events: Record<string, unknown>[]) => {
			mkdirSync(join(root, id), { recursive: true });
			writeFileSync(join(root, id, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
		};
		write("01JOLD", [{ type: "created", at: "2026-10-01T00:00:00Z", item: { ref: "p-1" } }]);
		write("01JNEW", [
			{ type: "created", at: "2026-10-16T00:00:00Z", item: { ref: "p-1" } },
			{ type: "preflight", at: "2026-10-16T00:00:01Z", ...grant(W, 1) },
			{
				type: "workspace",
				at: "2026-10-16T00:00:02Z",
				path: "/w",
				name: "band-x",
				branch: "band/p-1-x",
				branchPoint: "abc",
			},
			{
				type: "runtime-started",
				at: "2026-10-16T00:00:03Z",
				model: W,
				usdEnforced: true,
				thinkingLevel: "high",
				sessionFile: "/s",
			},
			{
				type: "runtime-ended",
				at: "2026-10-16T00:10:00Z",
				stop: "limit:usd",
				usage: { tokens: 50, usd: 1.01 },
				overshoot: { usd: 0.01 },
			},
			{ type: "checks", at: "2026-10-16T00:11:00Z", exit: { code: 0 } },
			{ type: "review-started", at: "2026-10-16T00:11:01Z", model: "rev/m", thinkingLevel: "high" },
			{
				type: "review",
				at: "2026-10-16T00:12:00Z",
				ok: true,
				findings: [{ severity: "Minor" }, { severity: "Important" }],
				usage: { tokens: 3, usd: 0.2 },
			},
			{
				type: "verdict",
				at: "2026-10-16T00:12:01Z",
				outcome: "not-passed",
				reasons: ["review: Important"],
				judges: [],
			},
			{ type: "ended", at: "2026-10-16T00:12:02Z", reason: "limit" },
		]);
		write("01JELSE", [{ type: "created", at: "2026-10-16T00:00:00Z", item: { ref: "q-2" } }]);
		const found = scanAttempts(root, new Set(["p-1"]), "2026-10-15T00:00:00Z");
		expect(found.map((r) => r.id)).toEqual(["01JNEW"]);
		expect(summarize(found[0])).toMatchObject({
			model: W,
			thinking: "high",
			end: "limit",
			review: "judged",
			reviewerPass: false,
			reviewer: { P1: 0, P2: 1, P3: 1 },
			unverified: 0,
			reviewerModel: "rev/m",
			reviewerThinking: "high",
			workerStop: "limit:usd",
			uncommitted: null,
			checksExit: 0,
			tokens: 50,
			usd: 1.01,
			limitUsd: true,
			wallSeconds: 722,
			base: "abc",
			charges: { worker: 1.01, reviewer: 0.2 },
		});
	});
	it("fails loudly on an unreadable attempt log", () => {
		const root = tmpDir();
		mkdirSync(join(root, "01JBAD"));
		writeFileSync(join(root, "01JBAD", "events.jsonl"), "{not json}\n");
		expect(() => scanAttempts(root, new Set(["p-1"]), "2026-10-15T00:00:00Z")).toThrow(/01JBAD/);
	});
});

describe("reviewRecord", () => {
	it("reads the last ok review through storedLevel and defaults unverified to empty", () => {
		const f = (severity: string) => ({ severity, file: "a", line: 1, summary: "s", fix: "f" });
		const r = rec("p-1", [
			created("p-1"),
			{ type: "review", ok: true, findings: [f("Important")] },
			{ type: "review", ok: false, reason: "x" },
		]);
		expect(reviewRecord(r)).toMatchObject({ findings: [{ severity: "P2" }], unverified: [] });
		const u = { requirement: "r", evidence: "e" };
		const r2 = rec("p-1", [created("p-1"), { type: "review", ok: true, findings: [f("P3")], unverified: [u] }]);
		expect(reviewRecord(r2)).toMatchObject({ findings: [{ severity: "P3" }], unverified: [u] });
		expect(reviewRecord(rec("p-1", [created("p-1")]))).toBeNull();
	});
	it("summarizes a review that was not reached with no reviewer counts", () => {
		const s = summarize(rec("p-1", [created("p-1")]));
		expect(s).toMatchObject({ review: "not-reached", reviewer: null, unverified: null, reviewerThinking: null });
	});
	it("reads uncommitted from the last change event, preferring change-after-checks", () => {
		const s = summarize(
			rec("p-1", [
				created("p-1"),
				{ type: "change", uncommittedDigest: null, hasChange: true },
				{ type: "change-after-checks", uncommittedDigest: "abc", hasChange: false },
			]),
		);
		expect(s.uncommitted).toBe(true);
		expect(s.hasChange).toBe(false);
		expect(summarize(rec("p-1", [created("p-1")])).hasChange).toBeNull();
		expect(summarize(rec("p-1", [created("p-1"), { type: "change", uncommittedDigest: null }])).uncommitted).toBe(
			false,
		);
		// A snapshot band could not take records nothing about the change.
		const failed = summarize(rec("p-1", [created("p-1"), { type: "change", ok: false, detail: "git failed" }]));
		expect([failed.hasChange, failed.uncommitted]).toEqual([null, null]);
	});
});

describe("usage completeness in summaries", () => {
	const record = (ended: Record<string, unknown>): AttemptRecord => ({
		id: "01JX",
		task: "p-1",
		dir: "/attempt",
		createdAt: "2026-10-16T00:00:00Z",
		events: [
			{ type: "preflight", at: "2026-10-16T00:00:01Z", ...grant(W, 1) },
			{ type: "runtime-started", at: "2026-10-16T00:00:02Z", model: W, usdEnforced: true },
			{ type: "runtime-ended", at: "2026-10-16T00:00:03Z", ...ended },
		],
	});
	it("reads an old record's completeness as unknown and keeps its charge", () => {
		const s = summarize(record({ stop: "settled", usage: { tokens: 9, usd: 0.1 } }));
		expect(s).toMatchObject({ usageComplete: null, tokens: 9, charges: { worker: 0.1, reviewer: 0 } });
	});
	it("marks an aborted zero incomplete without changing the reported charge", () => {
		const s = summarize(record({ stop: "cancelled", usage: { tokens: 0, usd: 0 }, usageComplete: false }));
		expect(s).toMatchObject({ usageComplete: false, tokens: 0, charges: { worker: 0, reviewer: 0 } });
	});
});
