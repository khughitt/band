import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bandEnv } from "../src/environment.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { hello, pinFixtureAdmission, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

function configureCliState(p: Awaited<ReturnType<typeof makeProject>>, policyPath: string) {
	const config = join(p.env.XDG_CONFIG_HOME, "band");
	mkdirSync(config, { recursive: true });
	const state = join(p.env.XDG_STATE_HOME, "band");
	const installed = join(config, "policy.toml");
	mkdirSync(join(state, "attempts"), { recursive: true });
	writeFileSync(
		installed,
		readFileSync(policyPath, "utf8")
			.replace(/^namespace = .*\n/m, "")
			.replace(/^state_root = .*$/m, `state_root = "${state}"`),
	);
	pinFixtureAdmission(installed, join(state, "attempts"));
	return state;
}

describe("CLI", () => {
	it("accepts --base as a source override before requiring policy", () => {
		const r = spawnSync(resolve("bin/band"), ["run", "tst-x", "--base", "main~1"], {
			env: { ...bandEnv(process.env), XDG_CONFIG_HOME: tmpDir(), XDG_STATE_HOME: tmpDir() },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("no policy");
	});
	it("accepts a named reviewer selection before policy lookup", () => {
		const dir = tmpDir();
		const r = spawnSync(resolve("bin/band"), ["run", "tst-x", "--review-route", "included"], {
			env: { PATH: process.env.PATH ?? "", HOME: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("no policy");
	});
	it.each(
		[
			[],
			["run"],
			["run", "tst-x", "--unknown"],
			["run", "tst-x", "--max-tokens", "Infinity"],
			["run", "tst-x", "--max-usd", "no"],
		].map((args) => ({ args })),
	)("refuses invalid arguments %j with exit 2", ({ args }) => {
		const r = spawnSync(resolve("bin/band"), args, {
			env: { ...bandEnv(process.env), XDG_CONFIG_HOME: tmpDir(), XDG_STATE_HOME: tmpDir() },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/usage:|positive|no policy/);
	});
	it("refuses a --review value other than any-change", () => {
		const r = spawnSync(resolve("bin/band"), ["run", "tst-x", "--review", "sometimes"], {
			env: { ...bandEnv(process.env), XDG_CONFIG_HOME: tmpDir(), XDG_STATE_HOME: tmpDir() },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("--review must be any-change");
	});
	it("recovers without pi, policy or capability metadata on PATH", () => {
		const dir = tmpDir();
		const path = join(dir, "bin");
		mkdirSync(path);
		execFileSync("ln", ["-s", process.execPath, join(path, "node")]);
		execFileSync("ln", ["-s", TASKS_BIN, join(path, "tasks")]);
		const r = spawnSync(process.execPath, [resolve("src/cli.ts"), "recover"], {
			env: { ...bandEnv(process.env), PATH: path, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir },
			encoding: "utf8",
		});
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
	});
	it("returns nonzero for a reported recovery error without requiring run dependencies", () => {
		const dir = tmpDir();
		const attempts = join(dir, "band", "attempts", "bad");
		mkdirSync(attempts, { recursive: true });
		writeFileSync(join(attempts, "events.jsonl"), "not json\n");
		const r = spawnSync(process.execPath, [resolve("src/cli.ts"), "recover"], {
			env: { ...bandEnv(process.env), XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir },
			encoding: "utf8",
		});
		expect(r.status).not.toBe(0);
		expect(r.stdout).toContain('"error":');
	});
});

describe("CLI source discovery", () => {
	it("names the missing requested global instructions file in its refusal", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const before = await p.tasks.showNoFetch(id);
		const { policyPath, dir } = setup(p, hello);
		const tools = join(dir, "bin");
		mkdirSync(tools);
		writeFileSync(join(tools, "pi"), "#!/bin/sh\necho unexpected-pi >&2\nexit 99\n", { mode: 0o755 });
		writeFileSync(
			join(tools, "systemctl"),
			'#!/bin/sh\n[ "$1" = --user ] && [ "$2" = list-units ] && exit 0\nexit 99\n',
			{ mode: 0o755 },
		);
		configureCliState(p, policyPath);
		const r = spawnSync(process.execPath, [resolve("src/cli.ts"), "run", id, "--model", "openrouter/fake-worker"], {
			env: { ...p.env, PATH: `${tools}:${p.env.PATH}` },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		const result = JSON.parse(r.stdout);
		expect(result, result.detail).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
		expect(result.detail).toMatch(/^global-instructions:/);
		expect(result.detail).toContain(join(p.env.HOME, ".pi", "agent", "AGENTS.md"));
		expect(result.detail).not.toContain("cleanup failed");
		expect(r.stderr).toBe("");
		expect(await p.tasks.showNoFetch(id)).toEqual(before);
	});

	it.each(["absent", "failed", "malformed", "internal"])(
		"distinguishes %s metadata from preflight refusals",
		async (mode) => {
			const p = await makeProject();
			const { deps, policyPath, dir } = setup(p, hello);
			const tools = join(dir, "bin");
			mkdirSync(tools);
			execFileSync("ln", ["-s", FAKE_PI, join(tools, "pi")]);
			const wrapper = join(tools, "tasks");
			writeFileSync(
				wrapper,
				`#!${process.execPath}
const { spawnSync } = require('node:child_process');
if (process.argv[2] === 'projects' && ${JSON.stringify(mode)} === 'failed') { console.error('registry lookup failed'); process.exit(7); }
if (process.argv[2] === 'projects' && ${JSON.stringify(mode)} === 'malformed') { console.log('{'); process.exit(0); }
const r = spawnSync(${JSON.stringify(TASKS_BIN)}, process.argv.slice(2), { stdio: 'inherit' }); process.exit(r.status ?? 1);
`,
				{ mode: 0o755 },
			);
			const state = configureCliState(p, policyPath);
			if (mode === "internal") {
				rmSync(join(state, "attempts"), { recursive: true });
				writeFileSync(join(state, "attempts"), "not a directory");
			}
			const r = spawnSync(
				process.execPath,
				[resolve("src/cli.ts"), "run", `${p.prefix}-nope`, "--model", "openrouter/fake-worker"],
				{ env: { ...deps.env, PATH: `${tools}:${process.env.PATH}` }, encoding: "utf8" },
			);
			expect(r.status).toBe(2);
			if (mode === "absent") {
				expect(r.stderr).toBe("");
				expect(r.stdout).toContain('"ended":"refused-at-start"');
			}
			if (mode === "failed") expect(r.stderr).toContain("registry lookup failed");
			if (mode === "malformed") expect(r.stderr).toMatch(/JSON/);
			if (mode === "internal") {
				expect(r.stderr).toBe("");
				expect(JSON.parse(r.stdout).detail).toMatch(/admission:.*unsafe file or directory: .*attempts/);
			}
		},
	);
});

describe("CLI empty recovery error", () => {
	it("exits nonzero when recovery reports an empty diagnostic", () => {
		const dir = tmpDir();
		const earlier = join(dir, "band", "attempts", "earlier");
		mkdirSync(earlier, { recursive: true });
		writeFileSync(
			join(earlier, "events.jsonl"),
			`${JSON.stringify({ type: "created", at: "2026-10-14T00:00:00Z", item: { source: "tasks", ref: "tst-abcdef" }, project: "tst", root: dir })}\n`,
		);
		const preload = join(dir, "fault.mjs");
		writeFileSync(
			preload,
			`import { EventLog } from ${JSON.stringify(resolve("src/events.ts"))}; EventLog.prototype.repairTornTail = () => { throw new Error(""); };`,
		);
		const r = spawnSync(process.execPath, ["--import", preload, resolve("src/cli.ts"), "recover"], {
			env: {
				PATH: process.env.PATH ?? "",
				HOME: dir,
				USER: "fixture",
				XDG_CONFIG_HOME: dir,
				XDG_STATE_HOME: dir,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			encoding: "utf8",
		});
		expect(r.status).toBe(1);
		expect(JSON.parse(r.stdout)).toMatchObject({ id: "earlier", ended: null, error: "" });
	});
});

it("forwards --retry without launching pi or touching the source for an unknown grant", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Retry authority required");
	const before = await p.tasks.showNoFetch(id);
	const { dir, policyPath } = setup(p, hello);
	try {
		const tools = join(dir, "parser-bin");
		mkdirSync(tools);
		const sentinel = join(dir, "pi-ran");
		writeFileSync(
			join(tools, "systemctl"),
			'#!/bin/sh\n[ "$1" = --user ] && [ "$2" = list-units ] && exit 0\nexit 99\n',
			{ mode: 0o755 },
		);
		writeFileSync(join(tools, "pi"), `#!/bin/sh\ntouch '${sentinel}'\nexit 99\n`, { mode: 0o755 });
		configureCliState(p, policyPath);
		const result = spawnSync(process.execPath, [resolve("src/cli.ts"), "run", id, "--retry", "missing-grant"], {
			cwd: p.root,
			env: {
				PATH: `${tools}:${p.env.PATH}`,
				HOME: p.env.HOME,
				USER: p.env.USER,
				XDG_CONFIG_HOME: p.env.XDG_CONFIG_HOME,
				XDG_STATE_HOME: p.env.XDG_STATE_HOME,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			encoding: "utf8",
			timeout: 10_000,
		});
		expect(result.status, result.stderr).toBe(2);
		const outcome = JSON.parse(result.stdout);
		expect(outcome).toMatchObject({
			ended: "refused-at-start",
			attemptId: expect.any(String),
			detail: expect.stringContaining("retry-selection-unknown"),
		});
		expect(existsSync(sentinel)).toBe(false);
		const events = readFileSync(
			join(p.env.XDG_STATE_HOME, "band", "attempts", outcome.attemptId, "events.jsonl"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events.some((e) => ["claiming", "workspace", "runtime-started"].includes(e.type))).toBe(false);
		expect(await p.tasks.showNoFetch(id)).toEqual(before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
