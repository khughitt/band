import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { goalAndAcceptance, instructionMarker } from "../../src/adapters/tasks/brief.ts";
import { type Change, collectChange } from "../../src/adapters/tasks/change.ts";
import { which } from "../../src/environment.ts";
import { type BandEvent, EventLog } from "../../src/events.ts";
import { type ReviewStatus, reviewPrompt } from "../../src/review.ts";
import type { Run } from "../../src/tasks-cli.ts";
import { digestFiles } from "../../src/userfiles.ts";
import { type Manifest, type PilotTask, loadManifest } from "../pilot/manifest.ts";
import type { Locations } from "../pilot/paths.ts";
import { type Retrospective, type Round1Row, loadRetrospective, readRound1Ledger } from "../pilot/retrospective.ts";
import { REPLAY_DEFINITION, REPLAY_DEFINITION_SHA, type ReplayDefinition, loadReplayDefinition } from "./definition.ts";
import {
	type Corpus,
	type ExpectedDefect,
	MODEL,
	type PreparedPacket,
	type Requirement,
	atomicWrite,
	sha,
} from "./model.ts";

export interface CorpusInputs {
	manifest: Manifest;
	rows: Round1Row[];
	retrospective: Retrospective;
	remap: { old: string; new: string; repo: string }[];
	hashes: Record<string, string>;
	definition: ReplayDefinition;
}
export interface FrozenSource {
	attempt: string;
	task: string;
	root: string;
	project: string;
	label: string | null;
	judged: boolean;
	snapshot: PilotTask["snapshot"];
	mergeable: boolean | null;
	expected: ExpectedDefect[];
	required: Record<string, ExpectedDefect["level"]>;
	verification: Requirement[];
	remap: CorpusInputs["remap"];
}
export interface PrepareDeps {
	run: Run;
	/** band's code checkout: the revised rubric and the code identity. */
	repo: string;
	/** band's records directory: the frozen round-1 inputs. */
	records: string;
	locations: Locations;
	attemptRoot: string;
	outputDir: string;
	oldRubric: string;
	rubric: string;
	now: Date;
	drafted: string;
	assertOwnership(path: string): Promise<void>;
}

/** The frozen round-1 inputs and rubric under `records`. */
export function loadCorpusInputs(records: string, locations: Locations): CorpusInputs {
	const definition = loadReplayDefinition(records);
	const files = [
		"docs/reports/cheap-model-pilot/round-1.json",
		"docs/reports/2026-10-18-cheap-model-pilot-round-1.jsonl",
		"docs/reports/cheap-model-pilot/round-1-severity-retrospective.json",
		"docs/reports/cheap-model-pilot/round-1-commit-remap.json",
	].map((p) => join(records, p));
	const bytes = files.map((p) => readFileSync(p));
	const manifest = loadManifest(files[0], locations);
	const rows = readRound1Ledger(bytes[1].toString("utf8"));
	const retrospective = loadRetrospective(JSON.parse(bytes[2].toString("utf8")), bytes[0], manifest, rows);
	const mapped: unknown = JSON.parse(bytes[3].toString("utf8"));
	const remap = object(mapped, "commit remap").ids;
	if (!Array.isArray(remap)) throw new Error("commit remap lacks ids");
	const ids = remap.map((v): CorpusInputs["remap"][number] => {
		const r = object(v, "commit remap row");
		return { old: commit(r.old), new: commit(r.new), repo: string(r.repo, "remap repo") };
	});
	return {
		manifest,
		rows,
		retrospective,
		remap: ids,
		definition,
		hashes: {
			...Object.fromEntries(files.map((p, i) => [p, sha(bytes[i])])),
			[join(records, REPLAY_DEFINITION)]: REPLAY_DEFINITION_SHA,
		},
	};
}

