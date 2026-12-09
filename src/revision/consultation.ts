/** Single-question delivery, answer settlement, tracker decision reconciliation and resumed fenced claim for document-revision/1. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { claimStateDigest, verifyTaskClaim } from "../adapters/tasks/index.ts";
import {
	type AdmissionStore,
	type ReservationRef,
	matchesReservation,
	readAdmission,
	resumePublication,
} from "../admission/index.ts";
import type { Attempt } from "../attempts.ts";
import {
	type Answer,
	type AskedQuestion,
	QUESTION_LIFETIME_MS,
	type QuestionState,
	type RevisionInbox,
	answerText,
	close,
	initialState,
	isUuid,
	parseAnswer,
	parseAsked,
	parseClarificationPrompt,
	relayQuestion,
	settle,
} from "../conversation/index.ts";
import { ownedBytes, readDocument } from "../document.ts";
import type { BandEvent } from "../events.ts";
import type { LockHandle } from "../lock.ts";
import { canonicalJson } from "../request.ts";
import type { DocumentSubject } from "../resolution-schema.ts";
import { itemLockPath } from "../resolution-store.ts";
import type { TaskDetail, TasksCli } from "../tasks-cli.ts";
import {
	SESSION_ID,
	type StoredQuestionEvent,
	projectRounds,
	readRevisionQuestion,
	reviewEventDigest,
} from "./projection/index.ts";

const QUESTION_STATE_FILE = "question-state.json";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type RevisionQuestionCloseReason =
	| "cancelled"
	| "parent-deadline-expired"
	| "relay-expired"
	| "relay-withdrawn"
	| "relay-entry-missing"
	| "declined";

export type PublishQuestionInput = {
	attempt: Attempt;
	tasks: TasksCli;
	inbox: RevisionInbox;
	project: string;
	request: { ref: string; id: string };
	subject: DocumentSubject;
	reviewEvent: BandEvent;
	participant: string;
	criticSessionId: string;
	questionRoute: string;
	prompt: string;
	deadlineMs: number;
	nowMs: number;
	questionId?: string;
};

export type PublishQuestionResult =
	| {
			kind: "waiting";
			questionId: string;
			asked: AskedQuestion;
			subject: DocumentSubject;
			reviewDigest: string;
			deadlineMs: number;
	  }
	| {
			kind: "error";
			check: string;
			detail: string;
	  };

export type ReconcileQuestionInput = {
	attempt: Attempt;
	itemLock: LockHandle;
	tasks: TasksCli;
	inbox: RevisionInbox;
	admission: AdmissionStore;
	reservation: ReservationRef;
	attemptDir: string;
	project: string;
	revalidateGrant: () => { ok: true; questionRoute: string } | { ok: false; check: string; detail: string };
	readSemanticRequest: (
		task: TaskDetail,
	) => Promise<{ ok: true; id: string } | { ok: false; check: string; detail: string }>;
	nowMs: number;
	cancelled?: boolean;
};

export type ReconcileQuestionResult =
	| { kind: "waiting"; questionId: string }
	| {
			kind: "resumed";
			questionId: string;
			asked: AskedQuestion;
			answer: Answer;
			answerText: string;
	  }
	| {
			kind: "closed";
			reason: RevisionQuestionCloseReason;
			cleanupComplete: boolean;
			conflict?: "foreign-owner";
	  }
	| {
			kind: "error";
			check: string;
			detail: string;
	  };

function writeQuestionState(dir: string, state: QuestionState): void {
	const target = join(dir, QUESTION_STATE_FILE);
	const tmp = join(dir, `${QUESTION_STATE_FILE}.tmp.${process.pid}.${randomUUID()}`);
	const bytes = Buffer.from(`${canonicalJson(state)}\n`);
	const fd = openSync(tmp, "wx", 0o600);
	try {
		let written = 0;
		while (written < bytes.length) written += writeSync(fd, bytes, written);
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(tmp);
		} catch {}
		throw error;
	}
	closeSync(fd);
	renameSync(tmp, target);
	const dirFd = openSync(dir, "r");
	try {
		fsyncSync(dirFd);
	} finally {
		closeSync(dirFd);
	}
}

function readQuestionState(dir: string): QuestionState {
	const bytes = ownedBytes(join(dir, QUESTION_STATE_FILE), dir);
	const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
		pending?: unknown;
		history?: unknown;
	};
	if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.history))
		throw new Error("corrupt question-state.json");
	const pending = parsed.pending === null ? null : parseAsked(parsed.pending);
	const history = parsed.history.map((entry) => {
		if (!entry || typeof entry !== "object") throw new Error("corrupt settled question");
		const rec = entry as Record<string, unknown>;
		const asked = parseAsked(rec);
		if (typeof rec.settledAt !== "number" || !Number.isSafeInteger(rec.settledAt)) throw new Error("corrupt settledAt");
		const answer = rec.answer === null ? null : parseAnswer(asked, rec.answer);
		return { ...asked, answer, settledAt: rec.settledAt };
	});
	return { pending, history };
}

export function formatQuestionItemPrompt(digest: string, cleanPrompt: string): string {
	return `Round 1 proposal (sha256 ${digest.slice(0, 12)}): ${cleanPrompt}`;
}

export function formatDecisionText(digest: string, cleanPrompt: string): string {
	return `round 1 proposal sha256 ${digest.slice(0, 12)}: ${cleanPrompt}`;
}

export function formatQuestionParkNextStep(
	attemptId: string,
	questionId: string,
	route: string,
	cutoffIso: string,
): string {
	return `answer clarification question ${questionId} via ${route} before ${cutoffIso}, then run band resume ${attemptId} (or band cancel ${attemptId})`;
}

export function formatDecisionReplyText(answerId: string, answerDigest: string, subjectDigest: string): string {
	return `relay-answer:${answerId}:sha256:${answerDigest}:subject:${subjectDigest.slice(0, 12)}`;
}

export function closePendingQuestionState(
	attemptDir: string,
	attempt: Attempt,
	questionId: string,
	nowMs: number,
	reason: string,
): void {
	try {
		if (existsSync(join(attemptDir, QUESTION_STATE_FILE))) {
			const state = readQuestionState(attemptDir);
			if (state.pending) {
				close(state, [questionId], nowMs);
				writeQuestionState(attemptDir, state);
			}
		}
	} catch {
		/* Corrupt or missing state file stays observable via event history. */
	}
	const events = attempt.log.read().events;
	if (!events.some((e) => e.type === "question-closed" || e.type === "question-declined")) {
		attempt.log.append("question-closed", { questionId, reason, atMs: nowMs });
	}
}

