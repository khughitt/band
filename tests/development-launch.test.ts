import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { runDevelopment } from "../src/development/attempt.ts";
import { launchDevelopment } from "../src/development/launch.ts";
import type { DevelopmentResult } from "../src/development/result.ts";
import { fixtureEnvironment, fixturePaths, fixtureRun, sha256 } from "./fixtures/development-receipts.ts";

import { makeSupervisorFixture } from "./fixtures/development-supervisor.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function launchFixture(scenario: string, failAfterBundle = false) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-launch-"));
	roots.push(root);
	return makeSupervisorFixture(root, scenario, failAfterBundle);
}

const traced = (control: string, name: string) => JSON.parse(readFileSync(join(control, name), "utf8"));
const events = (stateRoot: string, id: string) =>
	readFileSync(join(stateRoot, id, "events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

function attemptId(result: DevelopmentResult): string {
	if (!result.attemptId) throw new Error("expected a development attempt ID");
	return result.attemptId;
}

it.each([false, true])("starts the fixed actor through fd 3 with failure mode %s", async (fail) => {
	const { source, control, request, stateRoot } = launchFixture("complete", fail);
	const result = await runDevelopment(request, stateRoot, new AbortController().signal);
	expect(result).toMatchObject({
		ended: true,
		runId: fixtureRun,
		disposition: fail ? "quarantined" : "clean",
		eligible: !fail,
	});
	const { args, env, pid } = traced(control, "started.json");
	expect(args.slice(0, 11)).toEqual([
		"run",
		"--development",
		"--repository",
		source.repository,
		"--base",
		source.base,
		"--deadline",
		"2",
		"--report-fd",
		"3",
		"--",
	]);
	expect(args.slice(11, 13)).toEqual(["/usr/bin/sh", "-c"]);
	expect(args[13]).toContain('git bundle create "$VERIFIABLY_DEVELOPMENT_BUNDLE"');
	expect(args.at(-1)).toBe(fail ? "1" : "0");
	const dir = join(stateRoot, attemptId(result));
	expect(env).toEqual({
		HOME: join(dir, "home"),
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		XDG_STATE_HOME: join(dir, "state"),
		XDG_CACHE_HOME: join(dir, "cache"),
		XDG_CONFIG_HOME: join(dir, "config"),
	});
	expect(events(stateRoot, attemptId(result))).toContainEqual(
		expect.objectContaining({
			type: "autonomy-disposition",
			runId: fixtureRun,
			grantSha256: sha256(readFileSync(join(fixturePaths(dir).directory, "grant.json"))),
		}),
	);
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
});

it.each(["no-report", "conflict", "oversized", "two-runs", "unfinished"])(
	"uses private evidence when supervisor reporting is %s",
	async (scenario) => {
		const { control, request, stateRoot } = launchFixture(scenario);
		const result = await runDevelopment(request, stateRoot, new AbortController().signal);
		expect(result.eligible).toBe(scenario === "no-report");
		if (scenario === "no-report") expect(result.runId).toBe(fixtureRun);
		else {
			expect(result.candidate).toBeNull();
			expect(result.detail).toBeTruthy();
		}
		if (scenario === "unfinished") expect(result.ended).toBe(false);
		expect(() => process.kill(traced(control, "started.json").pid, 0)).toThrow(/ESRCH/);
	},
);

async function untilFile(path: string): Promise<void> {
	const until = performance.now() + 3_000;
	while (!existsSync(path) && performance.now() < until) await setTimeout(15);
	expect(existsSync(path)).toBe(true);
}

function controller(fixture: ReturnType<typeof launchFixture>, holdReceiver = false) {
	const script = [
		'import fs from "node:fs";',
		'import subprocess from "node:child_process";',
		'import { syncBuiltinESMExports } from "node:module";',
		"const [moduleUrl, request, stateRoot, holdReceiver] = process.argv.slice(1);",
		"if (holdReceiver) {",
		"  const original = subprocess.spawn;",
		"  subprocess.spawn = (cmd, args, opts) => {",
		'    if (cmd === "/usr/bin/git" && args[0] === "init") {',
		'      fs.writeFileSync(holdReceiver, "");',
		'      return original("/usr/bin/sleep", ["3"], opts);',
		"    }",
		"    return original(cmd, args, opts);",
		"  };",
		"  syncBuiltinESMExports();",
		"}",
		"const ac = new AbortController();",
		'process.on("SIGINT", () => ac.abort());',
		'process.on("SIGTERM", () => ac.abort());',
		"const { runDevelopment } = await import(moduleUrl);",
		"console.log(JSON.stringify(await runDevelopment(JSON.parse(request), stateRoot, ac.signal)));",
	].join("\n");
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			script,
			new URL("../src/development/attempt.ts", import.meta.url).href,
			JSON.stringify(fixture.request),
			fixture.stateRoot,
			holdReceiver ? join(fixture.control, "receiver-started") : "",
		],
		{
			env: { ...fixtureEnvironment(fixture.root), ANTHROPIC_API_KEY: "fake-token", SSH_AUTH_SOCK: "fake-socket" },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	return { child, done: childResult(child) };
}

function childResult(child: ChildProcess): Promise<string> {
	return new Promise((resolve, reject) => {
		let out = "";
		let err = "";
		child.stdout?.on("data", (data) => {
			out += String(data);
		});
		child.stderr?.on("data", (data) => {
			err += String(data);
		});
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err || `controller exited ${code}`))));
	});
}

