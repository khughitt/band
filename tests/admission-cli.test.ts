import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { fixtureLore } from "./helpers/lore.ts";
import { facts, hello, setup, whenExists } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject, registerLore } from "./helpers/tasks-project.ts";
it("initializes once and inspects the pinned journal without repairing a torn tail", async () => {
	const p = await makeProject();
	const id = await addTask(p, "inspect admission");
	const state = join(p.env.XDG_STATE_HOME, "band");
	const config = join(p.env.XDG_CONFIG_HOME, "band");
	mkdirSync(config, { recursive: true });
	const policy = join(config, "policy.toml");
	const draft = `${readFileSync("policy.example.toml", "utf8").replace('projects = ["mind6"]', `projects = ["${p.prefix}"]`)}\n[sources.tasks.dispatch.admission]\nstate_root = "${state}"\nexecution_cap = 2\ninteractive_reserve = 1\n`;
	writeFileSync(policy, draft);
	const cli = (args: string[]) =>
		spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], { env: p.env, encoding: "utf8" });
	const init = cli(["admission", "init"]);
	expect(init.status, init.stderr).toBe(0);
	const ns = JSON.parse(init.stdout).namespace;
	expect(ns).toMatch(/^[0-9a-f]{32}$/);
	appendFileSync(policy, `namespace = "${ns}"\n`);
	const journal = join(state, "admission", "journal.jsonl");
	for (const torn of [false, true]) {
		if (torn) appendFileSync(journal, '{"v":');
		const before = readFileSync(journal);
		for (const args of [["sweep"], ["resolve", "inspect", id], ["sweep"]]) {
			const observed = cli(args);
			const view = JSON.parse(observed.stdout).admission;
			if (torn) {
				expect(view).toMatchObject({ status: "unknown" });
				expect(JSON.parse(observed.stdout).review).toMatchObject({ lower_bound: true, headroom: null });
			} else
				expect(view).toMatchObject({
					status: "observed",
					namespace: ns,
					execution: { headroom: 1 },
					review: { headroom: 1 },
				});
		}
		expect(readFileSync(journal)).toEqual(before);
		expect(readdirSync(join(state, "attempts"))).toEqual([]);
	}
	expect(existsSync(join(state, "item-locks"))).toBe(false);
	expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
});

async function supervisedCli() {
	const p = await makeProject({ detachedRecords: true });
	const { deps, dir, policyPath } = setup(p, hello);
	const state = join(p.env.XDG_STATE_HOME, "band");
	writeFileSync(
		policyPath,
		readFileSync(policyPath, "utf8")
			.replace(/^namespace = .*\n/m, "")
			.replace(/^state_root = .*$/m, `state_root = "${state}"`)
			.replace("execution_cap = 10", "execution_cap = 1"),
	);
	const bin = join(dir, "cli-bin");
	mkdirSync(bin);
	const script = (file: string, body: string) => writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	symlinkSync(TASKS_BIN, join(bin, "tasks"));
	symlinkSync(deps.pi, join(bin, "pi"));
	script(
		join(bin, "systemctl"),
		'case "$2" in list-units|stop) exit 0;; is-active) echo inactive; exit 3;; *) exit 1;; esac',
	);
	script(
		join(bin, "systemd-run"),
		'while [ "$#" -gt 0 ] && [ "$1" != env ]; do shift; done; [ "$#" -gt 0 ] || exit 1; exec "$@"',
	);
	const agents = join(p.env.HOME, ".agents", "bin");
	mkdirSync(agents, { recursive: true });
	symlinkSync(deps.reviewEffort, join(agents, "review-effort"));
	script(
		join(agents, "harness-facts"),
		`case "$2" in headless-controls) echo '${JSON.stringify(await facts("headless-controls"))}';; usage-reported) echo '${JSON.stringify(await facts("usage-reported"))}';; *) echo null;; esac`,
	);
	const instructions = join(p.env.HOME, ".pi", "agent");
	mkdirSync(instructions, { recursive: true });
	const globalInstructions = join(instructions, "AGENTS.md");
	writeFileSync(globalInstructions, "# Fixture");
	const selector = fixtureLore(p.env, globalInstructions);
	registerLore(
		p.env,
		`case "$1 $2" in
"profile session") echo 'profile: fixture' ;;
"context select") exec '${selector.launcher.replaceAll("'", "'\\''")}' "$@" ;;
*) exit 64 ;;
esac`,
	);
	const env = { ...p.env, PATH: `${bin}:${p.env.PATH}`, FAKE_PI_SCRIPTS: deps.env.FAKE_PI_SCRIPTS };
	const cli = (args: string[]) =>
		spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], {
			cwd: p.root,
			env,
			encoding: "utf8",
			timeout: 25000,
		});
	const init = cli(["admission", "init"]);
	expect(init.status, init.stdout + init.stderr).toBe(0);
	const { namespace } = JSON.parse(init.stdout);
	writeFileSync(
		policyPath,
		readFileSync(policyPath, "utf8").replace(
			"[sources.tasks.dispatch.admission]",
			`[sources.tasks.dispatch.admission]\nnamespace = "${namespace}"`,
		),
	);
	const runArgs = (id: string) => ["run", id, "--model", "openrouter/fake-worker"];
	return { p, deps, dir, env, state, cli, runArgs };
}