async function ensureParkedAndAsked(
	attempt: Attempt,
	tasks: TasksCli,
	inbox: RevisionInbox,
	q: StoredQuestionEvent,
): Promise<{ ok: true } | { ok: false; check: string; detail: string }> {
	const session = `band:${attempt.id}`;
	const events = attempt.log.read().events;
	if (!events.some((e) => e.type === "question-parked")) {
		const before = await tasks.showNoFetch(q.request.ref);
		const alreadyParked =
			before.claim === null &&
			before.park?.session === session &&
			before.park.waiting_on === "user" &&
			before.park.reason === "decision" &&
			before.park.decision_id === q.questionId &&
			before.park.next_step === q.parkNextStep;
		if (alreadyParked) {
			const openDec = before.decisions?.find(
				(d) => d.id === q.questionId && d.state === "open" && d.data?.text === q.decisionText,
			);
			if (!openDec?.subject?.scope)
				return { ok: false, check: "park-mismatch", detail: "parked decision lacks expected open scope or text" };
			attempt.log.append("question-parked", {
				questionId: q.questionId,
				decisionScope: openDec.subject.scope,
				reconciled: true,
			});
		} else {
			if (before.claim?.session !== session || !before.claim.live || before.claim.owner !== "band") {
				return {
					ok: false,
					check: "claim-lost",
					detail: `${q.request.ref}: live claim not owned by ${session} before question park`,
				};
			}
			if (!events.some((e) => e.type === "question-park-intent")) {
				attempt.log.append("question-park-intent", {
					ref: q.request.ref,
					questionId: q.questionId,
					next: q.parkNextStep,
					decisionText: q.decisionText,
				});
			}
			await tasks.parkQuestion(q.request.ref, q.parkNextStep, { id: q.questionId, text: q.decisionText });
			const after = await tasks.showNoFetch(q.request.ref);
			const openDec = after.decisions?.find(
				(d) => d.id === q.questionId && d.state === "open" && d.data?.text === q.decisionText,
			);
			if (
				after.claim !== null ||
				after.park?.session !== session ||
				after.park.waiting_on !== "user" ||
				after.park.reason !== "decision" ||
				after.park.decision_id !== q.questionId ||
				after.park.next_step !== q.parkNextStep ||
				!openDec?.subject?.scope
			) {
				return {
					ok: false,
					check: "park-not-confirmed",
					detail: `${q.request.ref}: linked decision park was not confirmed on readback`,
				};
			}
			attempt.log.append("question-parked", {
				questionId: q.questionId,
				decisionScope: openDec.subject.scope,
				reconciled: false,
			});
		}
	}

	const afterParkEvents = attempt.log.read().events;
	if (!afterParkEvents.some((e) => e.type === "relay-asked")) {
		if (!afterParkEvents.some((e) => e.type === "relay-ask-intent")) {
			attempt.log.append("relay-ask-intent", {
				questionId: q.questionId,
				route: q.questionRoute,
				payloadDigest: q.payloadDigest,
			});
		}
		try {
			const entry = await inbox.ask(q.payload);
			attempt.log.append("relay-asked", {
				questionId: q.questionId,
				route: q.questionRoute,
				payloadDigest: q.payloadDigest,
				state: entry.state,
			});
		} catch (error) {
			const detail = errMsg(error);
			attempt.log.append("relay-ask-uncertain", {
				questionId: q.questionId,
				route: q.questionRoute,
				error: detail,
			});
			return { ok: false, check: "relay-publish-uncertain", detail };
		}
	}
	return { ok: true };
}