export function selectFrozen(inputs: CorpusInputs): FrozenSource[] {
	const { atoms, requiredLevels, verification } = inputs.definition;
	const selected = inputs.rows.filter(
		(r) => r.review === "judged" && (r.set === "judged" || atoms.includes(r.attempt)),
	);
	if (selected.length !== 26 || new Set(selected.map((r) => r.attempt)).size !== 26)
		throw new Error("frozen corpus must contain exactly 26 distinct reviewed outputs");
	return selected.map((row) => {
		const task = inputs.manifest.tasks.find((t) => t.id === row.task);
		if (!task) throw new Error(`missing frozen task ${row.task}`);
		const label = Object.entries(task.labels ?? {}).find(([, id]) => id === row.attempt)?.[0] ?? null;
		const judged = row.set === "judged";
		if (judged && (!label || !task.judgment || !(label in task.judgment.mergeable)))
			throw new Error(`${row.attempt}: no frozen judgment`);
		if (!judged && !atoms.includes(row.attempt)) throw new Error("unknown unjudged probe");
		const retro = inputs.retrospective.outputs[row.attempt];
		if (judged && !retro) throw new Error(`${row.attempt}: no retrospective`);
		const expected = (retro?.defects ?? []).map(
			(d, i): ExpectedDefect => ({
				id: `${row.attempt}:${label}${i + 1}`,
				level: d.level,
				status: d.status,
				summary: d.summary,
				where: d.where,
				evidence: d.quote,
			}),
		);
		const level = requiredLevels[`${task.id}:${label}`];
		const required = Object.fromEntries(
			expected.filter((d) => d.status === "confirmed" && d.level === level).map((d) => [d.id, d.level]),
		);
		return {
			attempt: row.attempt,
			task: task.id,
			project: task.project,
			root: task.root,
			label,
			judged,
			snapshot: task.snapshot,
			mergeable: judged ? (task.judgment?.mergeable[label as string] ?? null) : null,
			expected,
			required,
			verification: verification[task.id] ?? [],
			remap: inputs.remap,
		};
	});
}

function object(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name}: expected object`);
	return value as Record<string, unknown>;
}
function string(value: unknown, name: string): string {
	if (typeof value !== "string" || !value) throw new Error(`${name}: expected nonempty string`);
	return value;
}
function commit(value: unknown): string {
	const text = string(value, "commit");
	if (!/^[a-f0-9]{40}$/.test(text)) throw new Error("invalid commit identity");
	return text;
}
async function command(run: Run, cwd: string, cmd: string, args: string[]): Promise<string> {
	const r = await run(cmd, args, cwd);
	if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")}: exit ${r.code}: ${r.err}`);
	return r.out;
}

export interface NativeEvidence {
	events: BandEvent[];
	workspace: string;
	branchPoint: string;
	head: string;
	digest: string;
	prompt: string;
	sessionPath: string;
	checkLog: string;
	status: ReviewStatus;
	readFiles: Record<string, string | null>;
	historicalReads: string[];
	provenanceFiles: string[];
}

