import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bandEnv, insideScope, relayEnv, which, workEnv, writeTasksShim } from "../src/environment.ts";
import { tmpDir } from "./helpers/tmp.ts";

const base = {
	HOME: "/h",
	PATH: "/usr/bin:/bin",
	LANG: "C.UTF-8",
	XDG_RUNTIME_DIR: "/run/user/1000",
	FOO: "leak",
	SSH_AUTH_SOCK: "/tmp/agent",
	GH_TOKEN: "t",
	CLAUDECODE: "1",
	CLAUDE_CODE_SESSION_ID: "parent",
	CODEX_THREAD_ID: "parent",
	TASKS_SESSION: "parent",
	TASKS_OWNER: "someone",
};

describe("bandEnv", () => {
	it("passes only the allowlist and adds band's claim identity when asked", () => {
		const env = bandEnv(base, { attemptId: "01JX", runnerPid: 42 });
		expect(env).toMatchObject({
			HOME: "/h",
			PATH: "/usr/bin:/bin",
			TASKS_SESSION: "band:01JX",
			TASKS_SESSION_PID: "42",
			TASKS_OWNER: "band",
		});
		for (const k of ["FOO", "SSH_AUTH_SOCK", "GH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"])
			expect(env[k]).toBeUndefined();
	});
	it("carries no claim identity without a claim", () => {
		expect(bandEnv(base).TASKS_SESSION).toBeUndefined();
	});
});

describe("relayEnv", () => {
	it("keeps Relay's state-directory override alongside bandEnv and drops unrelated variables", () => {
		const env = relayEnv({ ...base, RELAY_STATE_DIR: "/relay/state" });
		expect(env).toEqual({
			HOME: "/h",
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			XDG_RUNTIME_DIR: "/run/user/1000",
			RELAY_STATE_DIR: "/relay/state",
		});
	});
	it("omits RELAY_STATE_DIR when unset", () => {
		expect(relayEnv(base).RELAY_STATE_DIR).toBeUndefined();
	});
});

describe("workEnv", () => {
	const o = { base, shimDir: "/shim", ghConfigDir: "/gh", passthrough: { RUSTUP_HOME: true as const, MY_VAR: "set" } };
	it("puts the shim first on PATH and sets the speed bumps", () => {
		const env = workEnv({ ...o, base: { ...base, RUSTUP_HOME: "/r" } });
		expect(env.PATH).toBe("/shim:/usr/bin:/bin");
		expect(env).toMatchObject({
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "core.sshCommand",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "credential.helper",
			GIT_CONFIG_VALUE_1: "",
			GH_CONFIG_DIR: "/gh",
			RUSTUP_HOME: "/r",
			MY_VAR: "set",
			XDG_RUNTIME_DIR: "/run/user/1000",
		});
		for (const k of ["TASKS_SESSION", "TASKS_OWNER", "SSH_AUTH_SOCK", "GH_TOKEN", "FOO", "CLAUDECODE"])
			expect(env[k]).toBeUndefined();
	});
	it("refuses a passthrough that would reintroduce a forbidden name", () => {
		expect(() => workEnv({ ...o, passthrough: { SSH_AUTH_SOCK: true } })).toThrow(/may not pass SSH_AUTH_SOCK/);
		expect(() => workEnv({ ...o, passthrough: { TASKS_SESSION: "x" } })).toThrow(/may not pass TASKS_SESSION/);
	});
	it("keeps the tasks shim first when PATH is overridden", () => {
		expect(workEnv({ ...o, passthrough: { PATH: "/pass" } }).PATH).toBe("/shim:/pass");
		expect(workEnv({ ...o, extra: { PATH: "/extra" } }).PATH).toBe("/shim:/extra");
	});
	it("refuses HOME overrides through passthrough and extra", () => {
		expect(() => workEnv({ ...o, passthrough: { HOME: "/pass" } })).toThrow(/may not pass HOME/);
		expect(() => workEnv({ ...o, extra: { HOME: "/extra" } })).toThrow(/may not pass HOME/);
	});
	it("makes git see the push and credential speed bumps last, overriding any user config", () => {
		const repo = tmpDir();
		spawnSync("git", ["init", "-q", repo]);
		const env = workEnv({ ...o, base: { ...base, PATH: process.env.PATH ?? "" } });
		const all = (key: string) =>
			spawnSync("git", ["-C", repo, "config", "--get-all", key], { env, encoding: "utf8" }).stdout.split("\n");
		expect(all("core.sshCommand").at(-2)).toBe("false");
		expect(all("credential.helper").at(-2)).toBe("");
	});
});

