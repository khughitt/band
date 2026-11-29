import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect } from "vitest";
import type { ControlDeps } from "../../scripts/replay/calibration.ts";
import { type FrozenSource, loadCorpusInputs, selectFrozen } from "../../scripts/replay/corpus.ts";
import { REPLAY_DEFINITION, loadReplayDefinition } from "../../scripts/replay/definition.ts";
import { instructionMarker } from "../../src/adapters/tasks/brief.ts";
import { collectChange } from "../../src/adapters/tasks/change.ts";
import { runCommand } from "../../src/tasks-cli.ts";
import { realRecords, realRecordsPath, recordsUnavailable } from "./records.ts";
import { TEST_DEFINITION } from "./replay-definition.ts";

const temporary: string[] = [];
afterEach(() => {
	for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function temp() {
	const path = mkdtempSync(join(tmpdir(), "replay-corpus-"));
	temporary.push(path);
	return path;
}

// The frozen round-1 corpus lives in band's records; this checkout's code root is the other input.
const MANIFEST = "docs/reports/cheap-model-pilot/round-1.json";
const SYNTHETIC_PROJECTS = ["p0"];

/** Stand-in anchors for the synthetic project, or for every project the frozen manifest at `manifest` names. */
export function testLocations(manifest?: string) {
	const names =
		manifest === undefined
			? SYNTHETIC_PROJECTS
			: [...readFileSync(manifest, "utf8").matchAll(/\$\{(?:project|parent|storage|worktrees):([^}]+)\}/g)].map(
					(m) => m[1],
				);
	const projects = Object.fromEntries(names.map((name) => [name, `/projects/${name}`]));
	return {
		projects,
		worktrees: Object.fromEntries(Object.keys(projects).map((p) => [p, `/worktrees/${p}`])),
		storage: Object.fromEntries(Object.keys(projects).map((p) => [p, `/storage/${p}`])),
		state: "/state",
		home: "/home",
	};
}

/** Why the real round-1 corpus cannot be read on this machine, or undefined when it can. */
export function corpusUnavailable(): string | undefined {
	return recordsUnavailable(MANIFEST) ?? recordsUnavailable(REPLAY_DEFINITION);
}

/** The real round-1 inputs; throws RecordsUnavailable where band's records lack them. */
export function committedInputs() {
	const manifest = realRecordsPath(MANIFEST);
	return loadCorpusInputs(realRecords(), testLocations(manifest));
}

const SYNTHETIC_ATTEMPT = "01M".padEnd(26, "0");
/** A template source shaped like a judged round-1 output, with no real round-1 data in it. */
function syntheticSource(root: string): FrozenSource {
	return {
		attempt: SYNTHETIC_ATTEMPT,
		task: "p0-000001",
		root,
		project: "p0",
		label: "A",
		judged: true,
		snapshot: { title: "Change the fixture text", body: "a.txt should read new." },
		mergeable: false,
		expected: [
			{
				id: `${SYNTHETIC_ATTEMPT}:A1`,
				level: "P2",
				status: "confirmed",
				summary: "the fixture change drops the old text without a test",
				where: [{ file: "a.txt", line: null }],
				evidence: "a.txt: new",
			},
		],
		required: {},
		verification: [],
		remap: [],
	};
}

export async function fixture(
	newText = "new\n",
	setup = "setup:\n    true\n",
	options: ({ attempt?: string; as?: never } | { attempt?: never; as: { attempt: string; task: string } }) & {
		files?: Record<string, string>;
	} = {},
) {
	const root = temp();
	const repository = join(root, "project");
	mkdirSync(repository);
	const project = join(repository, ".worktrees", "sent");
	let cwd = repository;
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: root,
		USER: "fixture",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
	git("init", "-q");
	expect(git("rev-parse", "--show-toplevel")).toBe(repository);
	expect(git("rev-parse", "--absolute-git-dir")).toBe(join(repository, ".git"));
	writeFileSync(join(repository, ".gitignore"), ".worktrees/\n");
	writeFileSync(join(repository, "justfile"), setup);
	writeFileSync(join(repository, "AGENTS.md"), "# Guide\n\n## Goal\n\nA guide heading is not an envelope delimiter.\n");
	for (const [path, text] of Object.entries(options.files ?? {})) {
		mkdirSync(dirname(join(repository, path)), { recursive: true });
		writeFileSync(join(repository, path), text);
	}
	writeFileSync(join(repository, "a.txt"), "old\n");
	git("add", ".");
	git("commit", "-qm", "test: base");
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(repository, "a.txt"), newText);
	git("add", ".");
	git("commit", "-qm", "test: change");
	const head = git("rev-parse", "HEAD");
	git("worktree", "add", "--detach", project, head);
	cwd = project;
	const run = runCommand(env);
	const change = await collectChange(project, base, run);
	if (!change.ok) throw new Error(change.detail);
	// A named attempt selects that real round-1 source, which needs band's records; the default is synthetic,
	// and `as` gives the synthetic source another identity with no expected defects (a control's source).
	const real = options.attempt === undefined ? null : realRecordsPath(MANIFEST);
	const attempt = options.attempt ?? options.as?.attempt ?? SYNTHETIC_ATTEMPT;
	const dir = join(root, "attempts", attempt);
	mkdirSync(join(dir, "sessions", "review"), { recursive: true });
	const checkLog = join(dir, "check.log");
	writeFileSync(checkLog, "all passed\n");
	const selected = real
		? selectFrozen(committedInputs()).find((x) => x.attempt === attempt)
		: options.as
			? { ...syntheticSource(repository), ...options.as, expected: [], required: {}, mergeable: true }
			: syntheticSource(repository);
	if (!selected) throw new Error("fixture source absent");
	const source = { ...selected, root: repository };
	const records = real ? realRecords() : join(root, "records");
	if (!real) mkdirSync(records);
	const locations = testLocations(real ?? undefined);
	const oldRubric = "# old rubric\n";
	const rubric = "# revised rubric\n";
	const goal = `${source.snapshot.title}\n\n${source.snapshot.body}`;
	const prompt = [
		instructionMarker(goal, []),
		"",
		oldRubric,
		"## The project's guide (AGENTS.md)",
		readFileSync(join(project, "AGENTS.md"), "utf8"),
		"## Goal",
		goal,
		"## Acceptance",
		"(none stated beyond the goal)",
		"## Check log (observed by band)",
		"```text",
		"all passed\n",
		"```",
		"## Diff against the branch point",
		"```diff",
		change.change.diff,
		"```",
	].join("\n\n");
	const event = (type: string, fields: object) => ({ type, at: "2026-10-17T00:00:00Z", ...fields });
	const events = [
		event("workspace", { path: project, branch: "fixture", branchPoint: base }),
		event("change", change.change),
		event("checks", {
			head,
			uncommittedDigest: null,
			logPath: checkLog,
			exit: { code: 0, signal: null, timedOut: false },
		}),
		event("change-after-checks", change.change),
		event("runtime-ended", { stop: "settled" }),
		event("review-started", { model: "openrouter/openai/gpt-6.1-sol", thinkingLevel: "high", sessionId: "chosen" }),
		event("review", { ok: true }),
	];
	const eventPath = join(dir, "events.jsonl");
	writeFileSync(eventPath, `${events.map((x) => JSON.stringify(x)).join("\n")}\n`);
	const session = join(dir, "sessions", "review", "chosen.jsonl");
	writeFileSync(
		session,
		`${[
			JSON.stringify({ type: "session", id: "chosen" }),
			JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } }),
		].join("\n")}\n`,
	);
	const deps: ControlDeps = {
		run,
		repo: resolve("."),
		records,
		locations: {
			...locations,
			projects: { ...locations.projects, [source.project]: repository },
			state: root,
			home: root,
		},
		attemptRoot: join(root, "attempts"),
		outputDir: join(root, "out"),
		oldRubric,
		controls: (real ? loadReplayDefinition(records) : TEST_DEFINITION).controls,
		rubric,
		now: new Date("2026-10-22T00:00:00Z"),
		drafted: "fixture",
		assertOwnership: async () => {},
		frozen: () => (real ? selectFrozen(loadCorpusInputs(deps.records, deps.locations)) : [source]),
	};
	return {
		root,
		project,
		git,
		head,
		base,
		run,
		source,
		deps,
		prompt,
		session,
		events,
		eventPath,
		dir,
		change: change.change,
	};
}