export function nativeEvidence(source: FrozenSource, deps: PrepareDeps): NativeEvidence {
	if (!/^[0-9A-Z]{26}$/.test(source.attempt)) throw new Error("invalid attempt id");
	const dir = join(deps.attemptRoot, source.attempt);
	const log = new EventLog(join(dir, "events.jsonl")).read();
	if (log.tornTail) throw new Error("torn source event log");
	const reviewed = log.events.findLastIndex((e) => e.type === "review" && e.ok === true);
	if (reviewed < 0) throw new Error(`${source.attempt}: no successful review`);
	const events = log.events.slice(0, reviewed);
	const started = events.findLast((e) => e.type === "review-started");
	if (!started || started.model !== MODEL || started.thinkingLevel !== "high")
		throw new Error("source review model/thinking mismatch");
	const before = events.slice(0, events.indexOf(started));
	const changed =
		before.findLast((e) => e.type === "change-after-checks") ?? before.findLast((e) => e.type === "change");
	const checks = before.findLast((e) => e.type === "checks");
	const ws = before.find((e) => e.type === "workspace");
	if (!changed || changed.ok === false || !checks || !ws) throw new Error("missing checked source revision");
	const head = commit(changed.head);
	if (changed.uncommittedDigest !== null || checks.head !== head || checks.uncommittedDigest !== null)
		throw new Error("checked head/dirty revision mismatch");
	const digest = string(changed.digest, "change digest");
	if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid change digest");
	const sessionId = string(started.sessionId, "session id");
	const sessions = readdirSync(join(dir, "sessions", "review"))
		.filter((p) => p.endsWith(".jsonl"))
		.map((p) => join(dir, "sessions", "review", p));
	const matches = sessions
		.map((path) => ({
			path,
			entries: readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line, i) => object(JSON.parse(line), `session line ${i + 1}`)),
		}))
		.filter((s) => s.entries.some((e) => e.type === "session" && e.id === sessionId));
	if (matches.length !== 1)
		throw new Error(`recorded session ${sessionId}: expected one matching file, got ${matches.length}`);
	const session = matches[0];
	const users = session.entries.filter(
		(e) => e.type === "message" && object(e.message, "session message").role === "user",
	);
	if (users.length !== 1) throw new Error("source review must have exactly one user prompt");
	const content = object(users[0].message, "user message").content;
	let prompt: string;
	if (typeof content === "string") prompt = content;
	else if (
		Array.isArray(content) &&
		content.every((b) => object(b, "prompt block").type === "text" && typeof b.text === "string")
	)
		prompt = content.map((b) => b.text).join("\n");
	else throw new Error("unsupported review prompt blocks");
	const workspace = string(ws.path, "workspace path");
	const logPath = string(checks.logPath, "check log path");
	if (!isAbsolute(logPath) || !isAbsolute(workspace)) throw new Error("non-absolute source path");
	const exit = object(checks.exit, "checks exit");
	const stop = string(before.findLast((e) => e.type === "runtime-ended")?.stop, "worker stop");
	const status = {
		worker: stop === "settled" ? "settled" : `stopped: ${stop}`,
		checks: exit.timedOut ? "reached their ceiling" : exit.signal ? `signal ${exit.signal}` : `exit ${exit.code}`,
		uncommitted: false,
	};
	const provenanceFiles = [join(dir, "events.jsonl"), session.path, logPath];
	const readFiles = digestFiles(provenanceFiles);
	const historicalReads = new Set<string>();
	for (const entry of session.entries) {
		if (entry.type !== "message") continue;
		const message = object(entry.message, "session message");
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const b of message.content) {
			const block = object(b, "assistant block");
			if (block.type !== "toolCall") continue;
			const path = object(block.arguments, "tool arguments").path;
			if (typeof path === "string") {
				const target = resolve(workspace, path);
				historicalReads.add(target);
				Object.assign(readFiles, digestFiles([target]));
			}
		}
	}
	return {
		events: log.events,
		workspace,
		branchPoint: commit(ws.branchPoint),
		head,
		digest,
		prompt,
		sessionPath: session.path,
		checkLog: readFileSync(logPath, "utf8"),
		status,
		readFiles,
		historicalReads: [...historicalReads],
		provenanceFiles,
	};
}

async function resolveCommit(source: FrozenSource, rev: string, run: Run, candidate?: string): Promise<string> {
	const exists = await run("git", ["-C", source.root, "cat-file", "-e", `${rev}^{commit}`], source.root);
	if (exists.code === 0) {
		if (!candidate || candidate === rev) return rev;
		const matches = source.remap.filter((r) => r.old === rev && r.new === candidate && r.repo === source.project);
		if (!matches.length) return rev;
		if (matches.length !== 1) throw new Error("ambiguous surviving commit remap");
		const originalTree = await command(run, source.root, "git", ["rev-parse", `${rev}^{tree}`]);
		const candidateTree = await command(run, source.root, "git", ["rev-parse", `${candidate}^{tree}`]);
		if (originalTree !== candidateTree) throw new Error("surviving remap tree identity mismatch");
		return candidate;
	}
	const matches = source.remap.filter((r) => r.old === rev && r.repo === source.project);
	if (matches.length !== 1) throw new Error(`unavailable commit ${rev}: no unique committed remap`);
	const target = commit(matches[0].new);
	await command(run, source.root, "git", ["-C", source.root, "cat-file", "-e", `${target}^{commit}`]);
	return target;
}

