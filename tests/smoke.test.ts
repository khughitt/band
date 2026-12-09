import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { type SmokeProject, admitSmokeProject, createSmokeProject, verifySmokeOutcome } from "../scripts/smoke.ts";
import { EventLog } from "../src/events.ts";
import { bandRun } from "../src/run.ts";
import { plainSpawner } from "../src/scopes.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { recordingLauncher } from "./helpers/launch.ts";
import { fixtureLore } from "./helpers/lore.ts";
import { clean, facts, hello, neutralReviewEffort } from "./helpers/run.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const TASK = {
	title: "Create greeting.txt containing exactly the word hello",
	body: "Done: greeting.txt holds the single word hello; just gate passes.",
};

/** A registry with one unrelated project, standing in for the user's registration metadata. */
function registry(): string {
	const file = join(tmpDir(), "projects.toml");
	writeFileSync(file, '[projects]\nother = "/nowhere/other"\n');
	return file;
}

function baseEnv(home: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		USER: "band-test",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
}

async function project(policyText = "# fixture policy\n"): Promise<{ p: SmokeProject; registryFile: string }> {
	const base = tmpDir("band-smoke-test-");
	const registryFile = registry();
	const p = await createSmokeProject({
		base,
		env: baseEnv(base),
		policyText,
		registryFile,
		task: TASK,
		spawner: plainSpawner,
	});
	return { p, registryFile };
}

const gate = (p: SmokeProject) =>
	spawnSync("just", ["gate"], { cwd: p.root, env: { PATH: process.env.PATH ?? "", HOME: p.base } });

async function attempt(worker: object) {
	const dir = tmpDir();
	const w = join(dir, "worker.json");
	const r = join(dir, "reviewer.json");
	writeFileSync(w, JSON.stringify(worker));
	writeFileSync(r, JSON.stringify({ turns: [{ tokens: 5, cost: 0.01 }], finalText: clean }));
	const key = join(dir, "key");
	writeFileSync(key, "k\n");
	const global = join(dir, "AGENTS.md");
	writeFileSync(global, "# global\n");
	const policy = `[sources.tasks]
projects = ["smk"]
tools = ["read", "bash", "edit", "write", "grep", "find", "ls"]
unattended = false
[sources.tasks.ceilings]
usd = 5.0
tokens = 1000000
wall_seconds = 60
[sources.tasks.review_ceilings]
usd = 5.0
tokens = 500000
wall_seconds = 60
[sources.tasks.checks]
wall_seconds = 60
[[sources.tasks.workers]]
id = "openrouter/fake-worker"
family = "fake/a"
credential = { env = "FAKE_KEY", file = "${key}" }
[[sources.tasks.reviewers]]
id = "openrouter/fake-reviewer"
family = "fake/b"
credential = { env = "FAKE_KEY", file = "${key}" }
[sources.tasks.project_env.smk]
FAKE_PI_SCRIPTS = true
`;
	const { p } = await project(policy);
	await admitSmokeProject(p);
	const env = {
		...p.env,
		FAKE_PI_SCRIPTS: JSON.stringify({ "openrouter/fake-worker": w, "openrouter/fake-reviewer": r }),
	};
	const result = await bandRun(
		{
			taskId: p.id,
			kind: "code-xs",
			policyPath: join(p.config, "band", "policy.toml"),
			overrides: { model: "openrouter/fake-worker" },
			signal: new AbortController().signal,
		},
		{
			env,
			spawner: plainSpawner,
			pi: FAKE_PI,
			tasksBin: TASKS_BIN,
			reviewEffort: neutralReviewEffort(join(p.env.HOME, ".agents", "bin", "review-effort")),
			readFact: facts,
			attemptsRoot: join(p.state, "band", "attempts"),
			graceMs: 10_000,
			profile: async () => "profile: test",
			globalInstructions: global,
			loreSource: fixtureLore(p.env, global),
			trialsDir: null,
			launch: recordingLauncher(),
			bandRoot: resolve("."),
			stopUnits: async () => [],
		},
	);
	return { p, result };
}

