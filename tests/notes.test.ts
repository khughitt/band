import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type DocumentLeft,
	cancelledNote,
	documentInterruptedStep,
	documentLeft,
	documentNextStep,
	documentStartNote,
	interruptedNote,
	interruptedPrefix,
	reviewNextStep,
	startNote,
	verdictNote,
	verdictPrefix,
	workspaceFailedNote,
	writeToTask,
} from "../src/adapters/tasks/notes.ts";
import { createAttempt } from "../src/attempts.ts";
import { bandEnv } from "../src/environment.ts";
import type { BandEvent } from "../src/events.ts";
import { tryLock } from "../src/lock.ts";
import type { DocumentSubject } from "../src/resolution-schema.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import type { TaskShow, TasksCli } from "../src/tasks-cli.ts";
import { attemptProcess } from "./helpers/attempt-process.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("note texts", () => {
	it("are exactly the Global Constraints forms", () => {
		expect(startNote("01JX", "code-xs", "zai/glm-x", "abcdefgh")).toBe(
			"band: attempt 01JX started — kind code-xs, worker zai/glm-x, worktree .worktrees/band-abcdefgh",
		);
		expect(verdictNote("01JX", "passed", "zai/glm-x", "openai/gpt-6.1")).toBe(
			"band: attempt 01JX — verdict passed (worker zai/glm-x, reviewer openai/gpt-6.1); report attempt:01JX",
		);
		expect(interruptedNote("01JX", "working", true)).toBe(
			"band: attempt 01JX interrupted while working; worktree kept",
		);
		expect(interruptedNote("01JX", "preparing", false)).toBe(
			"band: attempt 01JX interrupted while preparing; no worktree",
		);
		expect(verdictNote("01JX", "passed", "w", "r").startsWith(verdictPrefix("01JX"))).toBe(true);
		expect(interruptedNote("01JX", "x", true).startsWith(interruptedPrefix("01JX"))).toBe(true);
		expect(reviewNextStep("01JX", "band/t-1", "band-abcdefgh", "passed")).toBe(
			"review band attempt 01JX (verdict passed): branch band/t-1 in .worktrees/band-abcdefgh; use band resolve inspect, then record a source judgment; integration, source closure and retry need separate authority",
		);
		expect(workspaceFailedNote("01JX", "baseline", "see /l")).toBe(
			"band: attempt 01JX — workspace failed at baseline: see /l",
		);
		expect(cancelledNote("01JX", "setup")).toBe("band: attempt 01JX — cancelled during setup");
	});
});

describe("writeToTask", () => {
	it("logs reported after a landed write and write-failed before rethrowing", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const attemptRoot = tmpDir();
		const a = createAttempt(attemptRoot, {});
		try {
			const tasks = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }) });
			await tasks.start(id);
			await writeToTask(a, tasks, id, { kind: "note", text: "band: attempt X — verdict passed" });
			expect(
				(await tasks.showNoFetch(id)).task.notes.some((note) => note.text === "band: attempt X — verdict passed"),
			).toBe(true);
			await expect(writeToTask(a, tasks, "tst-missing", { kind: "note", text: "n" })).rejects.toThrow();
			const ev = a.log.read().events;
			expect(ev.find((e) => e.type === "reported")).toMatchObject({
				write: "note",
				text: "band: attempt X — verdict passed",
			});
			expect(ev.at(-1)).toMatchObject({ type: "write-failed", write: "note" });
			await writeToTask(a, tasks, id, { kind: "park", next: "review branch band/t-1", reason: "review" });
			expect(await tasks.showNoFetch(id)).toMatchObject({
				claim: null,
				park: { next_step: "review branch band/t-1", waiting_on: "user", reason: "review" },
			});
			expect(a.log.read().events.at(-1)).toMatchObject({
				type: "reported",
				write: "park",
				ref: id,
				next: "review branch band/t-1",
				reason: "review",
			});
			await expect(
				writeToTask(a, tasks, "tst-missing", { kind: "park", next: "n", reason: "session" }),
			).rejects.toThrow();
			expect(a.log.read().events.at(-1)).toMatchObject({ type: "write-failed", write: "park", ref: "tst-missing" });
		} finally {
			a.lock.release();
			rmSync(attemptRoot, { recursive: true, force: true });
		}
	});
});

