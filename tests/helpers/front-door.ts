import { type SpawnSyncReturns, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect } from "vitest";
import { tmpDir } from "./tmp.ts";

export const source = fileURLToPath(new URL("../../", import.meta.url));
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

export function frontDoor() {
	const root = tmpDir("band-front-door-");
	roots.push(root);
	mkdirSync(join(root, "home"));
	mkdirSync(join(root, "bin"));
	mkdirSync(join(root, "tools"));
	mkdirSync(join(root, "evidence"));
	mkdirSync(join(root, "scripts"));
	copyFileSync(join(source, "justfile"), join(root, "justfile"));
	copyFileSync(join(source, "tools/tt"), join(root, "tools/tt"));
	copyFileSync(join(source, "scripts/lineage-guard.ts"), join(root, "scripts/lineage-guard.ts"));
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: join(root, "home"),
		USER: "front-door-test",
		XDG_CONFIG_HOME: join(root, "home/config"),
		XDG_STATE_HOME: join(root, "home/state"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@test.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@test.invalid",
		TT_LOG: join(root, "runs.jsonl"),
		MARKERS: join(root, "markers.jsonl"),
		EVIDENCE_DIR: join(root, "evidence"),
	};
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" });
	git("init", "-q", "-b", "main");
	expect(git("rev-parse", "--show-toplevel").trim()).toBe(root);
	expect(git("rev-parse", "--absolute-git-dir").trim()).toBe(join(root, ".git"));
	git("config", "core.hooksPath", "/dev/null");
	writeFileSync(
		join(root, "marker.cjs"),
		`const fs = require("node:fs");
const [name, ...args] = process.argv.slice(2);
fs.appendFileSync(process.env.MARKERS, JSON.stringify({name, args}) + "\\n");
if (name === "test" && process.env.WRITE_XML) fs.writeFileSync(process.env.TT_JUNIT_DIR + "/vitest.xml",
  '<testsuites><testsuite name="tests/example.test.ts"><testcase name="marker" time="0.01"/></testsuite></testsuites>');
process.exit(process.env.FAIL === name ? 7 : 0);
`,
	);
	const jsonLines = (path: string): Record<string, unknown>[] =>
		existsSync(path)
			? readFileSync(path, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((s) => JSON.parse(s))
			: [];
	const just = (args: string[], input?: string): SpawnSyncReturns<string> =>
		spawnSync("just", args, { cwd: root, env, input, encoding: "utf8" });
	return {
		root,
		env,
		git,
		just,
		policy: (automatic = false) =>
			writeFileSync(
				join(root, ".tt.toml"),
				`automatic_broad = ${automatic}\nbroad_targets = ["test", "test-fast", "check-code"]\n`,
			),
		rows: () => jsonLines(env.TT_LOG),
		markers: () => jsonLines(env.MARKERS),
		run: (target: string) => {
			// Nested just commands reread the file rather than inheriting CLI overrides.
			let text = readFileSync(join(root, "justfile"), "utf8");
			for (const [name, command] of Object.entries({
				check_hygiene_cmd: "node marker.cjs hygiene",
				check_code_cmd: "node marker.cjs code",
				ci_hygiene_cmd: "node marker.cjs ci-hygiene",
				test_cmd: "node marker.cjs test",
			}))
				text = text.replace(new RegExp(`^${name} := .*`, "m"), `${name} := ${JSON.stringify(command)}`);
			writeFileSync(join(root, "justfile"), text);
			return just([target]);
		},
	};
}

export function hookDoor() {
	const f = frontDoor();
	f.env.PATH = `${join(f.root, "bin")}:${f.env.PATH}`;
	f.env.COVERAGE = "refs/heads/*";
	const executable = (name: string, script: string) => {
		const path = join(f.root, "bin", name);
		writeFileSync(path, `#!${process.execPath}\n${script}`);
		chmodSync(path, 0o755);
	};
	executable(
		"just",
		`const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--evaluate") {
  if (process.env.FAIL_EVALUATE) process.exit(1);
  const globs = fs.readFileSync("justfile", "utf8").match(/^docs_paths := "([^"]*)"/m)[1];
  console.log({ci_remote:"origin", ci_suite_refs:process.env.COVERAGE, tt:"python3 tools/tt", docs_paths:globs}[args[1]]);
} else console.log(JSON.stringify({recipe:args[0], refs:fs.readFileSync(0,"utf8"),
  gitDir:process.env.GIT_DIR, gitIndex:process.env.GIT_INDEX_FILE, gitTree:process.env.GIT_WORK_TREE}));
`,
	);
	executable("ssh", 'console.log("serveraliveinterval " + (process.env.NO_KEEPALIVE ? "0" : "60"));\n');
	return {
		...f,
		hook: (name: string, args: string[] = [], input = "") =>
			spawnSync("sh", [join(source, ".githooks", name), ...args], {
				cwd: f.root,
				env: f.env,
				input,
				encoding: "utf8",
			}),
	};
}
