import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import { bandRun } from "../src/run.ts";
import { productionReviewVerification } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { attemptProcess } from "./helpers/attempt-process.ts";
import { authStatus, reviewTime, routeFixture } from "./helpers/review-route.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, authorize, handback, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it("ends normally while a sibling decision process holds the item lock across final verdict and park", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath } = setup(p, hello);
	const sibling = attemptProcess(p.env);
	const source = { kind: "tasks", project: p.prefix, ref: id };
	deps.spawner = (spec) => {
		const running = plainSpawner(spec);
		if (spec.unit.includes("-review-"))
			running.done = running.done.then(async (exit) => {
				expect(await sibling.call({ op: "item", root: deps.attemptsRoot, source })).toBe(true);
				return exit;
			});
		return running;
	};
	try {
		const result = await run(id, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0, verdict: { outcome: "passed" } });
		expect(tryItemLock(deps.attemptsRoot, source)).toBeNull();
		const detail = await p.tasks.showNoFetch(id);
		expect(detail.claim).toBeNull();
		expect(detail.park).toMatchObject({ session: `band:${result.attemptId}`, reason: "review" });
		expect(detail.task.notes.some((n) => n.text.startsWith(`band: attempt ${result.attemptId} — verdict passed`))).toBe(
			true,
		);
		expect(events(deps, result.attemptId).at(-1)).toMatchObject({ type: "ended", reason: "completed" });
	} finally {
		await sibling.stop();
	}
});

it("records the exact workspace intent before creation and its observed result", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath } = setup(p, hello);
	const result = await run(id, policyPath, deps);
	const ev = events(deps, result.attemptId);
	const intent = ev.find((e) => e.type === "workspace-intent");
	const ws = ev.find((e) => e.type === "workspace");
	expect(intent).toMatchObject({
		path: ws?.path,
		branch: ws?.branch,
		startCommit: ws?.branchPoint,
		reviewBase: ws?.reviewBase,
	});
	expect(ev.findIndex((e) => e.type === "workspace-intent")).toBeLessThan(ev.findIndex((e) => e.type === "workspace"));
	expect(ev.find((e) => e.type === "workspace-result")).toMatchObject({
		ok: true,
		workspace: { path: ws?.path, branchPoint: ws?.branchPoint, reviewBase: ws?.branchPoint },
	});
});

it.each(["request", "code", "tracker", "capacity", "sibling"])(
	"revalidates %s after claim and never restores consumed authority",
	async (change) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const siblingId = change === "sibling" ? await addTask(p, "Concurrent sibling") : null;
		const { deps, policyPath } = setup(p, hello);
		if (change === "sibling") setReviewCap(policyPath, 1);
		const first = await run(id, policyPath, deps);
		handback(p, id);
		const grant = await authorize(p, id, deps, first.attemptId as string);
		const original = TasksCli.prototype.fencedStart;
		const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (
			this: TasksCli,
			taskId,
			...binding
		) {
			const receipt = await original.call(this, taskId, ...binding);
			if (change === "request")
				execFileSync(TASKS_BIN, ["edit", id, "--title", "Changed requested work"], { cwd: p.root, env: p.env });
			else if (change === "capacity") {
				mkdirSync(join(deps.attemptsRoot, "missing-log"));
				writeFileSync(join(deps.attemptsRoot, "missing-log", "events.jsonl"), "broken\n");
			} else if (siblingId) {
				const sibling = createAttempt(deps.attemptsRoot, {
					item: { source: "tasks", ref: siblingId },
					project: p.prefix,
					root: p.root,
					request: { id: null },
					noteCursor: { count: 0, digest: "0".repeat(64) },
				});
				sibling.log.append("claiming", { ref: siblingId });
				sibling.log.append("claimed", { ref: siblingId, session: `band:${sibling.id}` });
				sibling.lock.release();
			} else {
				const path = change === "tracker" ? "tasks/unrelated-evidence.txt" : "changed-code.txt";
				writeFileSync(join(p.root, path), "concurrent change\n");
				for (const args of [
					["add", path],
					["commit", "-qm", "test: concurrent observation"],
				])
					execFileSync("git", ["-C", p.root, ...args], { env: p.env });
			}
			return receipt;
		});
		try {
			const result = await bandRun(
				{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
				deps,
			);
			const log = events(deps, result.attemptId);
			if (change === "tracker") expect(result, result.detail).toMatchObject({ ended: "completed" });
			else {
				expect(result, result.detail).toMatchObject({ ended: "interrupted", exitCode: 2 });
				if (change === "sibling") expect(result.detail).toContain("review-capacity");
				expect(log.some((e) => e.type === "workspace-intent" || e.type === "runtime-started")).toBe(false);
				expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
			}
			expect(events(deps, first.attemptId).filter((e) => e.type === "retry-consumed")).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
	},
	30_000,
);

it("refuses changed reviewer pin bytes at the pre-claim comparison", async () => {
	const project = await makeProject();
	const id = await addTask(project, "Edit a pinned review fixture");
	const { deps, policyPath } = setup(project, hello);
	const route = routeFixture();
	const selection = route.publish();
	writeFileSync(
		policyPath,
		`${readFileSync(policyPath, "utf8")}\n[sources.tasks.review_routes.included]\n${Object.entries(selection.entry)
			.map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
			.join("\n")}\n[sources.tasks.review_disclosure]\nincluded = [${JSON.stringify(project.prefix)}]\n`,
	);
	let authCalls = 0;
	deps.reviewVerification = {
		...productionReviewVerification,
		now: () => reviewTime,
		capture: async (_exe, args) => {
			const out = args[0] === "--version" ? route.recipe.version : JSON.stringify(authStatus);
			if (args[0] === "auth" && ++authCalls === 1) writeFileSync(route.entry.qualification_file, "{}");
			return { code: 0, out, rawOut: Buffer.from(out), err: "", timedOut: false };
		},
	};
	const result = await bandRun(
		{
			taskId: id,
			policyPath,
			overrides: { model: "openrouter/fake-worker", reviewRoute: "included" },
			signal: new AbortController().signal,
		},
		deps,
	);
	expect(result).toMatchObject({
		ended: "refused-at-start",
		detail: expect.stringContaining("review-route-pin-changed"),
	});
	expect(authCalls).toBe(1);
	const log = events(deps, result.attemptId);
	expect(log.find((event) => event.type === "preflight")).toMatchObject({ ok: true });
	expect(log.some((event) => ["claiming", "runtime-started", "workspace-intent"].includes(event.type))).toBe(false);
});
