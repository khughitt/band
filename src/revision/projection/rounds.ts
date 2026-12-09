/** Round-scoped event verification and selection projection for single-pass and two-round document attempts. */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { revisionUnitName } from "../../admission/index.ts";
import type { BandEvent } from "../../events.ts";
import { canonicalJson } from "../../request.ts";
import { type DocumentSubject, parseSubject } from "../../resolution-schema.ts";
import { type Finding, type Unverified, parseReview } from "../../review.ts";

export type RoundReviewState = "none" | "unreviewed" | "review-unsettled" | "review-failed" | "reviewed";
type OperationsCount = Record<"set" | "note" | "depend" | "create" | "drop", number>;

export type ProjectedRound = {
	round: 1 | 2;
	procedure: "single-pass/1" | "document-revision/1";
	validation: {
		ok: boolean;
		inputDigest: string;
		problems: { record: string | null; path: string; detail: string }[];
		records: { id: string; verdict: string; operations: OperationsCount }[];
		participant: string | null;
	} | null;
	artifact: {
		subject: DocumentSubject;
		jsonPath: string;
		mdPath: string;
		previousDigest: string | null;
		previousReviewDigest: string | null;
	} | null;
	reviewStarted: BandEvent | null;
	review: BandEvent | null;
	reviewDigest: string | null;
	reviewState: RoundReviewState;
	reviewReason: string | null;
	findings: { id: string; finding: Finding }[];
	unverified: { id: string; item: Unverified }[];
	blockingReview: boolean;
	question: BandEvent | null;
	runtimeStop: { stop: string; detail: string | null } | null;
};

export type UnreviewedDraft = {
	round: 1 | 2;
	subject: DocumentSubject;
	jsonPath: string;
	mdPath: string;
	reviewStarted: boolean;
	reviewState: Exclude<RoundReviewState, "none" | "reviewed">;
	reason: string | null;
};

export type RoundProjection =
	| {
			ok: true;
			procedure: "single-pass/1" | "document-revision/1";
			inputDigest: string | null;
			rounds: ProjectedRound[];
			lastReviewed: ProjectedRound | null;
			selected: ProjectedRound | null;
			selectedSubject: DocumentSubject | null;
			unreviewed: UnreviewedDraft[];
			latestValidation: ProjectedRound["validation"];
			latestValidationRound: 1 | 2 | null;
			laterInterruption: { round: 1 | 2; detail: string } | null;
	  }
	| {
			ok: false;
			procedure: "single-pass/1" | "document-revision/1";
			check: "review-evidence-invalid" | "subject-invalid" | "attempt-evidence-torn";
			detail: string;
	  };

export type RoundCapturePaths = {
	jsonName: string;
	mdName: string;
	workerReplyName: string;
	reviewPacketName: string;
	reviewReplyName: string;
	workDir: string;
	agentDir: string;
	workerSessionDir: string;
	reviewWorkDir: string;
	reviewAgentDir: string;
	reviewSessionDir: string;
};

const HASH = /^[a-f0-9]{64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ROUND_EVENT_TYPES = new Set(["validation", "artifact", "review-started", "review", "question"]);
const PROPOSAL_FILE_CANDIDATES = new Set(["proposal.json", "proposal-1.json", "proposal-2.json"]);

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function reviewEventDigest(event: BandEvent): string {
	return sha(canonicalJson(event));
}

export function revisionProposalJsonName(round: 1 | 2): string {
	if (round !== 1 && round !== 2) throw new Error(`invalid revision round: ${String(round)}`);
	return `proposal-${round}.json`;
}

export function revisionProposalMdName(round: 1 | 2): string {
	if (round !== 1 && round !== 2) throw new Error(`invalid revision round: ${String(round)}`);
	return `proposal-${round}.md`;
}

export function revisionRoundPaths(attemptDir: string, round: 1 | 2): RoundCapturePaths {
	const jsonName = revisionProposalJsonName(round);
	const mdName = revisionProposalMdName(round);
	return {
		jsonName,
		mdName,
		workerReplyName: `worker-reply-${round}.md`,
		reviewPacketName: `review-packet-${round}.md`,
		reviewReplyName: `review-reply-${round}.md`,
		workDir: join(attemptDir, `work-${round}`),
		agentDir: join(attemptDir, `agent-${round}`),
		workerSessionDir: join(attemptDir, "sessions", `worker-${round}`),
		reviewWorkDir: join(attemptDir, `review-work-${round}`),
		reviewAgentDir: join(attemptDir, `review-agent-${round}`),
		reviewSessionDir: join(attemptDir, "sessions", `review-${round}`),
	};
}

export function detectDocumentProcedure(events: readonly BandEvent[]): "single-pass/1" | "document-revision/1" {
	const created = events.find((e) => e.type === "created");
	const req = created?.request as { kind?: { flow?: { procedure?: unknown } } } | undefined;
	if (req?.kind?.flow?.procedure === "document-revision/1" || created?.kind === "curation-revision")
		return "document-revision/1";
	return "single-pass/1";
}

export function uncommittedProposalFiles(dir: string, events: readonly BandEvent[], attemptId = ""): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const resolvedId =
		attemptId ||
		((events.findLast((e) => e.type === "artifact") as { subject?: { attempt?: string } } | undefined)?.subject
			?.attempt ??
			(() => {
				const s = events.findLast((e) => e.type === "claimed")?.session;
				return typeof s === "string" && s.startsWith("band:") ? s.slice("band:".length) : "";
			})());
	const projected = projectRounds(events as BandEvent[], resolvedId);
	const committed = new Set<string>(
		projected.ok ? projected.rounds.flatMap((r) => (r.artifact ? [r.artifact.jsonPath] : [])) : [],
	);
	return entries.filter((name) => PROPOSAL_FILE_CANDIDATES.has(name) && !committed.has(name)).sort();
}

