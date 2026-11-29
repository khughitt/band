import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claimTask } from "../src/adapters/tasks/claim.ts";
import { interruptedNote, verdictNote } from "../src/adapters/tasks/notes.ts";
import { recoverTask } from "../src/adapters/tasks/recover.ts";
import { publishSourceDecision } from "../src/adapters/tasks/resolution.ts";
import { classifySourceNotes, readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import { createAttempt, openLocked, setState, unfinishedIds } from "../src/attempts.ts";
import { bandEnv } from "../src/environment.ts";
import type { BandEvent } from "../src/events.ts";
import * as locks from "../src/lock.ts";
import { recoverAll, recoverItem, recoverOne, userFileChanges } from "../src/recovery.ts";
import { renderReport } from "../src/report.ts";
import * as reports from "../src/report.ts";
import { canonicalJson } from "../src/request.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import { decisionDigest } from "../src/resolution.ts";
import type { TaskShow, TasksCli } from "../src/tasks-cli.ts";
import { ATTEMPT, NEXT_ATTEMPT, decisionFixture } from "./helpers/resolution.ts";
import {
	TASKS_BIN,
	type TestProject,
	addTask,
	externalPlan,
	makeProject,
	resetProvider,
} from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** An attempt that claimed `taskId` and then "crashed": its claim is stale and its lock free. */
async function crashed(
	p: TestProject,
	taskId: string,
	root = tmpDir(),
	before?: (a: ReturnType<typeof createAttempt>) => void,
) {
	const a = createAttempt(root, {
		item: { source: "tasks", ref: taskId, version: "v" },
		project: p.prefix,
		root: p.root,
	});
	const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
		env: bandEnv(p.env),
		stdio: "ignore",
	});
	const closed = new Promise<void>((resolve) => runner.once("close", () => resolve()));
	try {
		await new Promise<void>((resolve, reject) => {
			runner.once("spawn", resolve);
			runner.once("error", reject);
		});
		const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: runner.pid as number }));
		expect(await claimTask(a, tasks, taskId)).toEqual({ ok: true, session: `band:${a.id}` });
		setState(a, "working");
		before?.(a);
		return { a, tasks, root };
	} finally {
		runner.kill("SIGKILL");
		await closed;
		a.lock.release();
	}
}
const noUnits = async () => [];
const recover = (p: TestProject, root: string) =>
	recoverAll(root, {
		env: { ...process.env, ...p.env },
		tasksBin: TASKS_BIN,
		stopUnits: noUnits,
	});
const notesWith = async (p: TestProject, id: string, prefix: string) =>
	(await p.tasks.showNoFetch(id)).task.notes.filter((n) => n.text.startsWith(prefix)).length;

describe("same-second stale-claim recovery", () => {
	const effort = "effort: reviewer-effort-1 — unit tst-123abc — assigned medium";
	it.each([
		{ by: "add", text: "created", claiming: true, kase: 3 },
		{ by: "band", text: effort, claiming: true, kase: 4 },
		{ by: "band", text: effort, claiming: true, kase: 4, helperReturned: true },
		{ by: "band", text: effort, claiming: true, kase: 3, ageMs: 1000 },
		{ by: "band", text: "band: start note", claiming: true, kase: 4, observedLoss: true },
		{ by: "person", text: "resumed", claiming: true, kase: 4 },
		{ by: "add", text: "resumed", claiming: true, kase: 4 },
		{ by: "band", text: "band: attempt other started", claiming: true, kase: 4 },
		{ by: "band", text: `band: attempt ${ATTEMPT} — resolution {}`, claiming: true, kase: 4 },
		{ by: "add", text: "created", claiming: false, kase: 4 },
	])(
		"with $by/$text and claiming=$claiming returns case $kase",
		async ({ by, text, claiming, kase, helperReturned, ageMs = 0, observedLoss }) => {
			const a = createAttempt(tmpDir(), { item: { source: "tasks", ref: "tst-1" }, root: "/r" });
			try {
				const event = a.log.append("claiming", { ref: "tst-1" });
				if (helperReturned) a.log.append("review", { ok: true, effortLookup: { status: "assigned", arm: "medium" } });
				if (observedLoss)
					a.log.append("write-failed", { write: "note", ref: "tst-1", cause: "claim-lost", error: "foreign claim" });
				const source: TaskShow = {
					task: {
						id: "tst-1",
						title: "x",
						body: "",
						status: "doing",
						owner: "band",
						updated: event.at,
						notes: [{ at: new Date(Date.parse(event.at) - ageMs).toISOString(), by, text }],
					},
					claim: null,
					park: null,
				};
				const tasks = {
					showNoFetch: async () => source,
					projectRecords: async () => "/r",
					note: async (_id: string, text: string) => {
						source.task.notes.push({ at: event.at, by: "band", text });
					},
					park: async (_id: string, next: string, waitingOn: string, reason: string) => {
						source.park = { session: `band:${a.id}`, next_step: next, waiting_on: waitingOn, reason };
						return { decisionId: null };
					},
				} as unknown as TasksCli;
				expect(
					await recoverTask({
						a,
						events: claiming ? a.log.read().events : [],
						tasks,
						taskId: "tst-1",
					}),
				).toEqual({ case: kase, writes: kase === 3 ? ["note", "park"] : [] });
				expect(source.park?.session ?? null).toBe(kase === 3 ? `band:${a.id}` : null);
				expect(source.task.notes.map((n) => n.text)).toEqual([
					text,
					...(kase === 3 ? [interruptedNote(a.id, "preparing", false)] : []),
				]);
			} finally {
				a.lock.release();
			}
		},
	);
});

