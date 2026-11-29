import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { claimTask } from "../src/adapters/tasks/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { TASKS_BIN, addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

it("delegates only the helper's resolve, no-fetch show and claim-scoped assignment note", async () => {
	const p = await makeProject();
	const { flags, sentinel } = externalPlan(p);
	const id = await addTask(p, "effort", flags);
	resetProvider(sentinel);
	execFileSync(TASKS_BIN, ["show", id, "--json"], { env: p.env, cwd: p.root });
	resetProvider(sentinel);

	const a = createAttempt(tmpDir(), {});
	try {
		const env: Record<string, string> = {
			...p.env,
			TASKS_SESSION: `band:${a.id}`,
			TASKS_SESSION_PID: String(process.pid),
			TASKS_OWNER: "band",
		};
		expect(await claimTask(a, p.tasks.withEnv(env), id)).toMatchObject({ ok: true });
		const alias = `old-${id.slice(-6)}`;
		const seen = join(a.dir, "argv.jsonl");
		const bin = join(a.dir, "trusted-tasks");
		writeFileSync(
			bin,
			String.raw`#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(seen)}, JSON.stringify(args) + "\n");
if (args[0] === "resolve" && args[1] === ${JSON.stringify(alias)}) {
	console.log(JSON.stringify({ results: [{input: args[1], status: "resolved", id: ${JSON.stringify(id)}}], warnings: [] }));
	process.exit(0);
}
const r = spawnSync(${JSON.stringify(TASKS_BIN)}, args, { env: ${JSON.stringify(env)}, stdio: "inherit" });
process.exitCode = r.status ?? 1;
`,
			{ mode: 0o700 },
		);
		const call = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[resolve("src/adapters/tasks/effort-command.ts"), bin, alias, a.id, a.log.path, env.PATH, ...args],
				{ cwd: p.root, env, encoding: "utf8" },
			);

		expect(JSON.parse(call("resolve", p.prefix, "--json").stdout).results[0]).toMatchObject({ prefix: p.prefix });
		expect(JSON.parse(call("show", id, "--json").stdout).task.id).toBe(id);
		expect(existsSync(sentinel)).toBe(false);
		const history = "old-aaaaaa";
		call("show", history, "--json");
		call("resolve", history, "--json");

		const unit = `old-${id.split("-").at(-1)}`;
		const effort = `effort: reviewer-effort-1 — unit ${unit} — assigned medium`;
		for (const args of [
			["show", "--help", "--json"],
			["show", id, "--json", "--fetch"],
			["show", id],
			["resolve", "--all", "--json"],
			["resolve", id, p.prefix, "--json"],
			["-C", p.root, "show", id, "--json"],
			["note", "tst-aaaaaa", effort, "--json"],
			["note", id, "unrelated text", "--json"],
			["note", id, `${effort}\nextra`, "--json"],
			["note", id, effort, "--json", "--stamp"],
			["done", id, "--json"],
		]) {
			const bad = call(...args);
			expect(bad.status, args.join(" ")).not.toBe(0);
			expect(bad.stderr, args.join(" ")).toMatch(/effort adapter/);
		}
		const landed = call("note", id, effort, "--json");
		expect(landed.status, landed.stderr).toBe(0);
		expect((await p.tasks.showNoFetch(id)).task.notes.map((note) => note.text)).toContain(effort);
		expect(
			readFileSync(seen, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual([
			["resolve", p.prefix, "--json"],
			["show", "--no-fetch", id, "--json"],
			["show", "--no-fetch", history, "--json"],
			["resolve", history, "--json"],
			["resolve", alias, "--json"],
			["show", "--no-fetch", id, "--json"],
			["note", id, effort, "--json"],
		]);
	} finally {
		a.lock.release();
	}
});
