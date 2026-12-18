// What the pilot does next (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md: spending, comparable attempts, running the round): pure, so every rule is tested without crew or a provider.
import { touched } from "../../src/resolution/index.ts";
import { admitAttempt, admitTask, workerCeiling } from "./admission.ts";
import { sameInstructions } from "./audit.ts";
import { type Manifest, type Model, type PilotTask, RESERVES, SELECTED, WORKERS, order } from "./manifest.ts";
import { type AttemptRecord, charges, classify, prompted, workerModel } from "./records.ts";

export type Step =
	| { kind: "refuse"; detail: string }
	| { kind: "handback"; task: string; commands: string[] }
	| { kind: "admit"; candidate: string; row: number; replaces: string | null }
	| { kind: "attempt"; task: string; model: Model; base: string | null; argv: string[] }
	| { kind: "review"; task: string }
	| { kind: "adjudicate"; task: string }
	| { kind: "cut-short"; task: string; detail: string }
	| { kind: "replace"; task: string; detail: string }
	| { kind: "instructions-changed"; task: string }
	| { kind: "done"; detail: string };

/** A set is settled once judged; on a scored round, once adjudicated too (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Order"). */
export const settled = (m: Manifest, t: PilotTask): boolean =>
	t.judgment !== null && (m.scoring !== "severity" || Boolean(t.adjudication));

const isModel = (s: string | null): s is Model => s !== null && (WORKERS as readonly string[]).includes(s);
const ended = (r: AttemptRecord) => r.events.some((e) => e.type === "ended");

const replacementReason = (r: AttemptRecord): string | null => {
	const eligibility = r.events.findLast((e) => e.type === "eligibility");
	if (
		r.events.findLast((e) => e.type === "ended")?.reason === "refused-at-start" &&
		eligibility?.ok === false &&
		eligibility.check === "gate-starts-own-scope" &&
		!r.events.some((e) =>
			["workspace", "runtime-started", "runtime-ended", "usage", "verdict", "review-started", "review"].includes(
				e.type,
			),
		)
	)
		return "gate-starts-own-scope";
	const step = r.events.findLast((e) => e.type === "baseline")?.step;
	return r.events.findLast((e) => e.type === "ended")?.reason === "workspace-failed" &&
		(step === "baseline" || step === "tree-eligibility")
		? step
		: null;
};

/** Faults that must be repaired explicitly; cancellations and incomplete recovery keep their specified rerun behavior. */
export function repairNeeded(r: AttemptRecord): string | null {
	if (!ended(r)) return null;
	const c = classify(r, []);
	if (c.kind === "rerun" && c.reason === "cancelled") return null;
	const reason = r.events.findLast((e) => e.type === "ended")?.reason;
	if (reason === "refused-at-start") return replacementReason(r) ? null : "refused at start";
	if (reason === "workspace-failed") return replacementReason(r) ? null : "workspace setup/environment failure";
	if (!prompted(r) && r.events.some((e) => e.type === "runtime-started"))
		return "worker was not prompted: check model and runtime configuration";
	if (c.kind === "rerun" && c.reason === "worker-not-prompted") return "worker was not prompted";
	if (c.kind === "rerun" && c.reason === "change-unreadable")
		return "change snapshot unreadable: repair the attempt worktree's git state";
	return null;
}

export function countedFor(task: string, records: AttemptRecord[]): Map<string, AttemptRecord> {
	const mine = records
		.filter((r) => r.task === task)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
	const out = new Map<string, AttemptRecord>();
	mine.forEach((r, i) => {
		const model = workerModel(r);
		const c = classify(
			r,
			mine.slice(0, i).filter((e) => workerModel(e) === model),
		);
		if (c.kind === "counted" && model && !out.has(model)) out.set(model, r);
	});
	return out;
}