describe("recoverAll", () => {
	it("leaves interrupted external registration for exact operator replay without execution recovery", async () => {
		const p = await makeProject();
		const id = await addTask(p, "external fix");
		const root = tmpDir();
		const a = createAttempt(root, {
			item: { source: "tasks", ref: id },
			project: p.prefix,
			root: p.root,
			origin: "external",
			registration: { operationId: "register-A", inputDigest: "a".repeat(64) },
		});
		a.lock.release();
		const before = readFileSync(join(a.dir, "events.jsonl"));
		const source = await p.tasks.showNoFetch(id);
		const stopUnits = vi.fn(async () => []);
		const result = await recoverOne(root, a.id, { env: p.env, tasksBin: TASKS_BIN, stopUnits });
		expect(result).toMatchObject({
			id: a.id,
			ended: null,
			operationId: "register-A",
			issues: [{ check: "external-registration-incomplete" }],
		});
		expect(result.error).toContain("replay");
		expect(stopUnits).not.toHaveBeenCalled();
		expect(readFileSync(join(a.dir, "events.jsonl"))).toEqual(before);
		expect(await p.tasks.showNoFetch(id)).toEqual(source);
		expect(existsSync(join(a.dir, "attempt-report.md"))).toBe(false);
	});
	it("recovers a stepped external plan without running its document provider", async () => {
		const p = await makeProject();
		const { flags, sentinel } = externalPlan(p);
		const id = await addTask(p, "x", flags);
		const { a, root } = await crashed(p, id);
		resetProvider(sentinel);
		const result = await recoverAll(root, { env: p.env, tasksBin: TASKS_BIN, stopUnits: noUnits });
		expect(result).toEqual([{ id: a.id, case: 2, ended: "interrupted" }]);
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
		expect(existsSync(sentinel)).toBe(false);
	});

	it("keeps a cancelled worker's stop and verdict when it ends an attempt interrupted during reporting", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id, tmpDir(), (a) => {
			a.log.append("runtime-ended", { stop: "cancelled", usage: { tokens: 10, usd: 0.01 }, overshoot: null });
			a.log.append("verdict", { outcome: "not-passed", reasons: ["cancelled"], judges: [] });
			setState(a, "reporting");
		});
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ ended: "interrupted" });
		const ev = a.log.read().events;
		expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({ stop: "cancelled" });
		expect(ev.find((e) => e.type === "verdict")).toMatchObject({ reasons: ["cancelled"] });
		expect(ev.at(-1)).toMatchObject({ type: "ended", reason: "interrupted" });
	});
	it("case 2: notes and parks an attempt interrupted while working, then ends it last", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const r = await recover(p, root);
		expect(r).toEqual([{ id: a.id, case: 2, ended: "interrupted" }]);
		const s = await p.tasks.showNoFetch(id);
		expect(s.task.notes.some((n) => n.text === interruptedNote(a.id, "working", false))).toBe(true);
		expect(s.park).toMatchObject({
			session: `band:${a.id}`,
			reason: "session",
		});
		const ev = a.log.read().events;
		expect(ev.at(-1)).toMatchObject({ type: "ended", reason: "interrupted" });
		expect(existsSync(join(a.dir, "attempt-report.md"))).toBe(true);
	});
	it("repeats nothing when recovery itself was interrupted after its note", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, tasks, root } = await crashed(p, id);
		a.log.append("recovery-started", { foundIn: "working" });
		await tasks.note(id, interruptedNote(a.id, "working", false));
		await recover(p, root);
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
	});
	it("case 1: a park that landed unlogged stands, with its verdict and next step", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, tasks, root } = await crashed(p, id);
		a.log.append("verdict", { outcome: "passed", reasons: [], judges: [] });
		await tasks.note(id, verdictNote(a.id, "passed", "w", "r"));
		await tasks.park(id, "review band attempt (verdict passed)", "user", "review");
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ case: 1, ended: "interrupted" });
		const s = await p.tasks.showNoFetch(id);
		expect(s.park?.next_step).toBe("review band attempt (verdict passed)");
		expect(await notesWith(p, id, `band: attempt ${a.id} — verdict`)).toBe(1);
		expect(a.log.read().events.some((e) => e.type === "reported" && e.reconciled === true)).toBe(true);
	});
	it("case 2 with a verdict: completes the review park without a second verdict note", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, tasks, root } = await crashed(p, id);
		a.log.append("workspace", {
			path: "/w",
			name: "band-x",
			branch: "band/b",
			branchPoint: "0",
		});
		a.log.append("verdict", {
			outcome: "not-passed",
			reasons: ["checks failed (exit 1)"],
			judges: [],
		});
		await tasks.note(id, verdictNote(a.id, "not-passed", "w", "r"));
		await recover(p, root);
		const s = await p.tasks.showNoFetch(id);
		expect(await notesWith(p, id, `band: attempt ${a.id} — verdict`)).toBe(1);
		expect(s.park).toMatchObject({
			reason: "review",
			next_step: expect.stringContaining("branch band/b"),
		});
	});
	it("case 3: a claim pruned by another session's start is still recovered", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const other = await addTask(p, "y");
		const { a, root } = await crashed(p, id);
		await p.tasks
			.withEnv({
				...p.env,
				TASKS_SESSION: "someone:1",
				TASKS_SESSION_PID: String(process.pid),
				TASKS_OWNER: "me",
			})
			.start(other);
		expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ case: 3, ended: "interrupted" });
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
	});
	it("case 4: writes nothing after a person restarted the task, even once their claim is pruned too", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const other = await addTask(p, "y");
		const { root } = await crashed(p, id);
		const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
			env: bandEnv(p.env),
			stdio: "ignore",
		});
		const closed = new Promise<void>((resolve) => runner.once("close", () => resolve()));
		try {
			await new Promise<void>((resolve, reject) => {
				runner.once("spawn", resolve);
				runner.once("error", reject);
			});
			await p.tasks
				.withEnv({
					...p.env,
					TASKS_SESSION: "person:1",
					TASKS_SESSION_PID: String(runner.pid),
					TASKS_OWNER: "me",
				})
				.start(id);
			runner.kill("SIGKILL");
			await closed;
			await p.tasks
				.withEnv({
					...p.env,
					TASKS_SESSION: "third:1",
					TASKS_SESSION_PID: String(process.pid),
					TASKS_OWNER: "third",
				})
				.start(other);
			expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
			const before = (await p.tasks.showNoFetch(id)).task.notes.length;
			const r = await recover(p, root);
			expect(r[0]).toMatchObject({ case: 4, ended: "interrupted" });
			expect((await p.tasks.showNoFetch(id)).task.notes.length).toBe(before);
		} finally {
			if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
			await closed;
		}
	});
	it("writes nothing for an attempt interrupted before it claimed", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const before = (await p.tasks.showNoFetch(id)).task;
		const root = tmpDir();
		const a = createAttempt(root, {
			item: { source: "tasks", ref: id, version: "v" },
			project: p.prefix,
			root: p.root,
		});
		a.lock.release();
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ case: 4, ended: "interrupted" });
		const s = await p.tasks.showNoFetch(id);
		expect(s.task).toEqual(before);
	});
	it.each(["preparing", "verifying", "reviewing", "reporting"] as const)(
		"case 2: names the state %s the attempt was interrupted in",
		async (state) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { a, root } = await crashed(p, id);
			a.log.append("state", { state });
			await recover(p, root);
			expect(await notesWith(p, id, interruptedNote(a.id, state, false))).toBe(1);
		},
	);
	it("finishes a recovery that was interrupted after stopping the scopes", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		a.log.append("recovery-started", { foundIn: "working" });
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ case: 2, ended: "interrupted" });
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted while working`)).toBe(1);
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
	});
	it("skips an attempt whose lock is held, so two band processes never recover it together", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const held = openLocked(root, a.id);
		expect(await recover(p, root)).toEqual([{ id: a.id, case: null, ended: null, skipped: "locked" }]);
		held?.lock.release();
	});
	it("case 4 by owner alone: a task restarted by a person, with only band's notes since, is left alone", async () => {
		const root = tmpDir();
		const a = createAttempt(root, {
			item: { source: "tasks", ref: "tst-1" },
			project: "tst",
			root: "/r",
		});
		const claiming = a.log.append("claiming", { ref: "tst-1" });
		const forbidden = async () => {
			throw new Error("recover must not write");
		};
		const stub = {
			showNoFetch: async () => ({
				task: {
					id: "tst-1",
					title: "t",
					body: "",
					status: "doing",
					owner: "me",
					updated: claiming.at,
					notes: [
						{
							at: claiming.at,
							by: "band",
							text: `band: attempt ${a.id} started — kind code-xs`,
						},
					],
				},
				claim: null,
				park: null,
			}),
			note: forbidden,
			park: forbidden,
		} as unknown as TasksCli;
		const r = await recoverTask({
			a,
			events: a.log.read().events,
			tasks: stub,
			taskId: "tst-1",
		});
		expect(r).toEqual({ case: 4, writes: [] });
		a.lock.release();
	});
	it("leaves the attempt recovering when its units cannot be stopped, and finishes it on a later scan", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const failing = async () => {
			throw new Error("systemctl stop: exit 1");
		};
		const first = await recoverAll(root, {
			env: { ...process.env, ...p.env },
			tasksBin: TASKS_BIN,
			stopUnits: failing,
		});
		expect(first[0]).toMatchObject({
			id: a.id,
			ended: null,
			error: "systemctl stop: exit 1",
		});
		expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
		expect(unfinishedIds(root)).toContain(a.id);
		expect((await p.tasks.showNoFetch(id)).park).toBeNull();
		const second = await recover(p, root);
		expect(second[0]).toMatchObject({
			id: a.id,
			case: 2,
			ended: "interrupted",
		});
	});
	it("recovers an attempt whose last append was torn, and a later scan finds nothing to do", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		appendFileSync(join(a.dir, "events.jsonl"), '{"type":"usa');
		expect((await recover(p, root))[0]).toMatchObject({
			id: a.id,
			case: 2,
			ended: "interrupted",
		});
		expect(await recover(p, root)).toEqual([]);
		expect(a.log.read().tornTail).toBe(false);
	});
	it("reports an attempt with a corrupt log and still recovers the others", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const root = tmpDir();
		const bad = createAttempt(root, { item: { source: "tasks", ref: id }, root: p.root }, "01J00000000000000000000000");
		appendFileSync(join(bad.dir, "events.jsonl"), "not json\n");
		bad.lock.release();
		await crashed(p, await addTask(p, "y"), root);
		const r = await recover(p, root);
		expect(r.find((x) => x.id === bad.id)?.error).toMatch(/not a JSON event/);
		expect(r.filter((x) => x.ended === "interrupted")).toHaveLength(1);
	});
	it("rechecks completion under the lock: recovering an ended attempt again writes nothing", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		await recover(p, root);
		const before = a.log.read().events.length;
		const again = await recoverOne(root, a.id, {
			env: { ...process.env, ...p.env },
			tasksBin: TASKS_BIN,
			stopUnits: noUnits,
		});
		expect(again).toEqual({
			id: a.id,
			case: null,
			ended: null,
			skipped: "already-ended",
		});
		expect(a.log.read().events).toHaveLength(before);
	});
	it("recovers each attempt once when two scans run concurrently", async () => {
		const p = await makeProject();
		const root = tmpDir();
		const attempts = [];
		for (const t of ["a", "b", "c"]) attempts.push((await crashed(p, await addTask(p, t), root)).a);
		await Promise.all([recover(p, root), recover(p, root)]);
		for (const a of attempts) {
			const types = a.log.read().events.map((e) => e.type);
			expect(types.filter((t) => t === "recovery-started")).toHaveLength(1);
			expect(types.filter((t) => t === "ended")).toHaveLength(1);
			expect(types.at(-1)).toBe("ended");
		}
	});
	it("ends report-failed when the record holds a write-failed event", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		a.log.append("write-failed", { write: "park", ref: id, error: "x" });
		const r = await recover(p, root);
		expect(r[0]).toMatchObject({ ended: "report-failed" });
		expect(readFileSync(join(a.dir, "attempt-report.md"), "utf8")).toContain("## Recovery");
	});
});

describe("recovery durability", () => {
	it.each(["own", "foreign"] as const)(
		"does not certify an existing own park with an unreleased %s claim",
		async (owner) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { a, root } = await crashed(p, id);
			const bin = join(tmpDir(), "tasks-contradictory-park");
			const original = await p.tasks.showNoFetch(id);
			const source = {
				...original,
				claim: {
					session: owner === "own" ? `band:${a.id}` : "person:1",
					live: true,
					owner: owner === "own" ? "band" : "me",
				},
				park: { session: `band:${a.id}`, next_step: "review", waiting_on: "user", reason: "review" },
			};
			writeFileSync(
				bin,
				`#!/bin/sh
