import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRequest } from "../src/adapters/tasks/request.ts";
import { publishSourceDecision } from "../src/adapters/tasks/resolution.ts";
import { projectSnapshot, taskFacts } from "../src/adapters/tasks/snapshot.ts";
import { createAttempt } from "../src/attempts.ts";
import { loadKind } from "../src/config.ts";
import { shQuote } from "../src/environment.ts";
import { kindDigest } from "../src/grant.ts";
import { recordRetryDecision } from "../src/resolution-store.ts";
import { terminalSubject } from "../src/resolution.ts";
import { decideTask, reviewCapacity } from "../src/sweep.ts";
import { NoFetchUnsupported, TasksCli, runCommand } from "../src/tasks-cli.ts";
import { ATTEMPT, decisionFixture, retryKind, retryPolicy } from "./helpers/resolution.ts";
import { shelfContract } from "./helpers/shelf-contract.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";

const kind = loadKind("kinds/code-xs.toml");
const policy = (prefix: string) => ({
	projects: [prefix],
	documentKinds: [],
	tools: [],
	unattended: false as const,
	ceilings: {},
	reviewCeilings: {},
	checksWallSeconds: 1,
	workers: [],
	reviewers: [],
	reviewRoutes: new Map(),
	projectEnv: {},
	providers: new Map(),
	admission: null,
	reviewCap: null,
});
// start and park need a session identity; the test supplies one explicitly.
const tasks = (p: TestProject, ...args: string[]) =>
	execFileSync(TASKS_BIN, args, { cwd: p.root, env: { ...p.env, TASKS_SESSION: "snapshot-test" }, encoding: "utf8" });
const snapshot = (p: TestProject) =>
	projectSnapshot({
		prefix: p.prefix,
		root: p.root,
		kinds: [kind],
		policy: policy(p.prefix),
		tasks: p.tasks,
		run: runCommand(p.env),
		trialsDir: null,
		now: new Date(),
		attemptsRoot: join(p.root, "attempt-store"),
	});
const OPT = ["--process", "direct", "--size", "xs", "--complexity", "low", "--tag", "band-code-xs"];

