import type { Attempt } from "../../attempts.ts";
import type { BandEvent } from "../../events.ts";
import { canonicalJson } from "../../request.ts";
import type { DocumentSubject } from "../../resolution-schema.ts";
import { type UnreviewedDraft, detectDocumentProcedure, projectRounds } from "../../revision/projection/index.ts";
import type { TasksCli } from "../../tasks-cli.ts";
import type { Outcome } from "../../verdict.ts";

export const verdictPrefix = (id: string) => `band: attempt ${id} — verdict`;
export const interruptedPrefix = (id: string) => `band: attempt ${id} interrupted`;

export function startNote(id: string, kind: string, worker: string, short: string): string {
	return `band: attempt ${id} started — kind ${kind}, worker ${worker}, worktree .worktrees/band-${short}`;
}
export function verdictNote(id: string, v: Outcome, worker: string, reviewer: string): string {
	return `${verdictPrefix(id)} ${v} (worker ${worker}, reviewer ${reviewer}); report attempt:${id}`;
}
export function interruptedNote(id: string, state: string, hasWorktree: boolean | "unknown"): string {
	return `${interruptedPrefix(id)} while ${state}; ${hasWorktree === "unknown" ? "workspace ownership unknown; inspect workspace intent" : hasWorktree ? "worktree kept" : "no worktree"}`;
}
export function workspaceFailedNote(id: string, step: string, detail: string): string {
	return `band: attempt ${id} — workspace failed at ${step}: ${detail.replace(/\s+/g, " ")}`;
}
export function cancelledNote(id: string, step: string): string {
	return `band: attempt ${id} — cancelled during ${step}`;
}
export function reviewNextStep(id: string, branch: string, worktreeName: string, v: Outcome): string {
	return `review band attempt ${id} (verdict ${v}): branch ${branch} in .worktrees/${worktreeName}; use band resolve inspect, then record a source judgment; integration, source closure and retry need separate authority`;
}

/** A document attempt's start note names the frozen input in place of a worktree (spec §7). */
export function documentStartNote(id: string, kind: string, worker: string, inputDigest: string): string {
	return `band: attempt ${id} started — kind ${kind}, worker ${worker}, input sha256 ${inputDigest.slice(0, 12)}`;
}
/** The park after a document verdict: the proposal to judge, then each record no longer known to match its freeze. */
export function documentNextStep(
	id: string,
	outcome: Outcome,
	subject: DocumentSubject | null,
	recheck: Record<string, "unchanged" | "changed" | "unknown"> | null,
	options: {
		proposalPath?: string;
		selectedRound?: 1 | 2 | null;
		unreviewed?: UnreviewedDraft[];
		laterInterruption?: { round: 1 | 2; detail: string } | null;
	} = {},
): string {
	if (!subject) return `band attempt ${id} left no valid proposal (verdict ${outcome}): read its report, then decide`;
	const ids = (state: string) => Object.keys(recheck ?? {}).filter((r) => recheck?.[r] === state);
	const changed = ids("changed");
	const unknown = ids("unknown");
	const md = options.proposalPath ?? (options.selectedRound ? `proposal-${options.selectedRound}.md` : "proposal.md");
	const roundLabel = options.selectedRound ? `round ${options.selectedRound}, ` : "";
	const unreviewedNotes = (options.unreviewed ?? []).map(
		(u) =>
			`unreviewed round ${u.round} draft at attempt:${id}/${u.mdPath} (sha256 ${u.subject.digest.slice(0, 12)}, ${LEFT[u.reviewState]})`,
	);
	return [
		`review proposal of band attempt ${id} (${roundLabel}verdict ${outcome}, sha256 ${subject.digest.slice(0, 12)}): read attempt:${id}/${md}; apply its operations yourself after checking each record again, or discard it; record the judgment with band resolve record`,
		...unreviewedNotes,
		...(options.laterInterruption && !unreviewedNotes.length ? [options.laterInterruption.detail] : []),
		...(changed.length ? [`changed since the freeze: ${changed.join(", ")}`] : []),
		...(unknown.length ? [`unknown: ${unknown.join(", ")}`] : []),
	].join("; ");
}