if [ "$1" = show ]; then
cat <<'JSON'
${JSON.stringify(source)}
JSON
else echo 'source must not be mutated' >&2; exit 1
fi
`,
				{ mode: 0o755 },
			);
			const results = await recoverAll(root, { env: p.env, tasksBin: bin, stopUnits: noUnits });
			if (owner === "own") {
				expect(results[0]).toMatchObject({ ended: null, error: expect.stringMatching(/claim.*retry/) });
				expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
			} else expect(results[0]).toMatchObject({ case: 4, ended: "interrupted" });
			expect(a.log.read().events.some((e) => e.type === "reported")).toBe(false);
			expect(await p.tasks.showNoFetch(id)).toEqual(original);
		},
	);
	it("keeps a warning-success park without a stored entry unfinished until a verified retry", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const bin = join(tmpDir(), "tasks-warning-park");
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		writeFileSync(
			bin,
			`#!/bin/sh
if [ "$1" = park ]; then
  ${quote(TASKS_BIN)} note "$2" "parked (waiting on user): $3" >/dev/null || exit 1
  printf '%s\n' '{"warnings":["the note landed, but parking was not updated; previous entry is intact"]}'
  exit 0
fi
exec ${quote(TASKS_BIN)} "$@"
`,
			{ mode: 0o755 },
		);
		const first = await recoverAll(root, { env: p.env, tasksBin: bin, stopUnits: noUnits });
		expect(first[0]).toMatchObject({ ended: null, error: expect.stringMatching(/park.*not confirmed/) });
		let events = a.log.read().events;
		expect(events.at(-1)).toMatchObject({ type: "write-failed", write: "park" });
		expect(events.some((e) => e.type === "ended" || (e.type === "reported" && e.write === "park"))).toBe(false);
		expect(existsSync(join(a.dir, "attempt-report.md"))).toBe(false);
		const unparked = await p.tasks.showNoFetch(id);
		expect(unparked.park).toBeNull();
		expect(unparked.task.notes.some((n) => n.text.startsWith("parked (waiting on user):"))).toBe(true);
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
		expect((await recover(p, root))[0]).toMatchObject({ case: 3, ended: "report-failed" });
		const parked = await p.tasks.showNoFetch(id);
		expect(parked).toMatchObject({
			claim: null,
			park: {
				session: `band:${a.id}`,
				waiting_on: "user",
				reason: "session",
				next_step: `decide on interrupted band attempt ${a.id}: no worktree`,
			},
		});
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
		events = a.log.read().events;
		expect(events.filter((e) => e.type === "reported" && e.write === "park")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "ended", reason: "report-failed" });
	});

	it("reclassifies a takeover discovered after a park command without certifying that park", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const held = openLocked(root, a.id);
		if (!held) throw new Error("fixture attempt must be unlocked");
		const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
		const person = p.tasks.withEnv({
			...p.env,
			TASKS_SESSION: "person:1",
			TASKS_SESSION_PID: String(process.pid),
			TASKS_OWNER: "me",
		});
		let afterTakeover = "";
		tasks.park = async (taskId) => {
			await person.start(taskId);
			afterTakeover = JSON.stringify(await p.tasks.showNoFetch(id));
			return { decisionId: null };
		};
		try {
			expect(await recoverTask({ a: held, events: held.log.read().events, tasks, taskId: id })).toEqual({
				case: 4,
				writes: ["note"],
			});
			expect(JSON.stringify(await p.tasks.showNoFetch(id))).toBe(afterTakeover);
			const show = await p.tasks.showNoFetch(id);
			expect(show).toMatchObject({ claim: { session: "person:1", live: true }, park: null, task: { owner: "me" } });
			expect(held.log.read().events.at(-1)).toMatchObject({ type: "write-failed", write: "park" });
			expect(held.log.read().events.some((e) => e.type === "reported" && e.write === "park")).toBe(false);
		} finally {
			held.lock.release();
		}
	});
	it("leaves recovery unfinished if the renderer omits its generated next-action section", async () => {
		const root = tmpDir();
		const p = await makeProject();
		const id = await addTask(p, "x");
		const a = createAttempt(root, { item: { source: "tasks", ref: id }, project: p.prefix, root: p.root });
		a.lock.release();
		const report = join(a.dir, "attempt-report.md");
		writeFileSync(report, "existing report\n");
		const renderer = vi.spyOn(reports, "renderReport").mockReturnValue("report without handoff\n");
		try {
			expect(await recoverOne(root, a.id, { env: p.env, tasksBin: TASKS_BIN, stopUnits: noUnits })).toMatchObject({
				ended: null,
				error: expect.stringContaining("Next action"),
			});
			expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
			expect(readFileSync(report, "utf8")).toBe("existing report\n");
		} finally {
			renderer.mockRestore();
		}
	});
	it("does not park a task restarted by a person between the recovery note and park", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const held = openLocked(root, a.id);
		if (!held) throw new Error("fixture attempt must be unlocked");
		const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
		const person = p.tasks.withEnv({
			...p.env,
			TASKS_SESSION: "person:1",
			TASKS_SESSION_PID: String(process.pid),
			TASKS_OWNER: "me",
		});
		const note = tasks.note.bind(tasks);
		tasks.note = async (taskId, text) => {
			await note(taskId, text);
			await person.start(taskId);
		};
		try {
			expect(await recoverTask({ a: held, events: held.log.read().events, tasks, taskId: id })).toEqual({
				case: 4,
				writes: ["note"],
			});
			const show = await p.tasks.showNoFetch(id);
			expect(show.task.owner).toBe("me");
			expect(show.claim?.session).toBe("person:1");
			expect(show.park).toBeNull();
			expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
			expect(held.log.read().events.some((e) => e.type === "write-failed")).toBe(false);
		} finally {
			held.lock.release();
		}
	});
	it("reports acquisition/read errors for one attempt and continues the scan", async () => {
		const p = await makeProject();
		const root = tmpDir();
		const bad = createAttempt(root, {}, "01J00000000000000000000001");
		bad.lock.release();
		rmSync(join(bad.dir, "events.jsonl"));
		mkdirSync(join(bad.dir, "events.jsonl"));
		const { a } = await crashed(p, await addTask(p, "x"), root);
		const results = await recover(p, root);
		expect(results.find((r) => r.id === bad.id)).toMatchObject({
			ended: null,
			error: expect.stringContaining("EISDIR"),
		});
		expect(results.find((r) => r.id === a.id)).toMatchObject({ case: 2, ended: "interrupted" });
	});

	it("leaves source-write failure unfinished and retries without repeating the landed note", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const bin = join(tmpDir(), "tasks-fail-park");
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		writeFileSync(
			bin,
			`#!/bin/sh
