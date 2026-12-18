import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { claimTask } from "../src/adapters/tasks/claim.ts";
import { checkEligibility } from "../src/adapters/tasks/eligibility.ts";
import { writeToTask } from "../src/adapters/tasks/notes.ts";
import { recoverTask } from "../src/adapters/tasks/recover.ts";
import { createAttempt } from "../src/attempts.ts";
import { bandEnv } from "../src/environment.ts";
import { readResolution } from "../src/resolution/index.ts";
import { NoFetchUnsupported, TasksCli, TasksError, runCommand } from "../src/tasks-cli.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it.each(["eligibility", "claim", "refused claim", "park", "recovery", "resolution"])(
	"propagates NoFetchUnsupported from %s without falling back to a fetching read",
	async (phase) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		const sentinel = join(p.env.HOME, "fetching-read");
		const starts = join(p.env.HOME, "start-calls");
		const bin = join(p.env.HOME, "old-tasks");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
const {spawnSync} = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("--no-fetch")) {
  console.error("error: unexpected argument '--no-fetch' found");
  process.exit(2);
}
if (args[0] === "show") require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "called");
if (args[0] === "start") require("node:fs").appendFileSync(${JSON.stringify(starts)}, "start\\n");
const r = spawnSync(${JSON.stringify(TASKS_BIN)}, args, {stdio: "inherit", env: {
  PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  TASKS_SESSION: process.env.TASKS_SESSION, TASKS_SESSION_PID: process.env.TASKS_SESSION_PID,
  TASKS_OWNER: process.env.TASKS_OWNER
}});
if (r.error) throw r.error;
process.exit(r.status);
`,
			{ mode: 0o755 },
		);
		const env = bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid });
		const tasks = new TasksCli({ bin, cwd: p.root, env });
		try {
			if (phase === "park" || phase === "recovery") await tasks.start(id);
			if (phase === "refused claim")
				await p.tasks.withEnv(bandEnv(p.env, { attemptId: "other", runnerPid: process.pid })).start(id);
			const operation = () => {
				switch (phase) {
					case "resolution":
						return readResolution(
							{ kind: "tasks", project: p.prefix, ref: id },
							{
								attemptsRoot: join(p.env.HOME, "attempts"),
								tasksBin: bin,
								callerCwd: p.root,
								env,
								run: runCommand(p.env),
								action: "code-xs",
							},
						);
					case "eligibility":
						return checkEligibility({
							taskId: id,
							project: p.prefix,
							root: p.root,
							policy: {
								projects: [p.prefix],
								documentKinds: [],
								tools: [],
								unattended: false,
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
							},
							defaultBranch: "main",
							base: null,
							tasks,
							run: runCommand(p.env),
							trialsDir: null,
							now: new Date(),
							filter: { process: "direct", size: "xs", maxComplexity: "low" },
						});
					case "refused claim":
					case "claim":
						return claimTask(a, tasks, id);
					case "park":
						return writeToTask(a, tasks, id, { kind: "park", next: "review", reason: "review" });
					default:
						return recoverTask({
							a,
							tasks,
							taskId: id,
							events: a.log.read().events,
						});
				}
			};
			const result = operation();
			await expect(result).rejects.toBeInstanceOf(NoFetchUnsupported);
			await expect(result).rejects.toThrow("band never falls back");
			if (phase === "claim") {
				expect(readFileSync(starts, "utf8")).toBe("start\n");
				expect(a.log.read().events.slice(-2)).toMatchObject([
					{ type: "claiming", ref: id },
					{ type: "write-failed", ref: id, write: "note", error: expect.stringContaining("cannot verify claim") },
				]);
			}
			if (phase === "refused claim") {
				await expect(result).rejects.toMatchObject({ cause: expect.any(TasksError) });
				await expect(result).rejects.toThrow(/claimed/);
			}
			expect(existsSync(sentinel)).toBe(false);
		} finally {
			a.lock.release();
		}
	},
);
