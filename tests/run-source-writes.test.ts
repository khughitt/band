import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { which } from "../src/environment.ts";
import { tryLock } from "../src/lock.ts";
import { recoverAll } from "../src/recovery.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { traceWithNativeWriter, workflow } from "./helpers/resolution-run.ts";
import { events, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

describe("source-write failure boundaries", () => {
	it("keeps a timed-out fenced claim unknown after the record write", async () => {
		const p = await makeProject();
		const id = await addTask(p, "partial publication");
		const { deps, policyPath } = setup(p, hello);
		const hooks = join(p.root, ".git", "hooks");
		execFileSync("git", ["config", "core.hooksPath", hooks], { cwd: p.root, env: p.env });
		execFileSync("git", ["config", "hook.pre-commit.enabled", "true"], { cwd: p.root, env: p.env });
		writeFileSync(join(hooks, "pre-commit"), '#!/bin/sh\necho "$$" > "$HOME/held-hook"\nexec sleep 15\n', {
			mode: 0o700,
		});
		const start = TasksCli.prototype.fencedStart;
		const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementationOnce(function (this: TasksCli, ...args) {
			return start.call(new TasksCli({ bin: this.bin, cwd: this.cwd, env: this.env, timeoutMs: 1500 }), ...args);
		});
		try {
			const result = await run(id, policyPath, deps);
			expect(existsSync(join(p.env.HOME, "held-hook"))).toBe(true);
			expect(result).toMatchObject({ ended: "unfinished", exitCode: 1 });
			expect(result.detail).toContain("publication unknown");
			expect(events(deps, result.attemptId).some((e) => e.type === "claim-refused")).toBe(false);
			const before = await p.tasks.showNoFetch(id);
			expect(before.claim?.session).toBe(`band:${result.attemptId}`);
			await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] });
			expect(await p.tasks.showNoFetch(id)).toEqual(before);
		} finally {
			spy.mockRestore();
		}
	});
	it("returns task-write failure for the start note, preserves cleanup errors, and recovers without launching a worker", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath, dir } = setup(p, hello);
		const wrapper = join(dir, "tasks");
		writeFileSync(
			wrapper,
			`#!/bin/sh
if [ "$1" = note ]; then echo 'note refused' >&2; exit 1; fi
exec '${TASKS_BIN}' "$@"
`,
			{ mode: 0o755 },
		);
		traceWithNativeWriter(wrapper);
		const r = await run(id, policyPath, {
			...deps,
			tasksBin: wrapper,
			stopUnits: async () => {
				throw new Error("independent sweep failed");
			},
		});
		expect(r).toMatchObject({ ended: "unfinished", exitCode: 4 });
		expect(r.detail).toContain("note refused");
		expect(r.detail).toContain("independent sweep failed");
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("a write to the task failed");
		expect(events(deps, r.attemptId).some((e) => e.type === "scope" && e.role === "worker")).toBe(false);
		expect(
			(await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }))[0],
		).toMatchObject({ ended: "report-failed" });
		expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
	});
	it.each(["note", "park"] as const)("stops after observing claim loss before the terminal %s", async (boundary) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath, dir } = setup(p, hello);
		const wrapper = join(dir, "tasks");
		const writes = join(dir, "writes");
		writeFileSync(
			wrapper,
			String.raw`#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const report = join(${JSON.stringify(deps.attemptsRoot)}, process.env.TASKS_SESSION?.slice(5) ?? "", "attempt-report.md");
const reporting = existsSync(report);
if (reporting && ["note", "park"].includes(args[0])) appendFileSync(${JSON.stringify(writes)}, args[0] + "\n");
const env = ${JSON.stringify(p.env)};
for (const key of ["TASKS_FORMAT", "TASKS_SESSION", "TASKS_SESSION_PID", "TASKS_OWNER"]) {
	if (process.env[key] !== undefined) env[key] = process.env[key];
}
const result = spawnSync(${JSON.stringify(TASKS_BIN)}, args, { encoding: "utf8", env });
process.stderr.write(result.stderr);
if (reporting && args[0] === "show" && result.status === 0 &&
	(${JSON.stringify(boundary)} === "note" || existsSync(${JSON.stringify(writes)}) && readFileSync(${JSON.stringify(writes)}, "utf8") === "note\n")) {
	const state = JSON.parse(result.stdout);
	state.claim = { session: "person:foreign", live: true, owner: "person" };
	console.log(JSON.stringify(state));
} else process.stdout.write(result.stdout);
process.exitCode = result.status ?? 1;
`,
			{ mode: 0o755 },
		);
		const stopUnits = vi.fn(async () => []);
		traceWithNativeWriter(wrapper);
		const result = await run(id, policyPath, { ...deps, tasksBin: wrapper, stopUnits });
		expect(result, result.detail).toMatchObject({ ended: "unfinished", exitCode: 4, verdict: { outcome: "passed" } });
		expect(stopUnits).toHaveBeenCalledExactlyOnceWith(result.attemptId, expect.anything());
		const log = events(deps, result.attemptId);
		expect(log.filter((e) => e.type === "write-failed")).toEqual([
			expect.objectContaining({
				cause: "claim-lost",
				write: boundary,
				ref: id,
				error: expect.stringContaining("claim"),
			}),
		]);
		expect(log.some((e) => e.type === "ended")).toBe(false);
		expect(existsSync(writes) ? readFileSync(writes, "utf8") : "").toBe(boundary === "park" ? "note\n" : "");
		const source = await p.tasks.showNoFetch(id);
		expect((await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits }))[0]).toMatchObject({
			case: 4,
			ended: "report-failed",
		});
		expect(await p.tasks.showNoFetch(id)).toEqual(source);
	});

	it.each([
		{ failure: { cause: "claim-lost" }, recoveryCase: 4 },
		{ failure: {}, recoveryCase: 2 },
	])(
		"honors an independently persisted write failure before reporting (recovery case $recoveryCase)",
		async ({ failure, recoveryCase }) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(p, hello);
			const start = deps.spawner;
			const stopUnits = vi.fn(async () => []);
			const result = await run(id, policyPath, {
				...deps,
				stopUnits,
				spawner: (spec) => {
					if (spec.unit.endsWith("-review-1")) {
						const attempt = spec.unit.slice(5, -9);
						execFileSync(
							process.execPath,
							[
								"--input-type=module",
								"-e",
								`import { EventLog } from ${JSON.stringify(resolve("src/events.ts"))};
						new EventLog(${JSON.stringify(join(deps.attemptsRoot, attempt, "events.jsonl"))})
							.append("write-failed", ${JSON.stringify({ ...failure, ref: id, write: "note", error: "fixture ownership refusal" })});`,
							],
							{ env: p.env, cwd: p.root },
						);
					}
					return start(spec);
				},
			});
			expect(result).toMatchObject({ ended: "unfinished", exitCode: 4 });
			expect(stopUnits).toHaveBeenCalledExactlyOnceWith(result.attemptId, expect.anything());
			const log = events(deps, result.attemptId);
			expect(log.filter((event) => event.type === "write-failed")).toHaveLength(1);
			expect(log.filter((event) => event.type === "reported").map((event) => event.write)).toEqual(["note"]);
			expect(log.some((event) => event.type === "ended")).toBe(false);
			const source = await p.tasks.showNoFetch(id);
			expect(source.task.notes.some((note) => note.text.includes(" — verdict "))).toBe(false);
			expect(source.park).toBeNull();
			expect((await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits }))[0]).toMatchObject(
				{ case: recoveryCase, ended: "report-failed" },
			);
			if (recoveryCase === 4) expect(await p.tasks.showNoFetch(id)).toEqual(source);
			else expect((await p.tasks.showNoFetch(id)).park?.session).toBe(`band:${result.attemptId}`);
		},
	);

	it("reports a failed post-claim recipe query as workspace failure with its diagnostic", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath, dir } = setup(p, hello);
		const tools = join(dir, "tools");
		mkdirSync(tools);
		writeFileSync(
			join(tools, "just"),
			`#!/bin/sh
case "$PWD" in */.worktrees/*)
  if [ "$1" = --summary ]; then
    [ -e '${join(dir, "tree-checked")}' ] && { echo 'recipe lookup failed' >&2; exit 7; }
    touch '${join(dir, "tree-checked")}'
  fi
;; esac
exec '${which("just", process.env.PATH ?? "")}' "$@"
`,
			{ mode: 0o755 },
		);
		writeFileSync(policyPath, `${readFileSync(policyPath, "utf8")}PATH = "${tools}:${deps.env.PATH}"\n`);
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
		expect(events(deps, r.attemptId).find((e) => e.type === "baseline")).toMatchObject({
			ok: false,
			step: "setup discovery",
		});
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("recipe lookup failed");
		expect((await p.tasks.showNoFetch(id)).park?.reason).toBe("environment");
		expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
	});
});

