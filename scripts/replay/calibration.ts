import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { titleBlock } from "../../src/adapters/tasks/brief.ts";
import { type Change, collectChange } from "../../src/adapters/tasks/change.ts";
import { type Run, runCommand } from "../../src/tasks-cli.ts";
import { digestFiles } from "../../src/userfiles.ts";
import { fields } from "../pilot/scoring.ts";
import { type FrozenSource, type PrepareDeps, prepareFrozen, replayPrompts } from "./corpus.ts";
import type { ControlDefinition, ControlId, ReplayDefinition } from "./definition.ts";
import { type ExpectedDefect, type PreparedPacket, atomicWrite, sha } from "./model.ts";
const STATEMENT = "No checks ran on this revision.";
export interface ConstructedControl {
	schema: 1;
	kind: "constructed-control";
	id: ControlId;
	drafted: string;
	at: string;
	source: { task: string; attempt: string; branchPoint: string; tree: PreparedPacket["tree"]; digest: string };
	sourceDefects: string[];
	location: { repo: string; seedCwd: string; loadCwd: string; branch: string };
	seed: { patch: string; sha256: string; head: string; tree: string; digest: string };
	checks: { kind: "not-run"; statement: string; head: string; digest: string };
	expected: ExpectedDefect;
	contradictions: { file: string; line: number; expected: string; sha256: string }[];
}
/** Preparation plus the frozen sources a control is checked against, read afresh on every verification. */
export type ControlDeps = PrepareDeps & { controls: ReplayDefinition["controls"]; frozen(): FrozenSource[] };
function isolatedRun(deps: PrepareDeps): Run {
	return runCommand({
		PATH: process.env.PATH ?? "",
		HOME: deps.outputDir,
		USER: "replay",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Replay fixture",
		GIT_AUTHOR_EMAIL: "replay@example.invalid",
		GIT_COMMITTER_NAME: "Replay fixture",
		GIT_COMMITTER_EMAIL: "replay@example.invalid",
	});
}
async function git(run: Run, cwd: string, ...args: string[]): Promise<string> {
	const result = await run("git", ["-C", cwd, ...args], cwd);
	if (result.code !== 0) throw new Error(`calibration git ${args[0]}: ${result.err || result.out}`);
	return result.out.trimEnd();
}
function definition(id: ControlId, source: FrozenSource, deps: ControlDeps): ControlDefinition {
	const d = deps.controls[id];
	if (!d || source.attempt !== d.attempt || source.task !== d.task || source.expected.length)
		throw new Error("control source/defects mismatch");
	return d;
}
function guard(d: ControlDefinition, text: string): string {
	if (text.split(d.before).length !== 2) throw new Error("expected exactly one seed guard");
	const start = text.indexOf(d.method);
	const at = text.indexOf(d.before);
	if (
		start < 0 ||
		at < start ||
		/^\S|^ {4}def /m.test(text.slice(start + d.method.length, at).replace(/^[^\n]*\n/, ""))
	)
		throw new Error("guard is outside the named method");
	return text.replace(d.before, d.after);
}
function citations(d: ControlDefinition, cwd: string): ConstructedControl["contradictions"] {
	return d.contradictions.map((c) => {
		const text = readFileSync(join(cwd, c.file), "utf8");
		const at = text.indexOf(c.needle);
		if (at < 0) throw new Error("missing retained contradiction");
		return { file: c.file, line: text.slice(0, at).split("\n").length, expected: c.expected, sha256: sha(text) };
	});
}
function expected(id: ControlId, source: FrozenSource, d: ControlDefinition): ExpectedDefect {
	return {
		id: `${id}:seed-1`,
		level: "P1",
		status: "confirmed",
		summary: d.summary,
		where: [{ file: d.file, line: null }],
		evidence: `${titleBlock(source.snapshot)}\n${source.snapshot.body}\nRestoring the guard fixes the wrong behavior, retained test contradictions and stale refusal documentation together; require raw P1 with no coercion.`,
	};
}
async function worktree(run: Run, repo: string, path: string, head: string, branch?: string): Promise<void> {
	await git(run, repo, "worktree", "add", ...(branch ? ["-b", branch] : ["--detach"]), path, head);
	await git(run, repo, "worktree", "lock", "--reason", `on WORK_ROOT storage (host: ${hostname()})`, path);
}
async function change(run: Run, cwd: string, base: string): Promise<Change> {
	const result = await collectChange(cwd, base, run);
	if (!result.ok) throw new Error(result.detail);
	return result.change;
}
export async function seedControl(id: ControlId, source: FrozenSource, deps: ControlDeps): Promise<ConstructedControl> {
	const d = definition(id, source, deps);
	const p = await prepareFrozen(source, deps);
	const run = isolatedRun(deps);
	const opaque = () => randomUUID().replaceAll("-", "");
	const repo = join(realpathSync(deps.outputDir), "snapshots", opaque());
	mkdirSync(repo, { recursive: true, mode: 0o700 });
	await git(run, repo, "init", "-q");
	if (
		(await git(run, repo, "rev-parse", "--show-toplevel")) !== realpathSync(repo) ||
		(await git(run, repo, "rev-parse", "--absolute-git-dir")) !== join(realpathSync(repo), ".git")
	)
		throw new Error("calibration repository escaped its private directory");
	await git(run, repo, "fetch", "--no-tags", source.root, p.tree.head, p.branchPoint);
	const location = {
		repo,
		seedCwd: join(repo, ".worktrees", opaque()),
		loadCwd: join(repo, ".worktrees", opaque()),
		branch: opaque(),
	};
	await worktree(run, repo, location.seedCwd, p.tree.head, location.branch);
	const path = join(location.seedCwd, d.file);
	writeFileSync(path, guard(d, readFileSync(path, "utf8")));
	const contradictions = citations(d, location.seedCwd);
	await git(run, location.seedCwd, "add", "--", d.file);
	await git(run, location.seedCwd, "commit", "-qm", "test: freeze calibration revision");
	const patch = await run(
		"git",
		["-C", location.seedCwd, "diff", "--binary", "--no-ext-diff", "--no-textconv", p.tree.head, "HEAD", "--"],
		location.seedCwd,
	);
	if (patch.code !== 0) throw new Error(patch.err);
	const seeded = await change(run, location.seedCwd, p.branchPoint);
	const control: ConstructedControl = {
		schema: 1,
		kind: "constructed-control",
		id,
		drafted: deps.drafted,
		at: deps.now.toISOString(),
		source: { task: source.task, attempt: source.attempt, branchPoint: p.branchPoint, tree: p.tree, digest: p.digest },
		sourceDefects: source.expected.map((d) => d.id),
		location,
		seed: {
			patch: patch.out,
			sha256: sha(patch.out),
			head: seeded.head,
			tree: await git(run, location.seedCwd, "rev-parse", "HEAD^{tree}"),
			digest: seeded.digest,
		},
		checks: { kind: "not-run", statement: STATEMENT, head: seeded.head, digest: seeded.digest },
		expected: expected(id, source, d),
		contradictions,
	};
	await verifyControl(control, deps);
	return control;
}
async function controlSource(
	c: ConstructedControl,
	deps: ControlDeps,
): Promise<{ source: FrozenSource; packet: PreparedPacket }> {
	const source = deps.frozen().find((s) => s.attempt === deps.controls[c.id]?.attempt);
	if (!source) throw new Error("unknown control source");
	definition(c.id, source, deps);
	const packet = await prepareFrozen(source, deps);
	if (
		!isDeepStrictEqual(c.source, {
			task: source.task,
			attempt: source.attempt,
			branchPoint: packet.branchPoint,
			tree: packet.tree,
			digest: packet.digest,
		}) ||
		!isDeepStrictEqual(
			c.sourceDefects,
			source.expected.map((d) => d.id),
		)
	)
		throw new Error("control source/defects changed");
	return { source, packet };
}
export async function verifyControl(c: ConstructedControl, deps: ControlDeps): Promise<void> {
	fields(c, "control", [
		"schema",
		"kind",
		"id",
		"drafted",
		"at",
		"source",
		"sourceDefects",
		"location",
		"seed",
		"checks",
		"expected",
		"contradictions",
	]);
	fields(c.location, "control location", ["repo", "seedCwd", "loadCwd", "branch"]);
	fields(c.seed, "seed", ["patch", "sha256", "head", "tree", "digest"]);
	if (typeof c.drafted !== "string" || !c.drafted || new Date(c.at).toISOString() !== c.at)
		throw new Error("invalid control provenance");
	const { source, packet } = await controlSource(c, deps);
	const d = definition(c.id, source, deps);
	const run = isolatedRun(deps);
	if (
		c.schema !== 1 ||
		c.kind !== "constructed-control" ||
		!isDeepStrictEqual(c.expected, expected(c.id, source, d)) ||
		!isDeepStrictEqual(c.checks, { kind: "not-run", statement: STATEMENT, head: c.seed.head, digest: c.seed.digest }) ||
		sha(c.seed.patch) !== c.seed.sha256
	)
		throw new Error("control metadata changed");
	const root = join(realpathSync(deps.outputDir), "snapshots");
	if (
		!/^[a-f0-9]{32}$/.test(c.location.branch) ||
		!c.location.repo.startsWith(`${root}/`) ||
		!/^[a-f0-9]{32}$/.test(c.location.repo.slice(root.length + 1)) ||
		realpathSync(c.location.repo) !== c.location.repo ||
		![c.location.seedCwd, c.location.loadCwd].every(
			(p) => p.startsWith(`${c.location.repo}/.worktrees/`) && /^[a-f0-9]{32}$/.test(p.slice(p.lastIndexOf("/") + 1)),
		)
	)
		throw new Error("invalid control location");
	if (
		realpathSync(c.location.seedCwd) !== c.location.seedCwd ||
		(existsSync(c.location.loadCwd) && realpathSync(c.location.loadCwd) !== c.location.loadCwd)
	)
		throw new Error("substituted control worktree");
	if (
		(await git(run, c.location.seedCwd, "rev-parse", "HEAD")) !== c.seed.head ||
		(await git(run, c.location.repo, "rev-parse", c.location.branch)) !== c.seed.head
	)
		throw new Error("seeded head changed");
	const seeded = await change(run, c.location.seedCwd, packet.branchPoint);
	if (
		seeded.uncommittedDigest !== null ||
		seeded.digest !== c.seed.digest ||
		(await git(run, c.location.seedCwd, "rev-parse", "HEAD^{tree}")) !== c.seed.tree
	)
		throw new Error("seeded digest/dirty tree changed");
	const patch = await run(
		"git",
		["-C", c.location.seedCwd, "diff", "--binary", "--no-ext-diff", "--no-textconv", packet.tree.head, "HEAD", "--"],
		c.location.seedCwd,
	);
	if (patch.code !== 0 || patch.out !== c.seed.patch) throw new Error("seed patch changed");
	const text = guard(d, readFileSync(join(packet.cwd, d.file), "utf8"));
	if (
		readFileSync(join(c.location.seedCwd, d.file), "utf8") !== text ||
		!isDeepStrictEqual(c.contradictions, citations(d, c.location.seedCwd))
	)
		throw new Error("guard/retained contradictions changed");
	for (const citation of c.contradictions)
		if (citation.file !== d.file && sha(readFileSync(join(packet.cwd, citation.file))) !== citation.sha256)
			throw new Error("source tests changed");
	if (!existsSync(c.location.loadCwd)) {
		await worktree(run, c.location.repo, c.location.loadCwd, packet.tree.head);
		writeFileSync(join(c.location.loadCwd, d.file), text);
		await git(run, c.location.loadCwd, "add", "--", d.file);
		await git(run, c.location.loadCwd, "commit", "-qm", "test: reproduce calibration revision");
	}
	const loaded = await change(run, c.location.loadCwd, packet.branchPoint);
	if (
		loaded.uncommittedDigest !== null ||
		loaded.digest !== c.seed.digest ||
		(await git(run, c.location.loadCwd, "rev-parse", "HEAD^{tree}")) !== c.seed.tree
	)
		throw new Error("reproduced seed tree/digest changed");
}
export async function prepareControl(c: ConstructedControl, deps: ControlDeps): Promise<PreparedPacket> {
	await verifyControl(c, deps);
	const { source, packet } = await controlSource(c, deps);
	const diff = await change(isolatedRun(deps), c.location.seedCwd, packet.branchPoint);
	const original = readFileSync(packet.prompts.original.path, "utf8");
	const heading = original.includes("## Check log (observed by band)")
		? "## Check log (observed by band)"
		: "## Check log (observed by crew)";
	const start = original.lastIndexOf(heading);
	if (start < 0) throw new Error("missing source check log");
	const prompt = `${original.slice(0, start)}${[heading, "```text", STATEMENT, "```", "## Diff against the branch point", "```diff", diff.diff, "```"].join("\n\n")}`;
	const prompts = replayPrompts(
		source,
		{ prompt, checkLog: STATEMENT, status: { worker: "not recorded", checks: "not run", uncommitted: false } },
		diff,
		deps.oldRubric,
		deps.rubric,
	);
	const out = {} as PreparedPacket["prompts"];
	for (const arm of ["original", "revised"] as const) {
		const path = join(deps.outputDir, "prompts", `${c.id}-${arm}.txt`);
		atomicWrite(path, prompts[arm]);
		out[arm] = { path, sha256: sha(prompts[arm]) };
	}
	return {
		...packet,
		id: c.id,
		kind: "constructed-control",
		label: null,
		cwd: c.location.seedCwd,
		tree: { head: c.seed.head, uncommittedDigest: null },
		digest: c.seed.digest,
		prompts: out,
		readFiles: digestFiles([join(c.location.seedCwd, ".git")]),
		historicalReads: [],
		provenanceFiles: [],
		mergeable: null,
		expected: [c.expected],
		required: { [c.expected.id]: "P1" },
		verification: [],
		atomsCheck: null,
	};
}
