import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { expect, it } from "vitest";
import { workerBrief } from "../src/adapters/tasks/brief.ts";
import type { FactEntry } from "../src/facts.ts";
import { selectWorkerInstructions } from "../src/lore.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { workerContext } from "../src/worker-context.ts";
import { TASKS_BIN, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const hq = (fact: string, version = "1.1.0"): FactEntry => ({
	fact,
	harness: "pi",
	status: "probed",
	version,
	type: fact === "controller-wake" ? "boolean" : "set",
	value:
		fact === "skill-loading"
			? ["catalog-read", "catalog-bash", "disable-flag"]
			: fact === "shell-tool-selection"
				? ["bin-bash", "setting"]
				: false,
});
async function fixture() {
	const project = await makeProject({
		justfile: "gate:\n\ttrue\n\ntest-fast:\n\ttrue\n",
		agents:
			"# test\n<!-- ops:identity start -->\nCode follows `tools/code-organization.md`.\n<!-- ops:identity end -->\n",
	});
	writeFileSync(join(project.root, ".tt.toml"), 'automatic_broad = false\nbroad_targets = ["test", "test-fast"]\n');
	return {
		root: project.root,
		project: project.prefix,
		tasksBin: TASKS_BIN,
		run: runCommand(project.env),
		model: "openrouter/fake-worker",
		pi: "pi",
		piVersion: "1.1.0",
		tools: ["read", "bash"],
	};
}

it("declares only matching HQ observations and duties that the actual brief reserves", async () => {
	const i = await fixture();
	const ctx = await workerContext({ ...i, readFact: async (name) => hq(name) });
	expect(ctx.facts).toMatchObject({
		"actor.skills": { value: "shell" },
		"actor.child_wake": { value: false },
		"actor.shell": { value: "bash" },
		"target.project": { value: "tst" },
		"target.test_policy": { value: "off" },
		"target.test_front_door": { value: true },
		"target.code_guide": { value: true },
	});
	const brief = workerBrief({
		taskId: "tst-123456",
		goal: "work",
		acceptance: [],
		gate: "just gate",
		worktree: i.root,
		branch: "topic",
		fix: null,
		profile: null,
	});
	expect(ctx.duties.withheld.map((entry) => entry.duty).sort()).toEqual([
		"ask-user",
		"file-feedback",
		"integrate",
		"run-reviews",
		"task-records",
		"trials",
		"worktree-lifecycle",
	]);
	for (const entry of ctx.duties.withheld) expect(brief).toContain(entry.source);
	expect(brief).toContain("Run only read-only `tasks` commands");
});

it.each(["absent", "other version", "without bash"])(
	"keeps unavailable Pi launch observations unknown (%s)",
	async (mode) => {
		const i = await fixture();
		const readFact = async (name: string) =>
			mode === "absent" ? null : hq(name, mode === "other version" ? "1.0.0" : "1.1.0");
		const ctx = await workerContext({ ...i, readFact, tools: mode === "without bash" ? ["read"] : i.tools });
		expect(ctx.facts["actor.skills"]).toMatchObject({ value: null });
		expect(ctx.facts["actor.child_wake"]).toMatchObject({ value: null });
	},
);

it("refuses malformed HQ values and a mismatched registered target", async () => {
	const i = await fixture();
	const readFact = async (name: string) => ({ ...hq(name), value: "fake" });
	await expect(workerContext({ ...i, readFact })).rejects.toThrow(/invalid Pi capability fact/);
	await expect(workerContext({ ...i, project: "other", readFact })).rejects.toThrow(/registered project other/);
});

// This connects the actual Band declaration and raw-byte verifier to a candidate Lore checkout.
const candidate = process.env.BAND_TEST_LORE;
it.skipIf(!candidate)("selects from the real candidate Lore checkout with the Band declaration", async () => {
	const root = candidate as string;
	const i = await fixture();
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: tmpDir(),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" }).trim();
	const globalPath = join(root, "instructions", "AGENTS.md");
	const context = await workerContext({ ...i, readFact: async (name) => hq(name) });
	const selected = await selectWorkerInstructions({
		source: { launcher: join(root, "bin", "lore"), revision },
		globalPath,
		context,
		dir: tmpDir(),
		env,
	});
	const full = readFileSync(globalPath);
	expect(selected.bytes.length).toBeLessThan(full.length);
	const rules = selected.record.rules as { id: string; decision: string; reason: string }[];
	const skill = rules.find((rule) => rule.id === "rule:0472de81465f41dcb870eec7f86bfa47");
	expect(skill?.decision).toBe("include");
	const reviewState = parse(readFileSync(join(root, "instructions", "applicability.toml"), "utf8")).rule as Record<
		string,
		{ reviewed?: string }
	>;
	const omissions = rules
		.filter((rule) => rule.decision === "omit")
		.map((rule) => {
			const reviewed = reviewState[rule.id.slice(5)]?.reviewed;
			expect(reviewed).toMatch(/^[0-9a-f]{64}$/);
			return { rule: rule.id, reason: rule.reason, reviewed };
		});
	const corpus = selected.record.corpus as {
		artifact_sha256: string;
		manifest_sha256: string;
		applicability_sha256: string;
	};
	const selector = selected.record.selector as { sha256: string };
	const control = await selectWorkerInstructions({
		source: { launcher: join(root, "bin", "lore"), revision },
		globalPath,
		context,
		dir: tmpDir(),
		env,
		comparison: {
			arm: "full",
			pin: {
				revision,
				selector: selector.sha256,
				artifact: corpus.artifact_sha256,
				manifest: corpus.manifest_sha256,
				applicability: corpus.applicability_sha256,
			},
		},
	});
	expect(control.bytes.equals(full)).toBe(true);
	console.log(
		JSON.stringify({ revision, corpus, selectedBytes: selected.bytes.length, fullBytes: full.length, omissions }),
	);
});

it("declares only the pinned Pi shell validated at the worker checkout", async () => {
	const i = await fixture();
	const readFact = async (name: string) =>
		name === "shell-tool-selection" ? { ...hq(name), type: "set", value: ["bin-bash", "setting"] } : hq(name);
	const probe = () => workerContext({ ...i, readFact });
	expect((await probe()).facts["actor.shell"]).toMatchObject({ value: "bash" });
	mkdirSync(join(i.root, ".pi"));
	const settings = join(i.root, ".pi", "settings.json");
	writeFileSync(settings, '{"shellPath":"/no-such-shell"}');
	expect((await probe()).facts["actor.shell"]).toMatchObject({ value: null });
	writeFileSync(settings, '{"shellPath":"/bin/bash"}');
	expect((await probe()).facts["actor.shell"]).toMatchObject({
		value: "bash",
		source: expect.stringContaining(".pi/settings.json"),
	});
});