if [ "$1" = park ]; then echo park-denied >&2; exit 1; fi
exec ${quote(TASKS_BIN)} "$@"
`,
			{ mode: 0o755 },
		);
		const first = await recoverAll(root, { env: p.env, tasksBin: bin, stopUnits: noUnits });
		expect(first[0]).toMatchObject({ ended: null, error: expect.stringContaining("park-denied") });
		expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
		expect((await p.tasks.showNoFetch(id)).park).toBeNull();
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
		expect((await recover(p, root))[0]).toMatchObject({ case: 3, ended: "report-failed" });
		expect(await notesWith(p, id, `band: attempt ${a.id} interrupted`)).toBe(1);
		expect(a.log.read().events.at(-1)).toMatchObject({ type: "ended", reason: "report-failed" });
	});

	it("leaves report-write failure unfinished, then recognizes the already-landed park", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const report = join(a.dir, "attempt-report.md");
		mkdirSync(report);
		expect((await recover(p, root))[0]).toMatchObject({ ended: null, error: expect.stringContaining("EISDIR") });
		expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
		const notes = (await p.tasks.showNoFetch(id)).task.notes.length;
		rmSync(report, { recursive: true });
		expect((await recover(p, root))[0]).toMatchObject({ case: 1, ended: "interrupted" });
		expect((await p.tasks.showNoFetch(id)).task.notes).toHaveLength(notes);
		expect(readFileSync(report, "utf8")).toContain("end: interrupted");
	});

	it("supersedes an existing pending-recovery instruction with the completed handoff", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		a.log.append("workspace", { path: "/w", name: "band-x", branch: "band/b", branchPoint: "0" });
		a.log.append("verdict", { outcome: "passed", reasons: [], judges: [] });
		a.log.append("cleanup-failed", { error: "unit still running" });
		const summary = "worker text kept\n## Next choice\n\n- user: finish recovery (worker instruction)";
		a.log.append("runtime-ended", { stop: "settled", summary });
		const report = join(a.dir, "attempt-report.md");
		const original = renderReport(a.log.read().events, { userFileChanges: [], ended: "unfinished-cleanup-failed" });
		writeFileSync(report, original);
		await recover(p, root);
		const text = readFileSync(report, "utf8");
		expect(text.startsWith(original)).toBe(true);
		expect(text).toContain(summary);
		const appendix = text.split("## Recovery").at(-1);
		expect(appendix).toContain("end: interrupted");
		expect(appendix).toContain("inspect the retained worktree, then decide whether to keep or discard the work");
		expect(appendix).not.toContain("finish recovery");
		const source = await p.tasks.showNoFetch(id);
		expect(source.park?.next_step).toContain("record a source judgment");
		expect(JSON.stringify(source.task.notes)).not.toContain(a.dir);
		expect(JSON.stringify(source.task.notes)).not.toContain("worker text kept");
	});
});

describe("userFileChanges", () => {
	const event = (phase: string, digests: Record<string, string | null>): BandEvent => ({
		type: "user-files",
		at: "2026-10-14T00:00:00Z",
		phase,
		digests,
	});
	it("compares the first before snapshot with the last after, including added and removed files", () => {
		expect(
			userFileChanges([
				event("before", { stable: "s", edited: "old", removed: "r" }),
				event("after", { stable: "changed", edited: "old", removed: "r" }),
				event("after", { stable: "s", edited: "new", added: "a" }),
			]),
		).toEqual(["edited", "removed", "added"]);
	});
	it("has no observation without both snapshots", () => {
		expect(userFileChanges([])).toEqual([]);
		expect(userFileChanges([event("before", { x: "a" })])).toEqual([]);
		expect(userFileChanges([event("after", { x: "a" })])).toEqual([]);
	});
});

describe("item-first recovery", () => {
	it("does not touch attempt logs or stop units on item conflict; recoverItem reuses a held item lock", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const source = { kind: "tasks", project: p.prefix, ref: id };
		const lock = tryItemLock(root, source);
		if (!lock) throw new Error("fixture item locked");
		const before = readFileSync(a.log.path);
		let stopped = 0;
		const d = {
			env: p.env,
			tasksBin: TASKS_BIN,
			stopUnits: async () => {
				stopped++;
				return [];
			},
		};
		try {
			expect(await recoverOne(root, a.id, d)).toMatchObject({ skipped: "locked" });
			expect(stopped).toBe(0);
			expect(readFileSync(a.log.path)).toEqual(before);
			expect(await recoverItem(root, source, d, lock)).toEqual([{ id: a.id, case: 2, ended: "interrupted" }]);
			expect(stopped).toBe(1);
			expect(tryItemLock(root, source)).toBeNull();
		} finally {
			lock.release();
		}
	});
	it("reports unidentifiable logs unavailable without repairing or stopping or source writes", async () => {
		const root = tmpDir();
		const a = createAttempt(root, {});
		a.lock.release();
		appendFileSync(a.log.path, '{"type":"torn');
		const before = readFileSync(a.log.path);
		let stopped = false;
		expect(
			await recoverOne(root, a.id, {
				env: {},
				tasksBin: TASKS_BIN,
				stopUnits: async () => {
					stopped = true;
					return [];
				},
			}),
		).toMatchObject({ ended: null, error: expect.stringContaining("source identity") });
		expect(stopped).toBe(false);
		expect(readFileSync(a.log.path)).toEqual(before);
	});
	it("missing predecessor evidence never becomes an unused retry and cleanup still precedes any ending", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const root = tmpDir();
		const d = { ...decisionFixture("authorize-retry"), source: { kind: "tasks", project: p.prefix, ref: id } };
		const a = createAttempt(
			root,
			{
				project: p.prefix,
				root: p.root,
				item: { source: "tasks", ref: id },
				retry: { predecessor: ATTEMPT, grant: { attempt: ATTEMPT, id: d.id, digest: decisionDigest(d) } },
			},
			NEXT_ATTEMPT,
		);
		a.lock.release();
		let stopped = false;
		expect(
			await recoverOne(root, a.id, {
				env: p.env,
				tasksBin: TASKS_BIN,
				stopUnits: async () => {
					stopped = true;
					return [];
				},
			}),
		).toMatchObject({ ended: null, error: expect.stringContaining("retry") });
		expect(stopped).toBe(true);
		expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
	});
	it("records incomplete workspace intent for inspection without adopting or deleting its path", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const coincident = join(tmpDir(), "band-stray");
		mkdirSync(coincident);
		writeFileSync(join(coincident, "keep"), "not owned");
		a.log.append("workspace-intent", { path: coincident, name: "band-stray", branch: "band/stray" });
		expect((await recover(p, root))[0]).toMatchObject({ ended: "interrupted" });
		expect(readFileSync(join(coincident, "keep"), "utf8")).toBe("not owned");
		expect(a.log.read().events.find((e) => e.type === "workspace-observation")).toMatchObject({
			path: coincident,
			exists: true,
			ownership: "unknown",
		});
		expect(a.log.read().events.some((e) => e.type === "workspace")).toBe(false);
		const detail = await p.tasks.showNoFetch(id);
		expect(detail.task.notes.some((n) => n.text.includes("workspace ownership unknown"))).toBe(true);
		expect(detail.park?.next_step).toContain("inspect workspace intent");
		expect(readFileSync(join(a.dir, "attempt-report.md"), "utf8")).toContain(coincident);
	});
	it("refuses pending publication without operator capability, while preserving execution finality", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const d = {
			...decisionFixture("accept"),
			subject: { ...decisionFixture("accept").subject, attempt: a.id },
			source: { kind: "tasks", project: p.prefix, ref: id },
		};
		a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
		const before = await p.tasks.showNoFetch(id);
		expect((await recover(p, root))[0]).toMatchObject({
			ended: null,
			error: expect.stringContaining("publication capability"),
			issues: [{ check: "publication-capability-unavailable" }],
		});
		expect(await p.tasks.showNoFetch(id)).toEqual(before);
		expect(a.log.read().events.some((e) => e.type === "ended")).toBe(false);
	});
});

describe("verified passive source notes in expired-claim recovery", () => {
	it.each(["human", "controller"])(
		"keeps verified same/sibling inline and retry envelopes passive for %s",
		async (author) => {
			for (const sibling of [false, true]) {
				for (const retry of [false, true]) {
					const p = await makeProject();
					const id = await addTask(p, "x");
					const other = await addTask(p, "y");
					const { a, root } = await crashed(p, id);
					await p.tasks.start(other);
					expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
					const d = {
						...decisionFixture(retry ? "authorize-retry" : "defer"),
						subject: { ...decisionFixture("defer").subject, attempt: sibling ? ATTEMPT : a.id },
						actor:
							author === "human"
								? { kind: "human" as const, name: "operator" }
								: { kind: "agent" as const, harness: "controller", model: null, session: null },
						source: { kind: "tasks", project: p.prefix, ref: id },
					};
					const carrier = retry
						? { retry: { attempt: d.subject.attempt, id: d.id, digest: decisionDigest(d) } }
						: { decision: d };
					await p.tasks.note(
						id,
						`band: attempt ${d.subject.attempt} — resolution ${JSON.stringify({ action: d.action, actorDisplay: author === "human" ? "operator" : "controller", id: d.id, ...carrier })}`,
					);
					expect((await recover(p, root))[0]).toMatchObject({ case: 3, ended: "interrupted" });
				}
			}
		},
	);
	it.each(
		[false, true].flatMap((orphan) =>
			[false, true].flatMap((sibling) => ["human", "controller"].map((author) => ({ orphan, sibling, author }))),
		),
	)(
		"verifies real tasks attachments, orphan=$orphan sibling=$sibling author=$author, without committing orphans",
		async ({ orphan, sibling, author }) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const other = await addTask(p, "y");
			const { a, root } = await crashed(p, id);
			await p.tasks.start(other);
			const d = {
				...decisionFixture("defer"),
				subject: { ...decisionFixture("defer").subject, attempt: sibling ? ATTEMPT : a.id },
				actor:
					author === "human"
						? { kind: "human" as const, name: "operator" }
						: { kind: "agent" as const, harness: "controller", model: null, session: null },
				source: { kind: "tasks", project: p.prefix, ref: id },
			};
			const writer = p.tasks.withEnv({
				PATH: p.env.PATH,
				HOME: p.env.HOME,
				USER: author,
				XDG_CONFIG_HOME: p.env.XDG_CONFIG_HOME,
				XDG_STATE_HOME: p.env.XDG_STATE_HOME,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				TASKS_OWNER: author,
				TASKS_SESSION: `${author}:test`,
				TASKS_SESSION_PID: String(process.pid),
			});
			const bytes = canonicalJson(d);
			const digest = createHash("sha256").update(bytes).digest("hex");
			const name = `${d.id}-${digest}.json`;
			const path = join(tmpDir(), name);
			writeFileSync(path, bytes);
			await writer.attach(id, path, name, "A supervised sibling decision");
			if (!orphan)
				await writer.note(
					id,
					`band: attempt ${d.subject.attempt} — resolution ${JSON.stringify({ action: d.action, actorDisplay: author === "human" ? "operator" : "controller", id: d.id, attachment: { path: `tasks/files/${id}/${name}`, digest } })}`,
				);
			const detail = await p.tasks.showNoFetch(id);
			expect(
				(await classifySourceNotes(d.source, detail, p.root)).filter((c) => c.kind === "resolution-attachment"),
			).toMatchObject([{ orphan }]);
			expect((await readSourceDecisions(p.tasks, d.source)).decisions).toHaveLength(orphan ? 0 : 1);
			expect((await recover(p, root))[0]).toMatchObject({ case: 3, ended: "interrupted" });
			expect((await readSourceDecisions(p.tasks, d.source)).decisions).toHaveLength(orphan ? 0 : 1);
			expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${a.id}`);
		},
	);
	it.each(["missing", "tampered", "wrong-source", "lookalike", "foreign-execution"])(
		"keeps %s evidence conservative",
		async (kind) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const other = await addTask(p, "y");
			const { root } = await crashed(p, id);
			await p.tasks.start(other);
			const d = {
				...decisionFixture("defer"),
				source: { kind: "tasks", project: p.prefix, ref: kind === "wrong-source" ? other : id },
			};
			const bytes = canonicalJson(d);
			const digest = createHash("sha256").update(bytes).digest("hex");
			const name = `${d.id}-${digest}.json`;
			const path = join(tmpDir(), name);
			writeFileSync(path, bytes);
			if (["tampered", "wrong-source"].includes(kind)) {
				await p.tasks.attach(id, path, name, "decision");
				if (kind === "tampered") writeFileSync((await p.tasks.showNoFetch(id)).files[0].path, "tampered");
			} else if (kind === "missing")
				await p.tasks.note(id, `attached: ${name} (${Buffer.byteLength(bytes)} bytes): decision`);
			else
				await p.tasks.note(
					id,
					kind === "lookalike"
						? `band: attempt ${ATTEMPT} — resolution {}`
						: `band: attempt ${ATTEMPT} started — real foreign execution`,
				);
			const before = await p.tasks.showNoFetch(id);
			expect((await recover(p, root))[0]).toMatchObject({ case: 4, ended: "interrupted" });
			expect(await p.tasks.showNoFetch(id)).toEqual(before);
		},
	);
});