export type DocumentLeft = "nothing" | "unreviewed" | "review-unsettled" | "review-failed" | "reviewed";
/** What a document attempt left: a review counts only when it names the selected artifact's exact subject. */
export function documentLeft(events: BandEvent[], attemptId?: string): DocumentLeft {
	const projected = projectRounds(events, attemptId ?? "");
	if (projected.ok) {
		if (!projected.selected?.artifact) return "nothing";
		const st = projected.selected.reviewState;
		return st === "none" ? "nothing" : st;
	}
	const artifact = events.findLast((e) => e.type === "artifact");
	if (!artifact) return "nothing";
	const subject = canonicalJson(artifact.subject);
	const reviewAt = events.findLastIndex((e) => e.type === "review" && canonicalJson(e.subject) === subject);
	if (events.findLastIndex((e) => e.type === "review-started") > reviewAt) return "review-unsettled";
	if (reviewAt < 0) return "unreviewed";
	return events[reviewAt].ok === true ? "reviewed" : "review-failed";
}
const LEFT: Record<Exclude<DocumentLeft, "nothing">, string> = {
	unreviewed: "unreviewed",
	"review-unsettled": "review started, no recorded result",
	"review-failed": "its review failed",
	reviewed: "reviewed, no verdict recorded",
};
/** The park of a document attempt recovered without a verdict. */
export function documentInterruptedStep(id: string, left: DocumentLeft, events?: BandEvent[]): string {
	if (events && detectDocumentProcedure(events) === "document-revision/1") {
		const projected = projectRounds(events, id);
		if (!projected.ok)
			return `decide on interrupted band attempt ${id}: revision evidence invalid (${projected.detail})`;
		if (!projected.selected?.artifact) return `decide on interrupted band attempt ${id}: no proposal was recorded`;
		const sel = projected.selected;
		const md = sel.artifact?.mdPath ?? `proposal-${sel.round}.md`;
		const status = LEFT[sel.reviewState === "none" ? "unreviewed" : sel.reviewState];
		const parts = [
			`decide on interrupted band attempt ${id}: round ${sel.round} proposal attempt:${id}/${md} kept, ${status} (sha256 ${sel.artifact?.subject.digest.slice(0, 12)})`,
		];
		for (const u of projected.unreviewed.filter((x) => x.round !== sel.round)) {
			parts.push(
				`unreviewed round ${u.round} draft attempt:${id}/${u.mdPath} (sha256 ${u.subject.digest.slice(0, 12)}, ${LEFT[u.reviewState]})`,
			);
		}
		if (projected.laterInterruption && !projected.unreviewed.some((x) => x.round !== sel.round))
			parts.push(projected.laterInterruption.detail);
		return parts.join("; ");
	}
	return `decide on interrupted band attempt ${id}: ${left === "nothing" ? "no proposal was recorded" : `proposal attempt:${id}/proposal.md kept, ${LEFT[left]}`}`;
}

type Write =
	| { kind: "note"; text: string }
	| { kind: "park"; next: string; reason: "review" | "environment" | "session" };

export function beginSourceWrite(log: Attempt["log"], taskId: string, w: Write) {
	const history = log.read().events;
	const ordinal = history.some((e) => e.type === "reserved")
		? 1 + history.filter((e) => e.type === "source-write-intent").length
		: null;
	if (ordinal !== null) log.append("source-write-intent", { ordinal, ref: taskId, ...w });
	return ordinal;
}

/** One write to the source: logged after it lands, or logged as failed and rethrown (docs/attempts.md#park-and-report). */
export async function writeToTask(a: Attempt, tasks: TasksCli, taskId: string, w: Write): Promise<void> {
	const ordinal = beginSourceWrite(a.log, taskId, w);
	try {
		if (w.kind === "note") await tasks.note(taskId, w.text);
		else {
			const parked = await tasks.park(taskId, w.next, "user", w.reason);
			const source = await tasks.showNoFetch(taskId);
			const expectedDecision = parked.decisionId;
			if (
				source.park?.session !== `band:${a.id}` ||
				source.park.next_step !== w.next ||
				source.park.waiting_on !== "user" ||
				source.park.reason !== w.reason ||
				(expectedDecision !== null &&
					(source.park.decision_id !== expectedDecision ||
						!source.decisions?.some((d) => d.id === expectedDecision && d.state === "open"))) ||
				source.claim !== null
			)
				throw new Error(
					`${taskId}: park was not confirmed for band:${a.id}; expected next ${JSON.stringify(w.next)}, waiting on user, reason ${w.reason}${expectedDecision === null ? "" : `, open decision ${expectedDecision}`}, and released claim; observed park ${JSON.stringify(source.park)}, claim ${JSON.stringify(source.claim)}; inspect tasks show ${taskId} and retry recovery`,
				);
		}
	} catch (e) {
		try {
			a.log.append("write-failed", { write: w.kind, ref: taskId, error: String((e as Error).message ?? e) });
		} catch (logError) {
			throw new AggregateError([e, logError], "source write and failure record failed");
		}
		throw e;
	}
	a.log.append(
		"reported",
		w.kind === "note"
			? { write: "note", ref: taskId, text: w.text, ...(ordinal === null ? {} : { ordinal }) }
			: { write: "park", ref: taskId, next: w.next, reason: w.reason, ...(ordinal === null ? {} : { ordinal }) },
	);
}
