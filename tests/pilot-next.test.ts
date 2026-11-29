import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type AttemptNote,
	type Manifest,
	type Model,
	type PilotTask,
	WORKERS,
	loadManifest,
	newManifest,
	order,
	saveManifest,
} from "../scripts/pilot/manifest.ts";
import { countedFor, discardCommands, handback, observed, planNext, repairNeeded } from "../scripts/pilot/next.ts";
import { type Auditor, auditAttempt, reconcile } from "../scripts/pilot/reconcile.ts";
import { type AttemptRecord, charges, classify } from "../scripts/pilot/records.ts";
import { goalAndAcceptance, workerBrief } from "../src/adapters/tasks/brief.ts";
import { tmpDir } from "./helpers/tmp.ts";

const locations = { projects: { p: "/r" }, state: "/s", home: "/h" };
const snap = { title: "Fix", body: "Done: ok" };
let n = 0;
const event = (r: AttemptRecord, type: string) => {
	const e = r.events.find((e) => e.type === type);
	assert(e);
	return e;
};
type Over = { usd?: number; branchPoint?: string; end?: string; stop?: string; reasons?: string[] };
function rec(task: string, model: Model, o: Over = {}): AttemptRecord {
	n++;
	const at = new Date(Date.UTC(2026, 9, 16, 0, n)).toISOString();
	const events: AttemptRecord["events"] = [
		{ type: "created", at, item: { ref: task }, request: { overrides: { model } } },
		{
			type: "preflight",
			at,
			ok: true,
			grant: { worker: { id: model }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } },
		},
		{
			type: "workspace",
			at,
			path: `/r/.worktrees/band-${n}`,
			name: `band-${n}`,
			branch: `band/${task}-${n}`,
			branchPoint: o.branchPoint ?? "base0",
		},
		{ type: "runtime-started", at, model, usdEnforced: true },
		{ type: "runtime-ended", at, stop: o.stop ?? "settled", usage: { tokens: 5, usd: o.usd ?? 0.1 } },
		{ type: "verdict", at, outcome: "passed", reasons: o.reasons ?? [], judges: [] },
		{ type: "ended", at, reason: o.end ?? "completed" },
	];
	return { id: `01J${String(n).padStart(23, "0")}`, dir: "/x", task, createdAt: at, events };
}
function gateRefusal(): AttemptRecord {
	const r = rec("p-1", WORKERS[1], { end: "refused-at-start" });
	r.events = r.events.filter((e) => ["created", "preflight", "ended"].includes(e.type));
	r.events.splice(-1, 0, {
		type: "eligibility",
		at: r.createdAt,
		ok: false,
		check: "gate-starts-own-scope",
		detail: "just --dry-run gate names host-budget",
	});
	return r;
}
const note = (r: AttemptRecord, over: Partial<AttemptNote> = {}): AttemptNote => ({
	attemptId: r.id,
	task: r.task,
	model: "m",
	audit: { verdictSeen: [], namesSeen: [] },
	instructions: { worker: true, reviewer: true },
	inclusion: null,
	repair: null,
	...over,
});
const task = (over: Partial<PilotTask> = {}): PilotTask => ({
	id: "p-1",
	project: "p",
	root: "/r",
	row: 0,
	snapshot: snap,
	admittedAt: "t",
	base: null,
	labels: null,
	judgment: null,
	left: null,
	handbackAt: null,
	replaces: null,
	...over,
});
function manifest(): Manifest {
	const m = newManifest(1, new Date("2026-10-15T00:00:00Z"));
	m.approvedAt = "2026-10-15T01:00:00Z";
	m.candidates = Array.from({ length: 12 }, (_, i) => `p-${i + 1}`).map((id) => ({
		id,
		project: "p",
		root: "/r",
		title: id,
		complexity: "low",
		excluded: null,
		screen: { ok: true, reason: "fine" },
		baseline: { ok: true, detail: "gate passed", retained: null },
	}));
	return m;
}
const live = () => snap;
const plan = (m: Manifest, records: AttemptRecord[], spent = 0) =>
	planNext({ m, records, spent, bandBin: "/c/bin/band", live });