describe("park postcondition", () => {
	it.each([
		{ failure: "missing entry", park: null, claim: null, parked: undefined, decisions: undefined },
		{
			failure: "foreign session",
			park: { session: "person:1" },
			claim: null,
			parked: undefined,
			decisions: undefined,
		},
		{
			failure: "wrong next step",
			park: { next_step: "other next" },
			claim: null,
			parked: undefined,
			decisions: undefined,
		},
		{
			failure: "wrong wait owner",
			park: { waiting_on: "agent" },
			claim: null,
			parked: undefined,
			decisions: undefined,
		},
		{
			failure: "wrong reason",
			park: { reason: "session" },
			claim: null,
			parked: undefined,
			decisions: undefined,
		},
		{
			failure: "missing linked decision id",
			park: {},
			claim: null,
			parked: { decisionId: "6f76bdab-e417-4ae7-81ce-09fc70d6487a" },
			decisions: [{ id: "6f76bdab-e417-4ae7-81ce-09fc70d6487a", state: "open" }],
		},
		{
			failure: "unopen linked decision",
			park: { decision_id: "6f76bdab-e417-4ae7-81ce-09fc70d6487a" },
			claim: null,
			parked: { decisionId: "6f76bdab-e417-4ae7-81ce-09fc70d6487a" },
			decisions: [{ id: "6f76bdab-e417-4ae7-81ce-09fc70d6487a", state: "resolved" }],
		},
		{
			failure: "unreleased claim",
			park: {},
			claim: { session: "band:still-held", live: true, owner: "band" },
			parked: undefined,
			decisions: undefined,
		},
	])("does not certify a successful command with $failure", async ({ park, claim, parked, decisions }) => {
		const root = tmpDir();
		const a = createAttempt(root, {});
		const source: TaskShow = {
			task: {
				id: "tst-000001",
				title: "x",
				body: "",
				status: "doing",
				owner: "band",
				updated: "2026-10-14T00:00:00Z",
				notes: [],
			},
			claim,
			...(decisions === undefined ? {} : { decisions }),
			park:
				park === null
					? null
					: { session: `band:${a.id}`, next_step: "review branch", waiting_on: "user", reason: "review", ...park },
		};
		const tasks = {
			park: async () => parked ?? { decisionId: null },
			showNoFetch: async () => source,
		} as unknown as TasksCli;
		try {
			await expect(
				writeToTask(a, tasks, "tst-000001", { kind: "park", next: "review branch", reason: "review" }),
			).rejects.toThrow(/park.*not confirmed/);
			const events = a.log.read().events;
			expect(events.at(-1)).toMatchObject({
				type: "write-failed",
				write: "park",
				ref: "tst-000001",
				error: expect.stringContaining("retry"),
			});
			expect(events.some((e) => e.type === "reported")).toBe(false);
		} finally {
			a.lock.release();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("ordinary final publication lock boundary", () => {
	it("confirms verdict and park while a sibling writer holds the item lock and the run retains its own lock", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const root = tmpDir();
		const source = { kind: "tasks", project: p.prefix, ref: id };
		const a = createAttempt(root, { project: p.prefix, item: { source: "tasks", ref: id }, root: p.root });
		const sibling = attemptProcess(p.env);
		try {
			const tasks = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
			await tasks.start(id);
			expect(await sibling.call({ op: "item", root, source })).toBe(true);
			expect(tryItemLock(root, source)).toBeNull();
			expect(tryLock(a.lock.path)).toBeNull();
			await writeToTask(a, tasks, id, { kind: "note", text: verdictNote(a.id, "passed", "w", "r") });
			await writeToTask(a, tasks, id, { kind: "park", next: "review completed attempt", reason: "review" });
			a.log.append("ended", { reason: "completed" });
			expect((await tasks.showNoFetch(id)).park).toMatchObject({ session: `band:${a.id}`, reason: "review" });
			expect(a.log.read().events.at(-1)).toMatchObject({ type: "ended", reason: "completed" });
			expect(a.log.read().events.some((e) => e.type === "write-failed")).toBe(false);
		} finally {
			a.lock.release();
			await sibling.stop();
		}
	});
});

it("hands judgment back without treating a passing verdict as integration, closure or retry authority", () => {
	const next = reviewNextStep("01JX", "band/t-1", "band-abcdefgh", "passed");
	expect(next).toContain("band resolve inspect");
	expect(next).toContain("record a source judgment");
	expect(next).toContain("separate authority");
	expect(verdictNote("01JX", "passed", "w", "r")).not.toContain("/private/host");
	expect(verdictNote("01JX", "passed", "w", "r")).toContain("attempt:01JX");
});

describe("document attempt texts", () => {
	const id = "01JXDOC";
	const digest = "a".repeat(64);
	const subject: DocumentSubject = {
		kind: "document",
		attempt: id,
		format: "curation-proposal/1",
		inputDigest: "b".repeat(64),
		digest: "c".repeat(64),
	};
	it("are exactly the spec's park and start forms", () => {
		expect(
			documentNextStep(id, "passed", subject, {
				"tst-000001": "unchanged",
				"tst-000002": "changed",
				"tst-000003": "unknown",
			}),
		).toBe(
			`review proposal of band attempt ${id} (verdict passed, sha256 ${subject.digest.slice(0, 12)}): read attempt:${id}/proposal.md; apply its operations yourself after checking each record again, or discard it; record the judgment with band resolve record; changed since the freeze: tst-000002; unknown: tst-000003`,
		);
		expect(documentNextStep(id, "not-passed", null, null)).toBe(
			`band attempt ${id} left no valid proposal (verdict not-passed): read its report, then decide`,
		);
		expect(documentStartNote(id, "curation-proposal", "ollama/qwen3:8b", digest)).toBe(
			`band: attempt ${id} started — kind curation-proposal, worker ollama/qwen3:8b, input sha256 ${digest.slice(0, 12)}`,
		);
	});
	it("names nothing after the judgment when every record is unchanged or the recheck is absent", () => {
		const bare = `review proposal of band attempt ${id} (verdict not-passed, sha256 ${subject.digest.slice(0, 12)}): read attempt:${id}/proposal.md; apply its operations yourself after checking each record again, or discard it; record the judgment with band resolve record`;
		expect(documentNextStep(id, "not-passed", subject, { "tst-000001": "unchanged" })).toBe(bare);
		expect(documentNextStep(id, "not-passed", subject, null)).toBe(bare);
		expect(
			documentNextStep(id, "passed", subject, {
				"tst-000001": "changed",
				"tst-000002": "changed",
				"tst-000003": "unknown",
				"tst-000004": "unknown",
			}).endsWith("; changed since the freeze: tst-000001, tst-000002; unknown: tst-000003, tst-000004"),
		).toBe(true);
	});

	const ev = (type: string, f: Record<string, unknown> = {}): BandEvent => ({ type, at: "2026-11-25T00:00:00Z", ...f });
	const artifact = ev("artifact", { subject, path: "proposal.json", inputPath: "input.json" });
	const other = { ...subject, digest: "d".repeat(64) };
	it.each([
		["nothing", [ev("created"), ev("claimed")]],
		["unreviewed", [artifact]],
		["review-unsettled", [artifact, ev("review-started", { subject })]],
		["review-failed", [artifact, ev("review-started", { subject }), ev("review", { ok: false, subject })]],
		["reviewed", [artifact, ev("review-started", { subject }), ev("review", { ok: true, subject })]],
		// A review of another subject binds nothing: the started review has no recorded result.
		["review-unsettled", [artifact, ev("review-started", { subject }), ev("review", { ok: true, subject: other })]],
		["unreviewed", [artifact, ev("review", { ok: true, subject: other })]],
		// Only the last artifact's subject counts.
		[
			"review-unsettled",
			[
				ev("artifact", { subject: other }),
				ev("review-started", { subject: other }),
				ev("review", { ok: true, subject: other }),
				artifact,
				ev("review-started", { subject }),
			],
		],
	] as const)("reads what an attempt left as %s", (left, events) => {
		expect(documentLeft([...events])).toBe(left);
	});
	it("words the interrupted step for each state", () => {
		const step = (left: DocumentLeft) => documentInterruptedStep(id, left);
		const kept = `decide on interrupted band attempt ${id}: proposal attempt:${id}/proposal.md kept, `;
		expect(step("nothing")).toBe(`decide on interrupted band attempt ${id}: no proposal was recorded`);
		expect(step("unreviewed")).toBe(`${kept}unreviewed`);
		expect(step("review-unsettled")).toBe(`${kept}review started, no recorded result`);
		expect(step("review-failed")).toBe(`${kept}its review failed`);
		expect(step("reviewed")).toBe(`${kept}reviewed, no verdict recorded`);
	});
});