/** Every finished attempt's charge per model, reruns and stopped sets included: they are spending the round has seen. */
export function observed(m: Manifest, records: AttemptRecord[]): Map<Model, number[]> {
	const tasks = new Set(m.tasks.map((t) => t.id));
	const out = new Map<Model, number[]>();
	for (const r of records) {
		const model = workerModel(r);
		if (!tasks.has(r.task) || !ended(r) || !isModel(model)) continue;
		const c = charges(r);
		if (c.worker + c.reviewer === 0) continue;
		out.set(model, [...(out.get(model) ?? []), c.worker + c.reviewer]);
	}
	return out;
}

export function planNext(i: {
	m: Manifest;
	records: AttemptRecord[];
	spent: number;
	bandBin: string;
	live: (task: string) => { title: string; body: string };
}): Step {
	const { m, records } = i;
	if (!m.approvedAt) return { kind: "refuse", detail: "the person has not approved the manifest (pilot approve)" };
	const unfinished = records.filter((r) => !ended(r));
	if (unfinished.length)
		return {
			kind: "refuse",
			detail: `unfinished attempts ${unfinished.map((r) => r.id).join(", ")}: run band recover first`,
		};
	for (const t of m.tasks) {
		const mine = records.filter((r) => r.task === t.id);
		if (!t.base && mine.some((r) => r.events.some((e) => e.type === "workspace")))
			return { kind: "refuse", detail: `${t.id} has attempts but no base: reconcile the manifest first` };
		const unaudited = mine.filter((r) => !m.attempts.some((a) => a.attemptId === r.id));
		if (unaudited.length)
			return {
				kind: "refuse",
				detail: `unaudited attempts ${unaudited.map((r) => r.id).join(", ")}: reconcile the manifest first; a session file may be missing`,
			};
	}

	const pendingHandback = m.tasks.find((t) => t.left && !t.handbackAt);
	if (pendingHandback)
		return { kind: "handback", task: pendingHandback.id, commands: handback(pendingHandback, records) };

	const current = m.tasks.find((t) => !settled(m, t) && !t.left);
	if (current) {
		// Judged blind: the set is complete, and nothing follows until the person adjudicates it.
		if (current.judgment) return { kind: "adjudicate", task: current.id };
		const mine = records.filter((r) => r.task === current.id);
		// A mechanically excluded source, red baseline or unsafe tree belongs to the task, not the model (pilot design, "Running the round").
		const replace = mine.find((r) => replacementReason(r) !== null);
		if (replace)
			return {
				kind: "replace",
				task: current.id,
				detail: `${replacementReason(replace)} failed in attempt ${replace.id}`,
			};
		const broken = mine.find((r) => repairNeeded(r) && !m.attempts.find((a) => a.attemptId === r.id)?.repair);
		if (broken)
			return {
				kind: "refuse",
				detail: `${broken.id}: ${repairNeeded(broken)}; fix the cause, then acknowledge with pilot repair <attempt> <reason>`,
			};
		const done = countedFor(current.id, records);
		const next = order(current.row).find((model) => !done.has(model));
		if (!next) return { kind: "review", task: current.id };
		if (!sameInstructions(i.live(current.id), current.snapshot))
			return { kind: "instructions-changed", task: current.id };
		const fit = admitAttempt(i.spent, next);
		if (!fit.ok) return { kind: "cut-short", task: current.id, detail: fit.detail };
		const requiresGrant = mine.filter((r) => {
			const has = (type: string) => r.events.some((e) => e.type === type);
			const state = touched(
				{
					id: r.id,
					claiming: has("claiming"),
					claimed: has("claimed"),
					claimRefused: has("claim-refused"),
					reported: has("reported"),
					ended: (r.events.findLast((e) => e.type === "ended")?.reason as string) ?? null,
				},
				null,
			);
			// Old pilot logs may omit claims while retaining effects; absence cannot certify an untouched run.
			return (
				state !== false ||
				r.events.some((e) =>
					[
						"workspace-intent",
						"workspace",
						"runtime-started",
						"runtime-ended",
						"usage",
						"verdict",
						"review-started",
						"review",
					].includes(e.type),
				)
			);
		});
		if (requiresGrant.length)
			return {
				kind: "refuse",
				detail: `retry-authorization-required: ${requiresGrant.map((r) => r.id).join(", ")}; a pilot manifest or repair acknowledgment is not a single-use retry grant; inspect and authorize through band resolve, then run with --retry`,
			};
		const argv = [i.bandBin, "run", current.id, "--model", next, "--max-usd", String(workerCeiling(next))];
		if (current.base) argv.push("--base", current.base);
		// A scored round reviews every output with a change, the control included (severity scoring design, "Review every output that has a change").
		if (m.scoring === "severity") argv.push("--review", "any-change");
		return { kind: "attempt", task: current.id, model: next, base: current.base, argv };
	}

	const judged = m.tasks.filter((t) => settled(m, t) && !t.left).length;
	if (judged >= SELECTED) return { kind: "done", detail: `${judged} sets judged` };
	const pending = m.tasks.find(
		(t) => t.left?.reason.startsWith("replaced:") && !m.tasks.some((u) => u.replaces === t.id),
	);
	const used = new Set(m.tasks.map((t) => t.id));
	const approved = m.candidates.filter((c) => !c.excluded && c.screen?.ok && c.baseline?.ok);
	const selected = approved.slice(0, SELECTED);
	const pool = pending ? approved.slice(SELECTED, SELECTED + RESERVES) : selected;
	const candidate = pool.find((c) => !used.has(c.id));
	if (!candidate) return { kind: "done", detail: pending ? "no approved reserve left" : "no selected candidate left" };
	const row = pending ? pending.row : selected.indexOf(candidate);
	const fit = admitTask(i.spent, order(row), observed(m, records));
	if (!fit.ok) return { kind: "done", detail: `no further set fits: ${fit.detail}` };
	return { kind: "admit", candidate: candidate.id, row, replaces: pending?.id ?? null };
}

