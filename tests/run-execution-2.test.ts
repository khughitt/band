import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import { recoverAll } from "../src/recovery.ts";
import { renderReport } from "../src/report.ts";
import { bandRun } from "../src/run.ts";
import { plainSpawner } from "../src/scopes.ts";
import { traceWithNativeWriter } from "./helpers/resolution-run.ts";
import { events, clean, hello, run, setup, whenExists } from "./helpers/run.ts";
import { TASKS_BIN, addSubmodule, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("bandRun", () => {
	it.each(["worker", "checks"])(
		"rejects dirty submodule from %s before review and preserves diagnostics/worktree",
		async (phase) => {
			const p = await makeProject({
				justfile: `setup:\n\tgit -c protocol.file.allow=always submodule update --init --recursive\ngate:\n\ttest ! -e hello.txt || ${phase === "checks" ? "echo dirty > module/file.txt" : "true"}\n`,
			});
			addSubmodule(p);
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(p, {
				...hello,
				commit: undefined,
				edits: [...hello.edits, ...(phase === "worker" ? [{ path: "module/file.txt", content: "dirty\n" }] : [])],
			});
			const r = await run(id, policyPath, deps);
			expect(r.verdict?.outcome).toBe("not-passed");
			expect(r.verdict?.reasons.join(" ")).toContain("dirty initialized submodule");
			const unavailable = events(deps, r.attemptId).find((e) => e.type === "artifact-unavailable");
			expect(unavailable?.issues).toEqual([
				expect.objectContaining({
					check: "artifact-unavailable",
					detail: expect.stringContaining("dirty initialized submodule"),
				}),
			]);
			expect(events(deps, r.attemptId).some((e) => e.type === "terminal-subject")).toBe(false);
			const ev = events(deps, r.attemptId);
			expect(ev.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
			expect(ev.some((e) => e.type === "scope" && e.role === "checks")).toBe(phase === "checks");
			const ws = ev.find((e) => e.type === "workspace") as { path?: string } | undefined;
			if (!ws?.path) throw new Error("missing workspace");
			expect(readFileSync(join(ws.path, "module/file.txt"), "utf8")).toBe("dirty\n");
			expect(readFileSync(r.reportPath as string, "utf8")).toContain("dirty initialized submodule");
			expect(ev.at(-1)?.type).toBe("ended");
			expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${r.attemptId}`);
		},
	);
	it.each(["ordinary", "narrowed", "refused"])(
		"retains full kind and override request before preflight for %s run",
		async (mode) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath, dir } = setup(p, hello);
			const bandRoot = join(dir, "band");
			mkdirSync(join(bandRoot, "kinds"), { recursive: true });
			mkdirSync(join(bandRoot, "rubrics"));
			const kindPath = join(bandRoot, "kinds/code-xs.toml");
			writeFileSync(
				kindPath,
				readFileSync("kinds/code-xs.toml", "utf8")
					.replace('provider = "anthropic"', 'provider = "openrouter"')
					.replace('model = "claude-sonnet-5-5"', 'model = "fake-worker"'),
			);
			writeFileSync(join(bandRoot, "rubrics/code-review.md"), "review");
			deps.bandRoot = bandRoot;
			const overrides =
				mode === "ordinary"
					? {}
					: mode === "narrowed"
						? { model: "openrouter/fake-worker", budget: { tokens: 100, usd: 0.5, wallSeconds: 30 } }
						: { model: "fake/ungranted" };
			const r = await bandRun(
				{ taskId: id, kind: "code-xs", policyPath, overrides, signal: new AbortController().signal },
				deps,
			);
			const ev = events(deps, r.attemptId);
			const request = ev.find((e) => e.type === "created")?.request;
			expect(request).toEqual({
				id: expect.stringMatching(/^req-[0-9a-f]{64}$/),
				kind: {
					name: "code-xs",
					source: "tasks",
					deliverable: "change",
					process: "direct",
					size: "xs",
					consult: "never",
					flow: { procedure: "single-pass/1", producer: "worker" },
					team: {
						worker: {
							model: { provider: "openrouter", model: "fake-worker", thinking: "medium" },
							budget: { usd: 2, tokens: 2000000, wallSeconds: 1800 },
						},
					},
					context: ["global", "project", "profile"],
					tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
					review: {
						models: [],
						budget: { usd: 2, tokens: 1000000, wallSeconds: 900 },
						rubric: "rubrics/code-review.md",
					},
					checks: { wallSeconds: 1800 },
					required: ["model", "tools", "budget.tokens", "budget.wallSeconds", "budget.usd"],
				},
				overrides,
			});
			expect(ev.findIndex((e) => e.type === "created")).toBeLessThan(ev.findIndex((e) => e.type === "preflight"));
			if (mode !== "refused")
				expect(ev.find((e) => e.type === "preflight")).toMatchObject({
					grant: {
						budget:
							mode === "ordinary"
								? { usd: 2, tokens: 1000000, wallSeconds: 60 }
								: { usd: 0.5, tokens: 100, wallSeconds: 30 },
					},
				});
			writeFileSync(kindPath, "changed later");
			const report = renderReport(ev, { userFileChanges: [] });
			expect(report).toContain('"thinking":"medium"');
			expect(report).toContain('"budget":{"usd":2,"tokens":2000000,"wallSeconds":1800}');
			expect(report).toContain(`"overrides":${JSON.stringify(overrides)}`);
			expect(report).toContain('"context":["global","project","profile"]');
		},
	);
	it.each([null, {}, { input: -1, output: 0 }, { input: "bad", output: 0 }])(
		"refuses unknown worker pricing before prompting: %j",
		async (modelCost) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(p, { ...hello, modelCost });
			const r = await run(id, policyPath, deps);
			expect(r.ended).toBe("runtime-failed");
			const ev = events(deps, r.attemptId);
			expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({
				stop: "errored",
				detail: expect.stringContaining("catalog pricing unavailable"),
			});
			const ws = ev.find((e) => e.type === "workspace") as { path?: string } | undefined;
			if (!ws?.path) throw new Error("missing workspace");
			expect(existsSync(join(ws.path, "hello.txt"))).toBe(false);
			expect(ev.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
			expect(ev.at(-1)?.type).toBe("ended");
		},
	);
	it("passes a change that the checks and the review accept, notes it and parks it for review", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({
			ended: "completed",
			exitCode: 0,
			verdict: { outcome: "passed" },
			recovered: [],
		});
		const s = await p.tasks.showNoFetch(id);
		expect(s.park).toMatchObject({
			waiting_on: "user",
			reason: "review",
			session: `band:${r.attemptId}`,
		});
		const texts = s.task.notes.map((n) => n.text);
		expect(
			texts.some((t) =>
				t.startsWith(`band: attempt ${r.attemptId} started — kind code-xs, worker openrouter/fake-worker`),
			),
		).toBe(true);
		expect(
			texts.some((t) =>
				t.startsWith(
					`band: attempt ${r.attemptId} — verdict passed (worker openrouter/fake-worker, reviewer openrouter/fake-reviewer)`,
				),
			),
		).toBe(true);
		const ev = events(deps, r.attemptId);
		expect(ev.at(-1)).toMatchObject({ type: "ended", reason: "completed" });
		expect(ev.filter((e) => e.type === "scope").map((e) => e.role)).toEqual([
			"probe",
			"probe",
			"probe",
			"probe",
			"probe",
			"probe",
			"baseline",
			"worker",
			"checks",
			"review",
		]);
		expect(ev.find((e) => e.type === "runtime-started")).toMatchObject({
			model: "openrouter/fake-worker",
			thinkingLevel: "medium",
		});
		expect(ev.find((e) => e.type === "review-started")).toMatchObject({
			rubric: {
				path: "rubrics/code-review.md",
				sha256: createHash("sha256")
					.update(readFileSync(join(deps.bandRoot, "rubrics/code-review.md")))
					.digest("hex"),
			},
		});
		expect(
			(
				ev.find((e) => e.type === "created") as unknown as {
					item: { version: { blob: string } };
				}
			).item.version.blob,
		).toMatch(/^[0-9a-f]{40}$/);
		expect(readFileSync(join(deps.attemptsRoot, r.attemptId as string, "review-reply.md"), "utf8")).toContain(
			"```band-review",
		);
	});
	it("records review-started.rubric sha256 for the exact rubric bytes supplied to the reviewer", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const promptRecord = join(tmpDir(), "review-prompt.txt");
		const { deps, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0 }],
			finalText: clean,
			promptRecord,
		});
		const bandRoot = tmpDir();
		mkdirSync(join(bandRoot, "kinds"));
		mkdirSync(join(bandRoot, "rubrics"));
		writeFileSync(join(bandRoot, "kinds/code-xs.toml"), readFileSync(join(deps.bandRoot, "kinds/code-xs.toml")));
		const customRubric = Buffer.from("custom rubric — line 1\nline 2\n", "utf8");
		writeFileSync(join(bandRoot, "rubrics/code-review.md"), customRubric);
		deps.bandRoot = bandRoot;
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({ ended: "completed", exitCode: 0, verdict: { outcome: "passed" } });
		expect(readFileSync(promptRecord, "utf8")).toContain(customRubric.toString("utf8"));
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "review-started")).toMatchObject({
			rubric: {
				path: "rubrics/code-review.md",
				sha256: createHash("sha256").update(customRubric).digest("hex"),
			},
		});
	});
	it("settles with not-passed and parks cleanly when the review rubric file is missing", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const bandRoot = tmpDir();
		mkdirSync(join(bandRoot, "kinds"));
		writeFileSync(join(bandRoot, "kinds/code-xs.toml"), readFileSync(join(deps.bandRoot, "kinds/code-xs.toml")));
		deps.bandRoot = bandRoot;
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({ ended: "completed", exitCode: 0, verdict: { outcome: "not-passed" } });
		const ev = events(deps, r.attemptId);
		expect(ev.some((e) => e.type === "review-started")).toBe(false);
		expect(ev.find((e) => e.type === "review")).toMatchObject({
			ok: false,
			reason: expect.stringMatching(/^reviewer preparation:/),
		});
		const s = await p.tasks.showNoFetch(id);
		expect(s.park).toMatchObject({ waiting_on: "user", reason: "review", session: `band:${r.attemptId}` });
	});
	it("fails the verdict when the reviewer pi selects is not the granted one", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0 }],
			finalText: clean,
			reportModel: { provider: "other", id: "reviewer" },
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.reasons).toEqual([
			"review model mismatch: pi selected other/reviewer, the grant is openrouter/fake-reviewer",
		]);
	});
	it("fails the verdict when the reviewer reaches its token ceiling", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		// 900k in all: over the reviewer's 500k ceiling, under the worker's 1M, so only reviewBudget can stop it.
		const big = [
			{ tokens: 300_000, cost: 0 },
			{ tokens: 300_000, cost: 0 },
			{ tokens: 300_000, cost: 0 },
		];
		const { deps, policyPath } = setup(p, hello, {
			turns: big,
			finalText: clean,
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.reasons).toEqual(["review stopped: limit:tokens"]);
	});
	it("ends limit when the worker's usage cannot be read", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, {
			...hello,
			statsMode: "missing-total",
		});
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({
			ended: "limit",
			verdict: { outcome: "not-passed" },
		});
		expect(r.verdict?.reasons).toContain("worker stopped: usage-unavailable");
	});
	it("is incomplete without a change, and runs neither checks nor review", async () => {
		const p = await makeProject();
		const id = await addTask(p, "nothing");
		const { deps, policyPath } = setup(p, {
			turns: [{ tokens: 1, cost: 0 }],
			finalText: "nothing to do",
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("incomplete");
		expect(
			events(deps, r.attemptId).some((e) => e.type === "scope" && (e.role === "checks" || e.role === "review")),
		).toBe(false);
	});
	it("fails a tasks/ breach even when the checks and the review pass", async () => {
		const p = await makeProject();
		const id = await addTask(p, "sneaky");
		const { deps, policyPath } = setup(p, {
			turns: [{ tokens: 1, cost: 0 }],
			edits: [{ path: "tasks/x.md", content: "x" }],
			commit: "chore: x",
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict).toMatchObject({
			outcome: "not-passed",
			reasons: ["tasks-breach"],
		});
	});
	it("ends limit when the worker reaches its token ceiling, with checks but no review", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const turns = [
			{ tokens: 10, cost: 0 },
			{ tokens: 10, cost: 0 },
			{ tokens: 10, cost: 0 },
		];
		const { deps, policyPath } = setup(p, { ...hello, turns });
		const r = await run(id, policyPath, deps, undefined, {
			budget: { tokens: 15 },
		});
		expect(r).toMatchObject({
			ended: "limit",
			verdict: {
				outcome: "not-passed",
				reasons: ["worker stopped: limit:tokens"],
			},
		});
		expect(
			events(deps, r.attemptId)
				.filter((e) => e.type === "scope")
				.map((e) => e.role),
		).toEqual(["probe", "probe", "probe", "probe", "probe", "probe", "baseline", "worker", "checks"]);
	});
	it("reviews uncommitted work from a token-stopped worker with its status, keeping the verdict's stop", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const turns = [
			{ tokens: 10, cost: 0 },
			{ tokens: 10, cost: 0 },
			{ tokens: 10, cost: 0 },
		];
		const { deps, policyPath } = setup(p, { ...hello, turns, commit: undefined });
		let reviewerCommands = (): string[] => [];
		deps.spawner = (spec) => {
			const running = plainSpawner(spec);
			if (spec.unit.includes("-review-")) {
				if (!running.child.stdin) throw new Error("review scope has no stdin");
				const writes = vi.spyOn(running.child.stdin, "write");
				reviewerCommands = () => writes.mock.calls.map(([chunk]) => String(chunk));
			}
			return running;
		};
		const r = await run(id, policyPath, deps, undefined, {
			budget: { tokens: 15 },
			review: "any-change",
		});
		expect(r.verdict).toMatchObject({ outcome: "not-passed", reasons: ["worker stopped: limit:tokens"] });
		const prompt = reviewerCommands()
			.map((command) => JSON.parse(command))
			.find((command) => command.type === "prompt")?.message;
		expect(prompt).toContain('| "hello.txt" | 1 | 0 | 2 | n/a | no |');
		expect(prompt).toContain(
			"## Status (observed by band)\n\n- worker: stopped: limit:tokens\n- checks: exit 0\n- uncommitted work: yes",
		);
		const ev = events(deps, r.attemptId);
		expect(
			ev
				.filter((e) => e.type === "scope")
				.map((e) => e.role)
				.slice(-3),
		).toEqual(["worker", "checks", "review"]);
		expect((ev.find((e) => e.type === "created")?.request as { overrides: { review?: string } }).overrides.review).toBe(
			"any-change",
		);
	});
	it("fails the verdict when the reviewer's usage cannot be read", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0 }],
			statsMode: "missing-total",
			finalText: clean,
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons[0]).toMatch(/^review stopped: usage-unavailable/);
	});
	it("stops a worker whose selected model differs from the grant", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, {
			...hello,
			reportModel: { provider: "other", id: "model" },
		});
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({
			ended: "runtime-failed",
			verdict: { outcome: "incomplete" },
		});
		expect(events(deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			stop: "errored",
			detail: "pi selected other/model, the grant is openrouter/fake-worker",
		});
	});
	it("refuses at preflight without touching the task", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const beforeTask = (await p.tasks.showNoFetch(id)).task;
		const { deps, policyPath } = setup(p, { turns: [] });
		const r = await run(id, policyPath, deps, undefined, {
			model: "nope/model",
		});
		expect(r).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
		const s = await p.tasks.showNoFetch(id);
		expect(s.task).toEqual(beforeTask);
	});
	it("blocks startup, without creating an attempt, while an earlier attempt log is unreadable", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const beforeTask = (await p.tasks.showNoFetch(id)).task;
		const { deps, policyPath } = setup(p, hello);
		mkdirSync(join(deps.attemptsRoot, "01J00000000000000000000BAD"), {
			recursive: true,
		});
		writeFileSync(join(deps.attemptsRoot, "01J00000000000000000000BAD", "events.jsonl"), "not json\n");
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({ attemptId: null, ended: "unfinished", exitCode: 1, verdict: null, reportPath: null });
		expect(r.detail).toMatch(/^startup recovery failed: 01J00000000000000000000BAD/);
		expect(r.recovered.find((x) => x.id === "01J00000000000000000000BAD")?.error).toMatch(/not a JSON event/);
		expect((await p.tasks.showNoFetch(id)).task).toEqual(beforeTask);
		expect(readdirSync(deps.attemptsRoot)).toEqual(["01J00000000000000000000BAD"]);
	});
	it("refuses a task that does not exist, creating no attempt", async () => {
		const p = await makeProject();
		const { deps, policyPath } = setup(p, { turns: [] });
		expect(await run(`${p.prefix}-nope`, policyPath, deps)).toMatchObject({
			attemptId: null,
			ended: "refused-at-start",
			exitCode: 2,
		});
	});
	it("cancels a hung worker, reports and parks", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const marker = join(tmpDir(), "hung");
		const { deps, policyPath } = setup(p, {
			turns: [
				{ tokens: 1, cost: 0 },
				{ tokens: 1, cost: 0 },
			],
			hangAfterTurns: 1,
			hangMarker: marker,
		});
		const ac = new AbortController();
		void whenExists(marker).then(() => ac.abort());
		const r = await run(id, policyPath, deps, ac.signal);
		expect(r).toMatchObject({ ended: "cancelled", exitCode: 130 });
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${r.attemptId}`);
	});
	it("cancels during the baseline, stopping its scope", async () => {
		const marker = join(tmpDir(), "baseline-running");
		const p = await makeProject({
			justfile: `gate:\n\ttouch ${marker} && sleep 30\n`,
		});
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const ac = new AbortController();
		void whenExists(marker).then(() => ac.abort());
		const started = Date.now();
		const r = await run(id, policyPath, deps, ac.signal);
		expect(r).toMatchObject({ ended: "cancelled", exitCode: 130 });
		expect(Date.now() - started).toBeLessThan(20_000);
		expect(
			(await p.tasks.showNoFetch(id)).task.notes.some(
				(n) => n.text === `band: attempt ${r.attemptId} — cancelled during baseline`,
			),
		).toBe(true);
	});
	it("leaves a failed write for recovery, which then ends the attempt report-failed", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath, dir } = setup(p, {
			turns: [{ tokens: 1, cost: 0 }],
		});
		const failing = join(dir, "tasks");
		writeFileSync(
			failing,
			`#!/bin/sh\nfor a in "$@"; do [ "$a" = park ] && { echo "park refused" >&2; exit 1; }; done\nexec ${TASKS_BIN} "$@"\n`,
			{ mode: 0o755 },
		);
		traceWithNativeWriter(failing);
		const r = await run(id, policyPath, { ...deps, tasksBin: failing });
		expect(r).toMatchObject({ exitCode: 4, ended: "unfinished" });
		const reportPath = join(deps.attemptsRoot, r.attemptId as string, "attempt-report.md");
		expect(readFileSync(reportPath, "utf8")).toContain("end: unfinished (a write to the task failed");
		const rec = await recoverAll(deps.attemptsRoot, {
			env: deps.env,
			tasksBin: TASKS_BIN,
			stopUnits: async () => [],
		});
		expect(rec[0]).toMatchObject({ id: r.attemptId, ended: "report-failed" });
		expect(readFileSync(reportPath, "utf8")).toContain("- end: report-failed");
		expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${r.attemptId}`);
	});
	it("fails a change when the checks themselves change the tree, judging the tree they left", async () => {
		const p = await makeProject({
			justfile: "gate:\n\ttest ! -e hello.txt || touch tasks/breach.md\n",
		});
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons).toEqual(["tasks-breach", "checks changed the tree: tasks/breach.md"]);
		expect(events(deps, r.attemptId).some((e) => e.type === "scope" && e.role === "review")).toBe(false);
	});
	it("bounds a worker that never reports its state", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, { ...hello, hangState: true });
		const started = Date.now();
		const r = await run(id, policyPath, { ...deps, graceMs: 500 });
		expect(r).toMatchObject({ ended: "runtime-failed" });
		expect(events(deps, r.attemptId).find((e) => e.type === "runtime-ended")).toMatchObject({
			detail: "pi did not report its state within 500 ms",
		});
		expect(Date.now() - started).toBeLessThan(20_000);
	});
	it("runs a worker whose cold start outlasts 500 ms under the shared fixture grace", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, { ...hello, startupDelayMs: 1_500 });
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({ ended: "completed", verdict: { outcome: "passed" } });
		const ev = events(deps, r.attemptId);
		const launched = ev.find((e) => e.type === "scope" && e.role === "worker");
		const started = ev.find((e) => e.type === "runtime-started");
		expect(Date.parse(String(started?.at)) - Date.parse(String(launched?.at))).toBeGreaterThanOrEqual(1_500);
	});
	it("honours a cancel while the worker hangs before its first answer", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, { ...hello, hangState: true });
		const slow = { ...deps, graceMs: 60_000 };
		const ac = new AbortController();
		const watch = setInterval(() => {
			for (const dir of existsSync(slow.attemptsRoot) ? readdirSync(slow.attemptsRoot) : []) {
				const ev = new EventLog(join(slow.attemptsRoot, dir, "events.jsonl")).read().events;
				if (ev.some((e) => e.type === "scope" && e.role === "worker")) ac.abort();
			}
		}, 50);
		const started = Date.now();
		const r = await run(id, policyPath, slow, ac.signal);
		clearInterval(watch);
		expect(r).toMatchObject({ ended: "cancelled", exitCode: 130 });
		expect(Date.now() - started).toBeLessThan(20_000);
	});
});