it.each([
	["before-report", "SIGINT"],
	["wait-stop", "SIGTERM"],
	["stop-clean", "SIGINT"],
] as const)(
	"cancels the %s child through its verified run on %s",
	async (scenario, signal) => {
		const fixture = launchFixture(scenario);
		const { control, stateRoot } = fixture;
		const { child, done } = controller(fixture);
		try {
			await untilFile(join(control, scenario === "before-report" ? "started.json" : "allocated"));
			child.kill(signal);
			if (scenario === "before-report") {
				await setTimeout(140);
				expect(existsSync(join(control, "stop.json"))).toBe(false);
				writeFileSync(join(control, "allocate"), "");
			}
			await untilFile(join(control, "stop.json"));
			child.kill(signal);
			const result: DevelopmentResult = JSON.parse(await done);
			const stopped = traced(control, "stop.json");
			const started = traced(control, "started.json");
			expect(stopped.args).toEqual(["run", "stop", fixtureRun]);
			expect(stopped.env).toEqual(started.env);
			expect(stopped.env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(existsSync(join(control, "completed"))).toBe(true);
			expect(result).toMatchObject({
				ended: true,
				eligible: false,
				candidate: null,
				reason: "cancelled",
				disposition: scenario === "stop-clean" ? "clean" : "quarantined",
			});
			const ledger = events(stateRoot, attemptId(result));
			expect(ledger.filter(({ type }) => type === "cancellation-requested")).toHaveLength(1);
			expect(ledger.at(-1)).toMatchObject({ type: "ended", reason: "cancelled" });
			expect(() => process.kill(started.pid, 0)).toThrow(/ESRCH/);
			expect(() => process.kill(stopped.pid, 0)).toThrow(/ESRCH/);
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				writeFileSync(join(control, "allocate"), "");
				child.kill("SIGTERM");
			}
			await done.catch(() => {});
		}
	},
	12_000,
);

it("records cancellation during reconstruction without later promotion", async () => {
	const fixture = launchFixture("complete");
	const { child, done } = controller(fixture, true);
	try {
		await untilFile(join(fixture.control, "receiver-started"));
		child.kill("SIGTERM");
		const result: DevelopmentResult = JSON.parse(await done);
		expect(result).toMatchObject({
			ended: true,
			disposition: "clean",
			eligible: false,
			candidate: null,
			reason: "cancelled",
		});
		const ledger = events(fixture.stateRoot, attemptId(result));
		expect(ledger.at(-1)).toMatchObject({ type: "ended", reason: "cancelled" });
		expect(ledger.filter(({ type }) => type === "cancellation-requested")).toHaveLength(1);
		expect(existsSync(join(fixture.control, "stop.json"))).toBe(false);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await done.catch(() => {});
	}
}, 9_000);