const okAudit: Auditor = (r) => note(r);
const now = new Date("2026-10-16T12:00:00Z");
/** Records already reconciled, as every CLI command leaves them. */
const settled = (m: Manifest, records: AttemptRecord[]) => {
	reconcile(m, records, okAudit, now);
	return records;
};

describe("reconcile", () => {
	it("recovers the first attempt's branch point and missing notes after the operator died before saving", () => {
		const m = manifest();
		m.tasks.push(task());
		const first = rec("p-1", order(0)[0], { branchPoint: "first-point" });
		// Saved state is as if `next --run` died after band returned: no base, no note.
		expect(plan(m, [first])).toMatchObject({ kind: "refuse", detail: expect.stringMatching(/reconcile/) });
		const r = reconcile(m, [first], okAudit, now);
		expect(r).toEqual({ changed: true, missing: [] });
		expect(m.tasks[0].base).toBe("first-point");
		expect(m.attempts.map((a) => a.attemptId)).toEqual([first.id]);
		const next = plan(m, [first]);
		expect(next).toMatchObject({ kind: "refuse", detail: expect.stringContaining("retry-authorization-required") });
		expect(reconcile(m, [first], okAudit, now)).toEqual({ changed: false, missing: [] });
	});
	it("names attempts whose evidence is unavailable, and planning refuses until they are audited", () => {
		const m = manifest();
		m.tasks.push(task());
		const first = rec("p-1", order(0)[0]);
		expect(reconcile(m, [first], () => null, now)).toEqual({ changed: true, missing: [first.id] });
		expect(plan(m, [first])).toMatchObject({ kind: "refuse", detail: expect.stringMatching(first.id) });
	});
	it("stops a set whose worker or reviewer prompt differed from the snapshot", () => {
		const m = manifest();
		m.tasks.push(task());
		const first = rec("p-1", order(0)[0]);
		reconcile(m, [first], (r) => note(r, { instructions: { worker: true, reviewer: false } }), now);
		expect(m.tasks[0].left).toEqual({ reason: "instructions changed", at: now.toISOString() });
	});
});

describe("auditAttempt", () => {
	const withSession = (r: AttemptRecord, lines: unknown[] | null): AttemptRecord => {
		const dir = tmpDir();
		const events = r.events.map((e) => ({ ...e }));
		if (lines) {
			mkdirSync(join(dir, "sessions", "worker"), { recursive: true });
			const file = join(dir, "sessions", "worker", "s.jsonl");
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			const rs = events.find((e) => e.type === "runtime-started") as Record<string, unknown>;
			rs.sessionFile = file;
		}
		return { ...r, dir, events };
	};
	const unprompted = () => {
		const r = rec("p-1", WORKERS[0]);
		(r.events.find((e) => e.type === "runtime-started") as Record<string, unknown>).model = "other/model";
		return r;
	};
	it("needs no brief from a worker band never prompted, with or without a session file, and the set stays open", () => {
		for (const r of [
			withSession(unprompted(), null),
			withSession(unprompted(), [{ type: "session", version: 3, id: "s" }]),
		]) {
			expect(auditAttempt(r, [], snap)).toMatchObject({ audit: null, instructions: { worker: null, reviewer: null } });
			const m = manifest();
			m.tasks.push(task());
			expect(reconcile(m, [r], auditAttempt, now)).toMatchObject({ missing: [] });
			expect(m.tasks[0].left).toBeNull();
		}
	});
	it("checks a prompted worker's brief and names what it saw of earlier attempts", () => {
		const earlier = rec("p-1", WORKERS[1]);
		const { goal, acceptance } = goalAndAcceptance(snap);
		const brief = workerBrief({
			fix: null,
			taskId: "p-1",
			goal,
			acceptance,
			gate: "just gate",
			worktree: "/w",
			branch: "band/p-1-x",
			profile: null,
		});
		const branch = event(earlier, "workspace").branch;
		assert.equal(typeof branch, "string");
		const r = withSession(rec("p-1", WORKERS[0]), [
			{ type: "message", message: { role: "user", content: brief } },
			{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: `  ${branch}` }] } },
		]);
		expect(auditAttempt(r, [earlier], snap)).toMatchObject({
			instructions: { worker: true, reviewer: null },
			audit: { namesSeen: [`  ${branch}`] },
		});
		expect(auditAttempt(withSession(rec("p-1", WORKERS[0]), null), [], snap)).toBeNull();
	});
});

