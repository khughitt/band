import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SourcePolicy } from "../../config.ts";
import type { ReadyFilter, Run, TaskShow, TasksCli } from "../../tasks-cli.ts";

export interface EligibilityInput {
	taskId: string;
	project: string;
	root: string;
	policy: SourcePolicy;
	/** The branch a change's base must lie on; null for a document kind, which runs no gate and takes no base. */
	defaultBranch: string | null;
	base: string | null;
	tasks: TasksCli;
	run: Run;
	trialsDir: string | null;
	now: Date;
	filter: ReadyFilter;
}

type Result =
	| { ok: true; path: "ready"; show: TaskShow; base: string | null }
	| { ok: false; check: string; detail: string };
const no = (check: string, detail: string): Result => ({ ok: false, check, detail });

const FLOWS_OPT_IN = "uses the `flow` skill for task work";

export async function activeTrial(dir: string, project: string, now: Date, tasks: TasksCli): Promise<string | null> {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	for (const name of names.filter((n) => n.endsWith(".md"))) {
		const text = readFileSync(join(dir, name), "utf8");
		const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
		const projects =
			front
				.match(/^projects:\s*\[(.*)\]\s*$/m)?.[1]
				.split(",")
				.map((s) => s.trim().replace(/^(['"])(.*)\1$/, "$2")) ?? [];
		const enroll = front.match(/^enroll:\s*(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})\s*$/m);
		if (!enroll) continue;
		const from = new Date(`${enroll[1]}T00:00:00Z`);
		const until = new Date(`${enroll[2]}T23:59:59Z`);
		if (now < from || now > until) continue;
		for (const member of projects) {
			const resolved = await tasks.resolvePrefix(member);
			if (resolved === null) return `${name}: unresolved project ${member}`;
			if (resolved === project) return name;
		}
	}
	return null;
}

export interface Refusal {
	check: string;
	detail: string;
}

/** The guide's path when it opts the project into flows. Only a missing guide reads as no opt-in. */
function flowsGuide(dir: string): string | null {
	const agents = join(dir, "AGENTS.md");
	// The opt-in may be pasted as a wrapped blockquote: drop quote markers, then collapse whitespace.
	let guide: string;
	try {
		guide = readFileSync(agents, "utf8")
			.replace(/^\s*>\s?/gm, "")
			.replace(/\s+/g, " ");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return guide.includes(FLOWS_OPT_IN) ? agents : null;
}

/** Read-only project checks shared with the sweep: the policy, the flows opt-in and an active trial. No project code runs. */
export async function projectChecks(i: {
	project: string;
	root: string;
	policy: SourcePolicy;
	trialsDir: string | null;
	now: Date;
	tasks: TasksCli;
}): Promise<Refusal | null> {
	if (!i.policy.projects.includes(i.project)) return { check: "project-not-eligible", detail: i.project };
	const agents = flowsGuide(i.root);
	if (agents) return { check: "uses-flows", detail: agents };
	if (i.trialsDir) {
		const trial = await activeTrial(i.trialsDir, i.project, i.now, i.tasks);
		if (trial) return { check: "in-flows-trial", detail: trial };
	}
	return null;
}

/** Checks that depend on project files, on both the checkout and the attempt tree before setup. */
export async function checkTree(dir: string, run: Run): Promise<Refusal | null> {
	const summary = await run("just", ["--summary"], dir);
	if (summary.code !== 0 || !summary.out.split(/\s+/).includes("gate"))
		return { check: "no-gate-recipe", detail: `${dir}/justfile` };
	const agents = flowsGuide(dir);
	if (agents) return { check: "uses-flows", detail: agents };
	const dry = await run("just", ["--dry-run", "gate"], dir);
	if (dry.code !== 0)
		return {
			check: "gate-dry-run-failed",
			detail: `just --dry-run gate exited ${dry.code}: ${(dry.err || dry.out).trim()}`,
		};
	if (`${dry.out}\n${dry.err}`.includes("host-budget"))
		return { check: "gate-starts-own-scope", detail: "just --dry-run gate names host-budget" };
	return null;
}

/** Eligibility, step 6 of docs/attempts.md#preflight. Every refusal names its check. */
export async function checkEligibility(i: EligibilityInput): Promise<Result> {
	const project = await projectChecks(i);
	if (project) return no(project.check, project.detail);
	if (i.defaultBranch !== null) {
		const tree = await checkTree(i.root, i.run);
		if (tree) return no(tree.check, tree.detail);
	}

	const show = await i.tasks.showNoFetch(i.taskId);
	if (!(await i.tasks.readyIds(i.project, i.filter)).includes(i.taskId))
		return no("not-ready", `${i.taskId} is not currently ready`);
	let base: string | null = null;
	if (i.base !== null) {
		if (i.defaultBranch === null) throw new Error("a base needs the destination branch it must lie on");
		// A revision that git could read as an option is never passed to it.
		if (i.base.startsWith("-")) return no("base-unresolved", `${i.base} is not a revision`);
		const r = await i.run("git", ["-C", i.root, "rev-parse", "--verify", "--quiet", `${i.base}^{commit}`], i.root);
		if (r.code !== 0 || !r.out.trim()) return no("base-unresolved", `${i.base} names no commit`);
		base = r.out.trim();
		const on = await i.run(
			"git",
			["-C", i.root, "merge-base", "--is-ancestor", base, `refs/heads/${i.defaultBranch}`],
			i.root,
		);
		if (on.code === 1) return no("base-not-on-default-branch", `${i.base} (${base}) is not on ${i.defaultBranch}`);
		if (on.code !== 0)
			return no("base-ancestry-failed", `git merge-base exited ${on.code}: ${(on.err || on.out).trim()}`);
	}
	return { ok: true, path: "ready", show, base };
}