export async function publishRevisionQuestion(i: PublishQuestionInput): Promise<PublishQuestionResult> {
	if (!Number.isSafeInteger(i.nowMs) || !Number.isSafeInteger(i.deadlineMs))
		return { kind: "error", check: "invalid-clock", detail: "nowMs and deadlineMs must be safe integers" };
	if (!SESSION_ID.test(i.criticSessionId))
		return { kind: "error", check: "missing-critic-identity", detail: "observed critic session identity is invalid" };
	if (!i.questionRoute.trim())
		return { kind: "error", check: "question-route-not-granted", detail: "question route must be nonempty" };

	let cleanPrompt: string;
	try {
		cleanPrompt = parseClarificationPrompt(i.prompt);
	} catch (error) {
		return { kind: "error", check: "invalid-clarification", detail: errMsg(error) };
	}

	try {
		readDocument(
			i.attempt.dir,
			i.subject,
			{ kind: "tasks", project: i.project, ref: i.request.ref },
			{ requestId: i.request.id, revision: { round: 1 } },
		);
	} catch (error) {
		return { kind: "error", check: "frozen-evidence-unavailable", detail: errMsg(error) };
	}

	const initialEvents = i.attempt.log.read().events;
	const expectedReviewDigest = reviewEventDigest(i.reviewEvent);
	let stored = readRevisionQuestion(initialEvents, i.attempt.id);

	if (!stored) {
		if (i.nowMs >= i.deadlineMs) {
			return {
				kind: "error",
				check: "deadline-expired",
				detail: "parent deadline expired before clarification question could be published",
			};
		}
		const rounds = projectRounds(initialEvents, i.attempt.id);
		const r1 = rounds.ok ? rounds.rounds.find((r) => r.round === 1) : null;
		if (
			!rounds.ok ||
			!r1?.artifact ||
			!same(r1.artifact.subject, i.subject) ||
			r1.reviewState !== "reviewed" ||
			!r1.blockingReview ||
			r1.reviewDigest !== expectedReviewDigest
		) {
			return {
				kind: "error",
				check: "review-not-blocking",
				detail: "clarification requires a verified blocking round-1 review bound to proposal-1.json",
			};
		}
		const questionId = i.questionId ?? randomUUID();
		if (!isUuid(questionId))
			return { kind: "error", check: "invalid-question-id", detail: "questionId must be a lowercase UUID" };
		const askedAt = i.nowMs;
		const expiresAt = askedAt + QUESTION_LIFETIME_MS;
		const asked = parseAsked({
			questionId,
			class: "clarification",
			items: [
				{
					id: "clarification",
					header: "Clarification",
					prompt: formatQuestionItemPrompt(i.subject.digest, cleanPrompt),
					type: "text",
				},
			],
			taskId: 1,
			askedAt,
			expiresAt,
		});
		const cutoffIso = new Date(Math.min(i.deadlineMs, expiresAt)).toISOString();
		const decisionText = formatDecisionText(i.subject.digest, cleanPrompt);
		const parkNextStep = formatQuestionParkNextStep(i.attempt.id, questionId, i.questionRoute, cutoffIso);
		const payload = relayQuestion(
			asked,
			i.criticSessionId,
			{ project: i.project, taskId: i.request.ref },
			{ artifact: { ref: `attempt:${i.attempt.id}/proposal-1.json`, revision: i.subject.digest } },
		);
		const payloadDigest = sha(canonicalJson(payload));

		const state = initialState();
		state.pending = asked;
		writeQuestionState(i.attempt.dir, state);
		stored = {
			round: 1,
			attempt: i.attempt.id,
			request: i.request,
			subject: i.subject,
			reviewDigest: expectedReviewDigest,
			participant: i.participant,
			criticSessionId: i.criticSessionId,
			questionRoute: i.questionRoute,
			questionId,
			asked,
			decisionText,
			parkNextStep,
			deadlineMs: i.deadlineMs,
			payload,
			payloadDigest,
		};
		i.attempt.log.append("question", stored);
	} else {
		if (
			!same(stored.request, i.request) ||
			!same(stored.subject, i.subject) ||
			stored.reviewDigest !== expectedReviewDigest ||
			stored.questionRoute !== i.questionRoute ||
			stored.criticSessionId !== i.criticSessionId
		) {
			return {
				kind: "error",
				check: "question-binding-conflict",
				detail: "retry arguments differ from durable question record",
			};
		}
		if (!existsSync(join(i.attempt.dir, QUESTION_STATE_FILE))) {
			const state = initialState();
			state.pending = stored.asked;
			writeQuestionState(i.attempt.dir, state);
		}
	}

	const ensured = await ensureParkedAndAsked(i.attempt, i.tasks, i.inbox, stored);
	if (!ensured.ok) return { kind: "error", check: ensured.check, detail: ensured.detail };
	return {
		kind: "waiting",
		questionId: stored.questionId,
		asked: stored.asked,
		subject: stored.subject,
		reviewDigest: stored.reviewDigest,
		deadlineMs: stored.deadlineMs,
	};
}

