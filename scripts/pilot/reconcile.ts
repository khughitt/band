// The manifest is derived state; band's attempt records are the truth. Every command reconciles before it acts.
import { existsSync } from "node:fs";
import type { TaskText } from "../../src/adapters/tasks/brief.ts";
import { carries, exposure, readSession, sessionFile } from "./audit.ts";
import type { AttemptNote, Manifest } from "./manifest.ts";
import { type AttemptRecord, prompted, workerModel } from "./records.ts";

export type Auditor = (r: AttemptRecord, earlier: AttemptRecord[], snapshot: TaskText) => AttemptNote | null;
export interface Reconciled {
	changed: boolean;
	missing: string[];
}

const workspaceOf = (r: AttemptRecord) =>
	r.events.find((e) => e.type === "workspace") as unknown as
		| { branchPoint?: string; branch?: string; name?: string }
		| undefined;

/**
 * The evidence for one finished attempt (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, "Comparable attempts on one task"). A worker crew never prompted (a model mismatch, unreadable pricing,
 * a cancel before its state) has no brief to check: its note carries no audit, and classification reruns it.
 * Null when a prompted session's file, or a started review's, is missing.
 */
export const auditAttempt: Auditor = (r, earlier, snapshot) => {
	const base = { attemptId: r.id, task: r.task, model: workerModel(r) ?? "", inclusion: null, repair: null };
	if (!prompted(r)) return { ...base, audit: null, instructions: { worker: null, reviewer: null } };
	const started = r.events.find((e) => e.type === "runtime-started") as unknown as { sessionFile?: string | null };
	const wfile =
		started.sessionFile && existsSync(started.sessionFile) ? started.sessionFile : sessionFile(r.dir, "worker");
	if (!wfile) return null;
	const reviewed = r.events.some((e) => e.type === "review-started");
	const rfile = reviewed ? sessionFile(r.dir, "review") : null;
	if (reviewed && !rfile) return null;
	const names = earlier.flatMap((x) => {
		const w = workspaceOf(x);
		return w?.branch && w.name ? [{ id: x.id, branch: w.branch, worktree: w.name }] : [];
	});
	const view = readSession(wfile);
	const review = rfile ? readSession(rfile) : null;
	if (!view.prompt?.trim() || (review && !review.prompt?.trim())) return null;
	return {
		...base,
		audit: exposure(view, names),
		instructions: {
			worker: carries(view.prompt, snapshot, "worker"),
			reviewer: review ? carries(review.prompt, snapshot, "review") : null,
		},
	};
};

export function reconcile(m: Manifest, records: AttemptRecord[], audit: Auditor, now: Date): Reconciled {
	let changed = false;
	const missing: string[] = [];
	for (const t of m.tasks) {
		const mine = records
			.filter((r) => r.task === t.id)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
		if (!t.base) {
			const point = mine.map(workspaceOf).find((w) => w !== undefined)?.branchPoint;
			if (point) {
				t.base = point;
				changed = true;
			}
		}
		mine.forEach((r, i) => {
			if (!r.events.some((e) => e.type === "ended")) return;
			if (m.attempts.some((a) => a.attemptId === r.id)) return;
			const n = audit(r, mine.slice(0, i), t.snapshot);
			if (!n) {
				missing.push(r.id);
				return;
			}
			m.attempts.push(n);
			changed = true;
		});
		const differed = m.attempts.some(
			(a) => a.task === t.id && (a.instructions.worker === false || a.instructions.reviewer === false),
		);
		if (differed && !t.left) {
			t.left = { reason: "instructions changed", at: now.toISOString() };
			changed = true;
		}
	}
	return { changed, missing };
}
