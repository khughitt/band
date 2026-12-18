/** Validate the start receipt against its preceding intent before using either as execution evidence. */
import { basename, isAbsolute } from "node:path";
import { controlsSettled } from "../capture.ts";
import type { BandEvent } from "../events.ts";
import { canonicalJson } from "../request.ts";
import type { ReservationRef } from "./reference.ts";

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown) =>
	typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

function validateClaimPair(
	events: BandEvent[],
	intentType: "claiming" | "resume-claiming",
	resultType: "claim-publication" | "resume-claim-publication",
	attempt: string,
	task: string,
	record?: string,
	reservation?: ReservationRef | null,
) {
	const intents = events.filter((e) => e.type === intentType);
	const results = events.filter((e) => e.type === resultType);
	if (intents.length !== 1 || results.length !== 1) return null;
	const intent = intents[0];
	const result = results[0];
	const basis = intent.basis as { record?: string; digest?: string } | null;
	const ref = intent.reservation as ReservationRef | null;
	if (
		events.indexOf(intent) >= events.indexOf(result) ||
		intent.fence !== 1 ||
		intent.ref !== task ||
		intent.session !== `band:${attempt}` ||
		!digest(intent.writer) ||
		!digest(intent.stateDigest) ||
		!basis ||
		typeof basis.record !== "string" ||
		!isAbsolute(basis.record) ||
		basename(basis.record) !== `${task}.md` ||
		!digest(basis.digest) ||
		(record !== undefined && basis.record !== record) ||
		(ref !== null &&
			(!ref ||
				ref.attempt !== attempt ||
				!/^[a-f0-9]{32}$/.test(ref.namespace) ||
				!Number.isSafeInteger(ref.sequence) ||
				ref.sequence < 1)) ||
		(reservation !== undefined && canonicalJson(ref) !== canonicalJson(reservation))
	)
		return null;
	const sharedKeys = ["ref", "session", "fence", "writer", "basis", "reservation", "stateDigest"];
	if (intentType === "resume-claiming") {
		const res = intent.decisionResolution as { decisionId?: unknown; outcome?: unknown; text?: unknown } | null;
		if (
			ref === null ||
			!uuid(intent.questionId) ||
			!res ||
			res.decisionId !== intent.questionId ||
			res.outcome !== "reply" ||
			typeof res.text !== "string" ||
			!res.text
		)
			return null;
		sharedKeys.push("questionId", "decisionResolution");
	}
	for (const key of sharedKeys) if (canonicalJson(intent[key]) !== canonicalJson(result[key])) return null;
	const receipt = result.result as { outcome?: string; commit?: string; detail?: string } | null;
	if (
		receipt?.outcome === "committed" &&
		typeof receipt.commit === "string" &&
		/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.commit)
	)
		return { intent, result, outcome: "committed" as const };
	if (receipt?.outcome === "refused" && typeof receipt.detail === "string")
		return { intent, result, outcome: "refused" as const };
	return null;
}

export function startPublication(
	events: BandEvent[],
	attempt: string,
	task: string,
	record?: string,
	reservation?: ReservationRef | null,
) {
	return validateClaimPair(events, "claiming", "claim-publication", attempt, task, record, reservation);
}

export function resumePublication(
	events: BandEvent[],
	attempt: string,
	task: string,
	record?: string,
	reservation?: ReservationRef | null,
) {
	return validateClaimPair(events, "resume-claiming", "resume-claim-publication", attempt, task, record, reservation);
}

export function confirmedStartEvents(events: BandEvent[], attempt: string, task: string): boolean {
	// Final route verification can run native probes between the admission snapshot and claiming.
	const firstClaim = events.findIndex((e) => e.type === "claiming");
	if (firstClaim < 0) return false;
	const probes = events.slice(0, firstClaim);
	if (
		!probes.every(
			(e) => (e.type === "control-intent" || e.type === "control-ended") && e.operation === "route-probe",
		) ||
		!controlsSettled(probes)
	)
		return false;
	const start = events.slice(firstClaim);
	const [intent, confirmation, claimed] = start;
	if (intent?.type !== "claiming" || intent.ref !== task) return false;
	if (intent.fence === undefined)
		return (
			start.length === 2 &&
			confirmation?.type === "claimed" &&
			confirmation.ref === task &&
			confirmation.session === `band:${attempt}`
		);
	return (
		start.length === 3 &&
		startPublication(events, attempt, task)?.outcome === "committed" &&
		claimed?.type === "claimed" &&
		claimed.ref === task &&
		claimed.session === `band:${attempt}`
	);
}