describe("insideScope", () => {
	it("removes the user-manager variables inside the scope", () => {
		expect(insideScope(["pi", "--mode", "rpc"])).toEqual([
			"env",
			"-u",
			"XDG_RUNTIME_DIR",
			"-u",
			"DBUS_SESSION_BUS_ADDRESS",
			"pi",
			"--mode",
			"rpc",
		]);
	});
});

describe("which", () => {
	const executable = (dir: string, name: string) => {
		const path = join(dir, name);
		writeFileSync(path, "");
		chmodSync(path, 0o755);
		return path;
	};
	it("skips missing and non-executable candidates and throws when absent", () => {
		const missingDir = tmpDir();
		const nonExecutableDir = tmpDir();
		const validDir = tmpDir();
		writeFileSync(join(nonExecutableDir, "tool"), "");
		chmodSync(join(nonExecutableDir, "tool"), 0o644);
		const valid = executable(validDir, "tool");
		expect(which("tool", `${missingDir}:${nonExecutableDir}:${validDir}`)).toBe(valid);
		expect(() => which("absent", missingDir)).toThrow(/absent is not on PATH/);
	});
	it("skips executable directories and accepts executable files and symlinks", () => {
		const directoryPath = tmpDir();
		const executablePath = tmpDir();
		mkdirSync(join(directoryPath, "tool"));
		const target = executable(executablePath, "tool-target");
		symlinkSync(target, join(executablePath, "tool"));
		expect(which("tool", `${directoryPath}:${executablePath}`)).toBe(join(executablePath, "tool"));
	});
});

describe("writeTasksShim", () => {
	const real = () => {
		const dir = tmpDir();
		const path = join(dir, "real-tasks");
		writeFileSync(path, '#!/bin/sh\necho "real:$*"\n');
		chmodSync(path, 0o755);
		return path;
	};
	it("passes read-only subcommands through, options before them included", () => {
		const shim = writeTasksShim(tmpDir(), real());
		expect(spawnSync(shim, ["show", "x"], { encoding: "utf8" }).stdout).toBe("real:show x\n");
		expect(spawnSync(shim, ["-C", "/d", "list", "--all"], { encoding: "utf8" }).stdout).toBe("real:-C /d list --all\n");
		expect(spawnSync(shim, ["--pretty", "--color", "always", "list", "--all"], { encoding: "utf8" }).stdout).toBe(
			"real:--pretty --color always list --all\n",
		);
		expect(spawnSync(shim, ["-C", "/d", "projects", "--paths"], { encoding: "utf8" }).stdout).toBe(
			"real:-C /d projects --paths\n",
		);
	});
	it("refuses every mutation with exit 3 and a message naming the subcommand", () => {
		const shim = writeTasksShim(tmpDir(), real());
		for (const args of [
			["note", "x", "y"],
			["start", "x"],
			["-C", "/d", "done", "x"],
			["--pretty", "--color", "always", "note", "x", "y"],
			["park", "x", "n"],
			["group", "set", "g", "x"],
		]) {
			const r = spawnSync(shim, args, { encoding: "utf8" });
			expect(r.status).toBe(3);
			expect(r.stderr).toMatch(/only read-only tasks commands run in a band attempt/);
		}
		expect(spawnSync(shim, ["group", "set", "g", "x"], { encoding: "utf8" }).stderr).toMatch(/tasks group is refused/);
	});
});
