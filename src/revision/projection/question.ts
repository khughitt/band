/** Read the stored round-1 clarification question and the consultation wait it implies from an attempt's event log, without touching Relay or Tasks. */
import { createHash } from "node:crypto";
import { type AskedQuestion, isUuid, parseAsked, type relayQuestion } from "../../conversation/index.ts";
import type { BandEvent } from "../../events.ts";
import { canonicalJson } from "../../request.ts";
import type { DocumentSubject } from "../../resolution-schema.ts";

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export type StoredQuestionEvent = {
	round: 1;
	attempt: string;
	request: { ref: string; id: string };
	subject: DocumentSubject;
	reviewDigest: string;
	participant: string;
	criticSessionId: string;
	questionRoute: string;
	questionId: string;
	asked: AskedQuestion;
	decisionText: string;
	parkNextStep: string;
	deadlineMs: number;
	payload: ReturnType<typeof relayQuestion>;
	payloadDigest: string;
};

export function readRevisionQuestion(events: BandEvent[], attemptId: string): StoredQuestionEvent | null {
	const qs = events.filter((e) => e.type === "question");
	if (qs.length !== 1) return null;
	const q = qs[0];
	if (
		q.round !== 1 ||
		q.attempt !== attemptId ||
		!isUuid(q.questionId) ||
		typeof q.reviewDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(q.reviewDigest) ||
		typeof q.participant !== "string" ||
		typeof q.criticSessionId !== "string" ||
		!SESSION_ID.test(q.criticSessionId) ||
		typeof q.questionRoute !== "string" ||
		!q.questionRoute ||
		typeof q.decisionText !== "string" ||
		typeof q.parkNextStep !== "string" ||
		typeof q.deadlineMs !== "number" ||
		!Number.isSafeInteger(q.deadlineMs) ||
		typeof q.payloadDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(q.payloadDigest)
	)
		return null;
	const req = q.request as { ref?: unknown; id?: unknown } | undefined;
	if (!req || typeof req.ref !== "string" || typeof req.id !== "string" || !/^(?:req-)?[a-f0-9]{64}$/.test(req.id))
		return null;
	const asked = parseAsked(q.asked);
	if (asked.questionId !== q.questionId) return null;
	const payload = q.payload as ReturnType<typeof relayQuestion>;
	if (sha(canonicalJson(payload)) !== q.payloadDigest || payload.id !== q.questionId) return null;
	return {
		round: 1,
		attempt: attemptId,
		request: { ref: req.ref, id: req.id },
		subject: q.subject as DocumentSubject,
		reviewDigest: q.reviewDigest,
		participant: q.participant,
		criticSessionId: q.criticSessionId,
		questionRoute: q.questionRoute,
		questionId: q.questionId,
		asked,
		decisionText: q.decisionText,
		parkNextStep: q.parkNextStep,
		deadlineMs: q.deadlineMs,
		payload,
		payloadDigest: q.payloadDigest,
	};
}

const POST_WAIT_EVENT_TYPES = new Set([
	"ended",
	"verdict",
	"recovery-started",
	"torn-tail-dropped",
	"cancel-requested",
	"question-answered",
	"question-closed",
	"question-declined",
	"decision-reply-intent",
	"decision-replied",
	"resume-claiming",
	"resume-claim-publication",
	"resume-claimed",
]);

/** Whether an attempt's durable log shows an active, unexpired, uncancelled consultation wait. */
export function isWaitingRevisionHandoff(
	events: BandEvent[],
	attemptId: string,
	nowMs: number,
	cancelled = false,
): boolean {
	if (cancelled || !Number.isSafeInteger(nowMs)) return false;
	if (events.some((e) => POST_WAIT_EVENT_TYPES.has(e.type) || e.round === 2)) return false;
	let q: StoredQuestionEvent | null;
	try {
		q = readRevisionQuestion(events, attemptId);
	} catch {
		return false;
	}
	if (!q) return false;
	const cutoffMs = Math.min(q.deadlineMs, q.asked.expiresAt);
	if (nowMs >= cutoffMs) return false;
	return (
		events.some((e) => e.type === "question-parked" && e.questionId === q.questionId) &&
		events.some((e) => e.type === "relay-asked" && e.questionId === q.questionId)
	);
}