describe("planNext", () => {
	it("refuses before approval and while an attempt is unfinished", () => {
		const m = manifest();
		m.approvedAt = null;
		expect(plan(m, [])).toMatchObject({ kind: "refuse" });
		const m2 = manifest();
		m2.tasks.push(task());
		const r = rec("p-1", WORKERS[0]);
		r.events = r.events.filter((e) => e.type !== "ended");
		expect(plan(m2, [r])).toMatchObject({ kind: "refuse", detail: expect.stringMatching(/band recover/) });
	});
	it("admits the next screened candidate and requires authority before suggesting its second model", () => {
		const m = manifest();
		expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-1", row: 0, replaces: null });
		m.tasks.push(task());
		const first = plan(m, []);
		expect(first.kind === "attempt" && first.argv).toEqual([
			"/c/bin/band",
			"run",
			"p-1",
			"--model",
			order(0)[0],
			"--max-usd",
			"1",
		]);
		const second = plan(m, settled(m, [rec("p-1", order(0)[0])]));
		expect(second).toMatchObject({ kind: "refuse", detail: expect.stringContaining("retry-authorization-required") });
	});
	it("preserves the scored first-run review mode without authorizing later comparisons", () => {
		for (const scoring of [undefined, "severity"] as const) {
			const m = manifest();
			m.round = 2;
			m.scoring = scoring;
			m.tasks.push(task());
			const tail = scoring ? ["--review", "any-change"] : [];
			const step = plan(m, []);
			expect(step.kind === "attempt" && step.argv).toEqual([
				"/c/bin/band",
				"run",
				"p-1",
				"--model",
				order(0)[0],
				"--max-usd",
				"1",
				...tail,
			]);
			expect(plan(m, settled(m, [rec("p-1", order(0)[0])]))).toMatchObject({
				kind: "refuse",
				detail: expect.stringContaining("retry-authorization-required"),
			});
		}
	});
	it("asks for review once all four counted, and starts nothing else until the set is judged", () => {
		const m = manifest();
		m.tasks.push(task());
		const all = settled(
			m,
			order(0).map((model) => rec("p-1", model)),
		);
		expect(plan(m, all)).toEqual({ kind: "review", task: "p-1" });
		m.tasks[0].judgment = { mergeable: { A: true, B: false, C: false, D: false }, merged: "A", note: null, at: "t" };
		expect(plan(m, all)).toEqual({ kind: "admit", candidate: "p-2", row: 1, replaces: null });
	});
	it("on a scored round, waits for adjudication after the blind call before admitting or finishing", () => {
		const m = manifest();
		m.round = 2;
		m.scoring = "severity";
		const ids = Array.from({ length: 8 }, (_, i) => `p-${i + 1}`);
		m.tasks.push(...ids.map((id, row) => task({ id, row })));
		const all = settled(
			m,
			ids.flatMap((id, row) => order(row).map((model) => rec(id, model))),
		);
		const blind = { mergeable: { A: true, B: false, C: false, D: false }, merged: null, note: null, at: "t" };
		m.tasks[0].judgment = { ...blind, scores: {}, drafted: null };
		m.tasks[0].adjudication = null;
		expect(plan(m, all)).toEqual({ kind: "adjudicate", task: "p-1" });
		m.tasks[0].adjudication = { at: "t", drafted: null, labels: {} };
		expect(plan(m, all)).toEqual({ kind: "review", task: "p-2" });
		for (const t of m.tasks) {
			t.judgment = { ...blind, scores: {}, drafted: null };
			t.adjudication = null;
		}
		expect(plan(m, all)).toEqual({ kind: "adjudicate", task: "p-1" });
		for (const t of m.tasks.slice(0, 7)) t.adjudication = { at: "t", drafted: null, labels: {} };
		expect(plan(m, all)).toEqual({ kind: "adjudicate", task: "p-8" });
		m.tasks[7].adjudication = { at: "t", drafted: null, labels: {} };
		expect(plan(m, all)).toEqual({ kind: "done", detail: "8 sets judged" });
	});
	it("stops a set whose live instructions changed, before printing any command", () => {
		const m = manifest();
		m.tasks.push(task());
		expect(
			planNext({ m, records: [], spent: 0, bandBin: "/c", live: () => ({ title: "Fix", body: "Done: changed" }) }),
		).toEqual({ kind: "instructions-changed", task: "p-1" });
	});
	it("cuts a set short when an attempt no longer fits, and finishes when no task fits", () => {
		const m = manifest();
		m.tasks.push(task());
		expect(plan(m, [], 12.8)).toMatchObject({ kind: "cut-short", task: "p-1" });
		expect(plan(manifest(), [], 7)).toMatchObject({ kind: "done" });
	});
	it("replaces a task whose baseline gate or tree check failed, and requires repair for other workspace failures", () => {
		const red = (step: string): AttemptRecord => ({
			id: `01JRED${step}`,
			dir: "/x",
			task: "p-1",
			createdAt: "2026-10-16T00:00:00Z",
			events: [
				{ type: "created", at: "2026-10-16T00:00:00Z", item: { ref: "p-1" } },
				{ type: "baseline", at: "2026-10-16T00:00:01Z", ok: false, step },
				{ type: "ended", at: "2026-10-16T00:00:02Z", reason: "workspace-failed" },
			],
		});
		for (const step of ["baseline", "tree-eligibility"]) {
			const m = manifest();
			m.tasks.push(task());
			expect(plan(m, settled(m, [red(step)]))).toMatchObject({ kind: "replace", task: "p-1" });
		}
		const m = manifest();
		m.tasks.push(task());
		expect(plan(m, settled(m, [red("setup")]))).toMatchObject({
			kind: "refuse",
			detail: expect.stringMatching(/repair/),
		});
	});
	it("replaces an unprompted gate-starts-own-scope refusal through persisted manual handback", () => {
		const m = manifest();
		m.tasks.push(task({ row: 2 }));
		const earlier = rec("p-1", WORKERS[0], { usd: 0.2 });
		const refused = gateRefusal();
		const records = settled(m, [earlier, refused]);
		expect(classify(refused, [])).toEqual({ kind: "rerun", reason: "no-verdict" });
		expect(charges(refused)).toEqual({ worker: 0, reviewer: 0 });
		expect(countedFor("p-1", records).size).toBe(1);
		expect(repairNeeded(refused)).toBeNull();
		const file = join(tmpDir(), "round.json");
		saveManifest(file, m, locations);
		const restored = loadManifest(file, locations);
		const step = plan(restored, records, 0.2);
		expect(step).toMatchObject({
			kind: "replace",
			task: "p-1",
			detail: expect.stringContaining("gate-starts-own-scope"),
		});
		assert(step.kind === "replace");
		restored.tasks[0].left = { reason: `replaced: ${step.detail}`, at: now.toISOString() };
		saveManifest(file, restored, locations);
		const stopped = loadManifest(file, locations);
		expect(stopped.tasks[0].judgment).toBeNull();
		expect(plan(stopped, records, 0.2)).toEqual({
			kind: "handback",
			task: "p-1",
			commands: handback(stopped.tasks[0], records),
		});
		expect(observed(stopped, records).get(WORKERS[0])).toEqual([0.2]);
		stopped.tasks[0].handbackAt = now.toISOString();
		expect(plan(stopped, records, 0.2)).toEqual({ kind: "admit", candidate: "p-9", row: 2, replaces: "p-1" });
	});
	it.each([
		"absent",
		"true",
		"not-ready",
		"prompted",
		"model-mismatch",
		"pricing-unavailable",
		"workspace",
		"runtime-ended",
		"usage",
		"verdict",
		"review-started",
		"review",
		"cancelled",
		"completed",
	])("does not replace a gate refusal with %s evidence", (fault) => {
		const r = gateRefusal();
		if (fault === "absent") r.events = r.events.filter((e) => e.type !== "eligibility");
		else if (fault === "true") event(r, "eligibility").ok = true;
		else if (fault === "not-ready") event(r, "eligibility").check = "not-ready";
		else if (["prompted", "model-mismatch", "pricing-unavailable"].includes(fault)) {
			r.events.splice(-1, 0, {
				type: "runtime-started",
				at: r.createdAt,
				model: fault === "model-mismatch" ? "wrong/model" : WORKERS[1],
				usdEnforced: fault === "pricing-unavailable" ? null : true,
			});
		} else if (["cancelled", "completed"].includes(fault)) event(r, "ended").reason = fault;
		else r.events.splice(-1, 0, { type: fault, at: r.createdAt });
		const m = manifest();
		m.tasks.push(task());
		expect(plan(m, settled(m, [r])).kind).not.toBe("replace");
		if (!["cancelled", "completed"].includes(fault)) expect(repairNeeded(r)).not.toBeNull();
	});
	it("gives a replacement the row of the task it replaces", () => {
		const m = manifest();
		m.tasks.push(task({ left: { reason: "replaced: baseline failed", at: "t" }, handbackAt: "ack" }));
		expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-9", row: 0, replaces: "p-1" });
	});
});