function validSinglePassPacket(packet: unknown, subject: DocumentSubject): boolean {
	return (
		isObj(packet) &&
		same(Object.keys(packet).sort(), ["digest", "inputDigest", "packetDigest", "rubricDigest"]) &&
		Object.values(packet).every((v) => typeof v === "string" && HASH.test(v)) &&
		packet.inputDigest === subject.inputDigest &&
		packet.digest === subject.digest
	);
}

function validRevisionPacket(packet: unknown, subject: DocumentSubject): boolean {
	return (
		isObj(packet) &&
		same(Object.keys(packet).sort(), ["digest", "inputDigest", "packetDigest", "roleDigest", "rubricDigest"]) &&
		Object.values(packet).every((v) => typeof v === "string" && HASH.test(v)) &&
		packet.inputDigest === subject.inputDigest &&
		packet.digest === subject.digest
	);
}

function validLaunchBinding(launch: unknown, attemptId: string, round: 1 | 2, expectedReservation: unknown): boolean {
	if (!isObj(launch) || !same(Object.keys(launch).sort(), ["reservation", "unit"])) return false;
	if (launch.unit !== revisionUnitName(attemptId, "reviewer", round)) return false;
	const res = launch.reservation;
	if (
		!isObj(res) ||
		!same(Object.keys(res).sort(), ["attempt", "namespace", "sequence"]) ||
		res.attempt !== attemptId ||
		typeof res.namespace !== "string" ||
		!/^[a-f0-9]{32}$/.test(res.namespace) ||
		typeof res.sequence !== "number" ||
		!Number.isSafeInteger(res.sequence) ||
		res.sequence <= 0
	)
		return false;
	return expectedReservation === undefined || same(res, expectedReservation);
}

function verifyBoundReviewItems(
	event: BandEvent,
	subject: DocumentSubject,
):
	| { ok: true; findings: { id: string; finding: Finding }[]; unverified: { id: string; item: Unverified }[] }
	| { ok: false; detail: string } {
	const parsed = parseReview(
		`\`\`\`band-review\n${JSON.stringify({ findings: event.findings, unverified: event.unverified, verdict: event.verdict })}\n\`\`\``,
	);
	if (!parsed.ok) return { ok: false, detail: "bound review payload is malformed" };
	const findings = parsed.findings.map((finding, index) => ({
		id: `finding-${sha(canonicalJson({ subject, index, finding }))}`,
		finding,
	}));
	const unverified = parsed.unverified.map((item, index) => ({
		id: `unverified-${sha(canonicalJson({ subject, index, unverified: item }))}`,
		item,
	}));
	if (
		!same(
			event.findingRefs,
			findings.map((f) => f.id),
		) ||
		!same(
			event.unverifiedRefs,
			unverified.map((u) => u.id),
		)
	) {
		return { ok: false, detail: "original bound finding/unverified references unavailable or mismatched" };
	}
	return { ok: true, findings, unverified };
}

