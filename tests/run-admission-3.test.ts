import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadKind, loadPolicy } from "../src/config.ts";
import { type LockHandle, tryLock } from "../src/lock.ts";
import { classifyRetryReasons, projectResolution, readResolution, tryItemLock } from "../src/resolution/index.ts";
import { bandRun } from "../src/run.ts";
import { plainSpawner } from "../src/scopes.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";
import { events, authorize, facts, handback, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it.each(["request", "code", "tracker"])(
	"rechecks %s movement before consumption without using a refused grant",
	async (change) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const first = await run(id, policyPath, deps);
		handback(p, id);
		const grant = await authorize(p, id, deps, first.attemptId as string);
		let changed = false;
		deps.readFact = async (fact) => {
			if (!changed) {
				changed = true;
				if (change === "request")
					execFileSync(TASKS_BIN, ["edit", id, "--title", "New request"], { cwd: p.root, env: p.env });
				else {
					const path = change === "tracker" ? "tasks/other-evidence.txt" : "outside.txt";
					writeFileSync(join(p.root, path), "new\n");
					for (const args of [
						["add", path],
						["commit", "-qm", "test: concurrent change"],
					])
						execFileSync("git", ["-C", p.root, ...args], { env: p.env });
				}
			}
			return facts(fact);
		};
		const result = await bandRun(
			{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(result.ended, result.detail).toBe(change === "tracker" ? "completed" : "refused-at-start");
		expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(change === "tracker");
		if (change !== "tracker") expect(events(deps, result.attemptId).some((e) => e.type === "claiming")).toBe(false);
	},
	30_000,
);

it("holds item/current/predecessor locks through preflight and consumption, then releases item for execution", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath } = setup(p, hello);
	const first = await run(id, policyPath, deps);
	handback(p, id);
	const grant = await authorize(p, id, deps, first.attemptId as string);
	const source = { kind: "tasks", project: p.prefix, ref: id };
	let current: string | null = null;
	let probed = false;
	let claimed = false;
	let contextProbed = false;
	// Releases a lock the probe wins, so a failed expectation does not also block the run's admission settlement.
	const held = (lock: LockHandle | null) => {
		lock?.release();
		return lock === null;
	};
	const itemHeld = () => held(tryItemLock(deps.attemptsRoot, source));
	const attemptHeld = (id: string | null) => held(tryLock(join(deps.attemptsRoot, id as string, "lock")));
	deps.readFact = async (fact) => {
		// The worker context reads facts too, once the claim and the workspace are recorded and the item is released.
		if (claimed) {
			expect(itemHeld()).toBe(false);
			expect(attemptHeld(current)).toBe(true);
			contextProbed = true;
			return facts(fact);
		}
		current = readdirSync(deps.attemptsRoot).find((a) => a !== first.attemptId) as string;
		expect(current).toBeTruthy();
		expect(itemHeld()).toBe(true);
		expect(attemptHeld(current)).toBe(true);
		expect(attemptHeld(first.attemptId)).toBe(true);
		expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
		probed = true;
		return facts(fact);
	};
	const original = TasksCli.prototype.fencedStart;
	const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (
		this: TasksCli,
		taskId,
		...binding
	) {
		expect(events(deps, first.attemptId).find((e) => e.type === "retry-consumed")?.replacement).toBe(current);
		expect(attemptHeld(current)).toBe(true);
		expect(attemptHeld(first.attemptId)).toBe(true);
		expect(itemHeld()).toBe(true);
		claimed = true;
		const receipt = await original.call(this, taskId, ...binding);
		return receipt;
	});
	deps.spawner = (spec) => {
		if (spec.unit.includes("-worker-")) {
			expect(itemHeld()).toBe(false);
			expect(attemptHeld(current)).toBe(true);
		}
		return plainSpawner(spec);
	};
	try {
		const result = await bandRun(
			{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(result, result.detail).toMatchObject({ ended: "completed" });
		expect({ probed, claimed, contextProbed }).toEqual({ probed: true, claimed: true, contextProbed: true });
	} finally {
		spy.mockRestore();
	}
}, 30_000);

it.each(["old-hash", "null-old-id", "missing-source-history", "missing-manifest"])(
	"preserves %s history at the run boundary",
	async (change) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const first = await run(id, policyPath, deps);
		handback(p, id);
		if (change === "missing-source-history")
			await p.tasks.note(id, "band: attempt 01K0000000000000000000000A started — unavailable history");
		else if (change === "missing-manifest") {
			const manifest = events(deps, first.attemptId).findLast((e) => e.type === "artifact")?.manifestPath as string;
			rmSync(manifest);
		} else {
			const path = join(deps.attemptsRoot, first.attemptId as string, "events.jsonl");
			const log = readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			log[0].request.id = change === "old-hash" ? `req-${"f".repeat(64)}` : null;
			log[0].request.idReason = "request-external-input";
			writeFileSync(path, `${log.map((e) => JSON.stringify(e)).join("\n")}\n`);
		}
		const input = await readResolution(
			{ kind: "tasks", project: p.prefix, ref: id },
			{
				attemptsRoot: deps.attemptsRoot,
				tasksBin: TASKS_BIN,
				callerCwd: p.root,
				env: p.env,
				run: runCommand(p.env),
				action: "code-xs",
			},
		);
		const projection = projectResolution(input);
		const assessment = classifyRetryReasons({
			resolution: projection,
			request: input.request,
			constraints: null,
			capacity: {
				cap: null,
				outstanding: 1,
				headroom: null,
				lower_bound: false,
				attempts: [first.attemptId as string],
				uncertain: [],
			},
			currentAttemptId: null,
			policy: loadPolicy(policyPath).tasks,
			kind: loadKind("kinds/code-xs.toml"),
		});
		const result = await run(id, policyPath, deps);
		expect(result.ended).toBe("refused-at-start");
		for (const issue of assessment.common) expect(result.detail).toContain(issue.check);
		expect(events(deps, result.attemptId).some((e) => e.type === "claiming")).toBe(false);
	},
	30_000,
);
