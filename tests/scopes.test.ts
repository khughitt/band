import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { bandEnv } from "../src/environment.ts";
import {
	ScopeError,
	plainSpawner,
	scopeSpawner,
	startInScope,
	stopAttemptUnits,
	stopUnit,
	unitName,
	userManagerAvailable,
} from "../src/scopes.ts";
import { tmpDir } from "./helpers/tmp.ts";

import type { Attempt } from "../src/attempts.ts";
import type { Running } from "../src/scopes.ts";

vi.mock("node:child_process", { spy: true });

const runs: Running[] = [];
const attempts: Attempt[] = [];
const pidFiles: string[] = [];
const units = new Set<string>();
const track = (running: Running) => {
	runs.push(running);
	if (haveManager && running.unit.startsWith("band-")) units.add(running.unit);
	return running;
};
const attempt = () => {
	const a = createAttempt(tmpDir(), {});
	attempts.push(a);
	return a;
};
const pidPath = () => {
	const path = join(tmpDir(), "pid");
	pidFiles.push(path);
	return path;
};
afterEach(async () => {
	const errors: unknown[] = [];
	for (const unit of units) {
		const stopped = spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], {
			env,
			encoding: "utf8",
			timeout: 30_000,
		});
		if (stopped.status !== 0 && stopped.status !== 5) errors.push(new Error(`cleanup ${unit}: ${stopped.stderr}`));
	}
	units.clear();
	for (const running of runs.splice(0)) {
		try {
			await running.stop();
		} catch (error) {
			errors.push(error);
		}
		await Promise.allSettled([running.done]);
	}
	for (const path of pidFiles.splice(0)) {
		if (!existsSync(path)) continue;
		const pid = Number(readFileSync(path, "utf8"));
		if (!Number.isInteger(pid) || pid <= 0) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ESRCH") errors.push(e);
		}
	}
	for (const a of attempts.splice(0)) a.lock.release();
	if (errors.length) throw new AggregateError(errors, "scope test cleanup failed");
});

