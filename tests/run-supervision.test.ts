import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { which } from "../src/environment.ts";
import { tryLock } from "../src/lock.ts";
import type { Running } from "../src/scopes.ts";
import { plainSpawner, scopeSpawner, stopAttemptUnits, userManagerAvailable } from "../src/scopes.ts";
import { traceWithNativeWriter } from "./helpers/resolution-run.ts";
import { events, hello, run, setup, whenExists } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("production supervision", () => {
	it.skipIf(!userManagerAvailable(process.env))(
		"keeps source writes in the main checkout while every recipe and runtime uses the restricted work environment",
		async () => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath, dir } = setup(p, hello);
			Object.assign(deps.env, {
				SSH_AUTH_SOCK: "private",
				GH_TOKEN: "private",
				GITHUB_TOKEN: "private",
				TASKS_SESSION: "foreign",
				CODEX_THREAD_ID: "foreign",
			});
			const records = join(dir, "work.jsonl");
			const sourceRecords = join(dir, "source.jsonl");
			const record = join(p.root, "record.cjs");
			writeFileSync(
				record,
				`const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({ phase: process.argv[2], cwd: process.cwd(), env: process.env }) + "\\n");`,
			);
			writeFileSync(
				join(p.root, "justfile"),
				`probe := \`node record.cjs query\`
setup:
 node record.cjs setup
gate:
 node record.cjs gate
`,
			);
			execFileSync("git", ["add", "record.cjs", "justfile"], { cwd: p.root, env: p.env });
			execFileSync("git", ["commit", "-qm", "chore: environment fixture"], { cwd: p.root, env: p.env });
			const wrapper = join(dir, "tasks");
			writeFileSync(
				wrapper,
				`#!/usr/bin/env node
const fs = require('node:fs'); const { spawnSync } = require('node:child_process');
fs.appendFileSync(${JSON.stringify(sourceRecords)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + "\\n");
const r = spawnSync(${JSON.stringify(TASKS_BIN)}, process.argv.slice(2), { stdio: 'inherit' }); process.exit(r.status ?? 1);
`,
				{ mode: 0o755 },
			);
			traceWithNativeWriter(wrapper);
			const runtimeRecord = join(dir, "runtime.json");
			writeFileSync(policyPath, `${readFileSync(policyPath, "utf8")}FAKE_PI_RECORD = "${runtimeRecord}"\n`);
			const r = await run(id, policyPath, {
				...deps,
				tasksBin: wrapper,
				spawner: scopeSpawner,
				stopUnits: stopAttemptUnits,
			});
			expect(r.verdict?.outcome).toBe("passed");
			const work = readFileSync(records, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const runtime = JSON.parse(readFileSync(runtimeRecord, "utf8"));
			expect(work.map((row) => row.phase)).toContain("query");
			expect(work.map((row) => row.phase)).toContain("setup");
			for (const row of [...work, runtime]) {
				expect(row.env.HOME).toBe(p.env.HOME);
				for (const name of [
					"SSH_AUTH_SOCK",
					"GH_TOKEN",
					"GITHUB_TOKEN",
					"TASKS_SESSION",
					"TASKS_SESSION_PID",
					"TASKS_OWNER",
					"CODEX_THREAD_ID",
					"XDG_RUNTIME_DIR",
					"DBUS_SESSION_BUS_ADDRESS",
				])
					expect(row.env[name]).toBeUndefined();
				expect(row.env.PATH.split(":")[0]).toBe(join(deps.attemptsRoot, r.attemptId as string, "shim"));
				expect(readdirSync(row.env.GH_CONFIG_DIR)).toEqual([]);
			}
			const source = readFileSync(sourceRecords, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const writes = source.filter((row) => ["start", "note", "park"].includes(row.args[0]));
			expect(writes.map((row) => row.args[0])).toEqual(["note", "note", "park"]);
			expect(events(deps, r.attemptId).some((e) => e.type === "claimed")).toBe(true);
			for (const row of writes) {
				expect(row.cwd).toBe(p.root);
				expect(row.env.TASKS_SESSION).toBe(`band:${r.attemptId}`);
				expect(row.env.TASKS_OWNER).toBe("band");
				expect(Number(row.env.TASKS_SESSION_PID)).toBeGreaterThan(0);
			}
			const queries = events(deps, r.attemptId).filter((e) => e.type === "scope" && e.role === "probe");
			expect(queries.map((e) => e.argv)).toEqual([
				["true"],
				["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "just", "--summary"],
				["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "just", "--dry-run", "gate"],
				["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "just", "--summary"],
				["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "just", "--dry-run", "gate"],
				["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", "just", "--summary"],
			]);
			expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
		},
	);
	it.each([false, true])(
		"classifies failed recipe discovery with cancellation=%s before claiming",
		async (cancelled) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const before = await p.tasks.showNoFetch(id);
			const taskFile = join(p.root, "tasks", `${id}.md`);
			const bytes = readFileSync(taskFile);
			const { deps, policyPath } = setup(p, hello);
			const ac = new AbortController();
			deps.spawner = (spec) => {
				if (!spec.argv.includes("--dry-run")) return plainSpawner(spec);
				const running = plainSpawner({
					...spec,
					argv: [process.execPath, "-e", "process.stderr.write('discovery failed'); process.exit(1)"],
				});
				return {
					...running,
					done: running.done.then((exit) => {
						if (cancelled) ac.abort();
						return exit;
					}),
				};
			};
			const r = await run(id, policyPath, deps, ac.signal);
			expect(r).toMatchObject({
				ended: cancelled ? "cancelled" : "refused-at-start",
				exitCode: cancelled ? 130 : 2,
				verdict: null,
				reportPath: null,
			});
			expect(await p.tasks.showNoFetch(id)).toEqual(before);
			expect(readFileSync(taskFile)).toEqual(bytes);
			const ev = events(deps, r.attemptId);
			expect(ev.find((e) => e.type === "eligibility")).toMatchObject({ ok: false, check: "gate-dry-run-failed" });
			expect(ev.find((e) => e.type === "eligibility")?.detail).toContain("discovery failed");
			expect(ev.findLast((e) => e.type === "ended")).toMatchObject({
				type: "ended",
				reason: cancelled ? "cancelled" : "refused-at-start",
			});
			expect(ev.some((e) => ["claiming", "claimed", "workspace", "runtime-started", "review"].includes(e.type))).toBe(
				false,
			);
		},
	);
	it.skipIf(!userManagerAvailable(process.env))(
		"cancels recipe discovery and kills a daemonized project descendant without claiming the source",
		async () => {
			const dir = tmpDir();
			const marker = join(dir, "child");
			const p = await makeProject();
			const id = await addTask(p, "x");
			const script = join(p.root, "hang.cjs");
			const before = await p.tasks.showNoFetch(id);
			const taskFile = join(p.root, "tasks", `${id}.md`);
			const bytes = readFileSync(taskFile);
			writeFileSync(
				script,
				`const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); writeFileSync(${JSON.stringify(marker)}, String(child.pid)); setInterval(() => {}, 1000);`,
			);
			const tools = join(dir, "tools");
			mkdirSync(tools);
			writeFileSync(
				join(tools, "just"),
				`#!/bin/sh
if [ "$1" = --dry-run ]; then exec node '${script}'; fi
exec '${which("just", process.env.PATH ?? "")}' "$@"
`,
				{ mode: 0o755 },
			);
			execFileSync("git", ["add", "hang.cjs"], { cwd: p.root, env: p.env });
			execFileSync("git", ["commit", "-qm", "test: stage the cancellation fixture"], { cwd: p.root, env: p.env });
			const { deps, policyPath } = setup(p, hello);
			const ac = new AbortController();
			writeFileSync(policyPath, `${readFileSync(policyPath, "utf8")}PATH = "${tools}:${deps.env.PATH}"\n`);
			const cancel = whenExists(marker, 12000)
				.then(() => ac.abort())
				.catch(() => ac.abort());
			let pid: number | undefined;
			try {
				const r = await run(id, policyPath, { ...deps, spawner: scopeSpawner, stopUnits: stopAttemptUnits }, ac.signal);
				await cancel;
				expect(existsSync(marker), JSON.stringify(r)).toBe(true);
				expect(r).toMatchObject({ ended: "cancelled", exitCode: 130, verdict: null, reportPath: null });
				expect(await p.tasks.showNoFetch(id)).toEqual(before);
				expect(readFileSync(taskFile)).toEqual(bytes);
				const ev = events(deps, r.attemptId);
				expect(ev.find((e) => e.type === "eligibility")).toMatchObject({ ok: false, check: "gate-dry-run-failed" });
				expect(ev.findLast((e) => e.type === "ended")).toMatchObject({ type: "ended", reason: "cancelled" });
				expect(ev.some((e) => ["claiming", "claimed", "workspace", "runtime-started", "review"].includes(e.type))).toBe(
					false,
				);
				pid = Number(readFileSync(marker, "utf8"));
				expect(pid).toBeGreaterThan(0);
				let state = "";
				try {
					state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
				} catch {}
				expect(state === "" || state.startsWith("Z")).toBe(true);
			} finally {
				if (existsSync(marker)) {
					pid ??= Number(readFileSync(marker, "utf8"));
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
		},
	);
});

describe("startup ownership", () => {
	it.each(["attach", "stop"])(
		"reaps owned runtime through %s failure before releasing the attempt lock",
		async (failure) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(
				p,
				failure === "stop" ? { ...hello, reportModel: { provider: "other", id: "model" } } : hello,
			);
			let worker: Running | undefined;
			let completed = false;
			deps.spawner = (spec) => {
				if (!spec.unit.includes("-worker-")) return plainSpawner(spec);
				const r = plainSpawner(
					failure === "attach" ? { ...spec, output: { logPath: join(tmpDir(), "worker.log") } } : spec,
				);
				worker = r;
				if (failure === "stop") {
					const stop = r.stop;
					r.stop = async () => {
						await stop();
						throw new Error("custom stop rejected");
					};
					r.done = r.done.then(async (exit) => {
						await new Promise((resolve) => setTimeout(resolve, 200));
						completed = true;
						return exit;
					});
				}
				return r;
			};
			try {
				const r = await run(id, policyPath, deps);
				expect(r).toMatchObject({ ended: "unfinished", exitCode: 1 });
				expect(r.detail).toMatch(failure === "attach" ? /piped stdio/ : /custom stop rejected/);
				expect(worker?.child.pid).toBeGreaterThan(0);
				expect(() => process.kill(worker?.child.pid as number, 0)).toThrow();
				if (failure === "stop") expect(completed).toBe(true);
				expect(events(deps, r.attemptId).some((e) => e.type === "ended")).toBe(false);
				const lock = tryLock(join(deps.attemptsRoot, r.attemptId as string, "lock"));
				expect(lock).not.toBeNull();
				lock?.release();
			} finally {
				await worker?.stop().catch(() => {});
				await worker?.done.catch(() => {});
			}
		},
	);
});