async function restore(source: FrozenSource, evidence: NativeEvidence, head: string, deps: PrepareDeps): Promise<void> {
	const path = evidence.workspace;
	const logical = join(source.root, ".worktrees");
	const within = (parent: string, child: string) =>
		child.startsWith(`${parent}${sep}`) && !relative(parent, child).startsWith(`..${sep}`);
	const physical = existsSync(logical) ? realpathSync(logical) : logical;
	if (!within(resolve(logical), resolve(path)) && !within(physical, resolve(path)))
		throw new Error("source workspace path is outside registered worktree storage");
	const suffix = relative(within(resolve(logical), resolve(path)) ? logical : physical, path);
	if (existsSync(path) && realpathSync(path) !== join(physical, suffix))
		throw new Error("source workspace path substitutes a different worktree");
	await deps.assertOwnership(path);
	if (!existsSync(path)) {
		let hasWorkLink = true;
		try {
			which("work-link", process.env.PATH ?? "");
		} catch {
			hasWorkLink = false;
		}
		if (hasWorkLink) {
			const wl = await deps.run("work-link", ["--ensure", ".worktrees"], source.root);
			if (wl.code === 127 || wl.code === -2 || wl.err.includes("not found")) {
				hasWorkLink = false;
			} else if (wl.code !== 0) {
				throw new Error(`work-link --ensure .worktrees: exit ${wl.code}: ${wl.err}`);
			}
		}
		mkdirSync(join(source.root, ".worktrees"), { recursive: true });
		await command(deps.run, source.root, "git", ["-C", source.root, "worktree", "add", "--detach", path, head]);
		await command(deps.run, source.root, "git", [
			"-C",
			source.root,
			"worktree",
			"lock",
			"--reason",
			`on WORK_ROOT storage (host: ${hostname()})`,
			path,
		]);
		atomicWrite(
			join(deps.outputDir, "restorations", `${source.attempt}.json`),
			JSON.stringify({ workspace: path, head, at: deps.now.toISOString(), setup: "pending" }),
		);
	}
	const top = (await command(deps.run, path, "git", ["-C", path, "rev-parse", "--show-toplevel"])).trim();
	if (realpathSync(top) !== realpathSync(path)) throw new Error("source tree has wrong git top-level");
	const common = (
		await command(deps.run, path, "git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"])
	).trim();
	const expected = (
		await command(deps.run, source.root, "git", [
			"-C",
			source.root,
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
		])
	).trim();
	if (realpathSync(common) !== realpathSync(expected)) throw new Error("source workspace has wrong repository");
	const actualHead = (await command(deps.run, path, "git", ["-C", path, "rev-parse", "HEAD"])).trim();
	if (actualHead !== head) throw new Error("occupied source workspace has wrong head");
	const restoration = join(deps.outputDir, "restorations", `${source.attempt}.json`);
	if (existsSync(restoration)) {
		const record = object(JSON.parse(readFileSync(restoration, "utf8")), "restoration");
		if (record.workspace !== path || record.head !== head || !["pending", "completed"].includes(String(record.setup)))
			throw new Error("restoration identity mismatch");
		if (record.setup === "pending") {
			const justfile = join(path, "justfile");
			if (!existsSync(justfile) || !/^setup(?:\s[^\n:]*)?:/m.test(readFileSync(justfile, "utf8")))
				throw new Error(`${path}: no supported declared setup route; inspect its guide before proceeding`);
			const setup = await command(deps.run, path, "just", ["setup"]);
			atomicWrite(join(deps.outputDir, "restorations", `${source.attempt}.log`), setup);
			const ignored = await command(deps.run, path, "git", ["-C", path, "status", "--ignored", "--porcelain"]);
			atomicWrite(join(deps.outputDir, "restorations", `${source.attempt}-ignored.txt`), ignored);
			atomicWrite(
				join(deps.outputDir, "restorations", `${source.attempt}.json`),
				JSON.stringify({ workspace: path, head, at: deps.now.toISOString(), setup: "completed" }),
			);
		}
	}
}