export async function reconcileRevisionQuestion(i: ReconcileQuestionInput): Promise<ReconcileQuestionResult> {
	const session = `band:${i.attempt.id}`;
	const read = i.attempt.log.read();
	if (read.tornTail) return { kind: "error", check: "attempt-evidence-torn", detail: "attempt log has a torn tail" };
	let events = read.events;
	const q = readRevisionQuestion(events, i.attempt.id);
	if (!q) return { kind: "error", check: "question-evidence-invalid", detail: "missing or invalid durable question" };

	const source = { kind: "tasks" as const, project: i.project, ref: q.request.ref };
	if (i.itemLock.path !== itemLockPath(i.admission.attempts, source))
		return { kind: "error", check: "wrong-item-lock", detail: "held item lock does not match question source" };

	const rounds = projectRounds(events, i.attempt.id);
	if (!rounds.ok) return { kind: "error", check: rounds.check, detail: rounds.detail };

	try {
		readDocument(i.attemptDir, q.subject, source, { requestId: q.request.id, revision: { round: 1 } });
	} catch (error) {
		return { kind: "error", check: "frozen-evidence-unavailable", detail: errMsg(error) };
	}

	let state: QuestionState;
	try {
		state = readQuestionState(i.attemptDir);
	} catch (error) {
		return { kind: "error", check: "question-evidence-invalid", detail: errMsg(error) };
	}

	const snap = readAdmission(i.admission);
	if (!snap.ok) return { kind: "error", check: snap.check, detail: snap.detail };
	const res = snap.value.reservations.get(i.attempt.id);
	if (!res || !same(res.ref, i.reservation) || !matchesReservation(events, res) || !res.revision)
		return { kind: "error", check: "admission-mismatch", detail: "reservation missing or mismatched" };
	if (res.revision.deadlineMs !== q.deadlineMs)
		return { kind: "error", check: "deadline-mismatch", detail: "question deadline differs from journal reservation" };

	const cancelled = Boolean(i.cancelled || res.cancel !== null);
	const cutoffMs = Math.min(q.deadlineMs, q.asked.expiresAt);

	const closeAndReconcile = async (reason: RevisionQuestionCloseReason): Promise<ReconcileQuestionResult> => {
		if (state.pending) {
			close(state, [q.questionId], i.nowMs);
			writeQuestionState(i.attemptDir, state);
		}
		events = i.attempt.log.read().events;
		if (!events.some((e) => e.type === "question-closed" || e.type === "question-declined")) {
			i.attempt.log.append("question-closed", { questionId: q.questionId, reason, atMs: i.nowMs });
			events = i.attempt.log.read().events;
		}
		const effectiveReason =
			(events.find((e) => e.type === "question-closed")?.reason as RevisionQuestionCloseReason | undefined) ??
			(events.some((e) => e.type === "question-declined") ? "declined" : reason);

		let relayClean = true;
		events = i.attempt.log.read().events;
		if (effectiveReason === "declined") {
			if (!events.some((e) => e.type === "relay-taken")) {
				if (!events.some((e) => e.type === "relay-take-intent"))
					i.attempt.log.append("relay-take-intent", { questionId: q.questionId });
				try {
					const taken = await i.inbox.take(q.questionId);
					i.attempt.log.append("relay-taken", { questionId: q.questionId, state: taken?.state ?? "pruned" });
				} catch (error) {
					relayClean = false;
					i.attempt.log.append("cleanup-uncertain", {
						target: "relay-take",
						questionId: q.questionId,
						error: errMsg(error),
					});
				}
			}
		} else if (
			effectiveReason !== "relay-entry-missing" &&
			events.some((e) => e.type === "relay-ask-intent") &&
			!events.some((e) => e.type === "relay-withdrawn" || e.type === "relay-taken")
		) {
			if (!events.some((e) => e.type === "relay-withdraw-intent"))
				i.attempt.log.append("relay-withdraw-intent", { questionId: q.questionId, reason: "asker" });
			try {
				const withdrawn = await i.inbox.withdraw(q.questionId);
				i.attempt.log.append("relay-withdrawn", {
					questionId: q.questionId,
					state: withdrawn?.state ?? "pruned",
				});
			} catch (error) {
				relayClean = false;
				i.attempt.log.append("cleanup-uncertain", {
					target: "relay-withdraw",
					questionId: q.questionId,
					error: errMsg(error),
				});
			}
		}

		let tasksClean = true;
		let current: TaskDetail;
		try {
			current = await i.tasks.showNoFetch(q.request.ref);
		} catch (error) {
			i.attempt.log.append("cleanup-uncertain", {
				target: "tasks-read",
				questionId: q.questionId,
				error: errMsg(error),
			});
			return { kind: "closed", reason: effectiveReason, cleanupComplete: false };
		}
		const positivelyOwned =
			(current.park?.session === session && current.claim === null) ||
			(current.claim?.live === true &&
				current.claim.session === session &&
				current.claim.owner === "band" &&
				current.park === null &&
				current.task.status === "doing");
		if (!positivelyOwned) {
			return { kind: "closed", reason: effectiveReason, cleanupComplete: false, conflict: "foreign-owner" };
		}
		const dec = current.decisions?.find((d) => d.id === q.questionId);
		events = i.attempt.log.read().events;
		if (dec?.state === "open" && current.park?.session === session) {
			try {
				if (effectiveReason === "declined") {
					if (!events.some((e) => e.type === "decision-decline-intent"))
						i.attempt.log.append("decision-decline-intent", { questionId: q.questionId });
					await i.tasks.withdrawDecision(q.request.ref, q.questionId, "declined in relay inbox", {
						by: "operator",
						source: `relay:question:${q.questionId}`,
					});
					const after = await i.tasks.showNoFetch(q.request.ref);
					if (after.decisions?.find((d) => d.id === q.questionId)?.state !== "resolved")
						throw new Error("decline decision withdrawal not confirmed on readback");
					i.attempt.log.append("decision-declined", { questionId: q.questionId });
				} else {
					if (!events.some((e) => e.type === "decision-withdraw-intent"))
						i.attempt.log.append("decision-withdraw-intent", { questionId: q.questionId, reason: effectiveReason });
					await i.tasks.withdrawDecision(q.request.ref, q.questionId, effectiveReason);
					const after = await i.tasks.showNoFetch(q.request.ref);
					if (after.decisions?.find((d) => d.id === q.questionId)?.state !== "resolved")
						throw new Error("withdraw decision not confirmed on readback");
					i.attempt.log.append("decision-withdrawn", { questionId: q.questionId, reason: effectiveReason });
				}
			} catch (error) {
				tasksClean = false;
				i.attempt.log.append("cleanup-uncertain", {
					target: "tasks-decision",
					questionId: q.questionId,
					error: errMsg(error),
				});
			}
		}
		return { kind: "closed", reason: effectiveReason, cleanupComplete: relayClean && tasksClean };
	};

	// 1. If resume-claiming was already started in a previous crashed run, reconcile it conservatively FIRST
	// (never replay fencedStart over an uncertain publication!).
	if (events.some((e) => e.type === "resume-claiming" || e.type === "resume-claim-publication")) {
		const answeredEv = events.find((e) => e.type === "question-answered") as
			| (BandEvent & { answer?: Answer; decisionReplyText?: string })
			| undefined;
		if (!answeredEv?.answer || typeof answeredEv.decisionReplyText !== "string")
			return { kind: "error", check: "question-evidence-invalid", detail: "resume-claiming without settled answer" };
		const resumedPub = resumePublication(events, i.attempt.id, q.request.ref, undefined, i.reservation);
		if (!resumedPub) {
			return {
				kind: "error",
				check: "resume-claim-publication-unknown",
				detail: "resume claim publication unknown; reconcile source before proceeding",
			};
		}
		if (resumedPub.outcome === "refused") {
			const detail = String((resumedPub.result.result as { detail?: string })?.detail ?? "refused");
			return { kind: "error", check: "resume-claim-refused", detail };
		}
		const current = await verifyTaskClaim({
			read: () => i.tasks.showNoFetch(q.request.ref),
			attemptId: i.attempt.id,
			taskId: q.request.ref,
			log: i.attempt.log,
			write: "note",
		});
		const dec = current.decisions?.find((d) => d.id === q.questionId);
		if (
			dec?.state !== "resolved" ||
			dec.resolution?.data?.outcome !== "reply" ||
			dec.resolution?.data?.text !== answeredEv.decisionReplyText
		) {
			return {
				kind: "error",
				check: "competing-decision-reply",
				detail: "reacquired task lacks matching resolved decision reply",
			};
		}
		if (!events.some((e) => e.type === "resume-claimed")) {
			i.attempt.log.append("resume-claimed", { ref: q.request.ref, session, questionId: q.questionId });
		}
		if (cancelled) return closeAndReconcile("cancelled");
		if (i.nowMs >= cutoffMs) {
			return closeAndReconcile(i.nowMs >= q.deadlineMs ? "parent-deadline-expired" : "relay-expired");
		}
		return {
			kind: "resumed",
			questionId: q.questionId,
			asked: q.asked,
			answer: answeredEv.answer,
			answerText: answerText(q.asked, answeredEv.answer),
		};
	}

	// 2. Previously closed/declined, or parent/relay deadline reached, or cancelled before launch:
	if (events.some((e) => e.type === "question-closed" || e.type === "question-declined")) {
		const priorReason =
			(events.find((e) => e.type === "question-closed")?.reason as RevisionQuestionCloseReason | undefined) ??
			"declined";
		return closeAndReconcile(priorReason);
	}
	if (cancelled) return closeAndReconcile("cancelled");
	if (i.nowMs >= cutoffMs) {
		return closeAndReconcile(i.nowMs >= q.deadlineMs ? "parent-deadline-expired" : "relay-expired");
	}

	const grantCheck = i.revalidateGrant();
	if (!grantCheck.ok) return { kind: "error", check: grantCheck.check, detail: grantCheck.detail };
	if (grantCheck.questionRoute !== q.questionRoute) {
		return {
			kind: "error",
			check: "question-route-changed",
			detail: `granted question route ${grantCheck.questionRoute} differs from recorded ${q.questionRoute}`,
		};
	}

	// 3. Repair incomplete initial park or relay publication if not yet answered locally:
	if (!events.some((e) => e.type === "question-answered")) {
		const currentBefore = await i.tasks.showNoFetch(q.request.ref);
		if (
			(currentBefore.claim && currentBefore.claim.session !== session) ||
			(currentBefore.park && currentBefore.park.session !== session)
		) {
			return { kind: "error", check: "foreign-owner", detail: "another session owns the task" };
		}
		const sem = await i.readSemanticRequest(currentBefore);
		if (!sem.ok) return { kind: "error", check: sem.check, detail: sem.detail };
		if (sem.id !== q.request.id) {
			return { kind: "error", check: "request-changed", detail: "request changed while parked on clarification" };
		}

		if (
			!events.some((e) => e.type === "question-parked" && e.questionId === q.questionId) ||
			!events.some((e) => e.type === "relay-asked")
		) {
			const ensured = await ensureParkedAndAsked(i.attempt, i.tasks, i.inbox, q);
			if (!ensured.ok) return { kind: "error", check: ensured.check, detail: ensured.detail };
			events = i.attempt.log.read().events;
		}

		const parkedEv = events.find((e) => e.type === "question-parked") as
			| (BandEvent & { decisionScope?: string })
			| undefined;
		const freshPark = await i.tasks.showNoFetch(q.request.ref);
		const openDec = freshPark.decisions?.find((d) => d.id === q.questionId);
		if (!openDec || openDec.subject?.scope !== parkedEv?.decisionScope || openDec.data?.text !== q.decisionText) {
			return {
				kind: "error",
				check: "decision-mismatch",
				detail: "tracker decision missing or altered from recorded scope/text",
			};
		}
		if (openDec.state !== "open") {
			return {
				kind: "error",
				check: "competing-decision-reply",
				detail: "tracker decision was resolved outside Band consultation before relay answer settlement",
			};
		}
		if (
			freshPark.claim !== null ||
			freshPark.park?.session !== session ||
			freshPark.park.waiting_on !== "user" ||
			freshPark.park.reason !== "decision" ||
			freshPark.park.decision_id !== q.questionId ||
			freshPark.park.next_step !== q.parkNextStep
		) {
			return {
				kind: "error",
				check: "park-mismatch",
				detail: "task user park differs from recorded question park",
			};
		}

		let entry: Awaited<ReturnType<RevisionInbox["show"]>>;
		try {
			entry = await i.inbox.show(q.questionId);
		} catch (error) {
			return { kind: "error", check: "relay-unavailable", detail: errMsg(error) };
		}
		if (entry === null) {
			return closeAndReconcile("relay-entry-missing");
		}
		if (!entry.answer) {
			if (entry.state === "withdrawn") return closeAndReconcile("relay-withdrawn");
			if (entry.state === "expired") return closeAndReconcile("relay-expired");
			return { kind: "waiting", questionId: q.questionId };
		}

		if (
			entry.answer.artifactRevision !== undefined &&
			entry.answer.artifactRevision !== null &&
			entry.answer.artifactRevision !== q.subject.digest
		) {
			return {
				kind: "error",
				check: "answer-artifact-stale",
				detail: "relay answer binds a different artifact revision",
			};
		}

		let parsedAnswer: Answer;
		try {
			parsedAnswer = parseAnswer(q.asked, {
				answerId: entry.answer.answerId,
				outcome: entry.answer.outcome,
				values: entry.answer.values,
			});
		} catch (error) {
			return { kind: "error", check: "invalid-answer", detail: errMsg(error) };
		}

		if (parsedAnswer.outcome === "declined") {
			const settled = settle(state, q.questionId, parsedAnswer, i.nowMs);
			if (settled !== "accepted" && settled !== "replayed")
				return { kind: "error", check: "conflicting-answer-delivery", detail: `unexpected settlement ${settled}` };
			writeQuestionState(i.attemptDir, state);
			i.attempt.log.append("question-declined", {
				questionId: q.questionId,
				answerId: parsedAnswer.answerId,
				settledAt: i.nowMs,
			});
			return closeAndReconcile("declined");
		}

		const settled = settle(state, q.questionId, parsedAnswer, i.nowMs);
		if (settled !== "accepted" && settled !== "replayed") {
			return { kind: "error", check: "conflicting-answer-delivery", detail: `unexpected settlement ${settled}` };
		}
		const answerDigest = sha(canonicalJson(parsedAnswer));
		const decisionReplyText = formatDecisionReplyText(parsedAnswer.answerId, answerDigest, q.subject.digest);
		writeQuestionState(i.attemptDir, state);
		i.attempt.log.append("question-answered", {
			questionId: q.questionId,
			answerId: parsedAnswer.answerId,
			answer: parsedAnswer,
			answerDigest,
			decisionReplyText,
			settledAt: i.nowMs,
		});
		events = i.attempt.log.read().events;
	}

	const answeredEv = events.find((e) => e.type === "question-answered") as
		| (BandEvent & { answer: Answer; answerId: string; answerDigest: string; decisionReplyText: string })
		| undefined;
	if (!answeredEv) return { kind: "error", check: "question-evidence-invalid", detail: "missing question-answered" };

	// 4. Take relay entry AFTER durable settlement:
	if (!events.some((e) => e.type === "relay-taken")) {
		const checkEntry = await i.inbox.show(q.questionId);
		if (checkEntry?.answer && checkEntry.answer.answerId !== answeredEv.answerId) {
			return {
				kind: "error",
				check: "conflicting-answer-delivery",
				detail: "relay inbox holds a different answerId than settled locally",
			};
		}
		if (!events.some((e) => e.type === "relay-take-intent")) {
			i.attempt.log.append("relay-take-intent", { questionId: q.questionId, answerId: answeredEv.answerId });
		}
		const taken = await i.inbox.take(q.questionId);
		i.attempt.log.append("relay-taken", {
			questionId: q.questionId,
			answerId: answeredEv.answerId,
			state: taken?.state ?? "pruned",
		});
		events = i.attempt.log.read().events;
	}

	// 5. Reconcile tracker decision reply and verify intermediate agent-park handoff:
	const parkedEv = events.find((e) => e.type === "question-parked") as
		| (BandEvent & { decisionScope?: string })
		| undefined;
	let current = await i.tasks.showNoFetch(q.request.ref);
	if ((current.claim && current.claim.session !== session) || (current.park && current.park.session !== session)) {
		return { kind: "error", check: "foreign-owner", detail: "another session owns the task" };
	}
	const semAfter = await i.readSemanticRequest(current);
	if (!semAfter.ok) return { kind: "error", check: semAfter.check, detail: semAfter.detail };
	if (semAfter.id !== q.request.id) {
		return { kind: "error", check: "request-changed", detail: "request changed before decision reply" };
	}

	let dec = current.decisions?.find((d) => d.id === q.questionId);
	if (!dec || dec.subject?.scope !== parkedEv?.decisionScope || dec.data?.text !== q.decisionText) {
		return {
			kind: "error",
			check: "decision-mismatch",
			detail: "tracker decision missing or altered from recorded scope/text",
		};
	}
	let answeredInThisCall = false;
	if (dec.state === "open") {
		if (
			current.claim !== null ||
			current.park?.session !== session ||
			current.park.waiting_on !== "user" ||
			current.park.reason !== "decision" ||
			current.park.decision_id !== q.questionId ||
			current.park.next_step !== q.parkNextStep
		) {
			return {
				kind: "error",
				check: "park-mismatch",
				detail: "task user park differs from recorded question park before decision reply",
			};
		}
		if (!events.some((e) => e.type === "decision-reply-intent")) {
			i.attempt.log.append("decision-reply-intent", {
				questionId: q.questionId,
				answerId: answeredEv.answerId,
				answerDigest: answeredEv.answerDigest,
				replyText: answeredEv.decisionReplyText,
			});
		}
		answeredInThisCall = true;
		await i.tasks.answerDecision(q.request.ref, q.questionId, answeredEv.decisionReplyText, {
			by: "operator",
			source: `relay:question:${q.questionId}`,
		});
		current = await i.tasks.showNoFetch(q.request.ref);
		dec = current.decisions?.find((d) => d.id === q.questionId);
	}

	if (
		!dec ||
		dec.state !== "resolved" ||
		dec.subject?.scope !== parkedEv?.decisionScope ||
		dec.resolution?.subject?.entry !== q.questionId ||
		dec.resolution?.data?.outcome !== "reply" ||
		dec.resolution?.data?.text !== answeredEv.decisionReplyText
	) {
		return {
			kind: "error",
			check: "competing-decision-reply",
			detail: "resolved tracker decision differs from settled relay answer",
		};
	}
	if (
		current.claim !== null ||
		current.park?.session !== session ||
		current.park.waiting_on !== "agent" ||
		current.park.reason !== "decision" ||
		current.park.decision_id !== undefined ||
		current.park.next_step !== q.parkNextStep
	) {
		return {
			kind: "error",
			check: "agent-park-mismatch",
			detail: "expected intermediate agent park with cleared decision_id and unchanged next_step",
		};
	}
	if (!events.some((e) => e.type === "decision-replied")) {
		i.attempt.log.append("decision-replied", {
			questionId: q.questionId,
			answerId: answeredEv.answerId,
			replyText: answeredEv.decisionReplyText,
			reconciled: !answeredInThisCall,
		});
	}

	// 6. Reacquire fenced claim under held itemLock + attempt.lock:
	const recordsRoot = await i.tasks.projectRecords(i.project);
	const recordPath = join(recordsRoot, "tasks", `${q.request.ref}.md`);
	const writer = await i.tasks.qualifyClaimWriter();
	let pubResult: Awaited<ReturnType<TasksCli["fencedStart"]>>;
	try {
		const basis = i.tasks.claimBasis(recordPath);
		const fresh = await i.tasks.showNoFetch(q.request.ref);
		if (
			fresh.claim !== null ||
			fresh.park?.session !== session ||
			fresh.park.waiting_on !== "agent" ||
			fresh.park.decision_id !== undefined ||
			fresh.park.next_step !== q.parkNextStep
		) {
			return {
				kind: "error",
				check: "agent-park-mismatch",
				detail: "agent park changed before fenced reacquisition",
			};
		}
		const stateDigest = claimStateDigest(fresh);
		const binding = {
			ref: q.request.ref,
			fence: 1,
			session,
			writer: writer.sha256,
			basis,
			stateDigest,
			reservation: i.reservation,
			questionId: q.questionId,
			decisionResolution: {
				decisionId: q.questionId,
				outcome: "reply",
				text: answeredEv.decisionReplyText,
			},
		};
		i.attempt.log.append("resume-claiming", binding);
		pubResult = await i.tasks.fencedStart(q.request.ref, i.itemLock, basis, writer);
		i.attempt.log.append("resume-claim-publication", { ...binding, result: pubResult });
	} finally {
		writer.close();
	}

	if (pubResult.outcome === "unknown") {
		return {
			kind: "error",
			check: "resume-claim-publication-unknown",
			detail: "resume claim publication unknown; reconcile this exact start",
		};
	}
	if (pubResult.outcome === "refused") {
		i.attempt.log.append("resume-claim-refused", {
			ref: q.request.ref,
			questionId: q.questionId,
			detail: pubResult.detail,
		});
		return { kind: "error", check: "resume-claim-refused", detail: pubResult.detail };
	}

	await verifyTaskClaim({
		read: () => i.tasks.showNoFetch(q.request.ref),
		attemptId: i.attempt.id,
		taskId: q.request.ref,
		log: i.attempt.log,
		write: "note",
	});
	i.attempt.log.append("resume-claimed", { ref: q.request.ref, session, questionId: q.questionId });
	return {
		kind: "resumed",
		questionId: q.questionId,
		asked: q.asked,
		answer: answeredEv.answer,
		answerText: answerText(q.asked, answeredEv.answer),
	};
}
