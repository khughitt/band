import { realpathSync } from "node:fs";
import { join } from "node:path";
import { resumePublication, startPublication } from "../../admission/index.ts";
import { type Attempt, isDocumentAttempt, stateBeforeRecovery } from "../../attempts.ts";
import { controlsSettled } from "../../capture.ts";
import type { BandEvent } from "../../events.ts";
import type { DocumentSubject } from "../../resolution-schema.ts";
import { projectRounds, readRevisionQuestion } from "../../revision/projection/index.ts";
import { type TasksCli, prefixOf } from "../../tasks-cli.ts";
import type { Outcome } from "../../verdict.ts";
import {
	documentInterruptedStep,
	documentLeft,
	documentNextStep,
	interruptedNote,
	interruptedPrefix,
	reviewNextStep,
	verdictNote,
	verdictPrefix,
	writeToTask,
} from "./notes.ts";
import { classifySourceNotes } from "./resolution.ts";

const last = (events: BandEvent[], type: string) => events.filter((e) => e.type === type).at(-1);
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** docs/attempts.md#recovery-and-locks: reconcile from the task's actual state; every write is preceded by a read of what the task holds. */
export async function recoverTask(i: {
	a: Attempt;
	events: BandEvent[];
	reservation?: import("../../admission/index.ts").ReservationRef;
	tasks: TasksCli;
	taskId: string;
}): Promise<{ case: 1 | 2 | 3 | 4; writes: string[] }> {
	if (i.events.some((e) => e.type === "write-failed" && e.cause === "claim-lost")) return { case: 4, writes: [] };
	if (!controlsSettled(i.events, "review-effort")) return { case: 4, writes: [] };
	const id = i.a.id;
	const session = `band:${id}`;
	const fenced =
		i.reservation !== undefined ||
		i.events.some((e) => e.type === "claim-publication" || (e.type === "claiming" && e.fence !== undefined));
	const read = async (reconcile = true): Promise<{ case: 1 | 2 | 3 | 4; notes: string[] }> => {
		const show = await i.tasks.showNoFetch(i.taskId);
		const notes = show.task.notes.map((n) => n.text);
		if (fenced) {
			const record = realpathSync(join(await i.tasks.projectRecords(prefixOf(i.taskId)), "tasks", `${i.taskId}.md`));
			const publication = startPublication(i.events, id, i.taskId, record, i.reservation ?? null);
			const hasResume = i.events.some((e) => e.type === "resume-claiming" || e.type === "resume-claim-publication");
			if (hasResume) {
				const resumed = resumePublication(i.events, id, i.taskId, record, i.reservation ?? null);
				const resExpected = resumed?.intent.decisionResolution as
					| { decisionId: string; outcome: string; text: string }
					| undefined;
				const decisionOk =
					resExpected !== undefined &&
					Boolean(
						show.decisions?.some(
							(d) =>
								d.id === resExpected.decisionId &&
								d.state === "resolved" &&
								d.resolution?.data?.outcome === resExpected.outcome &&
								d.resolution?.data?.text === resExpected.text,
						),
					);
				if (
					publication?.outcome !== "committed" ||
					!resumed ||
					!decisionOk ||
					(resumed.outcome === "refused" && (show.claim !== null || show.park?.session !== session))
				)
					return { case: 4, notes };
			}
			if (
				publication?.outcome !== "committed" ||
				show.task.id !== i.taskId ||
				(show.claim && show.park) ||
				(show.park
					? show.park.session !== session
					: !show.claim?.live ||
						show.claim.session !== session ||
						show.claim.owner !== "band" ||
						show.task.status !== "doing")
			)
				return { case: 4, notes };
		}
		if (show.park?.session === session) {
			if (show.claim?.session === session)
				throw new Error(
					`${i.taskId}: own park still holds a claim; inspect tasks show ${i.taskId} and retry recovery after releasing it`,
				);
			if (show.claim) return { case: 4, notes };
			const q = readRevisionQuestion(i.events, id);
			const consultationPark =
				show.park.reason === "decision" ||
				(q !== null && show.park.waiting_on === "agent" && show.park.next_step === q.parkNextStep);
			if (consultationPark) {
				if (reconcile && q) {
					const openDec = show.decisions?.find((d) => d.id === q.questionId && d.state === "open");
					if (openDec) {
						await i.tasks.withdrawDecision(i.taskId, q.questionId, "interrupted");
						i.a.log.append("decision-withdrawn", { questionId: q.questionId, reason: "interrupted" });
					}
				}
				return { case: 2, notes };
			}
			if (reconcile && !i.events.some((e) => e.type === "reported" && e.write === "park")) {
				const intent = i.events.findLast((e) => e.type === "source-write-intent" && e.kind === "park");
				const ordinal =
					intent &&
					typeof intent.ordinal === "number" &&
					intent.ref === i.taskId &&
					intent.next === show.park.next_step &&
					intent.reason === (show.park.reason ?? null)
						? intent.ordinal
						: undefined;
				i.a.log.append("reported", {
					write: "park",
					ref: i.taskId,
					reconciled: true,
					next: show.park.next_step,
					reason: show.park.reason ?? null,
					...(ordinal === undefined ? {} : { ordinal }),
				});
			}
			return { case: 1, notes };
		}
		if (show.claim?.session === session) return { case: 2, notes };
		const claiming = last(i.events, "claiming");
		if (
			claiming &&
			claiming.fence !== 1 &&
			show.task.status === "doing" &&
			!show.claim &&
			!show.park &&
			show.task.owner === "band"
		) {
			const since = seconds(claiming.at);
			if (show.task.notes.some((n) => n.text.startsWith("effort:") && seconds(n.at) >= since))
				return { case: 4, notes };
			const source = { kind: "tasks", project: prefixOf(i.taskId), ref: i.taskId };
			// Ordinary notes need no registry read; every resolution lookalike must pass the shared classifier.
			const candidates = show.task.notes.some((n) => n.text.includes("— resolution") || n.text.startsWith("attached:"));
			const classes = candidates
				? await classifySourceNotes(source, show, await i.tasks.projectRecords(source.project))
				: [];
			const passive = new Set(
				classes.filter((c) => c.kind === "resolution" || c.kind === "resolution-attachment").map((c) => c.index),
			);
			const invalid = new Set(classes.filter((c) => c.kind === "invalid").map((c) => c.index));
			const foreign = show.task.notes
				.filter((n, index) => !passive.has(index) && (invalid.has(index) || seconds(n.at) >= since))
				.filter((n) => !(n.by === "add" && n.text === "created"))
				.some(
					(n) =>
						classes.some((c) => c.kind === "invalid" && show.task.notes[c.index] === n) ||
						n.by !== "band" ||
						(n.text.startsWith("band: attempt ") && !n.text.startsWith(`band: attempt ${id}`)),
				);
			if (!foreign) return { case: 3, notes };
		}
		return { case: 4, notes };
	};
	const source = await read();
	if (source.case === 1 || source.case === 4) return { case: source.case, writes: [] };

	const writes: string[] = [];
	const notes = source.notes;
	const verdict = last(i.events, "verdict") as (BandEvent & { outcome: Outcome }) | undefined;
	const ws = last(i.events, "workspace") as (BandEvent & { branch: string; name: string }) | undefined;
	const uncertainWorkspace = !ws && i.events.some((e) => e.type === "workspace-intent");
	const pre = last(i.events, "preflight") as
		| (BandEvent & { grant?: { worker?: { id: string }; reviewer?: { id: string } } })
		| undefined;
	if (verdict) {
		if (!notes.some((t) => t.startsWith(verdictPrefix(id)))) {
			const text = verdictNote(id, verdict.outcome, pre?.grant?.worker?.id ?? "?", pre?.grant?.reviewer?.id ?? "?");
			await writeToTask(i.a, i.tasks, i.taskId, { kind: "note", text });
			writes.push("note");
		}
	} else {
		if (!notes.some((t) => t.startsWith(interruptedPrefix(id)))) {
			await writeToTask(i.a, i.tasks, i.taskId, {
				kind: "note",
				text: interruptedNote(id, stateBeforeRecovery(i.events), uncertainWorkspace ? "unknown" : ws !== undefined),
			});
			writes.push("note");
		}
	}
	const current = await read();
	if (current.case === 1 || current.case === 4) return { case: current.case, writes };
	const next = isDocumentAttempt(i.events)
		? documentStep(id, i.events, verdict)
		: verdict
			? ws
				? reviewNextStep(id, ws.branch, ws.name, verdict.outcome)
				: `review band attempt ${id} (verdict ${verdict.outcome})`
			: `decide on interrupted band attempt ${id}: ${ws ? `worktree .worktrees/${ws.name} kept` : uncertainWorkspace ? "inspect workspace intent; resource ownership unknown" : "no worktree"}`;
	try {
		await writeToTask(i.a, i.tasks, i.taskId, { kind: "park", next, reason: verdict ? "review" : "session" });
	} catch (error) {
		const after = await read(false);
		if (after.case === 4) return { case: 4, writes };
		throw error;
	}
	writes.push("park");
	return { case: source.case, writes };
}

/** A document attempt's park: the proposal and its recorded recheck after a verdict, otherwise what it left (spec §8). */
function documentStep(
	id: string,
	events: BandEvent[],
	verdict: (BandEvent & { outcome: Outcome }) | undefined,
): string {
	if (!verdict) return documentInterruptedStep(id, documentLeft(events, id), events);
	const projected = projectRounds(events, id);
	const subject = projected.ok
		? projected.selectedSubject
		: ((last(events, "artifact")?.subject ?? null) as DocumentSubject | null);
	const recheck = (last(events, "input-recheck")?.records ?? null) as Record<
		string,
		"unchanged" | "changed" | "unknown"
	> | null;
	return documentNextStep(
		id,
		verdict.outcome,
		subject,
		recheck,
		projected.ok && projected.procedure === "document-revision/1"
			? {
					proposalPath: projected.selected?.artifact?.mdPath,
					selectedRound: projected.selected?.round ?? null,
					unreviewed: projected.unreviewed,
					laterInterruption: projected.laterInterruption,
				}
			: {},
	);
}