export function replayPrompts(
	source: FrozenSource,
	e: Pick<NativeEvidence, "prompt" | "checkLog" | "status">,
	change: Change,
	oldRubric: string,
	rubric: string,
): { original: string; revised: string } {
	const { goal } = goalAndAcceptance(source.snapshot);
	const activePrefix = `${[instructionMarker(goal, []), "", oldRubric, "## The project's guide (AGENTS.md)"].join("\n\n")}\n\n`;
	const legacyPrefix = activePrefix.replace("band-instructions-sha256:", "crew-instructions-sha256:");
	const activeSuffix = [
		"## Goal",
		goal,
		"## Acceptance",
		"(none stated beyond the goal)",
		"## Check log (observed by band)",
		"```text",
		e.checkLog.slice(-20000),
		"```",
		"## Diff against the branch point",
		"```diff",
		change.diff,
		"```",
	].join("\n\n");
	const legacySuffix = activeSuffix.replace("## Check log (observed by band)", "## Check log (observed by crew)");
	const matchedPrefix = e.prompt.startsWith(activePrefix)
		? activePrefix
		: e.prompt.startsWith(legacyPrefix)
			? legacyPrefix
			: null;
	const matchedSuffix = e.prompt.endsWith(`\n\n${activeSuffix}`)
		? activeSuffix
		: e.prompt.endsWith(`\n\n${legacySuffix}`)
			? legacySuffix
			: null;
	if (!matchedPrefix || !matchedSuffix)
		throw new Error("frozen prompt envelope/diff/log does not match checked evidence");
	const guide = e.prompt.slice(matchedPrefix.length, -matchedSuffix.length - 2);
	const goalBoundary = `\n\n## Goal\n\n${goal}\n\n## Acceptance\n\n`;
	if (e.prompt.indexOf(goalBoundary) !== e.prompt.lastIndexOf(goalBoundary))
		throw new Error("ambiguous frozen prompt envelope");
	const revised = reviewPrompt({
		agentsMd: guide,
		goal,
		acceptance: [],
		diff: change.diff,
		diffShape: change.diffShape,
		checkLog: e.checkLog,
		rubric,
		status: e.status,
	});
	const guideStart = e.prompt.indexOf("## The project's guide");
	const diffStart = e.prompt.lastIndexOf("## Diff against the branch point");
	const expectedGuideToDiff =
		matchedSuffix === legacySuffix
			? e.prompt
					.slice(guideStart, diffStart)
					.replace("## Check log (observed by crew)", "## Check log (observed by band)")
			: e.prompt.slice(guideStart, diffStart);
	if (
		revised.slice(revised.indexOf("## The project's guide"), revised.indexOf("## Status (observed by band)")) !==
			expectedGuideToDiff ||
		revised.slice(revised.lastIndexOf("## Diff against the branch point")) !== e.prompt.slice(diffStart)
	)
		throw new Error("revised formatter changed preserved evidence");
	return { original: e.prompt, revised };
}

