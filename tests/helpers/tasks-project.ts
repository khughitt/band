import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { which } from "../../src/environment.ts";
import { TasksCli } from "../../src/tasks-cli.ts";
import { isolatedXdg, tmpDir } from "./tmp.ts";

export interface TestProject {
	prefix: string;
	root: string;
	records: string;
	env: Record<string, string>;
	tasks: TasksCli;
}

export const TASKS_BIN = process.env.BAND_FIXTURE_TASKS_BIN ?? which("tasks", process.env.PATH ?? "");

const roots = new Set<string>();
afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	roots.clear();
});

const gitIn = (env: Record<string, string>, root: string, ...args: string[]) =>
	execFileSync("git", ["-C", root, ...args], { env, stdio: "pipe" });

export function initFixtureGit(env: Record<string, string>, root: string): void {
	const git = (...args: string[]) => gitIn(env, root, ...args);
	git("init", "-q", "-b", "main");
	if (
		git("rev-parse", "--show-toplevel").toString().trim() !== root ||
		git("rev-parse", "--absolute-git-dir").toString().trim() !== join(root, ".git")
	)
		throw new Error("fixture git escaped its project");
	git("config", "core.hooksPath", "/dev/null");
	git("config", "hook.pre-commit.enabled", "false");
	git("config", "hook.pre-merge-commit.enabled", "false");
	git("config", "user.name", "band test");
	git("config", "user.email", "band@test.invalid");
}

/**
 * A lore checkout registered in the private registry `env` names, so `tasks resolve lore --json`
 * resolves to it; its tracked `bin/lore` runs `body`. Returns the checkout root.
 */
export function registerLore(env: Record<string, string>, body: string): string {
	const root = join(realpathSync(tmpDir("band-lore-")), "lore");
	roots.add(dirname(root));
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(root, "bin", "lore"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	initFixtureGit(env, root);
	gitIn(env, root, "add", "-A");
	gitIn(env, root, "commit", "-q", "-m", "chore: init");
	execFileSync(TASKS_BIN, ["init", "--prefix", "lore"], { cwd: root, env, stdio: "pipe" });
	return root;
}

/** A git repository registered as a tasks project in a private registry and claim store. */
export async function makeProject(
	o: { prefix?: string; justfile?: string; agents?: string; gitDate?: string; detachedRecords?: boolean } = {},
): Promise<TestProject> {
	const prefix = o.prefix ?? "tst";
	const xdg = isolatedXdg();
	const xdgRoot = dirname(xdg.config);
	roots.add(xdgRoot);
	mkdirSync(xdg.config, { recursive: true });
	mkdirSync(xdg.state, { recursive: true });
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: xdgRoot,
		USER: "band-test",
		XDG_CONFIG_HOME: xdg.config,
		XDG_STATE_HOME: xdg.state,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		...(o.gitDate ? { GIT_AUTHOR_DATE: o.gitDate, GIT_COMMITTER_DATE: o.gitDate } : {}),
	};
	const projectRoot = join(tmpDir("band-proj-"), prefix);
	roots.add(dirname(projectRoot));
	mkdirSync(projectRoot);
	const runGit = (root: string, ...args: string[]) => gitIn(env, root, ...args);
	const git = (...args: string[]) => runGit(projectRoot, ...args);
	const initGit = (root: string) => initFixtureGit(env, root);
	initGit(projectRoot);
	writeFileSync(join(projectRoot, "justfile"), o.justfile ?? "gate:\n\techo gate-ok\n");
	writeFileSync(join(projectRoot, "AGENTS.md"), o.agents ?? "# test project\n");
	git("add", "-A");
	git("commit", "-q", "-m", "chore: init");
	const recordsRoot = o.detachedRecords ? tmpDir("band-records-") : null;
	if (recordsRoot) {
		roots.add(recordsRoot);
		initGit(recordsRoot);
	}
	execFileSync(TASKS_BIN, ["init", "--prefix", prefix, ...(recordsRoot ? ["--records", recordsRoot] : [])], {
		cwd: projectRoot,
		env,
	});
	if (recordsRoot) {
		runGit(recordsRoot, "add", "-A");
		runGit(recordsRoot, "commit", "-qm", "fixture: initialize detached records");
	}
	git("add", "-A");
	git("commit", "-q", "-m", "chore: tasks", "--allow-empty");
	return {
		prefix,
		root: projectRoot,
		records: recordsRoot ? join(recordsRoot, prefix) : projectRoot,
		env,
		tasks: new TasksCli({ bin: TASKS_BIN, cwd: projectRoot, env }),
	};
}

export async function addTask(
	p: TestProject,
	title: string,
	flags: string[] = ["--process", "direct", "--size", "xs", "--complexity", "low"],
): Promise<string> {
	const out = execFileSync(TASKS_BIN, ["add", title, ...flags], { cwd: p.root, env: p.env, encoding: "utf8" });
	return (JSON.parse(out) as { id: string }).id;
}

/** Local repositories only: file transport is enabled per command, never in host config. */
export function addSubmodule(p: TestProject, nested = false): string {
	const source = tmpDir("crew-submodule-");
	roots.add(source);
	const git = (path: string, ...args: string[]) =>
		execFileSync("git", ["-C", path, ...args], { env: p.env, stdio: "pipe" });
	const init = (path: string) => {
		mkdirSync(path, { recursive: true });
		git(path, "init", "-q", "-b", "main");
		git(path, "config", "core.hooksPath", "/dev/null");
		git(path, "config", "hook.pre-commit.enabled", "false");
		git(path, "config", "hook.pre-merge-commit.enabled", "false");
		git(path, "config", "user.name", "crew test");
		git(path, "config", "user.email", "crew@test.invalid");
		writeFileSync(join(path, "file.txt"), "base\n");
		git(path, "add", "-A");
		git(path, "commit", "-q", "-m", "chore: submodule seed");
	};
	const module = join(source, "module");
	init(module);
	if (nested) {
		const inner = join(source, "inner");
		init(inner);
		git(module, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "nested");
		git(module, "commit", "-q", "-am", "chore: nested submodule");
	}
	git(p.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", module, "module");
	git(p.root, "commit", "-q", "-am", "chore: submodule");
	return module;
}

/** A real stepped external plan; reset its setup calls before exercising crew. */
export function externalPlan(p: TestProject): { flags: string[]; sentinel: string } {
	const sentinel = join(p.env.HOME, "provider-ran");
	const provider = join(p.env.HOME, "provider.cjs");
	writeFileSync(
		provider,
		`#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "called");
console.log(JSON.stringify({id: process.argv[2], body: "# Plan\\n## Task 1: x\\n"}));
`,
		{ mode: 0o755 },
	);
	const config = join(p.env.XDG_CONFIG_HOME, "tasks");
	mkdirSync(config, { recursive: true });
	writeFileSync(join(config, "config.toml"), `[docs.schemes]\nx = ${JSON.stringify(provider)}\n`);
	return { flags: ["--plan", "x:plan", "--step", "Task 1: x"], sentinel };
}

export function resetProvider(sentinel: string): void {
	if (!existsSync(sentinel)) throw new Error("fixture provider did not run during setup");
	rmSync(sentinel);
}