describe("observed", () => {
	it("expects from every charged attempt of a model, reruns and stopped sets included", () => {
		const m = manifest();
		m.tasks.push(task({ left: { reason: "cut short", at: "t" } }));
		const cancelled = rec("p-1", WORKERS[0], { usd: 1, stop: "cancelled", reasons: ["cancelled"], end: "cancelled" });
		const ok = rec("p-1", WORKERS[0], { usd: 0.1 });
		expect(observed(m, [cancelled, ok]).get(WORKERS[0])).toEqual([1, 0.1]);
	});
});

describe("handback and discard", () => {
	it("names the tasks commands and the worktree removal, never running them", () => {
		const r = rec("p-1", WORKERS[0]);
		const cmds = handback(task(), [r]);
		expect(cmds.slice(0, 2)).toEqual(["tasks -C '/r' start 'p-1'", "tasks -C '/r' edit 'p-1' --status todo"]);
		expect(cmds.slice(2)).toEqual(discardCommands("/r", { path: `/r/.worktrees/band-${n}`, branch: `band/p-1-${n}` }));
		const cleanup = discardCommands("/r", { path: "/r/.worktrees/band-x", branch: "band/p-1-x" });
		expect(cleanup.join("\n")).toMatch(/status --ignored --porcelain/);
		expect(cleanup.join("\n")).toMatch(/tt-report/);
		expect(cleanup.join("\n")).toMatch(/readlink -f/);
		expect(cleanup.join("\n")).toMatch(/submodule status --recursive/);
		expect(cleanup.slice(-3)).toEqual([
			"git -C '/r' worktree unlock '/r/.worktrees/band-x'",
			"git -C '/r' worktree remove '/r/.worktrees/band-x'",
			"git -C '/r' branch -D -- 'band/p-1-x'",
		]);
	});
});