function parseValidation(
	e: BandEvent,
	expectedInput: string | null,
	requireParticipant: boolean,
): ProjectedRound["validation"] | string {
	if (typeof e.ok !== "boolean" || !Array.isArray(e.problems)) return "malformed validation event";
	if (typeof e.inputDigest !== "string" || !HASH.test(e.inputDigest)) return "validation lacks SHA-256 inputDigest";
	if (expectedInput !== null && e.inputDigest !== expectedInput)
		return "validation inputDigest differs from frozen input";
	let participant: string | null = null;
	if (e.participant !== undefined) {
		if (typeof e.participant !== "string" || !NAME.test(e.participant)) return "validation has invalid participant";
		participant = e.participant;
	} else if (requireParticipant) {
		return "revision validation lacks participant binding";
	}
	const records = Array.isArray(e.records) ? (e.records as NonNullable<ProjectedRound["validation"]>["records"]) : [];
	if (e.ok && !Array.isArray(e.records)) return "passing validation lacks records summary";
	return {
		ok: e.ok,
		inputDigest: e.inputDigest,
		problems: e.problems as { record: string | null; path: string; detail: string }[],
		records,
		participant,
	};
}

function toUnreviewed(r: ProjectedRound): UnreviewedDraft | null {
	if (!r.artifact || r.reviewState === "reviewed" || r.reviewState === "none") return null;
	return {
		round: r.round,
		subject: r.artifact.subject,
		jsonPath: r.artifact.jsonPath,
		mdPath: r.artifact.mdPath,
		reviewStarted: r.reviewStarted !== null,
		reviewState: r.reviewState,
		reason: r.reviewReason,
	};
}