describe("projectSnapshot", () => {
	it("reads opted-in tasks, the ready set and the count of other open tasks", async () => {
		const p = await makeProject();
		const a = await addTask(p, "opted", OPT);
		await addTask(p, "not opted");
		const s = await snapshot(p);
		expect(s.notOptedIn).toBe(1);
		expect(s.ready["code-xs"]).toContain(a);
		expect(s.optedIn.map((o) => o.id)).toEqual([a]);
		expect(s.optedIn[0].facts).toMatchObject({ id: a, status: "todo", complexity: "low", deferredUntil: null });
		expect(s.optedIn[0].request).toMatchObject({ ok: true });
		expect(s.errors).toEqual([]);
	});
	it("maps claims, parks, deferrals and dependencies", async () => {
		const p = await makeProject();
		const dep = await addTask(p, "dep");
		const blocked = await addTask(p, "blocked", [...OPT, "--depends", dep]);
		const deferred = await addTask(p, "deferred", [...OPT, "--defer", "2030-01-01"]);
		const parked = await addTask(p, "parked", OPT);
		tasks(p, "start", parked);
		await p.tasks
			.withEnv({ ...p.env, TASKS_SESSION: "snapshot-test" })
			.park(parked, "answer the question", "user", "decision");
		const s = await snapshot(p);
		const f = (id: string) => s.optedIn.find((o) => o.id === id)?.facts;
		expect(f(blocked)?.dependencies).toEqual([{ id: dep, status: "todo", resolved: true }]);
		expect(f(deferred)?.deferredUntil).toBe("2030-01-01");
		expect(f(parked)?.park).toMatchObject({ waiting_on: "user", reason: "decision" });
	});
	it("reads a deferral that has come due as no deferral", () => {
		// tasks refuses to add a deferral dated today, so a due one is built directly.
		const detail = {
			task: { id: "t-1", title: "t", body: "", status: "todo", updated: "", notes: [] },
			claim: null,
			park: null,
			deferred: { until: "2026-10-19", due: true },
			depends_on: [],
			files: [],
		};
		expect(taskFacts(detail).deferredUntil).toBeNull();
	});
	it("a note keeps the request id; a body edit changes it", async () => {
		const p = await makeProject();
		const a = await addTask(p, "opted", OPT);
		const first = (await snapshot(p)).optedIn[0].request;
		tasks(p, "note", a, "incidental");
		expect((await snapshot(p)).optedIn[0].request).toEqual(first);
		tasks(p, "edit", a, "--body", "now with a body");
		expect((await snapshot(p)).optedIn[0].request).not.toEqual(first);
	});
	it("digests a linked local spec", async () => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs", "specs"), { recursive: true });
		writeFileSync(join(p.root, "docs", "specs", "s.md"), "# S\n");
		const a = await addTask(p, "opted", [...OPT, "--spec", "docs/specs/s.md"]);
		const r = await readRequest(p.tasks, await p.tasks.showNoFetch(a), "code-xs");
		expect(r).toMatchObject({ ok: true, input: { spec: { ref: "docs/specs/s.md" } } });
	});
	it.each(["show", "doc"] as const)("propagates a rejected --no-fetch from %s", async (command) => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs", "specs"), { recursive: true });
		writeFileSync(join(p.root, "docs", "specs", "s.md"), "# S\n");
		const id = await addTask(p, "opted", [...OPT, "--spec", "docs/specs/s.md"]);
		const bin = join(p.env.HOME, "old-tasks");
		writeFileSync(
			bin,
			`#!/bin/sh
if [ "$1" = ${command} ] && [ "$2" = --no-fetch ]; then
  echo "error: unexpected argument '--no-fetch' found" >&2
  exit 2
fi
exec ${shQuote(TASKS_BIN)} "$@"
`,
			{ mode: 0o755 },
		);
		const oldTasks = new TasksCli({ bin, cwd: p.root, env: p.env });
		if (command === "show") {
			await expect(snapshot({ ...p, tasks: oldTasks })).rejects.toBeInstanceOf(NoFetchUnsupported);
		} else {
			await expect(readRequest(oldTasks, await p.tasks.showNoFetch(id), kind.name)).rejects.toBeInstanceOf(
				NoFetchUnsupported,
			);
		}
	});
	it("records an unreadable local document as an error, and leaves no request id", async () => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs", "specs"), { recursive: true });
		writeFileSync(join(p.root, "docs", "specs", "s.md"), "# S\n");
		await addTask(p, "opted", [...OPT, "--spec", "docs/specs/s.md"]);
		rmSync(join(p.root, "docs", "specs", "s.md"));
		const s = await snapshot(p);
		expect(s.optedIn[0].request).toMatchObject({ ok: false, check: "request-input-unreadable" });
		expect(s.errors.some((e) => e.startsWith("request-input-unreadable"))).toBe(true);
	});
	it.skipIf(process.getuid?.() === 0)("treats an unreadable guide as unknown, not a refusal", async () => {
		const p = await makeProject();
		await addTask(p, "opted", OPT);
		const guide = join(p.root, "AGENTS.md");
		chmodSync(guide, 0o000);
		try {
			const s = await snapshot(p);
			expect(s.projectRefusal).toBeNull();
			expect(s.projectCheckError).toMatch(/AGENTS\.md/);
			expect(s.errors).toContain(s.projectCheckError);
		} finally {
			chmodSync(guide, 0o644);
		}
	});
	it("names band attempts mentioned in notes", async () => {
		const p = await makeProject();
		const a = await addTask(p, "opted", OPT);
		tasks(p, "note", a, "band: attempt 01JREMOTE00000000000000000 started — kind code-xs");
		expect((await snapshot(p)).optedIn[0].facts?.attemptNotes).toEqual(["01JREMOTE00000000000000000"]);
	});
});

it("collects a shared resolution without inventing execution history", async () => {
	const p = await makeProject();
	await addTask(p, "opted", OPT);
	const s = await snapshot(p);
	expect(s.optedIn[0].resolution?.attempts).toEqual([]);
	expect(s.optedIn[0].resolution?.decisions).toEqual([]);
});