describe("crash recovery and acknowledgments", () => {
	it("uses chronological records for the base, audit exposure and first counted attempt", () => {
		const m = manifest();
		m.tasks.push(task());
		const first = rec("p-1", WORKERS[0], { branchPoint: "first" });
		const later = rec("p-1", WORKERS[0], { branchPoint: "later" });
		const audited: string[][] = [];
		reconcile(
			m,
			[later, first],
			(r, earlier) => {
				audited.push(earlier.map((e) => e.id));
				return note(r);
			},
			now,
		);
		expect(m.tasks[0].base).toBe("first");
		expect(audited).toEqual([[], [first.id]]);
		expect(countedFor("p-1", [later, first]).get(WORKERS[0])?.id).toBe(first.id);
	});
	it.each(["instructions changed", "cut short", "replaced: baseline failed"])(
		"keeps %s pending across save/restart until handback is acknowledged",
		(reason) => {
			const m = manifest();
			m.tasks.push(task({ left: { reason, at: now.toISOString() } }));
			const r = rec("p-1", WORKERS[0]);
			settled(m, [r]);
			const file = join(tmpDir(), "round.json");
			saveManifest(file, m, locations);
			const restored = loadManifest(file, locations);
			expect(plan(restored, [r])).toEqual({
				kind: "handback",
				task: "p-1",
				commands: handback(restored.tasks[0], [r]),
			});
			restored.tasks[0].handbackAt = now.toISOString();
			expect(plan(restored, [r])).toMatchObject({
				kind: "admit",
				candidate: reason.startsWith("replaced:") ? "p-9" : "p-2",
				row: reason.startsWith("replaced:") ? 0 : 1,
			});
			expect(reconcile(restored, [r], okAudit, now)).toEqual({ changed: false, missing: [] });
		},
	);
	it("reconstructs a pending handback when reconciliation itself discovers changed instructions", () => {
		const m = manifest();
		m.tasks.push(task());
		const r = rec("p-1", WORKERS[0]);
		reconcile(m, [r], (a) => note(a, { instructions: { worker: false, reviewer: null } }), now);
		expect(plan(m, [r])).toMatchObject({ kind: "handback", task: "p-1" });
	});
	it.each(["refused-at-start", "workspace-failed", "model-mismatch", "pricing-unavailable"])(
		"blocks %s through restart until that attempt's repair is explicitly acknowledged",
		(fault) => {
			const m = manifest();
			m.tasks.push(task());
			const r = rec("p-1", WORKERS[0]);
			if (fault === "model-mismatch") event(r, "runtime-started").model = "wrong/model";
			else if (fault === "pricing-unavailable") event(r, "runtime-started").usdEnforced = null;
			else {
				r.events = r.events.filter((e) => ["created", "ended"].includes(e.type));
				event(r, "ended").reason = fault;
			}
			settled(m, [r]);
			expect(repairNeeded(r)).not.toBeNull();
			const file = join(tmpDir(), "round.json");
			saveManifest(file, m, locations);
			const restored = loadManifest(file, locations);
			expect(plan(restored, [r])).toMatchObject({ kind: "refuse", detail: expect.stringContaining(r.id) });
			restored.attempts[0].repair = { at: now.toISOString(), reason: "corrected the configuration" };
			expect(plan(restored, [r])).toMatchObject(
				["model-mismatch", "pricing-unavailable"].includes(fault)
					? { kind: "refuse", detail: expect.stringContaining("retry-authorization-required") }
					: { kind: "attempt", model: WORKERS[0] },
			);
			const again = { ...r, id: `${r.id}again`, createdAt: "2027-01-01T00:00:00Z" };
			settled(restored, [r, again]);
			expect(plan(restored, [r, again])).toMatchObject({ kind: "refuse", detail: expect.stringContaining(again.id) });
		},
	);
	it("stops for repair on an unreadable change snapshot instead of offering a set judge must refuse", () => {
		const m = manifest();
		m.tasks.push(task());
		const records = order(0).map((model) => rec("p-1", model));
		expect(plan(m, settled(m, records))).toEqual({ kind: "review", task: "p-1" });
		const broken = records[1];
		Object.assign(event(broken, "verdict"), {
			outcome: "not-passed",
			reasons: ["change unreadable: git add -A: exit 128"],
		});
		expect(countedFor("p-1", records).has(order(0)[1])).toBe(false);
		expect(repairNeeded(broken)).toMatch(/change snapshot unreadable/);
		expect(plan(m, records)).toMatchObject({ kind: "refuse", detail: expect.stringContaining(broken.id) });
		const ack = m.attempts.find((a) => a.attemptId === broken.id);
		assert(ack);
		ack.repair = { at: now.toISOString(), reason: "fixed git" };
		expect(plan(m, records)).toMatchObject({
			kind: "refuse",
			detail: expect.stringContaining("retry-authorization-required"),
		});
	});
	it("does not let a later unrelated attempt hide an unresolved repair", () => {
		const m = manifest();
		m.tasks.push(task());
		const broken = rec("p-1", WORKERS[0]);
		event(broken, "runtime-started").model = "wrong/model";
		const later = rec("p-1", WORKERS[1]);
		const records = settled(m, [broken, later]);
		expect(plan(m, records)).toMatchObject({ kind: "refuse", detail: expect.stringContaining(broken.id) });
	});
	it("keeps cancellations and interrupted touched records behind retry authorization without a repair gate", () => {
		for (const end of ["cancelled", "interrupted", "report-failed"]) {
			const m = manifest();
			m.tasks.push(task());
			const r = rec("p-1", WORKERS[0], { end });
			r.events = r.events.filter((e) => e.type !== "verdict");
			expect(repairNeeded(r)).toBeNull();
			expect(plan(m, settled(m, [r]))).toMatchObject({
				kind: "refuse",
				detail: expect.stringContaining("retry-authorization-required"),
			});
		}
	});
	it("preserves pre-usage scoring exclusions while requiring retry authority", () => {
		const m = manifest();
		m.tasks.push(task());
		const errors = [rec("p-1", WORKERS[0], { stop: "errored" }), rec("p-1", WORKERS[0], { stop: "errored" })];
		for (const r of errors) event(r, "runtime-ended").usage = { tokens: 0, usd: 0 };
		expect(repairNeeded(errors[0])).toBeNull();
		expect(plan(m, settled(m, errors.slice(0, 1)))).toMatchObject({
			kind: "refuse",
			detail: expect.stringContaining("retry-authorization-required"),
		});
		expect(countedFor("p-1", errors).get(WORKERS[0])?.id).toBe(errors[1].id);
		expect(plan(m, settled(m, errors))).toMatchObject({
			kind: "refuse",
			detail: expect.stringContaining("retry-authorization-required"),
		});
	});
	it("counts a verdict after recovery except when cancellation evidence remains", () => {
		for (const cancelled of [false, true]) {
			const m = manifest();
			m.tasks.push(task());
			const r = rec("p-1", WORKERS[0], { end: "interrupted", stop: cancelled ? "cancelled" : "settled" });
			expect(countedFor("p-1", [r]).has(WORKERS[0])).toBe(!cancelled);
			expect(plan(m, settled(m, [r]))).toMatchObject({
				kind: "refuse",
				detail: expect.stringContaining("retry-authorization-required"),
			});
		}
	});
});