export function projectRounds(
	events: BandEvent[],
	attemptId: string,
	options: { tornTail?: boolean } = {},
): RoundProjection {
	const procedure = detectDocumentProcedure(events);
	const fail = (
		check: "review-evidence-invalid" | "subject-invalid" | "attempt-evidence-torn",
		detail: string,
	): RoundProjection => ({ ok: false, procedure, check, detail });

	if (options.tornTail) return fail("attempt-evidence-torn", "execution log has an incomplete tail");
	if (
		procedure === "document-revision/1" &&
		events.some((e) => e.type === "torn-tail-dropped") &&
		events.some((e) => e.type === "artifact" || e.type === "review-started" || e.type === "review")
	) {
		return fail("attempt-evidence-torn", "revision log dropped a torn tail after evidence started");
	}

	const inputs = events.filter((e) => e.type === "input");
	if (inputs.length > 1) return fail("review-evidence-invalid", "duplicate input events");
	const inputDigest =
		inputs.length === 1
			? typeof inputs[0].digest === "string" && HASH.test(inputs[0].digest)
				? inputs[0].digest
				: null
			: null;
	if (inputs.length === 1 && inputDigest === null) return fail("review-evidence-invalid", "malformed input digest");

	const runtimeEnds = events.filter((e) => e.type === "runtime-ended");

	if (procedure === "single-pass/1") {
		for (const e of events) {
			if (ROUND_EVENT_TYPES.has(e.type) && e.round !== undefined)
				return fail("review-evidence-invalid", "single-pass history cannot carry revision rounds");
		}
		const validations = events.filter((e) => e.type === "validation");
		const artifacts = events.filter((e) => e.type === "artifact");
		const reviewStarts = events.filter((e) => e.type === "review-started");
		const reviews = events.filter((e) => e.type === "review");
		const questions = events.filter((e) => e.type === "question");
		if (
			validations.length > 1 ||
			artifacts.length > 1 ||
			reviewStarts.length > 1 ||
			reviews.length > 1 ||
			questions.length > 0
		)
			return fail("review-evidence-invalid", "duplicate or unsupported single-pass document events");

		let validation: ProjectedRound["validation"] = null;
		if (validations[0]) {
			const v = parseValidation(validations[0], inputDigest, false);
			if (typeof v === "string") return fail("review-evidence-invalid", v);
			validation = v;
		}
		let artifact: ProjectedRound["artifact"] = null;
		if (artifacts[0]) {
			const parsed = parseSubject(artifacts[0].subject);
			if (
				!parsed.ok ||
				parsed.value.kind !== "document" ||
				(attemptId && parsed.value.attempt !== attemptId) ||
				(inputDigest !== null && parsed.value.inputDigest !== inputDigest) ||
				artifacts[0].path !== "proposal.json" ||
				artifacts[0].inputPath !== "input.json"
			)
				return fail("subject-invalid", "invalid single-pass document artifact event");
			artifact = {
				subject: parsed.value,
				jsonPath: "proposal.json",
				mdPath: "proposal.md",
				previousDigest: null,
				previousReviewDigest: null,
			};
		}
		let reviewState: RoundReviewState = artifact ? "unreviewed" : "none";
		let reviewReason: string | null = null;
		let findings: { id: string; finding: Finding }[] = [];
		let unverified: { id: string; item: Unverified }[] = [];
		let reviewDigest: string | null = null;
		if (reviewStarts[0] && artifact && same(reviewStarts[0].subject, artifact.subject)) {
			reviewState = "review-unsettled";
		}
		if (reviews[0]) {
			if (!artifact || !same(reviews[0].subject, artifact.subject))
				return fail("review-evidence-invalid", "review does not match captured document subject");
			if (reviewStarts[0] && events.indexOf(reviewStarts[0]) > events.indexOf(reviews[0]))
				return fail("review-evidence-invalid", "review precedes review-started");
			if (reviews[0].ok === true) {
				if (!validSinglePassPacket(reviews[0].packet, artifact.subject))
					return fail("review-evidence-invalid", "review packet differs from the document");
				const verified = verifyBoundReviewItems(reviews[0], artifact.subject);
				if (!verified.ok) return fail("review-evidence-invalid", verified.detail);
				findings = verified.findings;
				unverified = verified.unverified;
				reviewState = "reviewed";
				reviewDigest = reviewEventDigest(reviews[0]);
			} else {
				reviewState = "review-failed";
				reviewReason = typeof reviews[0].reason === "string" ? reviews[0].reason : "review failed";
			}
		}
		const rt = runtimeEnds[0];
		const round1: ProjectedRound = {
			round: 1,
			procedure,
			validation,
			artifact,
			reviewStarted: reviewStarts[0] ?? null,
			review: reviews[0] ?? null,
			reviewDigest,
			reviewState,
			reviewReason,
			findings,
			unverified,
			blockingReview:
				reviewState === "reviewed" &&
				(findings.some((f) => f.finding.severity === "P1" || f.finding.severity === "P2") || unverified.length > 0),
			question: null,
			runtimeStop:
				rt && typeof rt.stop === "string"
					? { stop: rt.stop, detail: typeof rt.detail === "string" ? rt.detail : null }
					: null,
		};
		const rounds = validation || artifact || reviewStarts[0] || reviews[0] || rt ? [round1] : [];
		const lastReviewed = round1.artifact && round1.reviewState === "reviewed" ? round1 : null;
		const selected = round1.artifact ? round1 : null;
		const unrev = toUnreviewed(round1);
		return {
			ok: true,
			procedure,
			inputDigest,
			rounds,
			lastReviewed,
			selected,
			selectedSubject: selected?.artifact?.subject ?? null,
			unreviewed: unrev ? [unrev] : [],
			latestValidation: validation,
			latestValidationRound: validation ? 1 : null,
			laterInterruption: null,
		};
	}

	// document-revision/1 projection
	const reserved = events.filter((e) => e.type === "reserved");
	if (reserved.length > 1) return fail("review-evidence-invalid", "duplicate reserved events");
	const expectedReservation = reserved[0]?.reservation;

	let highestRoundSeen = 0;
	const buckets: Record<1 | 2, BandEvent[]> = { 1: [], 2: [] };
	for (const e of events) {
		if (!ROUND_EVENT_TYPES.has(e.type)) continue;
		if (e.round !== 1 && e.round !== 2)
			return fail("review-evidence-invalid", `${e.type} lacks valid revision round (1 or 2)`);
		if (e.round < highestRoundSeen)
			return fail("review-evidence-invalid", `${e.type} round ${e.round} appears after round ${highestRoundSeen}`);
		highestRoundSeen = e.round;
		buckets[e.round].push(e);
	}

	const projected: ProjectedRound[] = [];
	for (const roundNum of [1, 2] as const) {
		const list = buckets[roundNum];
		const rt = runtimeEnds[roundNum - 1];
		const workerScopeStarted = events.some(
			(e) => e.type === "scope" && e.unit === revisionUnitName(attemptId, "producer", roundNum),
		);
		if (list.length === 0 && !rt && !workerScopeStarted) continue;
		if (roundNum === 2) {
			const r1 = projected[0];
			if (!r1 || !r1.artifact || r1.reviewState !== "reviewed" || !r1.blockingReview || !r1.reviewDigest)
				return fail("review-evidence-invalid", "round 2 started without a blocking bound review in round 1");
		}
		if (inputDigest === null) return fail("review-evidence-invalid", "revision round events precede frozen input");

		const validations = list.filter((e) => e.type === "validation");
		const artifacts = list.filter((e) => e.type === "artifact");
		const reviewStarts = list.filter((e) => e.type === "review-started");
		const reviews = list.filter((e) => e.type === "review");
		const questions = list.filter((e) => e.type === "question");
		if (
			validations.length > 1 ||
			artifacts.length > 1 ||
			reviewStarts.length > 1 ||
			reviews.length > 1 ||
			questions.length > 1 ||
			(roundNum === 2 && questions.length > 0)
		)
			return fail("review-evidence-invalid", `duplicate or invalid round-${roundNum} events`);

		const idx = (ev: BandEvent | undefined) => (ev ? list.indexOf(ev) : -1);
		let validation: ProjectedRound["validation"] = null;
		if (validations[0]) {
			const v = parseValidation(validations[0], inputDigest, true);
			if (typeof v === "string") return fail("review-evidence-invalid", v);
			validation = v;
		}
		let artifact: ProjectedRound["artifact"] = null;
		if (artifacts[0]) {
			if (!validation || !validation.ok || idx(validations[0]) > idx(artifacts[0]))
				return fail("review-evidence-invalid", `round-${roundNum} artifact lacks preceding valid validation`);
			const aEv = artifacts[0];
			const parsed = parseSubject(aEv.subject);
			const expectedJson = revisionProposalJsonName(roundNum);
			if (
				!parsed.ok ||
				parsed.value.kind !== "document" ||
				(attemptId && parsed.value.attempt !== attemptId) ||
				parsed.value.inputDigest !== inputDigest ||
				aEv.path !== expectedJson ||
				aEv.inputPath !== "input.json"
			)
				return fail("subject-invalid", `round-${roundNum} artifact has invalid subject or path`);
			if (roundNum === 1) {
				if (aEv.previousDigest !== undefined || aEv.previousReviewDigest !== undefined)
					return fail("subject-invalid", "round-1 artifact cannot carry predecessor lineage");
				artifact = {
					subject: parsed.value,
					jsonPath: expectedJson,
					mdPath: revisionProposalMdName(1),
					previousDigest: null,
					previousReviewDigest: null,
				};
			} else {
				const r1 = projected[0];
				if (aEv.previousDigest !== r1.artifact?.subject.digest || aEv.previousReviewDigest !== r1.reviewDigest)
					return fail("review-evidence-invalid", "round-2 artifact lineage differs from round-1 subject or review");
				artifact = {
					subject: parsed.value,
					jsonPath: expectedJson,
					mdPath: revisionProposalMdName(2),
					previousDigest: aEv.previousDigest as string,
					previousReviewDigest: aEv.previousReviewDigest as string,
				};
			}
		}

		let reviewState: RoundReviewState = artifact ? "unreviewed" : "none";
		let reviewReason: string | null = null;
		let findings: { id: string; finding: Finding }[] = [];
		let unverified: { id: string; item: Unverified }[] = [];
		let reviewDigest: string | null = null;

		if (reviewStarts[0]) {
			const rs = reviewStarts[0];
			if (!artifact || idx(artifacts[0]) > idx(rs))
				return fail("review-evidence-invalid", `round-${roundNum} review-started precedes artifact`);
			if (
				typeof rs.participant !== "string" ||
				!NAME.test(rs.participant) ||
				!validLaunchBinding(rs.launch, attemptId, roundNum, expectedReservation) ||
				!same(rs.subject, artifact.subject) ||
				!validRevisionPacket(rs.packet, artifact.subject)
			)
				return fail("review-evidence-invalid", `round-${roundNum} review-started has invalid binding or packet`);
			reviewState = "review-unsettled";
		}

		if (reviews[0]) {
			const rv = reviews[0];
			if (!artifact || idx(artifacts[0]) > idx(rv))
				return fail("review-evidence-invalid", `round-${roundNum} review precedes artifact`);
			if (
				typeof rv.participant !== "string" ||
				!NAME.test(rv.participant) ||
				!validLaunchBinding(rv.launch, attemptId, roundNum, expectedReservation) ||
				!same(rv.subject, artifact.subject)
			)
				return fail("review-evidence-invalid", `round-${roundNum} review has invalid subject, participant or launch`);
			const rs = reviewStarts[0];
			if (rs) {
				if (
					idx(rs) > idx(rv) ||
					rv.participant !== rs.participant ||
					!same(rv.launch, rs.launch) ||
					!same(rv.packet, rs.packet)
				)
					return fail("review-evidence-invalid", `round-${roundNum} review disagrees with review-started`);
			}
			if (rv.ok === true) {
				if (!rs || !validRevisionPacket(rv.packet, artifact.subject))
					return fail(
						"review-evidence-invalid",
						`round-${roundNum} bound review lacks verified review-started or packet`,
					);
				const verified = verifyBoundReviewItems(rv, artifact.subject);
				if (!verified.ok) return fail("review-evidence-invalid", verified.detail);
				findings = verified.findings;
				unverified = verified.unverified;
				reviewState = "reviewed";
				reviewDigest = reviewEventDigest(rv);
			} else {
				if (rv.packet !== null && rv.packet !== undefined && !validRevisionPacket(rv.packet, artifact.subject))
					return fail("review-evidence-invalid", `round-${roundNum} failed review carries invalid packet`);
				reviewState = "review-failed";
				reviewReason = typeof rv.reason === "string" ? rv.reason : "review failed";
			}
		}

		const blockingReview =
			reviewState === "reviewed" &&
			(findings.some((f) => f.finding.severity === "P1" || f.finding.severity === "P2") || unverified.length > 0);

		if (questions[0]) {
			const q = questions[0];
			if (!reviews[0] || idx(reviews[0]) > idx(q) || reviewState !== "reviewed" || !blockingReview)
				return fail("review-evidence-invalid", "question requires a preceding blocking bound round-1 review");
		}

		projected.push({
			round: roundNum,
			procedure,
			validation,
			artifact,
			reviewStarted: reviewStarts[0] ?? null,
			review: reviews[0] ?? null,
			reviewDigest,
			reviewState,
			reviewReason,
			findings,
			unverified,
			blockingReview,
			question: questions[0] ?? null,
			runtimeStop:
				rt && typeof rt.stop === "string"
					? { stop: rt.stop, detail: typeof rt.detail === "string" ? rt.detail : null }
					: null,
		});
	}

	const reviewed = projected.filter((r) => r.artifact !== null && r.reviewState === "reviewed");
	const lastReviewed = reviewed.at(-1) ?? null;
	const sealedRounds = projected.filter((r) => r.artifact !== null);
	const selected = lastReviewed ?? sealedRounds.at(-1) ?? null;
	const unreviewed = (lastReviewed ? projected.filter((r) => r.round > lastReviewed.round) : sealedRounds)
		.map(toUnreviewed)
		.filter((u): u is UnreviewedDraft => u !== null);

	const withValidation = projected.filter((r) => r.validation !== null);
	const latestValRound = withValidation.at(-1) ?? null;

	let laterInterruption: { round: 1 | 2; detail: string } | null = null;
	const round2 = projected.find((r) => r.round === 2);
	if (lastReviewed?.round === 1 && round2 && round2.reviewState !== "reviewed") {
		if (round2.artifact) {
			const stateLabel =
				round2.reviewState === "review-failed"
					? `review failed (${round2.reviewReason ?? "failed"})`
					: round2.reviewState === "review-unsettled"
						? "review started without a recorded result"
						: "unreviewed";
			laterInterruption = { round: 2, detail: `round 2 sealed without bound review: ${stateLabel}` };
		} else if (round2.validation && !round2.validation.ok) {
			const count = round2.validation.problems.length;
			laterInterruption = {
				round: 2,
				detail: `round 2 validation failed (${count} problem${count === 1 ? "" : "s"})`,
			};
		} else if (round2.runtimeStop && round2.runtimeStop.stop !== "settled") {
			laterInterruption = { round: 2, detail: `round 2 producer stopped: ${round2.runtimeStop.stop}` };
		} else {
			laterInterruption = { round: 2, detail: "round 2 interrupted before sealing a proposal" };
		}
	}

	return {
		ok: true,
		procedure,
		inputDigest,
		rounds: projected,
		lastReviewed,
		selected,
		selectedSubject: selected?.artifact?.subject ?? null,
		unreviewed,
		latestValidation: latestValRound?.validation ?? null,
		latestValidationRound: latestValRound?.round ?? null,
		laterInterruption,
	};
}