describe("recovery identity and publication boundaries", () => {
	it("rechecks source identity after the item lock before repairing or writing the attempt", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const other = await addTask(p, "y");
		const { a, root } = await crashed(p, id);
		const before = await p.tasks.showNoFetch(id);
		const original = locks.tryLock;
		let changed = "";
		const hook = vi.spyOn(locks, "tryLock").mockImplementation((path) => {
			const held = original(path);
			if (path.includes("item-locks")) {
				changed = readFileSync(a.log.path, "utf8").replaceAll(id, other);
				writeFileSync(a.log.path, changed);
			}
			return held;
		});
		try {
			expect((await recover(p, root))[0]).toMatchObject({
				ended: null,
				error: expect.stringContaining("identity changed"),
			});
			expect(readFileSync(a.log.path, "utf8")).toBe(changed);
			expect(await p.tasks.showNoFetch(id)).toEqual(before);
		} finally {
			hook.mockRestore();
		}
	});
	it("refuses a held lock for a different item", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { root } = await crashed(p, id);
		const source = { kind: "tasks", project: p.prefix, ref: id };
		const wrong = tryItemLock(root, { ...source, ref: "tst-000001" });
		if (!wrong) throw new Error("fixture item locked");
		try {
			await expect(
				recoverItem(root, source, { env: p.env, tasksBin: TASKS_BIN, stopUnits: noUnits }, wrong),
			).rejects.toThrow("item lock");
		} finally {
			wrong.release();
		}
	});
	it("uses operator publication context and propagates semantic refusal before execution reconciliation", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const d = {
			...decisionFixture("accept"),
			subject: { ...decisionFixture("accept").subject, attempt: a.id },
			source: { kind: "tasks", project: p.prefix, ref: id },
		};
		a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
		const before = await p.tasks.showNoFetch(id);
		const operator = p.tasks.withEnv({
			PATH: p.env.PATH,
			HOME: p.env.HOME,
			USER: "controller",
			XDG_CONFIG_HOME: p.env.XDG_CONFIG_HOME,
			XDG_STATE_HOME: p.env.XDG_STATE_HOME,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			TASKS_OWNER: "controller",
			TASKS_SESSION: "controller:test",
			TASKS_SESSION_PID: String(process.pid),
		});
		const denied = await recoverOne(root, a.id, {
			env: p.env,
			tasksBin: TASKS_BIN,
			stopUnits: noUnits,
			publication: {
				tasks: () => operator,
				validate: async () => ({
					ok: false,
					issues: [
						{ check: "frozen-evidence-missing", detail: "manifest and dispositions unavailable", attempt: a.id },
					],
				}),
			},
		});
		expect(denied).toMatchObject({ ended: null, issues: [{ check: "frozen-evidence-missing" }] });
		expect(await p.tasks.showNoFetch(id)).toEqual(before);
		const recovered = await recoverOne(root, a.id, {
			env: p.env,
			tasksBin: TASKS_BIN,
			stopUnits: noUnits,
			publication: {
				tasks: (source, path) => {
					expect(source).toEqual(d.source);
					expect(path).toBe(p.root);
					return operator;
				},
				validate: async (value) => {
					expect(value).toEqual(d);
					return { ok: true, value: null };
				},
			},
		});
		expect(recovered).toMatchObject({ ended: "interrupted", case: 3 });
		expect((await p.tasks.showNoFetch(id)).task.notes.find((n) => n.text.includes("— resolution"))?.by).toBe(
			"controller",
		);
	});
	it("a source decision already committed without its optional receipt does not prevent execution finality without write capability", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { a, root } = await crashed(p, id);
		const d = {
			...decisionFixture("defer"),
			subject: { ...decisionFixture("defer").subject, attempt: a.id },
			source: { kind: "tasks", project: p.prefix, ref: id },
		};
		a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
		await publishSourceDecision(p.tasks, d, async (value) => {
			expect(value).toEqual(d);
			return { ok: true, value: null };
		});
		expect((await recover(p, root))[0]).toMatchObject({ ended: "interrupted", case: 3 });
		expect((await readSourceDecisions(p.tasks, d.source)).decisions).toEqual([d]);
		expect(a.log.read().events.some((e) => e.type === "resolution-published")).toBe(false);
	});
});