it("reuses a recovered slot through the CLI and keeps a lost claim receipt unresolved", async () => {
	const { p, dir, env, state, cli, runArgs } = await supervisedCli();
	const first = await addTask(p, "first");
	const second = await addTask(p, "second");
	const third = await addTask(p, "third");

	const crash = async (id: string, boundary: string, contend: boolean) => {
		const preload = join(dir, `${boundary}.mjs`);
		const marker = join(dir, `${boundary}.entered`);
		writeFileSync(
			preload,
			`import {EventLog} from ${JSON.stringify(pathToFileURL(resolve("src/events.ts")).href)};import{writeFileSync}from"node:fs";const append=EventLog.prototype.append;EventLog.prototype.append=function(type,fields){const e=append.call(this,type,fields);if(type===${JSON.stringify(boundary)}){writeFileSync(${JSON.stringify(marker)},"1");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000);}return e;};`,
		);
		const runner = spawn(process.execPath, ["--import", preload, resolve("src/cli.ts"), ...runArgs(id)], {
			cwd: p.root,
			env,
			stdio: "ignore",
		});
		const ended = once(runner, "close");
		try {
			await whenExists(marker, 12000);
			if (contend) {
				expect(JSON.parse(cli(runArgs(second)).stdout).detail).toContain("admission-execution-cap");
				const journal = join(state, "admission/journal.jsonl");
				const original = readFileSync(journal);
				appendFileSync(journal, '{"v":');
				for (const command of [["sweep"], ["resolve", "inspect", id]]) {
					const report = JSON.parse(cli(command).stdout);
					expect(report.admission.status).toBe("unknown");
					expect(report.review).toMatchObject({ lower_bound: true, headroom: null });
				}
				writeFileSync(journal, original);
			}
		} finally {
			runner.kill("SIGKILL");
			await ended;
		}
	};
	await crash(first, "reserved", true);
	const recover = cli(["recover"]);
	expect(recover.status, recover.stdout + recover.stderr).toBe(0);
	expect(JSON.parse(recover.stdout).settlement).toMatchObject({ executionHeld: false, reviewHeld: false });
	const success = cli(runArgs(second));
	expect(JSON.parse(success.stdout), success.stderr).toMatchObject({ ended: "completed", exitCode: 0 });
	await crash(third, "claiming", false);
	const pending = cli(["recover"]);
	expect(pending.status, pending.stdout + pending.stderr).toBe(1);
	expect(JSON.parse(pending.stdout).settlement).toMatchObject({ executionHeld: false, reviewHeld: true });
	const bytes = readFileSync(join(state, "admission/journal.jsonl"));
	expect(JSON.parse(cli(["sweep"]).stdout).admission.execution.headroom).toBe(1);
	expect(cli(["recover"]).status).toBe(1);
	expect(readFileSync(join(state, "admission/journal.jsonl"))).toEqual(bytes);
	expect((await p.tasks.showNoFetch(third)).claim).toBeNull();
}, 60000);

it("keeps the execution slot while the reviewer helper survives the runner", async () => {
	const { p, deps, dir, env, cli, runArgs } = await supervisedCli();
	const id = await addTask(p, "interrupted reviewer helper");

	const marker = join(dir, "helper-pid");
	const release = join(dir, "helper-release");
	const finished = join(dir, "helper-ended");
	writeFileSync(
		deps.reviewEffort,
		`#!${process.execPath}
const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));const until=Date.now()+15000;while(!fs.existsSync(${JSON.stringify(release)})&&Date.now()<until)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);fs.writeFileSync(${JSON.stringify(finished)},"1");`,
	);
	const runner = spawn(process.execPath, [resolve("src/cli.ts"), ...runArgs(id)], {
		cwd: p.root,
		env,
		stdio: "ignore",
	});
	const closed = once(runner, "close");
	try {
		await whenExists(marker, 12000);
		runner.kill("SIGKILL");
		await closed;
		const pendingHelper = cli(["recover"]);
		expect(pendingHelper.status).toBe(1);
		expect(process.kill(Number(readFileSync(marker, "utf8")), 0)).toBe(true);
		const report = JSON.parse(cli(["sweep"]).stdout);
		expect(report.admission.execution.headroom).toBe(0);
		expect(report.admission.reservations.find((r: { source: { ref: string } }) => r.source.ref === id)).toMatchObject({
			executionHeld: true,
			reviewHeld: true,
		});
	} finally {
		runner.kill("SIGKILL");
		await closed;
		writeFileSync(release, "1");
		if (existsSync(marker)) await whenExists(finished, 5000);
	}
}, 60000);