describe("smoke reuse preserves source protocol", () => {
	it.each(["missing", "directory", "symlink"])("the gate refuses a %s greeting", async (kind) => {
		const { p } = await project();
		const greeting = join(p.root, "greeting.txt");
		rmSync(greeting, { force: true });
		if (kind === "directory") mkdirSync(greeting);
		if (kind === "symlink") {
			writeFileSync(join(p.base, "target.txt"), "hello");
			symlinkSync(join(p.base, "target.txt"), greeting);
		}
		expect(gate(p).status).not.toBe(0);
	});
	it.each([
		["uncommitted bytes", { ...hello, edits: [{ path: "greeting.txt", content: "hello" }], commit: undefined }],
		["an unchanged newline seed", hello],
	])("refuses a passed attempt with %s", async (_name, worker) => {
		const { p, result } = await attempt(worker);
		expect(result.verdict?.outcome).toBe("passed");
		await expect(
			verifySmokeOutcome({ project: p, result, workerModel: "openrouter/fake-worker", spawner: plainSpawner }),
		).rejects.toThrow();
	});
	it("refuses dirty delivery after a committed normalization", async () => {
		const { p, result } = await attempt({ ...hello, edits: [{ path: "greeting.txt", content: "hello" }] });
		const log = new EventLog(join(p.state, "band", "attempts", result.attemptId as string, "events.jsonl"));
		const ws = log.read().events.find((e) => e.type === "workspace")?.path as string;
		writeFileSync(join(ws, "noise.txt"), "not committed");
		await expect(
			verifySmokeOutcome({ project: p, result, workerModel: "openrouter/fake-worker", spawner: plainSpawner }),
		).rejects.toThrow();
	});
	it("stops and refuses excessive verification output", async () => {
		const { p, result } = await attempt({ ...hello, edits: [{ path: "greeting.txt", content: "hello" }] });
		await expect(
			verifySmokeOutcome({
				project: p,
				result,
				workerModel: "openrouter/fake-worker",
				spawner: (spec) =>
					plainSpawner({
						...spec,
						argv: [process.execPath, "-e", "process.stdout.write('x'.repeat(2*1024*1024));setInterval(()=>{},1000)"],
					}),
			}),
		).rejects.toThrow(/output limit/);
	});
	it("refuses a frozen tree that differs from its committed delivery", async () => {
		const { p, result } = await attempt({ ...hello, edits: [{ path: "greeting.txt", content: "hello" }] });
		const log = new EventLog(join(p.state, "band", "attempts", result.attemptId as string, "events.jsonl"));
		const subject = log.read().events.find((e) => e.type === "review")?.subject as { startCommit: string };
		const startTree = spawnSync("git", ["rev-parse", `${subject.startCommit}^{tree}`], {
			cwd: p.root,
			env: p.env,
			encoding: "utf8",
		});
		expect(startTree.status).toBe(0);
		const changed = { ...subject, tree: startTree.stdout.trim() };
		log.append("artifact", { subject: changed });
		log.append("review", { ok: true, subject: changed });
		await expect(
			verifySmokeOutcome({ project: p, result, workerModel: "openrouter/fake-worker", spawner: plainSpawner }),
		).rejects.toThrow();
	});
	it("imports the extracted protocol without running the opt-in smoke", () => {
		const r = spawnSync(
			process.execPath,
			["--input-type=module", "-e", `await import(${JSON.stringify(resolve("scripts/smoke.ts"))});`],
			{ env: { PATH: process.env.PATH ?? "", HOME: tmpDir() }, encoding: "utf8" },
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).not.toContain("BAND_SMOKE_MODEL");
	});

	it("creates an isolated scratch project whose gate passes before and checks the exact bytes after", async () => {
		const { p, registryFile } = await project('[sources.tasks]\nprojects = ["smk"]\n');
		expect(readFileSync(join(p.config, "band", "policy.toml"), "utf8")).toBe('[sources.tasks]\nprojects = ["smk"]\n');
		// The private registry gains smk; the source registry file is untouched.
		expect(readFileSync(registryFile, "utf8")).toBe('[projects]\nother = "/nowhere/other"\n');
		expect(readFileSync(join(p.config, "tasks", "projects.toml"), "utf8")).toContain("smk");
		expect(p.env).toMatchObject({ XDG_CONFIG_HOME: p.config, XDG_STATE_HOME: p.state, TASKS_FORMAT: "json" });
		expect(p.id).toMatch(/^smk-[0-9a-f]{6}$/);
		expect(gate(p).status).toBe(0);
		expect(readFileSync(join(p.root, "greeting.txt"))).toEqual(Buffer.from("hello\n"));
		writeFileSync(join(p.root, "greeting.txt"), "goodbye");
		expect(gate(p).status).not.toBe(0);
		writeFileSync(join(p.root, "greeting.txt"), "hello");
		expect(gate(p).status).toBe(0);
	});

	it.each([
		["passed", { ...hello, edits: [{ path: "greeting.txt", content: "hello" }] }],
		["not-passed", { ...hello, edits: [{ path: "greeting.txt", content: "hi" }] }],
	])("verifies a completed %s attempt's note, review park and released claim", async (outcome, worker) => {
		const { p, result } = await attempt(worker);
		expect(
			await verifySmokeOutcome({ project: p, result, workerModel: "openrouter/fake-worker", spawner: plainSpawner }),
		).toBe(outcome);
		if (outcome === "passed")
			expect(JSON.parse(readFileSync(join(p.base, "delivery.json"), "utf8"))).toMatchObject({
				bytes: 5,
				clean: true,
				sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
			});
	});

	it("refuses an attempt that did not complete", async () => {
		const { p } = await project();
		await expect(
			verifySmokeOutcome({
				project: p,
				result: {
					attemptId: "01J",
					ended: "refused-at-start",
					exitCode: 2,
					verdict: null,
					reportPath: null,
					recovered: [],
				} as never,
				workerModel: "openrouter/fake-worker",
				spawner: plainSpawner,
			}),
		).rejects.toThrow(/completed attempt/);
	});
});