it("delegates unfinished multi-subject publication to explicit sorted historical-lock repair", async () => {
	const p = await makeProject();
	const id = await addTask(p, "x");
	const { a, root } = await crashed(p, id);
	const d = {
		...decisionFixture("supersede"),
		subject: { ...decisionFixture("supersede").subject, attempt: a.id },
		source: { kind: "tasks", project: p.prefix, ref: id },
	};
	a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
	const before = await p.tasks.showNoFetch(id);
	const result = await recoverOne(root, a.id, {
		env: p.env,
		tasksBin: TASKS_BIN,
		stopUnits: noUnits,
		publication: {
			tasks: () => p.tasks,
			validate: async (value) => {
				expect(value).toEqual(d);
				return { ok: true, value: null };
			},
		},
	});
	expect(result).toMatchObject({
		ended: null,
		error: expect.stringContaining("historical"),
		issues: [{ check: "publication-historical-locks-required" }],
	});
	expect(await p.tasks.showNoFetch(id)).toEqual(before);
	expect(a.log.read().events.some((e) => e.type === "ended" || e.type === "resolution-published")).toBe(false);
});

it("acquires the crashed attempt and its predecessor as a sorted historical lock set", async () => {
	const p = await makeProject();
	const id = await addTask(p, "x");
	const root = tmpDir();
	const d = { ...decisionFixture("authorize-retry"), source: { kind: "tasks", project: p.prefix, ref: id } };
	const predecessor = createAttempt(
		root,
		{ project: p.prefix, root: p.root, item: { source: "tasks", ref: id }, request: d.request },
		ATTEMPT,
	);
	const grant = { attempt: ATTEMPT, id: d.id, digest: decisionDigest(d) };
	predecessor.log.append("retry-authorized", { decision: d, digest: grant.digest });
	predecessor.log.append("retry-published", { reference: grant });
	predecessor.log.append("ended", { reason: "completed" });
	const replacement = createAttempt(
		root,
		{
			project: p.prefix,
			root: p.root,
			item: { source: "tasks", ref: id },
			request: d.request,
			retry: { predecessor: ATTEMPT, grant },
		},
		NEXT_ATTEMPT,
	);
	predecessor.lock.release();
	replacement.lock.release();
	const order: string[] = [];
	const original = locks.tryLock;
	const hook = vi.spyOn(locks, "tryLock").mockImplementation((path) => {
		if (path.endsWith("/lock")) order.push(path);
		return original(path);
	});
	try {
		expect(await recoverOne(root, NEXT_ATTEMPT, { env: p.env, tasksBin: TASKS_BIN, stopUnits: noUnits })).toMatchObject(
			{ ended: "interrupted" },
		);
		expect(order).toEqual([join(root, ATTEMPT, "lock"), join(root, NEXT_ATTEMPT, "lock")]);
	} finally {
		hook.mockRestore();
	}
});