it("returns recovery promptly after reaping a supervisor with a held actor pipe", async () => {
	const { control, request, stateRoot } = launchFixture("inherited-pipe");
	const holderEnded = join(control, "pipe-holder-ended");
	try {
		const result = await runDevelopment({ ...request, deadlineSeconds: 3600 }, stateRoot, new AbortController().signal);
		expect(result).toMatchObject({ ended: false, eligible: false, candidate: null, runId: fixtureRun });
		expect(result.detail).toMatch(/pipe|descriptor/i);
		expect(existsSync(holderEnded)).toBe(false);
		expect(() => process.kill(traced(control, "started.json").pid, 0)).toThrow(/ESRCH/);
	} finally {
		await untilFile(holderEnded);
	}
}, 8_000);

it("reaps a timed out stop command and the unconfirmed supervisor", async () => {
	const { root, control, request } = launchFixture("ignore-stop");
	const attempt = join(root, "timeout-attempt");
	mkdirSync(attempt, { mode: 0o700 });
	const env = {
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		HOME: join(attempt, "home"),
		XDG_CONFIG_HOME: join(attempt, "config"),
		XDG_STATE_HOME: join(attempt, "state"),
		XDG_CACHE_HOME: join(attempt, "cache"),
	};
	const observed = await launchDevelopment(
		attempt,
		{ ...request, deadlineSeconds: 0.01 },
		env,
		new AbortController().signal,
		{ onRun: () => {}, onCancel: () => {} },
		{ overheadSeconds: 0.6, stopGraceSeconds: 0.45, termGraceSeconds: 0.1, stopTimeoutMs: 250 },
	);
	expect(observed).toMatchObject({ runId: fixtureRun, cancellation: "supervision-timeout", escalated: true });
	expect(existsSync(join(control, "completed"))).toBe(false);
	expect(() => process.kill(traced(control, "started.json").pid, 0)).toThrow(/ESRCH/);
	expect(() => process.kill(traced(control, "stop.json").pid, 0)).toThrow(/ESRCH/);
}, 6_000);

it.each(["contains-source", "inside-source-alias", "launcher-inside-source"])(
	"refuses unsafe path overlap %s before allocation",
	async (which) => {
		const { request, stateRoot, source } = launchFixture("complete");
		const alias = join(stateRoot, "..", "alias");
		let root = stateRoot;
		if (which === "contains-source") root = join(source.repository, "..");
		if (which === "inside-source-alias") {
			mkdirSync(join(alias, ".."), { recursive: true });
			symlinkSync(source.repository, alias);
			root = join(alias, "state");
		}
		if (which === "launcher-inside-source") {
			const launcher = join(source.repository, "local-autonomy");
			writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			request.autonomy = launcher;
		}
		const before = source.git("status", "--porcelain=v1");
		const result = await runDevelopment(request, root, new AbortController().signal);
		expect(result).toMatchObject({ attemptId: null, eligible: false, reason: "refused" });
		expect(source.git("status", "--porcelain=v1")).toBe(before);
		expect(existsSync(join(source.repository, "state"))).toBe(false);
	},
);

it("settles an idle verdict as ended, ineligible and not a failure", async () => {
	const { request, stateRoot } = launchFixture("idle");
	const result = await runDevelopment(request, stateRoot, new AbortController().signal);
	expect(result).toMatchObject({
		ended: true,
		runId: fixtureRun,
		disposition: "idle",
		eligible: false,
		candidate: null,
		reason: "idle",
		detail: null,
	});
});

it("marks the launch before the spawn and records the supervisor after it", async () => {
	const { root, control, request } = launchFixture("complete");
	const attempt = join(root, "marked-attempt");
	mkdirSync(attempt, { mode: 0o700 });
	const env = fixtureEnvironment(join(attempt, "home"));
	Object.assign(env, { XDG_STATE_HOME: join(attempt, "state"), XDG_CACHE_HOME: join(attempt, "cache") });
	const order: string[] = [];
	let supervisor: { pid: number } | null = null;
	await launchDevelopment(attempt, request, env, new AbortController().signal, {
		onLaunching: () => {
			order.push(existsSync(join(control, "started.json")) ? "launching after spawn" : "launching");
		},
		onSupervisor: (identity) => {
			order.push("supervisor");
			supervisor = identity;
		},
		onRun: () => order.push("run"),
		onCancel: () => order.push("cancel"),
	});
	expect(order.slice(0, 2)).toEqual(["launching", "supervisor"]);
	expect(supervisor).toMatchObject({ pid: traced(control, "started.json").pid });
});