describe("missing prompt evidence", () => {
	it.each(["worker", "review"] as const)(
		"refuses a present %s session without its prompt instead of marking instructions changed",
		(role) => {
			const m = manifest();
			m.tasks.push(task());
			const r = rec("p-1", WORKERS[0]);
			r.dir = tmpDir();
			const { goal, acceptance } = goalAndAcceptance(snap);
			const brief = workerBrief({
				fix: null,
				taskId: "p-1",
				goal,
				acceptance,
				gate: "just gate",
				worktree: "/w",
				branch: "band/p-1-x",
				profile: null,
			});
			mkdirSync(join(r.dir, "sessions", "worker"), { recursive: true });
			writeFileSync(
				join(r.dir, "sessions", "worker", "s.jsonl"),
				`${JSON.stringify(
					role === "worker" ? { type: "session" } : { type: "message", message: { role: "user", content: brief } },
				)}\n`,
			);
			if (role === "review") {
				r.events.splice(-1, 0, { type: "review-started", at: r.createdAt });
				mkdirSync(join(r.dir, "sessions", "review"), { recursive: true });
				writeFileSync(join(r.dir, "sessions", "review", "s.jsonl"), '{"type":"session"}\n');
			}
			expect(reconcile(m, [r], auditAttempt, now).missing).toEqual([r.id]);
			expect(m.tasks[0].left).toBeNull();
			expect(plan(m, [r])).toMatchObject({ kind: "refuse", detail: expect.stringContaining(r.id) });
		},
	);
});

