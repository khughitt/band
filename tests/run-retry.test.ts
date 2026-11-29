import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Overrides } from "../src/grant.ts";
import { type RunDeps, bandRun } from "../src/run.ts";
import { plainSpawner } from "../src/scopes.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, authorize, handback, hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

describe("explicit retry admission", () => {
	it.each(["fresh", "fix"] as const)(
		"inherits the named %s grant without flags through preflight and execution",
		async (mode) => {
			const p = await makeProject();
			const id = await addTask(p, "Add hello.txt");
			const { deps, policyPath, dir } = setup(p, hello);
			const first = await run(id, policyPath, deps);
			expect(first, first.detail).toMatchObject({ ended: "completed" });
			handback(p, id);
			const root = join(dir, "band");
			mkdirSync(root);
			cpSync(join(deps.bandRoot, "kinds"), join(root, "kinds"), { recursive: true });
			cpSync(join(deps.bandRoot, "rubrics"), join(root, "rubrics"), { recursive: true });
			writeFileSync(
				join(root, "kinds", "code-retry.toml"),
				readFileSync(join(root, "kinds", "code-xs.toml"), "utf8").replace('name = "code-xs"', 'name = "code-retry"'),
			);
			deps.bandRoot = root;
			// Distinct from the policy's 60 s wall, so a timeout missing its grace or using that wall cannot match.
			deps.graceMs = 4_321;
			const grant = await authorize(p, id, deps, first.attemptId as string, { mode, kind: "code-retry" });
			writeFileSync(
				join(dir, "worker.json"),
				JSON.stringify({ ...hello, edits: [{ path: "hello.txt", content: "repaired\n" }] }),
			);
			setReviewCap(policyPath, 1);
			const launched: Parameters<RunDeps["spawner"]>[0][] = [];
			deps.spawner = (spec) => {
				launched.push(spec);
				const running = plainSpawner(spec);
				if (spec.unit.includes("-checks-")) running.done = running.done.then((exit) => ({ ...exit, code: 1 }));
				return running;
			};
			const result = await bandRun(
				{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
				deps,
			);
			expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0 });
			const log = events(deps, result.attemptId);
			expect(result.verdict?.outcome).toBe("not-passed");
			expect(log.find((e) => e.type === "review")).toMatchObject({ ok: true });
			expect(launched.find((s) => s.unit.includes("-worker-"))).toMatchObject({
				argv: expect.arrayContaining(["--tools", "read,bash", "--model", "fake-worker"]),
				timeoutMs: 40_000 + 2 * deps.graceMs,
			});
			expect(launched.find((s) => s.unit.includes("-review-"))).toMatchObject({ timeoutMs: 30_000 + 2 * deps.graceMs });
			expect(launched.find((s) => s.unit.includes("-checks-"))).toMatchObject({ timeoutMs: 20_000 });
			expect(log.find((e) => e.type === "created")).toMatchObject({
				kind: "code-retry",
				retry: { predecessor: first.attemptId, grant: { id: grant.id } },
				fix: grant.fix,
			});
			expect(log.find((e) => e.type === "preflight" && e.ok)).toMatchObject({
				grant: {
					worker: { id: "openrouter/fake-worker" },
					reviewer: { id: "openrouter/fake-reviewer" },
					tools: ["read", "bash"],
					budget: { usd: 1, tokens: 1234, wallSeconds: 40 },
					reviewBudget: { usd: 1, tokens: 567, wallSeconds: 30 },
					checksWallSeconds: 20,
				},
			});
			expect(log.find((e) => e.type === "workspace")).toMatchObject({
				branchPoint: grant.startCommit,
				reviewBase: grant.reviewBase,
			});
			expect(log.find((e) => e.type === "runtime-started")).toMatchObject({ model: "openrouter/fake-worker" });
			if (mode === "fix") {
				expect(log.find((e) => e.type === "created")?.fixes).toEqual({
					attempt: first.attemptId,
					revision: grant.subject.kind === "git" ? grant.subject.head : null,
				});
				expect(log.findLast((e) => e.type === "artifact")?.subject).toMatchObject({ reviewBase: grant.reviewBase });
			}
			const old = events(deps, first.attemptId);
			expect(old.filter((e) => e.type === "retry-consumed")).toHaveLength(1);
			expect(old.find((e) => e.type === "retry-consumed")?.replacement).toBe(result.attemptId);
			const count = readdirSync(deps.attemptsRoot).length;
			const again = await bandRun(
				{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
				deps,
			);
			expect(again).toMatchObject({ ended: "retry-consumed", attemptId: result.attemptId });
			expect(again.detail).toContain("replacement ended=completed");
			expect(readdirSync(deps.attemptsRoot)).toHaveLength(count);
		},
		30_000,
	);

	it.each(["kind", "model", "base", "review", "budget.tokens", "review-route"])(
		"names explicit %s conflict and leaves the grant unused",
		async (flag) => {
			const p = await makeProject();
			const id = await addTask(p, "Add hello.txt");
			const { deps, policyPath } = setup(p, hello);
			const first = await run(id, policyPath, deps);
			handback(p, id);
			const grant = await authorize(p, id, deps, first.attemptId as string, {
				reviewMode: flag === "review" ? "passing" : "any-change",
			});
			const overrides: Overrides =
				flag === "model"
					? { model: "openrouter/fake-other" }
					: flag === "base"
						? { base: "main" }
						: flag === "budget.tokens"
							? { budget: { tokens: 2 } }
							: {};
			if (flag === "review") overrides.review = "any-change";
			if (flag === "review-route") overrides.reviewRoute = "native";
			const r = await bandRun(
				{
					taskId: id,
					retry: grant.id,
					kind: flag === "kind" ? "other-kind" : undefined,
					policyPath,
					overrides,
					signal: new AbortController().signal,
				},
				deps,
			);
			expect(r.detail).toContain(`explicit ${flag}`);
			expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
			expect(events(deps, r.attemptId).filter((e) => e.type === "ended")).toHaveLength(1);
		},
	);
});