const quote = (s: string): string => `'${s.replaceAll("'", "'\"'\"'")}'`;

export function discardCommands(root: string, ws: { path: string; branch: string }): string[] {
	const tree = `git -C ${quote(ws.path)}`;
	const git = `git -C ${quote(root)}`;
	return [
		"# Manual cleanup checklist: stop on any failed check; do not paste this entire list as a script.",
		`${tree} status --ignored --porcelain`,
		"# Copy out needed ignored files. Preserve every .superpowers/sdd ledger until its Ruling and minor (deferred) lines have been reported.",
		`(cd ${quote(ws.path)} && tt-report)`,
		`${tree} status --porcelain`,
		`${tree} submodule foreach --recursive git status --porcelain`,
		`${tree} submodule status --recursive`,
		"# Stop for dirty files or submodules, or a submodule status beginning +, - or U. Preserve needed changes before discarding this attempt.",
		`${git} worktree list --porcelain`,
		`${git} show-ref --verify ${quote(`refs/heads/${ws.branch}`)}`,
		"# Verify the path and branch identify this attempt; preserve any commits still needed before deleting the branch.",
		'find "$HOME/bin" "$HOME/.local/bin" "$HOME/.config/systemd/user" -type l -exec readlink -f -- {} +',
		"# Also inspect user service unit contents and known config includes with readlink -f. Stop if any host pointer resolves into this worktree; restore it first.",
		"# Only after all checks pass: unlock, remove without force, then discard the attempt branch. If removal refuses, stop; never delete the branch after failed removal.",
		`${git} worktree unlock ${quote(ws.path)}`,
		`${git} worktree remove ${quote(ws.path)}`,
		`${git} branch -D -- ${quote(ws.branch)}`,
	];
}

/** Printed, never run: return a stopped task to its tracker and discard its attempt trees. */
export function handback(task: PilotTask, records: AttemptRecord[]): string[] {
	const tasks = `tasks -C ${quote(task.root)}`;
	const out = [`${tasks} start ${quote(task.id)}`, `${tasks} edit ${quote(task.id)} --status todo`];
	for (const r of records.filter((x) => x.task === task.id)) {
		const ws = r.events.find((e) => e.type === "workspace") as unknown as
			| { path?: string; branch?: string }
			| undefined;
		if (ws?.path && ws.branch) out.push(...discardCommands(task.root, { path: ws.path, branch: ws.branch }));
	}
	return out;
}