describe("cleanup shell arguments", () => {
	it("quotes paths, task ids and branches so metacharacters are passed literally", async () => {
		const { execFileSync } = await import("node:child_process");
		const root = "/r spaces/$(printf injected)'";
		const path = `${root}/.worktrees/a; false`;
		const branch = "band/it's-$HOME-`false`";
		const commands = discardCommands(root, { path, branch });
		// Stub the command boundary: parse the emitted shell without touching any worktree.
		const prologue = 'git() { printf "%s\\0" "$@"; }; tasks() { printf "%s\\0" "$@"; }; ';
		const args = (command: string) =>
			execFileSync("sh", ["-c", prologue + command])
				.toString()
				.split("\0")
				.slice(0, -1);
		expect(args(commands[commands.length - 3])).toEqual(["-C", root, "worktree", "unlock", path]);
		expect(args(commands[commands.length - 2])).toEqual(["-C", root, "worktree", "remove", path]);
		expect(args(commands[commands.length - 1])).toEqual(["-C", root, "branch", "-D", "--", branch]);
		const returned = handback(task({ root, id: "p-1; false" }), []);
		expect(args(returned[0])).toEqual(["-C", root, "start", "p-1; false"]);
		expect(args(returned[1])).toEqual(["-C", root, "edit", "p-1; false", "--status", "todo"]);
	});
});