it.each(["assigned", "excluded"] as const)(
	"reconsults the same task on an authorized retry returning %s",
	async (status) => {
		const p = await makeProject();
		const taskId = await addTask(p, "code change");
		const { deps, dir, policyPath } = setup(p, hello);
		const helper = join(dir, "effort");
		const calls = join(dir, "effort-calls");
		const note = `effort: trial-1 — unit ${taskId} — assigned medium`;
		Object.assign(deps, { reviewEffort: helper });
		writeFileSync(
			helper,
			String.raw`#!${process.execPath}
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const env = ${JSON.stringify(p.env)};
for (const key of ["PATH", "TASKS_SESSION", "TASKS_SESSION_PID", "TASKS_OWNER"])
	env[key] = process.env[key];
const argv = process.argv.slice(2);
const task = (args) => {
	const r = spawnSync("tasks", [...args, "--json"], {env, encoding:"utf8"});
	if (r.status !== 0) throw new Error(r.stderr);
	return JSON.parse(r.stdout);
};
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + "\n");
const prior = task(["show", argv[0]]).task.notes.some((n) => n.text === ${JSON.stringify(note)});
if (!prior) task(["note", argv[0], ${JSON.stringify(note)}]);
const excluded = prior && ${JSON.stringify(status)} === "excluded";
console.log(JSON.stringify({
	status: excluded ? "excluded" : "assigned", assigned: excluded ? null : "medium",
	recorded: true, policy: "trial-1", unit: argv[0], reason: excluded ? "pre-activation review note" : null,
}));
`,
			{ mode: 0o700 },
		);
		const first = await run(taskId, policyPath, deps);
		expect(first.verdict?.outcome).toBe("passed");
		handback(p, taskId);
		const grant = await authorize(p, taskId, deps, first.attemptId as string);
		const result = await bandRun(
			{ taskId, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(result.verdict?.outcome).toBe("passed");
		const expectedCall = [taskId, "--harness", "pi", "--model", "openrouter/fake-reviewer"];
		expect(
			readFileSync(calls, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual([expectedCall, expectedCall]);
		expect((await p.tasks.showNoFetch(taskId)).task.notes.filter((entry) => entry.text.startsWith("effort:"))).toEqual([
			expect.objectContaining({ text: note }),
		]);
		for (const [attemptId, effort] of [
			[first.attemptId, "medium"],
			[result.attemptId, status === "assigned" ? "medium" : "high"],
		]) {
			const log = events(deps, attemptId);
			expect(log.find((e) => e.type === "preflight" && e.ok)).toMatchObject({
				grant: {
					reviewer: { id: "openrouter/fake-reviewer", family: "fake/b" },
					reviewBudget:
						attemptId === first.attemptId
							? { usd: 2, tokens: 500_000, wallSeconds: 60 }
							: { usd: 1, tokens: 567, wallSeconds: 30 },
				},
			});
			expect(log.find((e) => e.type === "scope" && e.role === "review")?.argv).toEqual(
				expect.arrayContaining(["--model", "fake-reviewer", "--thinking", effort]),
			);
			expect(log.find((e) => e.type === "review")).toMatchObject({
				ok: true,
				effortLookup: effort === "medium" ? { status: "assigned", arm: "medium" } : { status: "excluded" },
			});
		}
	},
);
