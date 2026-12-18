import { createHash } from "node:crypto";
import { constants, accessSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { workerBoundaries } from "./adapters/tasks/brief.ts";
import type { ContextFile } from "./agent-dir.ts";
import { ownedBytes, sealFile } from "./document.ts";
import type { FactEntry } from "./facts.ts";
import type { WorkerSelection } from "./lore.ts";
import { piArgv } from "./runtime/index.ts";
import type { Run } from "./tasks-cli.ts";

type Fact = { value: string | boolean; source: string } | { value: null; reason: string };
const known = (value: string | boolean, source: string): Fact => ({ value, source });
const unknown = (reason: string): Fact => ({ value: null, reason });
const stages = ["experimental", "pre-release", "supported"];

export interface WorkerDeclaration {
	schema: 1;
	name: string;
	facts: Record<string, Fact>;
	duties: { held: string[]; withheld: { duty: string; source: string }[] };
}

async function optionalFact(
	read: (name: string) => Promise<FactEntry | null>,
	name: string,
	version: string,
	type: "set" | "boolean",
): Promise<FactEntry | null> {
	const entry = await read(name);
	if (!entry) return null;
	if (
		entry.fact !== name ||
		entry.harness !== "pi" ||
		entry.type !== type ||
		typeof entry.version !== "string" ||
		typeof entry.status !== "string" ||
		(type === "boolean"
			? typeof entry.value !== "boolean"
			: !Array.isArray(entry.value) || entry.value.some((item) => typeof item !== "string"))
	) {
		throw new Error(`invalid Pi capability fact: ${name}`);
	}
	return entry.version === version && entry.status === "probed" ? entry : null;
}

function optionalText(path: string): string | null {
	try {
		lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	if (!statSync(path).isFile()) throw new Error(`not a regular checkout file: ${path}`);
	return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
}

function policyFact(root: string, stage: string | null): Fact {
	const text = optionalText(join(root, ".tt.toml"));
	if (text === null) {
		return stage === null
			? unknown("no checkout policy or registered stage")
			: known(stage === "supported" ? "broad" : "off", `tt default for registered stage ${stage}`);
	}
	const { automatic_broad: automatic, broad_targets: targets, ...extra } = parse(text);
	if (
		Object.keys(extra).length ||
		typeof automatic !== "boolean" ||
		!Array.isArray(targets) ||
		!targets.length ||
		targets.some(
			(target) =>
				typeof target !== "string" ||
				!target.trim() ||
				["test-one", "test-full", "setup", "docs", "check-hygiene"].includes(target) ||
				target.startsWith("hook-"),
		) ||
		new Set(targets).size !== targets.length
	) {
		throw new Error("invalid checkout .tt.toml execution policy");
	}
	return known(
		!automatic && targets.includes("test") && targets.includes("test-fast") ? "off" : "broad",
		"checkout .tt.toml per tt execution policy",
	);
}

function effectiveShell(root: string, observed: FactEntry | null, tools: readonly string[]): Fact {
	if (
		process.platform !== "linux" ||
		!tools.includes("bash") ||
		observed?.version !== "1.1.0" ||
		!["bin-bash", "setting"].every((value) => (observed.value as string[]).includes(value))
	) {
		return unknown("no matching HQ shell probe for this worker launch");
	}
	const settings = optionalText(join(root, ".pi", "settings.json"));
	let override: unknown;
	if (settings !== null) {
		try {
			const parsed = JSON.parse(settings);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				return unknown("Pi checkout settings are not an object");
			}
			override = parsed.shellPath;
		} catch {
			return unknown("Pi checkout settings could not be parsed");
		}
	}
	// The fresh attempt agent directory has no settings.json. Only the checkout can override this default.
	const path = override === undefined ? "/bin/bash" : override;
	if (path !== "/bin/bash" && path !== "/bin/zsh") return unknown("Pi shellPath is outside the probed paths");
	try {
		accessSync(path, constants.X_OK);
		if (!statSync(path).isFile()) return unknown("probed Pi shell path is not a regular executable");
	} catch {
		return unknown("probed Pi shell executable is unavailable");
	}
	return known(
		path === "/bin/bash" ? "bash" : "zsh",
		override === undefined
			? "HQ Pi 1.1.0 /bin/bash probe; no attempt or checkout shellPath override"
			: "HQ Pi 1.1.0 shellPath probe; checkout .pi/settings.json",
	);
}

export async function workerContext(i: {
	root: string;
	project: string;
	model: string;
	pi: string;
	piVersion: string;
	tools: string[];
	tasksBin: string;
	run: Run;
	readFact: (name: string) => Promise<FactEntry | null>;
}): Promise<WorkerDeclaration> {
	const checkout = realpathSync(i.root);
	const git = await i.run("git", ["rev-parse", "--show-toplevel"], checkout);
	if (git.code !== 0 || git.out.trim() !== checkout) throw new Error("worker target is not its Git checkout root");
	const where = await i.run(i.tasksBin, ["where", "--json", checkout], checkout);
	if (where.code !== 0) throw new Error(`worker target tasks where: ${where.err.trim() || where.code}`);
	const { project } = JSON.parse(where.out) as {
		project?: { prefix: string; registered: boolean; retired?: boolean; stage: string | null; stage_error?: string };
	};
	if (project?.registered !== true || project.retired === true || project.prefix !== i.project) {
		throw new Error(`worker target is not the registered project ${i.project}`);
	}
	const stage = project.stage ?? null;
	if (stage !== null && !stages.includes(stage)) throw new Error("invalid registered worker target stage");

	const [skills, wake, shellFact] = await Promise.all([
		optionalFact(i.readFact, "skill-loading", i.piVersion, "set"),
		optionalFact(i.readFact, "controller-wake", i.piVersion, "boolean"),
		optionalFact(i.readFact, "shell-tool-selection", i.piVersion, "set"),
	]);
	const argv = piArgv({ pi: i.pi, provider: "", model: "", thinking: "", tools: i.tools, sessionDir: "", extra: [] });
	const shellSkills =
		argv.includes("--no-skills") &&
		["read", "bash"].every((tool) => i.tools.includes(tool)) &&
		["disable-flag", "catalog-read", "catalog-bash"].every((item) =>
			(skills?.value as string[] | undefined)?.includes(item),
		);
	const shell = effectiveShell(checkout, shellFact, i.tools);
	const canProveNoWake = argv.includes("rpc") && wake?.value === false && shell.value === "bash";
	const just = await i.run("just", ["--dump", "--dump-format", "json"], checkout);
	const recipes = just.code === 0 ? JSON.parse(just.out).recipes : null;
	const guide = optionalText(join(checkout, "AGENTS.md"));
	const identitySection = guide?.match(/<!-- ops:identity start[^\n]*\n([\s\S]*?)<!-- ops:identity end -->/)?.[1] ?? "";
	const familySection = guide?.match(/<!-- ops:family start[^\n]*\n([\s\S]*?)<!-- ops:family end -->/)?.[1] ?? "";
	const adopted =
		/^Code follows `(?:docs|tools)\/code-organization\.md`\./m.test(`${identitySection}\n${familySection}`) ||
		/^Authority:[^\n]*`docs\/code-organization\.md`/m.test(`${identitySection}\n${familySection}`);

	const b = workerBoundaries;
	const withheld = [
		{ duty: "integrate", source: b.integrate },
		{ duty: "worktree-lifecycle", source: b.worktree },
		{ duty: "task-records", source: b.records },
		{ duty: "file-feedback", source: b.feedbackAndTrials },
		{ duty: "trials", source: b.feedbackAndTrials },
		{ duty: "dispatch", source: b.dispatch },
		{ duty: "host-services", source: b.hostServices },
		{ duty: "desktop", source: b.desktop },
		{ duty: "ask-user", source: b.lifecycle },
		{ duty: "run-reviews", source: b.lifecycle },
	];
	return {
		schema: 1,
		name: "band-worker",
		facts: {
			"actor.harness": known("pi", "Band RPC launcher"),
			"actor.role": known("worker", "Band change-worker brief"),
			"actor.interactive": known(false, "Band runs the change worker over unattended RPC"),
			"actor.model": known(i.model, "Band worker grant"),
			"actor.skills": shellSkills
				? known("shell", `HQ skill-loading Pi ${i.piVersion}; worker argv and tools`)
				: unknown("no matching HQ skill-loading probe for the granted worker launch"),
			"actor.child_wake": canProveNoWake
				? known(false, `HQ controller-wake Pi ${i.piVersion}; worker RPC with bash`)
				: unknown("no matching HQ no-wake probe for the worker launch"),
			"actor.shell": shell,
			"target.project": known(i.project, "tasks where on worker Git checkout"),
			"target.stage":
				stage === null
					? unknown(project.stage_error ?? "tasks where reports no registered stage")
					: known(stage, "tasks where project.stage on worker Git checkout"),
			"target.profile": unknown("effective profile is delivered as text, without typed profile names"),
			"target.family": unknown("family membership has not been established"),
			"target.test_policy": policyFact(checkout, stage),
			"target.test_front_door":
				recipes && typeof recipes === "object" && !Array.isArray(recipes)
					? known(Object.hasOwn(recipes, "test-fast"), "effective justfile recipes from just --dump")
					: unknown("effective justfile recipes could not be established"),
			"target.code_guide": known(adopted, "checkout root AGENTS.md adoption declaration"),
			"host.host_budget": unknown("worker PATH capability has not been established"),
			moment: known("launch", "Band selects before starting Pi"),
		},
		duties: { held: ["edit-code", "commit", "run-tests"], withheld },
	};
}

export function publishWorkerInstructions(
	dir: string,
	selection: WorkerSelection,
	declaration: WorkerDeclaration,
): { file: ContextFile; path: string; sha256: string } {
	const agent = join(dir, "agent");
	mkdirSync(agent);
	const path = join(agent, "AGENTS.md");
	sealFile(agent, "AGENTS.md", selection.bytes);
	const loaded = ownedBytes(path, agent);
	if (!loaded.equals(selection.bytes)) throw new Error("worker instruction read-back differs from selection");
	const digest = createHash("sha256").update(loaded).digest("hex");
	const recordPath = "worker-context.json";
	const record = {
		...selection.record,
		declaration,
		delivery: { path: "agent/AGENTS.md", sha256: digest, bytes: loaded.length },
	};
	const recordBytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
	const sha256 = sealFile(dir, recordPath, recordBytes);
	if (!ownedBytes(join(dir, recordPath), dir).equals(recordBytes))
		throw new Error("selection record read-back differs");
	return { file: { path, digest, source: "copied" }, path: recordPath, sha256 };
}