it("takes reserves for replacement chains and returns to the remaining selected slots", () => {
	const m = manifest();
	const left = { reason: "replaced: baseline failed", at: "t" };
	const judgment = { mergeable: { A: true }, merged: null, note: null, at: "t" };
	m.tasks.push(task({ left, handbackAt: "ack" }));
	expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-9", row: 0, replaces: "p-1" });
	m.tasks.push(task({ id: "p-9", row: 0, replaces: "p-1", left, handbackAt: "ack" }));
	expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-10", row: 0, replaces: "p-9" });
	m.tasks.push(task({ id: "p-10", row: 0, replaces: "p-9", judgment }));
	expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-2", row: 1, replaces: null });
	m.tasks.push(task({ id: "p-2", row: 1, judgment }));
	expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-3", row: 2, replaces: null });
	m.tasks.push(task({ id: "p-3", row: 2, left, handbackAt: "ack" }));
	expect(plan(m, [])).toEqual({ kind: "admit", candidate: "p-11", row: 2, replaces: "p-3" });
});

it("stops when all approved reserves are consumed instead of replacing from selected tasks", () => {
	const m = manifest();
	const ids = ["p-1", "p-9", "p-10", "p-11", "p-12"];
	m.tasks = ids.map((id, i) =>
		task({
			id,
			row: 0,
			replaces: i ? ids[i - 1] : null,
			left: { reason: "replaced: baseline failed", at: "t" },
			handbackAt: "ack",
		}),
	);
	expect(plan(m, [])).toEqual({ kind: "done", detail: "no approved reserve left" });
});

it("does not use reserves as extra selected slots after a set leaves without replacement", () => {
	const m = manifest();
	m.tasks = Array.from({ length: 8 }, (_, i) =>
		task({ id: `p-${i + 1}`, row: i, left: { reason: "instructions changed", at: "t" }, handbackAt: "ack" }),
	);
	expect(plan(m, [])).toEqual({ kind: "done", detail: "no selected candidate left" });
});

it.each(["claimed", "reported", "uncertain", "workspace", "runtime"])(
	"requires explicit retry authorization for %s history even after pilot repair",
	(history) => {
		const m = manifest();
		m.tasks.push(task({ base: "base0" }));
		const r = rec("p-1", WORKERS[0]);
		r.events = r.events.filter((e) => ["created", "preflight", "ended"].includes(e.type));
		if (history === "claimed" || history === "reported") r.events.splice(-1, 0, { type: history, at: r.createdAt });
		if (history === "runtime") r.events.splice(-1, 0, { type: "runtime-started", at: r.createdAt });
		if (history === "uncertain") r.events.splice(-1, 0, { type: "claiming", at: r.createdAt });
		if (history === "workspace") r.events.splice(-1, 0, { type: "workspace", at: r.createdAt, branchPoint: "base0" });
		settled(m, [r]);
		m.attempts[0].repair = { at: "now", reason: "fixed configuration" };
		expect(plan(m, [r])).toMatchObject({
			kind: "refuse",
			detail: expect.stringContaining("retry-authorization-required"),
		});
	},
);

it("preserves first runs and never-touched preclaim retry suggestions", () => {
	const m = manifest();
	m.tasks.push(task());
	expect(plan(m, [])).toMatchObject({ kind: "attempt" });
	const r = rec("p-1", WORKERS[0]);
	r.events = r.events.filter((e) => ["created", "preflight", "ended"].includes(e.type));
	settled(m, [r]);
	expect(plan(m, [r])).toMatchObject({ kind: "attempt", model: WORKERS[0] });
	r.events.splice(-1, 0, { type: "claiming", at: r.createdAt }, { type: "claim-refused", at: r.createdAt });
	expect(plan(m, [r])).toMatchObject({ kind: "attempt", model: WORKERS[0] });
});