it("does not reopen ended retry execution when predecessor evidence later disappears", async () => {
	const p = await makeProject();
	const id = await addTask(p, "x");
	const root = tmpDir();
	const a = createAttempt(
		root,
		{
			project: p.prefix,
			root: p.root,
			item: { source: "tasks", ref: id },
			retry: { predecessor: ATTEMPT, grant: { attempt: ATTEMPT, id: "retry-A", digest: "a".repeat(64) } },
		},
		NEXT_ATTEMPT,
	);
	a.log.append("ended", { reason: "completed" });
	a.lock.release();
	const before = readFileSync(a.log.path);
	let stopped = false;
	expect(
		await recoverOne(root, a.id, {
			env: p.env,
			tasksBin: TASKS_BIN,
			stopUnits: async () => {
				stopped = true;
				return [];
			},
		}),
	).toEqual({ id: a.id, case: null, ended: null, skipped: "already-ended" });
	expect(stopped).toBe(false);
	expect(readFileSync(a.log.path)).toEqual(before);
});

describe("retry recovery authority bindings", () => {
	it.each(
		["source", "predecessor", "request"].flatMap((binding) => [false, true].map((consumed) => ({ binding, consumed }))),
	)(
		"refuses self-consistent wrong $binding authority before source writes, consumed=$consumed",
		async ({ binding, consumed }) => {
			const p = await makeProject();
			const id = await addTask(p, "recover this owned claim");
			const other = await addTask(p, "another source");
			const root = tmpDir();
			const source = { kind: "tasks", project: p.prefix, ref: id };
			const original = decisionFixture("authorize-retry");
			const decision = {
				...original,
				source: binding === "source" ? { ...source, ref: other } : source,
				subject: { ...original.subject, attempt: binding === "predecessor" ? "01K0000000000000000000000C" : ATTEMPT },
			};
			const grant = { attempt: decision.subject.attempt, id: decision.id, digest: decisionDigest(decision) };
			const predecessor = createAttempt(
				root,
				{ project: p.prefix, root: p.root, item: { source: "tasks", ref: id }, request: original.request },
				ATTEMPT,
			);
			const a = createAttempt(
				root,
				{
					project: p.prefix,
					root: p.root,
					item: { source: "tasks", ref: id },
					request: binding === "request" ? { id: `req-${"b".repeat(64)}`, reason: null } : original.request,
					retry: { predecessor: ATTEMPT, grant },
				},
				NEXT_ATTEMPT,
			);
			try {
				predecessor.log.append("retry-authorized", { decision, digest: grant.digest });
				predecessor.log.append("retry-published", { reference: grant });
				if (consumed) predecessor.log.append("retry-consumed", { grant, replacement: a.id });
				predecessor.log.append("ended", { reason: "completed" });
				predecessor.lock.release();
				const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
				expect(await claimTask(a, tasks, id)).toMatchObject({ ok: true });
				a.lock.release();
				const before = await p.tasks.showNoFetch(id);
				let stopped = false;
				const result = await recoverOne(root, a.id, {
					env: p.env,
					tasksBin: TASKS_BIN,
					stopUnits: async () => {
						stopped = true;
						return [];
					},
				});
				expect(result).toMatchObject({ ended: null, error: expect.stringContaining("binding") });
				expect(result.retry).toBeUndefined();
				expect(stopped).toBe(true);
				expect(await p.tasks.showNoFetch(id)).toEqual(before);
				expect(a.log.read().events.some((e) => e.type === "ended" || e.type === "reported")).toBe(false);
			} finally {
				predecessor.lock.release();
				a.lock.release();
			}
		},
	);
});

