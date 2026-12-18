import { createHash } from "node:crypto";
import type { FixDetails } from "../../decision.ts";

/** A line opening another labelled field (`Where:`), which ends a Done: block. */
const LABEL = /^[A-Z][\w-]*:(\s|$)/;

/** A task's text as tasks records it: `long_title` and `tldr` are optional and omitted when unset. */
export interface TaskText {
	title: string;
	long_title?: string;
	tldr?: string;
	body: string;
}

/** The title line, then the long title and tldr when present; just the title when both are absent. */
export function titleBlock(task: Omit<TaskText, "body">): string {
	const lines = [task.title];
	if (task.long_title !== undefined) lines.push(`Long title: ${task.long_title}`);
	if (task.tldr !== undefined) lines.push(`TL;DR: ${task.tldr}`);
	return lines.join("\n");
}

/** The acceptance is the first line starting `Done:`, through the next blank or labelled line. */
export function goalAndAcceptance(task: TaskText): { goal: string; acceptance: string[] } {
	const heading = titleBlock(task);
	const goal = task.body ? `${heading}\n\n${task.body}` : heading;
	const lines = task.body.split("\n");
	const start = lines.findIndex((l) => l.startsWith("Done:"));
	if (start < 0) return { goal, acceptance: [] };
	const end = lines.findIndex((l, i) => i > start && (l.trim() === "" || LABEL.test(l)));
	const done = lines.slice(start, end < 0 ? undefined : end).join("\n");
	return { goal, acceptance: [done.slice("Done:".length).trim()] };
}

export function instructionMarker(goal: string, acceptance: string[]): string {
	const digest = createHash("sha256").update(JSON.stringify({ goal, acceptance })).digest("hex");
	return `band-instructions-sha256:${digest}`;
}

export const workerBoundaries = {
	integrate: "Never push or merge.",
	worktree: "Never create or remove worktrees.",
	records: "Run only read-only `tasks` commands; never change a task.",
	feedbackAndTrials: "Never file feedback or run `trial-arm`.",
	dispatch:
		"Never launch another agent session (`claude`, `codex`, `pi` or any other harness); this attempt's budget covers only you.",
	hostServices:
		"Never start a process meant to outlive the command that starts it; band stops the attempt's processes when it ends.",
	desktop: "Never use the live desktop: open no windows and capture no screen.",
	lifecycle:
		"Only band manages the attempt's lifecycle: claiming, parking or noting tasks; creating or removing worktrees; filing feedback; trials; asking the user or running review rounds; pushing, merging and integrating. These lifecycle restrictions take precedence over conflicting interactive instructions. The global instructions, profile and project guide otherwise apply as written.",
} as const;

/** What the worker is told (docs/attempts.md#worker-session). The task text is inserted verbatim; nothing here is a shell string. */
export function workerBrief(i: {
	taskId: string;
	goal: string;
	acceptance: string[];
	gate: string;
	worktree: string;
	branch: string;
	profile: string | null;
	fix: FixDetails | null;
}): string {
	const acceptance =
		i.acceptance.length > 0 ? i.acceptance.map((a) => `- ${a}`).join("\n") : "- (none stated beyond the goal)";
	return [
		instructionMarker(i.goal, i.acceptance),
		"",
		`You are working on task ${i.taskId} as a band attempt.`,
		"",
		"## Goal",
		"",
		i.goal,
		"",
		"## Acceptance",
		"",
		acceptance,
		"",
		"## Rules for this attempt",
		"",
		`- Work only in this worktree: ${i.worktree} (branch ${i.branch}).`,
		"- Commit your change on this branch using the convention your instructions specify, with no AI attribution of any kind.",
		`- The project's gate is \`${i.gate}\`; run its focused tests while you work.`,
		"- When you are done, stop with a short summary of what you changed and anything left open.",
		`- ${workerBoundaries.integrate}`,
		`- ${workerBoundaries.worktree}`,
		`- ${workerBoundaries.records}`,
		`- ${workerBoundaries.feedbackAndTrials}`,
		`- ${workerBoundaries.dispatch}`,
		`- ${workerBoundaries.hostServices}`,
		`- ${workerBoundaries.desktop}`,
		"",
		workerBoundaries.lifecycle,
		...(i.fix
			? [
					"",
					"## Fix protocol",
					"",
					JSON.stringify(i.fix),
					"Review covers the whole deliverable against the inherited review base, including inherited defects. Preserve the predecessor and its original evidence and score. Unverified items request evidence, not a presumed code defect.",
				]
			: []),
		...(i.profile ? ["", "## Profile", "", i.profile] : []),
	].join("\n");
}