it("retains prior unresolved and current retry facts in pending and failed reports through recovery", async () => {
	const f = await workflow("fresh", true);
	f.cap(2);
	const pending = join(f.dir, "report-before-verdict-write.md");
	const note = TasksCli.prototype.note;
	const refused = vi.spyOn(TasksCli.prototype, "note").mockImplementation(async function (this: TasksCli, id, text) {
		if (text.includes(" — verdict ")) {
			writeFileSync(
				pending,
				readFileSync(join(f.deps.attemptsRoot, this.env.TASKS_SESSION.slice(5), "attempt-report.md")),
			);
			throw Error("verdict note refused");
		}
		return note.call(this, id, text);
	});
	f.deps.stopUnits = async () => {
		throw new Error("cleanup still unverified");
	};
	const result = await f.retry();
	expect(result, result.detail).toMatchObject({ ended: "unfinished", exitCode: 4, verdict: { outcome: "passed" } });
	expect(result.detail).toContain("verdict note refused");
	expect(result.detail).toContain("cleanup still unverified");
	const B = result.attemptId as string;
	const pendingReport = readFileSync(pending, "utf8");
	const retained = readFileSync(result.reportPath as string, "utf8");
	for (const report of [pendingReport, retained]) {
		expect(report).toContain("## Resolution observed at admission");
		expect(report).toContain(`attempt ${f.A.id}: agent verdict: passed; source judgment: pending`);
		expect(report).toContain(`attempt ${B}: agent verdict: passed; source judgment: pending`);
		expect(report).toContain("source status: doing");
		expect(report).toContain(`"consumedBy":"${B}"`);
		expect(report).toContain(`"id":"${f.grant.id}"`);
		expect(report).toContain("use band resolve inspect for current resolution");
	}
	expect(events(f.deps, B).some((e) => e.type === "ended")).toBe(false);
	refused.mockRestore();
	const recovered = await recoverAll(f.deps.attemptsRoot, {
		env: f.deps.env,
		tasksBin: f.deps.tasksBin,
		stopUnits: async () => [],
	});
	expect(recovered).toEqual([expect.objectContaining({ id: B, ended: "report-failed" })]);
	const after = readFileSync(result.reportPath as string, "utf8");
	expect(after.startsWith(retained)).toBe(true);
	expect(after).toContain(`attempt ${f.A.id}: agent verdict: passed; source judgment: pending`);
	expect(after).toContain(`attempt ${B}: agent verdict: passed; source judgment: pending`);
	expect(after).toContain("## Recovery");
	expect(readFileSync(f.A.reportPath)).toEqual(f.originalAReport);
	expect(events(f.deps, f.A.id).filter((e) => e.type === "retry-consumed")).toHaveLength(1);
}, 120_000);