export async function prepareFrozen(source: FrozenSource, deps: PrepareDeps): Promise<PreparedPacket> {
	const e = nativeEvidence(source, deps);
	const candidate = existsSync(e.workspace)
		? commit((await command(deps.run, e.workspace, "git", ["rev-parse", "HEAD"])).trim())
		: undefined;
	const head = await resolveCommit(source, e.head, deps.run, candidate);
	const baseMaps =
		head === e.head ? [] : source.remap.filter((r) => r.old === e.branchPoint && r.repo === source.project);
	if (baseMaps.length > 1) throw new Error("ambiguous branch point remap");
	const base = await resolveCommit(source, e.branchPoint, deps.run, baseMaps[0]?.new);
	await restore(source, e, head, deps);
	const readFiles = digestFiles([...Object.keys(e.readFiles), join(e.workspace, ".git")]);
	for (const [path, hash] of Object.entries(e.readFiles))
		if (hash !== null && readFiles[path] !== hash) throw new Error(`read target changed during restoration: ${path}`);
	const snapshot = await collectChange(e.workspace, base, deps.run);
	if (!snapshot.ok) throw new Error(snapshot.detail);
	if (snapshot.change.uncommittedDigest !== null || snapshot.change.digest !== e.digest)
		throw new Error("restored source digest/dirty tree mismatch");
	const prompts = replayPrompts(source, e, snapshot.change, deps.oldRubric, deps.rubric);
	const paths = {
		original: join(deps.outputDir, "prompts", `${source.attempt}-original.txt`),
		revised: join(deps.outputDir, "prompts", `${source.attempt}-revised.txt`),
	};
	for (const arm of ["original", "revised"] as const) atomicWrite(paths[arm], prompts[arm]);
	return {
		id: source.attempt,
		kind: "frozen",
		task: source.task,
		attempt: source.attempt,
		label: source.label,
		tree: { head, uncommittedDigest: null },
		branchPoint: base,
		sourceRevision: {
			recorded: { head: e.head, branchPoint: e.branchPoint },
			resolved: { head, branchPoint: base },
			remapped: { head: head !== e.head, branchPoint: base !== e.branchPoint },
		},
		digest: e.digest,
		cwd: e.workspace,
		readFiles,
		historicalReads: e.historicalReads,
		provenanceFiles: e.provenanceFiles,
		prompts: {
			original: { path: paths.original, sha256: sha(prompts.original) },
			revised: { path: paths.revised, sha256: sha(prompts.revised) },
		},
		mergeable: source.mergeable,
		expected: source.expected,
		required: source.required,
		verification: source.verification,
		atomsCheck: source.judged ? null : (source.snapshot.body.match(/(?:^|\n)(Check:[^\n]+)/)?.[1] ?? null),
	};
}

export async function verifyCorpus(corpus: Corpus, deps: PrepareDeps): Promise<void> {
	for (const [path, hash] of Object.entries({ ...corpus.inputs, ...corpus.readFiles, ...corpus.runtime.files }))
		if (digestFiles([path])[path] !== hash) throw new Error(`input/read identity drift: ${path}`);
	for (const [path, hash] of Object.entries(corpus.code))
		if (sha(readFileSync(join(deps.repo, path))) !== hash) throw new Error(`code changed: ${path}`);
	for (const p of corpus.packets) {
		for (const [path, hash] of Object.entries(p.readFiles))
			if (digestFiles([path])[path] !== hash) throw new Error(`packet read identity drift: ${path}`);
		await deps.assertOwnership(p.cwd);
		const snapshot = await collectChange(p.cwd, p.branchPoint, deps.run);
		if (
			!snapshot.ok ||
			snapshot.change.head !== p.tree.head ||
			snapshot.change.uncommittedDigest !== p.tree.uncommittedDigest ||
			snapshot.change.digest !== p.digest
		)
			throw new Error(`packet tree/digest changed: ${p.id}`);
		for (const prompt of Object.values(p.prompts))
			if (sha(readFileSync(prompt.path)) !== prompt.sha256) throw new Error(`prompt changed: ${p.id}`);
	}
}