const alive = (pid: number) => {
	expect(Number.isInteger(pid) && pid > 0).toBe(true);
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const env = bandEnv(process.env);
const haveManager = userManagerAvailable(process.env);

it("shares an absolute shutdown deadline across scope stop and post-exit reap", async () => {
	const dir = tmpDir();
	const calls = join(dir, "calls");
	writeFileSync(calls, "");
	writeFileSync(join(dir, "systemd-run"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
	writeFileSync(join(dir, "systemctl"), `#!/bin/sh\necho call >> '${calls}'\nexec sleep 2\n`, { mode: 0o755 });
	const began = Date.now();
	const r = scopeSpawner({
		unit: "fixture-deadline",
		argv: ["unused"],
		cwd: dir,
		output: "pipe",
		stopDeadlineMs: began + 200,
		env: { PATH: `${dir}:${process.env.PATH ?? ""}`, HOME: dir, USER: "fixture" },
	});
	runs.push(r);
	await r.stop();
	const exit = await r.done;
	expect(Date.now() - began).toBeLessThan(1000);
	expect(exit.stopError).toMatch(/within|deadline/);
	expect(exit.leftover).toMatch(/within|deadline/);
	expect(alive(r.child.pid as number)).toBe(false);
	expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
});

describe("unitName", () => {
	it("names attempt, role and run", () => {
		expect(unitName("01JX", "checks", 2)).toBe("band-01JX-checks-2");
	});
});

describe("stopAttemptUnits with a stubbed systemctl", () => {
	it("throws when a unit is still running after its stop", async () => {
		const stuck = async (_cmd: string, args: string[]) =>
			args[1] === "list-units"
				? {
						code: 0,
						out: "band-01JX-worker-1.scope loaded active running x\n",
						err: "",
					}
				: { code: 0, out: "", err: "" };
		await expect(stopAttemptUnits("01JX", env, stuck)).rejects.toThrow(
			/still running after stop: band-01JX-worker-1.scope/,
		);
	});
	it("accepts a unit that went away (exit 5) and one that is inactive afterwards", async () => {
		let listed = 0;
		const ok = async (_cmd: string, args: string[]) =>
			args[1] === "list-units"
				? {
						code: 0,
						out:
							listed++ === 0
								? "band-01JX-checks-1.scope loaded active running x\n"
								: "band-01JX-checks-1.scope loaded inactive dead x\n",
						err: "",
					}
				: { code: 5, out: "", err: "not loaded" };
		await expect(stopAttemptUnits("01JX", env, ok)).resolves.toEqual(["band-01JX-checks-1.scope"]);
	});
});

describe("stopAttemptUnits without a reachable manager", () => {
	it("throws ScopeError rather than reporting success", async () => {
		const broken = {
			...env,
			XDG_RUNTIME_DIR: "/nonexistent",
			DBUS_SESSION_BUS_ADDRESS: "",
		};
		await expect(stopAttemptUnits("01JNOPE", broken)).rejects.toBeInstanceOf(ScopeError);
		await expect(stopUnit("band-01JNOPE-worker-1", broken)).rejects.toBeInstanceOf(ScopeError);
	});
});

describe("startInScope", () => {
	it("stops the run when its signal aborts", async () => {
		const a = attempt();
		const ac = new AbortController();
		const r = track(
			startInScope(a, plainSpawner, "checks", {
				argv: ["sleep", "30"],
				env,
				cwd: "/",
				output: "pipe",
				signal: ac.signal,
			}),
		);
		setTimeout(() => ac.abort(), 100);
		expect((await r.done).stopped).toBe(true);
		a.lock.release();
	});
});

describe("startInScope's record", () => {
	it("logs scope-ended with the exit before the caller's wait returns", async () => {
		const a = attempt();
		const r = track(
			startInScope(a, plainSpawner, "probe", {
				argv: ["sh", "-c", "exit 3"],
				env,
				cwd: "/",
				output: "pipe",
			}),
		);
		await r.done;
		const ended = a.log.read().events.find((e) => e.type === "scope-ended");
		expect(ended).toMatchObject({
			unit: `band-${a.id}-probe-1`,
			exit: { code: 3 },
		});
		a.lock.release();
	});
});

describe("plainSpawner", () => {
	it("ends what the main process left in its group before reporting done", async () => {
		const pidFile = pidPath();
		const r = track(
			plainSpawner({
				unit: "u",
				argv: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; exit 0`],
				env,
				cwd: "/",
				output: "pipe",
			}),
		);
		const exit = await r.done;
		expect(exit.code).toBe(0);
		await new Promise((res) => setTimeout(res, 50));
		expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
	});
	it("captures exit status and stops the process group at the timeout", async () => {
		const r = track(
			plainSpawner({
				unit: "u",
				argv: ["sh", "-c", "sleep 30"],
				env,
				cwd: "/",
				timeoutMs: 200,
				output: "pipe",
			}),
		);
		const exit = await r.done;
		expect(exit.timedOut).toBe(true);
	});
});

describe.skipIf(!haveManager)("scopeSpawner (needs a user systemd manager)", () => {
	it("keeps stdio and reports the exit status", async () => {
		const r = track(
			scopeSpawner({
				unit: `band-test-${process.pid}-a`,
				argv: ["sh", "-c", "echo hi; exit 4"],
				env,
				cwd: "/",
				output: "pipe",
			}),
		);
		let out = "";
		r.child.stdout?.on("data", (d) => {
			out += d;
		});
		const exit = await r.done;
		expect(exit.code).toBe(4);
		expect(out).toBe("hi\n");
	});
	it("ends a detached grandchild when the scope stops at its timeout", async () => {
		const pidFile = pidPath();
		const script = `setsid sleep 300 & echo $! > ${pidFile}; wait`;
		const r = track(
			scopeSpawner({
				unit: `band-test-${process.pid}-b`,
				argv: ["sh", "-c", script],
				env,
				cwd: "/",
				timeoutMs: 500,
				output: "pipe",
			}),
		);
		const exit = await r.done;
		expect(exit.timedOut).toBe(true);
		const pid = Number(readFileSync(pidFile, "utf8"));
		await new Promise((res) => setTimeout(res, 200));
		expect(alive(pid)).toBe(false);
	});
	it("ends a detached child the main process left behind before reporting done, under the ceiling", async () => {
		const pidFile = pidPath();
		const unit = `band-test-${process.pid}-orphan`;
		const r = track(
			scopeSpawner({
				unit,
				argv: ["sh", "-c", `setsid sleep 30 & echo $! > ${pidFile}; exit 0`],
				env,
				cwd: "/",
				timeoutMs: 150,
				output: "pipe",
			}),
		);
		const exit = await r.done;
		expect(exit).toMatchObject({ code: 0, timedOut: false });
		expect(exit.leftover).toBeUndefined();
		expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
		const state = spawnSync("systemctl", ["--user", "is-active", `${unit}.scope`], {
			env,
			encoding: "utf8",
		}).stdout.trim();
		expect(["inactive", "unknown"]).toContain(state);
	});
	it("bounds the cleanup of a leftover that ignores SIGTERM by the stop timeout", async () => {
		const pidFile = pidPath();
		const unit = `band-test-${process.pid}-stubborn`;
		const script = `setsid sh -c 'trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 1; done' & sleep 0.2; exit 0`;
		const started = Date.now();
		const r = track(
			scopeSpawner({
				unit,
				argv: ["sh", "-c", script],
				env,
				cwd: "/",
				timeoutMs: 150,
				stopTimeoutSec: 1,
				output: "pipe",
			}),
		);
		const exit = await r.done;
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(exit.leftover).toBeUndefined();
		expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
	});
	it("strips the user-manager variables inside the scope", async () => {
		const r = track(
			scopeSpawner({
				unit: `band-test-${process.pid}-c`,
				argv: ["sh", "-c", 'echo "[$XDG_RUNTIME_DIR]"'],
				env,
				cwd: "/",
				output: "pipe",
			}),
		);
		let out = "";
		r.child.stdout?.on("data", (d) => {
			out += d;
		});
		await r.done;
		expect(out).toBe("[]\n");
	});
	it("treats stopping an absent unit as done", async () => {
		await expect(stopUnit(`band-test-${process.pid}-absent-1`, env)).resolves.toBeUndefined();
		await expect(stopAttemptUnits(`ABSENT${process.pid}`, env)).resolves.toEqual([]);
	});
	it("stops every unit of an attempt by prefix", async () => {
		const a = attempt();
		const r = track(
			startInScope(a, scopeSpawner, "worker", {
				argv: ["sleep", "300"],
				env,
				cwd: "/",
				output: "pipe",
			}),
		);
		await new Promise((res) => setTimeout(res, 300));
		const stopped = await stopAttemptUnits(a.id, env);
		expect(stopped).toEqual([`band-${a.id}-worker-1.scope`]);
		const exit = await r.done;
		expect(exit.code === null || exit.signal !== null).toBe(true);
		expect(
			a.log
				.read()
				.events.filter((e) => e.type === "scope")
				.map((e) => e.unit),
		).toEqual([`band-${a.id}-worker-1`]);
		a.lock.release();
	});
});

function verificationShim(body: string) {
	const dir = tmpDir("band-verify-");
	const marker = join(dir, "stopped");
	const checked = join(dir, "checked");
	writeFileSync(join(dir, "systemd-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(
		join(dir, "systemctl"),
		`#!/bin/sh
case "$2" in
 stop) printf stopped > '${marker}'; exit 0 ;;
 is-active) printf checked > '${checked}'; ${body} ;;
 *) exit 99 ;;
esac
`,
		{ mode: 0o755 },
	);
	return { dir, marker, checked, env: { ...env, PATH: `${dir}:${env.PATH}` } };
}

describe("scope cleanup verification", () => {
	it("records failed verification after a successful stop, even with empty stdout", async () => {
		const shim = verificationShim("echo verification-denied >&2; exit 8");
		const r = track(scopeSpawner({ unit: "verify-failed", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }));
		const exit = await r.done;
		expect(readFileSync(shim.marker, "utf8")).toBe("stopped");
		expect(exit.code).toBe(0);
		expect(exit.leftover).toMatch(/is-active.*exit 8.*verification-denied/);
	});
	it.each([
		["inactive", 3],
		["inactive", 4],
		["unknown", 4],
	])("accepts recognized ended state %s at exit %i", async (state, code) => {
		const shim = verificationShim(`echo ${state}; exit ${code}`);
		const r = track(scopeSpawner({ unit: "verify-ended", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }));
		expect((await r.done).leftover).toBeUndefined();
		expect(readFileSync(shim.marker, "utf8")).toBe("stopped");
	});
	it.each([
		["active", 0],
		["activating", 0],
		["deactivating", 0],
		["reloading", 0],
		["inactive", 0],
		["inactive", 8],
		["unknown", 0],
		["unknown", 3],
		["mystery", 3],
		["", 4],
	])("rejects unverified state %s at exit %i", async (state, code) => {
		const shim = verificationShim(`printf '%s\\n' '${state}'; exit ${code}`);
		const r = track(
			scopeSpawner({ unit: "verify-unverified", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }),
		);
		expect((await r.done).leftover).toBeDefined();
	});
	it("records a status-command execution error", async () => {
		const shim = verificationShim("exit 0");
		writeFileSync(
			join(shim.dir, "systemctl"),
			`#!/bin/sh\nif [ "$2" = stop ]; then printf stopped > '${shim.marker}'; /bin/rm "$0"; exit 0; fi\n`,
			{ mode: 0o755 },
		);
		shim.env.PATH = shim.dir;
		const r = track(
			scopeSpawner({ unit: "verify-exec-error", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }),
		);
		expect((await r.done).leftover).toMatch(/is-active.*exit null.*ENOENT/);
	});
});

describe("userManagerAvailable", () => {
	it("builds the probe child's environment from the band allowlist", () => {
		const dir = tmpDir("band-manager-");
		writeFileSync(
			join(dir, "systemctl"),
			'#!/bin/sh\nif [ -n "${BAND_TEST_SECRET+x}" ]; then exit 9; fi\nprintf running\n',
			{ mode: 0o755 },
		);
		expect(
			userManagerAvailable({ ...process.env, PATH: dir, XDG_RUNTIME_DIR: "/test", BAND_TEST_SECRET: "must-not-leak" }),
		).toBe(true);
	});
});

it.skipIf(!haveManager)("preserves shell pid expansion inside a real scope", async () => {
	const r = track(
		scopeSpawner({
			unit: `band-test-${process.pid}-dollars`,
			argv: ["sh", "-c", "printf '%s' $$"],
			env,
			cwd: "/",
			output: "pipe",
		}),
	);
	let out = "";
	r.child.stdout?.on("data", (d) => {
		out += d;
	});
	await r.done;
	expect(out).toMatch(/^[1-9][0-9]*$/);
});

it("records a status-command timeout and reaps its child before done", async () => {
	const pidFile = pidPath();
	const shim = verificationShim(`echo $$ > '${pidFile}'; exec /bin/sleep 300`);
	const r = track(scopeSpawner({ unit: "verify-timeout", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }));
	const exit = await r.done;
	expect(readFileSync(shim.marker, "utf8")).toBe("stopped");
	expect(exit.leftover).toMatch(/is-active.*exit null.*no answer within 30000 ms/);
	expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
}, 40_000);

it("rejects a recognized state accompanied by a verification error", async () => {
	const shim = verificationShim("echo inactive; echo verification-denied >&2; exit 4");
	const r = track(scopeSpawner({ unit: "verify-stderr", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }));
	expect((await r.done).leftover).toMatch(/exit 4.*verification-denied/);
});

it("returns stopError and leftover after a failed unit stop, without rejecting stop", async () => {
	const shim = verificationShim("exit 0");
	writeFileSync(join(shim.dir, "systemd-run"), "#!/bin/sh\nexec /bin/sleep 300\n", { mode: 0o755 });
	writeFileSync(join(shim.dir, "systemctl"), "#!/bin/sh\necho stop-denied >&2\nexit 7\n", { mode: 0o755 });
	const r = track(
		scopeSpawner({ unit: "verify-stop-failed", argv: ["true"], env: shim.env, cwd: "/", output: "pipe" }),
	);
	await expect(r.stop()).resolves.toBeUndefined();
	const exit = await r.done;
	expect(exit).toMatchObject({
		stopped: true,
		stopError: expect.stringMatching(/exit 7.*stop-denied/),
		leftover: expect.stringMatching(/exit 7.*stop-denied/),
	});
	expect(alive(r.child.pid as number)).toBe(false);
});

it("captures spawn failure without leaving its deadline armed", async () => {
	const r = track(
		plainSpawner({
			unit: "missing",
			argv: ["/nonexistent/crew-command"],
			env,
			cwd: "/",
			timeoutMs: 1000,
			output: "pipe",
		}),
	);
	expect(await r.done).toMatchObject({
		code: null,
		signal: null,
		error: expect.stringMatching(/ENOENT/),
		timedOut: false,
	});
});

it("writes stdout and stderr to the requested log", async () => {
	const logPath = join(tmpDir(), "output.log");
	const r = track(
		plainSpawner({ unit: "logged", argv: ["sh", "-c", "echo out; echo err >&2"], env, cwd: "/", output: { logPath } }),
	);
	expect((await r.done).code).toBe(0);
	expect(readFileSync(logPath, "utf8")).toBe("out\nerr\n");
});

it("propagates a scope-ended logging failure through the caller's done", async () => {
	const a = attempt();
	const append = a.log.append.bind(a.log);
	a.log.append = (type, fields) => {
		if (type === "scope-ended") throw new Error("scope-ended log denied");
		return append(type, fields);
	};
	const r = track(startInScope(a, plainSpawner, "checks", { argv: ["true"], env, cwd: "/", output: "pipe" }));
	await expect(r.done).rejects.toThrow("scope-ended log denied");
	expect(alive(r.child.pid as number)).toBe(false);
});

it.each([
	["running", 0, true],
	["degraded", 1, true],
	["not-running", 1, false],
	["running", 1, false],
	["degraded", 0, false],
	["unknown", 0, false],
	["", 0, false],
	["running extra", 0, false],
])("recognizes manager state %s only at its expected status %i", (state, status, expected) => {
	const dir = tmpDir("crew-manager-state-");
	writeFileSync(join(dir, "systemctl"), `#!/bin/sh\nprintf '%s\\n' '${state}'; exit ${status}\n`, { mode: 0o755 });
	expect(userManagerAvailable({ ...env, PATH: dir, XDG_RUNTIME_DIR: "/test" })).toBe(expected);
});

it("rejects manager timeout despite partial running output", () => {
	// The UTF-8 overload returns strings; the generic mock signature selects Buffer.
	const timeout = {
		pid: 0,
		output: [null, "running", ""],
		stdout: "running",
		stderr: "",
		status: null,
		signal: "SIGTERM",
		error: Object.assign(new Error("systemctl timed out"), { code: "ETIMEDOUT" }),
	} as unknown as ReturnType<typeof spawnSync>;
	vi.mocked(spawnSync).mockReturnValueOnce(timeout);
	expect(userManagerAvailable({ ...env, XDG_RUNTIME_DIR: "/test" })).toBe(false);
});

it.each(["explicit", "ceiling"])("awaits the pending %s stop before done and scope-ended", async (mode) => {
	const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
	const dir = tmpDir("crew-pending-stop-");
	writeFileSync(join(dir, "systemd-run"), "#!/bin/sh\nexec /bin/sh -c 'read ignored; exit 0'\n", { mode: 0o755 });
	writeFileSync(
		join(dir, "systemctl"),
		`#!/bin/sh
if [ "$2" = stop ]; then
 if read ignored; then echo delayed-stop-denied >&2; exit 8; fi
 exit 0
fi
echo inactive
exit 3
`,
		{ mode: 0o755 },
	);
	let firstStopChild: ChildProcess | undefined;
	let started!: (child: ChildProcess) => void;
	const firstStopStarted = new Promise<ChildProcess>((resolve) => {
		started = resolve;
	});
	let verified!: () => void;
	const cleanupVerified = new Promise<void>((resolve) => {
		verified = resolve;
	});
	vi.mocked(spawn).mockImplementation((cmd, args, options) => {
		const hold = cmd === "systemctl" && args[1] === "stop" && !firstStopChild;
		const child = actual.spawn(cmd, args, hold ? { ...options, stdio: ["pipe", "pipe", "pipe"] } : options);
		if (hold) {
			firstStopChild = child;
			started(child);
		}
		if (cmd === "systemctl" && args[1] === "is-active") child.once("close", verified);
		return child;
	});
	const a = attempt();
	const r = track(
		startInScope(a, scopeSpawner, "checks", {
			argv: ["true"],
			env: { ...env, PATH: `${dir}:${env.PATH}` },
			cwd: "/",
			output: "pipe",
			...(mode === "ceiling" ? { timeoutMs: 20 } : {}),
		}),
	);
	const stop = mode === "explicit" ? r.stop() : undefined;
	let completed = false;
	const completion = r.done.then((exit) => {
		completed = true;
		return exit;
	});
	try {
		const held = await firstStopStarted;
		r.child.stdin?.end();
		await cleanupVerified;
		// Flush finalization after the real verification child closes, without a timing guess.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(completed).toBe(false);
		expect(a.log.read().events.some((event) => event.type === "scope-ended")).toBe(false);
		held.stdin?.end("fail\n");
		await stop;
		const exit = await completion;
		expect(exit).toMatchObject({
			code: 0,
			stopped: true,
			timedOut: mode === "ceiling",
			stopError: expect.stringMatching(/exit 8.*delayed-stop-denied/),
		});
		expect(exit.leftover).toBeUndefined();
		expect(a.log.read().events.find((event) => event.type === "scope-ended")).toMatchObject({ exit });
		expect(alive(r.child.pid as number)).toBe(false);
		expect(alive(held.pid as number)).toBe(false);
	} finally {
		r.child.stdin?.end();
		firstStopChild?.stdin?.end("fail\n");
		await stop;
		await Promise.allSettled([completion]);
		if (firstStopChild && firstStopChild.exitCode === null && firstStopChild.signalCode === null) {
			await new Promise<void>((resolve) => firstStopChild?.once("close", resolve));
		}
		vi.mocked(spawn).mockImplementation(actual.spawn);
	}
});

it("keeps a possible late submitter occupied after an empty manager scan", async () => {
	const { localExecutionSettled } = await import("../src/scopes.ts");
	const runner = { bootId: "f".repeat(36), host: "fixture" };
	const created = { type: "created", at: "1", runner };
	const scope = { type: "scope", at: "2", unit: "band-a-probe-1" };
	const end = {
		type: "scope-ended",
		at: "3",
		unit: scope.unit,
		exit: { code: 0, signal: null, timedOut: false, stopped: false },
	};
	expect(localExecutionSettled([created, scope, end], runner, true)).toBe(true);
	expect(localExecutionSettled([created, scope, end, { type: "workspace-intent", at: "4" }], runner, true)).toBe(false);
	const intent = { type: "workspace-intent", at: "4" };
	expect(
		localExecutionSettled(
			[created, intent, { type: "workspace-result", at: "5", ok: false, submitted: false }],
			runner,
			true,
		),
	).toBe(true);
	const control = { type: "control-intent", at: "4", operation: "review-effort", id: "a" };
	expect(localExecutionSettled([created, control], runner, true)).toBe(false);
	expect(localExecutionSettled([created, control, { ...control, type: "control-ended" }], runner, true)).toBe(true);
	expect(localExecutionSettled([created, scope], runner, true)).toBe(false);
	expect(localExecutionSettled([created, scope, end], runner, false)).toBe(false);
	expect(localExecutionSettled([created, scope], { ...runner, bootId: "b".repeat(36) }, true)).toBe(false);
});