it.each(["body", "linked-spec", "status", "claim"])(
	"refuses an old grant when %s changes between outer request and resolution reads",
	async (change) => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs/specs"), { recursive: true });
		const spec = join(p.root, "docs/specs/scope.md");
		writeFileSync(spec, "original scope\n");
		const id = await addTask(p, "retry", [...OPT, "--spec", "docs/specs/scope.md"]);
		const request = await readRequest(p.tasks, await p.tasks.showNoFetch(id), retryKind.name);
		if (!request.ok) throw new Error("fixture request unavailable");
		const attemptsRoot = join(p.root, "attempt-store");
		const a = createAttempt(
			attemptsRoot,
			{
				item: { source: "tasks", ref: id },
				project: p.prefix,
				kind: retryKind.name,
				request: { id: request.id },
			},
			ATTEMPT,
		);
		try {
			a.log.append("claimed");
			a.log.append("ended", { reason: "interrupted" });
			const subject = terminalSubject(a.id, readFileSync(a.log.path), "No artifact");
			if (!subject.ok) throw new Error("fixture terminal unavailable");
			a.log.append("terminal-subject", { subject: subject.value });
			const binding = {
				source: { kind: "tasks", project: p.prefix, ref: id },
				subject: subject.value,
				request: { id: request.id, reason: null },
			};
			const acknowledgment = { ...decisionFixture("acknowledge-no-artifact"), ...binding };
			const grant = {
				...decisionFixture("authorize-retry"),
				...binding,
				expectedDecisionIds: [acknowledgment.id],
				constraints: {
					...decisionFixture("authorize-retry").constraints,
					kindDigest: kindDigest(retryKind),
					budget: retryKind.team.worker.budget,
					reviewBudget: retryKind.review.budget,
				},
			};
			const allow = async () => ({ ok: true as const, value: null });
			expect((await publishSourceDecision(p.tasks, acknowledgment, allow)).ok).toBe(true);
			expect((await recordRetryDecision(a, p.tasks, grant, allow)).ok).toBe(true);
		} finally {
			a.lock.release();
		}
		const collect = () =>
			projectSnapshot({
				prefix: p.prefix,
				root: p.root,
				kinds: [retryKind],
				policy: retryPolicy,
				tasks: p.tasks,
				run: runCommand(p.env),
				trialsDir: null,
				now: new Date(),
				attemptsRoot,
			});
		const decide = (s: Awaited<ReturnType<typeof collect>>) => {
			const o = s.optedIn[0];
			if (!o.resolution) throw new Error("fixture resolution unavailable");
			return decideTask(s, o, reviewCapacity({ resolutions: [o.resolution], storeIssues: [], cap: 2 }));
		};
		expect(decide(await collect()).decision).toBe("candidate");
		const original = p.tasks.docNoFetch.bind(p.tasks);
		const spy = vi.spyOn(p.tasks, "docNoFetch").mockImplementation(async (ref, which) => {
			const doc = await original(ref, which);
			if (change === "body") tasks(p, "edit", id, "--body", "changed scope");
			if (change === "linked-spec") writeFileSync(spec, "changed scope\n");
			if (change === "status") tasks(p, "edit", id, "--status", "doing");
			if (change === "claim") tasks(p, "start", id);
			return doc;
		});
		try {
			const result = decide(await collect());
			expect(result.decision).not.toBe("candidate");
			expect(result.reasons.map((r) => r.check)).toContain("source-changed");
		} finally {
			spy.mockRestore();
		}
	},
);

describe("shelf snapshot contract", () => {
	it("counts open shelves and retains opted-in shelves without scheduling them", async () => {
		const p = await makeProject({ prefix: "sci" });
		p.tasks = shelfContract(p);
		const s = await snapshot(p);
		expect(s.notOptedIn).toBe(2);
		expect(s.optedIn).toHaveLength(1);
		const shelf = s.optedIn[0];
		expect(shelf.facts?.status).toBe("shelved");
		expect(s.ready["code-xs"]).not.toContain(shelf.id);
		const decision = decideTask(
			s,
			shelf,
			reviewCapacity({ resolutions: shelf.resolution ? [shelf.resolution] : [], storeIssues: [], cap: 2 }),
		);
		expect(decision.decision).not.toBe("candidate");
		expect(decision.reasons).toContainEqual(expect.objectContaining({ class: "refusal", check: "deferred" }));
		const detail = await p.tasks.showNoFetch(shelf.id);
		vi.spyOn(p.tasks, "showNoFetch").mockResolvedValue({ ...detail, deferred: { until: "2099-01-01", due: true } });
		const due = await snapshot(p);
		expect(due.optedIn[0].facts?.deferredUntil).toBeNull();
		const dueDecision = decideTask(due, due.optedIn[0], reviewCapacity({ resolutions: [], storeIssues: [], cap: 2 }));
		expect(dueDecision.decision).not.toBe("candidate");
		expect(dueDecision.reasons).toContainEqual(expect.objectContaining({ class: "unknown", check: "ready-omitted" }));
	});
});