it("preserves a failed preflight's verified no-effect terminal subject after cleanup recovery", async () => {
	const p = await makeProject();
	const id = await addTask(p, "preflight only");
	const root = tmpDir();
	const a = createAttempt(root, {
		project: p.prefix,
		root: p.root,
		item: { source: "tasks", ref: id },
		request: { id: null, idReason: "fixture" },
	});
	a.log.append("preflight", { ok: false, check: "credential", detail: "fake key unavailable" });
	a.log.append("cleanup-failed", { detail: "fixture probe could not stop" });
	a.lock.release();
	const result = await recover(p, root);
	expect(result[0]).toMatchObject({ id: a.id, ended: "interrupted" });
	const terminal = a.log.read().events.find((e) => e.type === "terminal-subject");
	expect(terminal?.subject).toMatchObject({ kind: "no-artifact", attempt: a.id });
});

it.each([
	"claiming",
	"claimed",
	"reported",
	"workspace-intent",
	"workspace-result",
	"artifact",
	"runtime-started",
	"runtime-ended",
	"torn-tail-dropped",
	"unknown-effect",
	"artifact-unavailable",
	"scope-ended",
])("does not fabricate no-artifact for failed-preflight recovery with %s uncertainty", async (effect) => {
	const p = await makeProject();
	const id = await addTask(p, "uncertain preflight");
	const root = tmpDir();
	const a = createAttempt(root, { project: p.prefix, root: p.root, item: { source: "tasks", ref: id } });
	a.log.append("preflight", { ok: false, check: "credential" });
	a.log.append(effect, {});
	a.lock.release();
	await recover(p, root);
	expect(a.log.read().events.some((e) => e.type === "terminal-subject")).toBe(false);
});

it.each([
	"workspace-intent",
	"workspace-result",
	"runtime-started",
	"unknown-effect",
	"missing-probe-end",
	"duplicate-claim",
	"wrong-claim",
	"bad-order",
	"failed-scope",
	"torn-tail-dropped",
])("keeps successful-preflight recovery without a terminal subject for %s uncertainty", async (effect) => {
	const p = await makeProject();
	const id = await addTask(p, "uncertain claimed boundary");
	const root = tmpDir();
	const a = createAttempt(root, { project: p.prefix, root: p.root, item: { source: "tasks", ref: id } });
	const unit = `band-${a.id}-probe-1`;
	a.log.append("scope", { role: "probe", unit, argv: ["true"], cwd: "/" });
	if (effect !== "missing-probe-end")
		a.log.append("scope-ended", {
			unit,
			exit: { code: effect === "failed-scope" ? 1 : 0, signal: null, timedOut: false, stopped: false },
		});
	if (effect !== "bad-order") a.log.append("preflight", { ok: true, probe: "ok" });
	const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
	expect(await claimTask(a, tasks, id)).toMatchObject({ ok: true });
	if (effect === "bad-order") a.log.append("preflight", { ok: true, probe: "ok" });
	else if (effect === "duplicate-claim") a.log.append("claimed", { ref: id, session: `band:${a.id}` });
	else if (effect === "wrong-claim") a.log.append("claiming", { ref: "other-abcdef" });
	else if (!["missing-probe-end", "failed-scope"].includes(effect)) a.log.append(effect, {});
	a.lock.release();
	expect(await recoverAll(root, { env: p.env, tasksBin: TASKS_BIN, stopUnits: noUnits })).toEqual([
		expect.objectContaining({ ended: "interrupted" }),
	]);
	expect(a.log.read().events.some((e) => e.type === "terminal-subject")).toBe(false);
});