it.each(["start confirmation", "post-claim snapshot", "second post-claim read", "wrong report identity"] as const)(
	"keeps the first failed ownership observation at %s through recovery",
	async (where) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, dir, policyPath } = setup(p, hello);
		const counter = join(dir, "claim-reads");
		const wrapper = join(dir, "tasks");
		writeFileSync(
			wrapper,
			`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const [verb] = args;
const env = ${JSON.stringify(p.env)};
for (const name of ["TASKS_FORMAT", "TASKS_SESSION", "TASKS_SESSION_PID", "TASKS_OWNER"])
	if (process.env[name] !== undefined) env[name] = process.env[name];
const result = require("node:child_process").spawnSync(${JSON.stringify(TASKS_BIN)}, args, { env, encoding: "utf8" });
const counter = ${JSON.stringify(counter)};
const where = ${JSON.stringify(where)};
let out = result.stdout;
if (result.status === 0 && verb === "show" && JSON.parse(out).claim?.session?.startsWith("band:") && !fs.existsSync(counter)) fs.writeFileSync(counter, "0");
if (result.status === 0 && verb === "show" && fs.existsSync(counter)) {
	const read = Number(fs.readFileSync(counter, "utf8")) + 1;
	fs.writeFileSync(counter, String(read));
	const report = require("node:path").join(${JSON.stringify(deps.attemptsRoot)}, env.TASKS_SESSION?.slice(5) ?? "", "attempt-report.md");
	if ((where === "start confirmation" && read === 1) || (where === "post-claim snapshot" && read === 2) || (where === "second post-claim read" && read === 3)) {
		const state = JSON.parse(out);
		state.claim = { session: "person:foreign", live: true, owner: "person" };
		out = JSON.stringify(state);
	} else if (where === "wrong report identity" && fs.existsSync(report)) {
		const state = JSON.parse(out);
		state.task.id = "tst-000000";
		out = JSON.stringify(state);
	}
}
process.stdout.write(out);
process.stderr.write(result.stderr);
process.exitCode = result.status ?? 1;
`,
			{ mode: 0o700 },
		);
		const stopUnits = vi.fn(async () => []);
		traceWithNativeWriter(wrapper);
		const result = await run(id, policyPath, { ...deps, tasksBin: wrapper, stopUnits });
		expect(result, result.detail).toMatchObject({ ended: "unfinished", exitCode: 4 });
		expect(stopUnits).toHaveBeenCalledTimes(1);
		const log = events(deps, result.attemptId);
		const writes = log.filter((e) => e.type === "reported");
		expect(writes).toHaveLength(where === "wrong report identity" ? 1 : 0);
		expect(log.some((e) => e.type === "ended" || e.type === "admission-recovered")).toBe(false);
		const failures = log.filter((e) => e.type === "write-failed");
		expect(failures).toEqual([expect.objectContaining({ ref: id, write: "note" })]);
		expect(failures[0].cause).toBe(where === "wrong report identity" ? undefined : "claim-lost");
		const state = await p.tasks.showNoFetch(id);
		expect((await recoverAll(deps.attemptsRoot, { env: deps.env, tasksBin: TASKS_BIN, stopUnits }))[0]).toMatchObject({
			ended: "report-failed",
			case: where === "wrong report identity" ? 2 : 4,
		});
		if (where !== "wrong report identity") expect(await p.tasks.showNoFetch(id)).toEqual(state);
	},
);
