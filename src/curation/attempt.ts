/** A document attempt's own phases: the freeze and prompt fit before the claim, and after it the tool-less worker,
 * validation, sealing, the bound review, the recheck and the verdict (spec §5–§7). The shared lifecycle stays in run.ts. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goalAndAcceptance } from "../adapters/tasks/brief.ts";
import { documentNextStep } from "../adapters/tasks/notes.ts";
import {
	type AdmissionStore,
	type ReservationRef,
	admissionValue,
	consumeRevisionLaunch,
	drainRevisionLaunch,
	evidenceDigest,
	readAdmission,
	revisionUnitName,
} from "../admission/index.ts";
import { type Attempt, setState } from "../attempts.ts";
import {
	type DocumentKind,
	type ModelPolicy,
	type RevisionDocumentKind,
	documentProducerOf,
	isRevisionKind,
} from "../config.ts";
import type { SourceId } from "../decision.ts";
import { readDocument, sealFile } from "../document.ts";
import type { BandEvent } from "../events.ts";
import { isBlockingReview } from "../findings.ts";
import type { DocumentSubject } from "../frozen-subject.ts";
import { type Grant, type RevisionGrant, isPiReviewGrant } from "../grant.ts";
import { type LocalCheck, checkLocalQualification } from "../local.ts";
import { canonicalJson } from "../request.ts";
import { type ReviewResult, reviewEvent, runReview } from "../review.ts";
import { projectRounds, reviewEventDigest, revisionRoundPaths } from "../revision/projection/index.ts";
import { type Checked, REVIEW_THINKING } from "../runtime/index.ts";
import type { Running, Spawner } from "../scopes.ts";
import type { TaskShow, TasksCli } from "../tasks-cli.ts";
import { digestFiles } from "../userfiles.ts";
import { type Verdict, decideDocumentVerdict } from "../verdict.ts";
import { runWorker } from "../worker.ts";
import { type SealedInput, freezeInput, recheckInput } from "./input.ts";
import {
	PROMPT_HEADROOM,
	type SettledClarificationContext,
	curationBrief,
	curationCriticPacket,
	curationPacket,
	curationRevisionBrief,
	promptFits,
} from "./prompts.ts";
import { type Problem, type ProposalRecord, proposalDocument, readProposal } from "./proposal.ts";
import { renderProposal } from "./render.ts";
import { parseRecordSet } from "./request.ts";

/** What the reviewer is told band observed: a review runs only on a settled worker's valid proposal. */
const REVIEWED = { worker: "settled", validation: "valid" };
const ABSENT: Problem = { record: null, path: "$", detail: "the reply holds no band-proposal block" };
const OPERATIONS = ["set", "note", "depend", "create", "drop"] as const;

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The granted reviewer of a document kind: always a Pi reviewer, since its grant admits only local models. */
function reviewerOf(grant: Grant): ModelPolicy {
	if (!isPiReviewGrant(grant)) throw new Error("a document kind is reviewed only by a granted local Pi reviewer");
	return grant.reviewer;
}

/** Whether `prompt` fits the role's qualified context window with its headroom and output tokens (spec §5). */
function fit(
	i: { model: ModelPolicy; piVersion: string; tools: readonly string[]; thinking: string },
	prompt: string,
	check: string,
): Checked<null> {
	const pin = checkLocalQualification(i);
	if (!pin.ok) return { ok: false, check: pin.check, detail: pin.detail };
	if (promptFits(prompt, pin.q)) return { ok: true, value: null };
	return {
		ok: false,
		check,
		detail: `${i.model.id}: ${Buffer.byteLength(prompt, "utf8")} prompt bytes, ${PROMPT_HEADROOM} bytes of headroom and ${pin.q.maxTokens} output tokens exceed the qualified context window of ${pin.q.contextWindow}`,
	};
}

/**
 * Before the claim: reads the request's block, freezes the named records into `<attempt>/input.json`, logs `input`,
 * and checks that the worker's brief and a packet with no proposal fit their roles. A refusal leaves the request unused.
 */
export async function prepareDocument(i: {
	attempt: Attempt;
	kind: DocumentKind;
	grant: Grant;
	piVersion: string;
	tasks: TasksCli;
	trackerDir: string;
	project: string;
	task: TaskShow["task"];
	requestId: string | null;
	rubric: string;
}): Promise<Checked<SealedInput>> {
	const set = parseRecordSet(i.task.body, i.task.id, {
		maxTargets: i.kind.input.maxTargets,
		maxRecords: i.kind.input.maxRecords,
	});
	if (!set.ok) return set;
	const sealed = await freezeInput({
		dir: i.attempt.dir,
		tasks: i.tasks,
		trackerDir: i.trackerDir,
		project: i.project,
		request: { ref: i.task.id, id: i.requestId },
		set: set.value,
		maxBytes: i.kind.input.maxBytes,
	});
	if (!sealed.ok) return sealed;
	const { input, bytes, digest } = sealed.value;
	i.attempt.log.append("input", {
		digest,
		bytes: bytes.length,
		targets: input.targets,
		context: input.context,
		revisions: Object.fromEntries(input.records.map((r) => [r.id, r.revision])),
	});
	const { goal, acceptance } = goalAndAcceptance(i.task);
	const producerRole =
		i.grant.procedure === "document-revision/1"
			? i.grant.revision.producer.role
			: documentProducerOf(i.kind).role.instructions;
	const worker = fit(
		{ model: i.grant.worker, piVersion: i.piVersion, tools: i.grant.tools, thinking: i.grant.worker.thinking },
		curationBrief({
			taskId: i.task.id,
			role: producerRole,
			goal,
			acceptance,
			input: bytes,
		}),
		"worker-prompt-too-large",
	);
	if (!worker.ok) return worker;
	// A request whose review could never fit must not use up its one attempt.
	const minReviewPrompt =
		isRevisionKind(i.kind) && i.grant.procedure === "document-revision/1"
			? curationCriticPacket({
					role: i.grant.revision.reviewer.role,
					rubric: i.rubric,
					round: 1,
					allowClarification: i.kind.consult === "review-clarification",
					goal,
					acceptance,
					input: bytes,
					document: null,
					status: REVIEWED,
				})
			: curationPacket({ rubric: i.rubric, goal, acceptance, input: bytes, document: null, status: REVIEWED });
	const review = fit(
		{ model: reviewerOf(i.grant), piVersion: i.piVersion, tools: [], thinking: REVIEW_THINKING },
		minReviewPrompt,
		"review-prompt-too-large",
	);
	if (!review.ok) return review;
	return sealed;
}

const counts = (r: ProposalRecord) =>
	Object.fromEntries(OPERATIONS.map((op) => [op, r.operations.filter((o) => o.op === op).length]));

/** After the claim: the worker, its proposal, the bound review, the recheck and the verdict, in that order. */
export async function documentAttempt(i: {
	attempt: Attempt;
	kind: DocumentKind;
	grant: Grant;
	piVersion: string;
	pi: string;
	sealed: SealedInput;
	task: TaskShow["task"];
	source: SourceId;
	trackerDir: string;
	rubricPath: string;
	spawner: Spawner;
	env: Record<string, string>;
	userFiles: string[];
	graceMs: number;
	checkClaim: () => Promise<void>;
	signal: AbortSignal;
}): Promise<{ ended: string; exitCode: 0 | 130; verdict: Verdict; next: string }> {
	const a = i.attempt;
	const { goal, acceptance } = goalAndAcceptance(i.task);
	// What the worker reads is exactly what was frozen: no tools, no context files, an empty directory.
	const work = join(a.dir, "work");
	mkdirSync(work);
	const {
		session: sr,
		localAfter,
		configChanges,
	} = await runWorker({
		attempt: a,
		spawner: i.spawner,
		pi: i.pi,
		piVersion: i.piVersion,
		graceMs: i.graceMs,
		signal: i.signal,
		grant: i.grant,
		cwd: work,
		brief: curationBrief({
			taskId: i.task.id,
			role: documentProducerOf(i.kind).role.instructions,
			goal,
			acceptance,
			input: i.sealed.bytes,
		}),
		env: i.env,
		extraArgs: ["--no-mcp", "--no-context-files"],
		contextFiles: [],
		userFiles: i.userFiles,
		endedFields: async () => ({}),
	});
	if (sr.summary !== null) sealFile(a.dir, "worker-reply.md", Buffer.from(sr.summary, "utf8"));

	const read = readProposal(sr.summary, i.sealed.input);
	a.log.append(
		"validation",
		read.state === "valid"
			? {
					ok: true,
					problems: [],
					inputDigest: i.sealed.digest,
					records: i.sealed.input.targets.map((id) => {
						const r = read.proposal.records.find((p) => p.id === id) as ProposalRecord;
						return { id, verdict: r.verdict, operations: counts(r) };
					}),
				}
			: { ok: false, problems: read.state === "invalid" ? read.problems : [ABSENT], inputDigest: i.sealed.digest },
	);
	let subject: DocumentSubject | null = null;
	if (read.state === "valid") {
		const document = proposalDocument({ attempt: a.id, sealed: i.sealed, proposal: read.proposal });
		const digest = sealFile(a.dir, "proposal.json", Buffer.from(`${canonicalJson(document)}\n`, "utf8"));
		writeFileSync(join(a.dir, "proposal.md"), renderProposal(document));
		subject = { kind: "document", attempt: a.id, format: i.kind.format, inputDigest: i.sealed.digest, digest };
		a.log.append("artifact", { subject, path: "proposal.json", inputPath: "input.json" });
	}

	let review: ReviewResult | null = null;
	// A worker whose leftovers could not be ended, or that did not settle, is not reviewed.
	if (subject && sr.stop === "settled" && !i.signal.aborted && !sr.exit.leftover && !sr.exit.stopError) {
		setState(a, "reviewing");
		review = await boundReview({ ...i, subject, goal, acceptance });
	}

	const recheck = recheckInput(i.sealed.input, i.trackerDir);
	a.log.append("input-recheck", { records: recheck });
	a.log.append("user-files", { phase: "after", digests: digestFiles(i.userFiles) });
	const cancelled = i.signal.aborted || sr.stop === "cancelled";
	const verdict = decideDocumentVerdict({
		proposal: read.state === "invalid" ? { state: "invalid", problems: read.problems.length } : { state: read.state },
		workerStop: sr.stop,
		review,
		reviewerModel: i.grant.reviewer.id,
		cancelled,
		leftovers: [sr.exit.leftover, review?.session?.exit.leftover].filter((l): l is string => Boolean(l)),
		providerConfigChanges: [
			...configChanges.map((change) => `worker ${change}`),
			...(review?.providerConfig?.changes ?? []).map((change) => `reviewer ${change}`),
		],
		localPostcheckFailures: [
			["worker", localAfter],
			["reviewer", review?.local.after ?? null],
		].flatMap(([role, check]) =>
			check && typeof check === "object" && !check.ok ? [`${role} ${check.check}: ${check.detail}`] : [],
		),
	});
	a.log.append("verdict", { ...verdict });
	const ended = cancelled
		? "cancelled"
		: sr.stop === "errored"
			? "runtime-failed"
			: sr.stop === "settled"
				? "completed"
				: "limit";
	return {
		ended,
		exitCode: ended === "cancelled" ? 130 : 0,
		verdict,
		next: documentNextStep(a.id, verdict.outcome, subject, recheck),
	};
}

/**
 * The review bound to what is retained (spec §7): the packet is built from the sealed files read back against the
 * subject, and the result is written as one `review` event only after both files verify again.
 */
async function boundReview(i: {
	attempt: Attempt;
	grant: Grant;
	piVersion: string;
	pi: string;
	subject: DocumentSubject;
	source: SourceId;
	goal: string;
	acceptance: string[];
	rubricPath: string;
	spawner: Spawner;
	env: Record<string, string>;
	graceMs: number;
	checkClaim: () => Promise<void>;
	signal: AbortSignal;
}): Promise<ReviewResult> {
	const a = i.attempt;
	const unstarted = (reason: string): ReviewResult => ({
		ok: false,
		reason,
		session: null,
		providerConfig: null,
		local: { before: null, after: null },
		effortLookup: { status: "not-applicable" },
	});
	const record = (result: ReviewResult, packet: Record<string, string> | null) => {
		a.log.append("review", reviewEvent(result, i.subject, { packet }));
		return result;
	};
	let prompt: string;
	let packet: Record<string, string>;
	try {
		const { input, document } = readDocument(a.dir, i.subject, i.source);
		const rubric = readFileSync(i.rubricPath);
		prompt = curationPacket({
			rubric: new TextDecoder("utf-8", { fatal: true }).decode(rubric),
			goal: i.goal,
			acceptance: i.acceptance,
			input,
			document,
			status: REVIEWED,
		});
		packet = {
			inputDigest: i.subject.inputDigest,
			digest: i.subject.digest,
			rubricDigest: sha(rubric),
			packetDigest: sha(prompt),
		};
	} catch (error) {
		return record(unstarted(`review evidence unreadable: ${message(error)}`), null);
	}
	// A truncated view cannot yield a bound review: no session starts for a packet over the reviewer's context.
	const fits = fit(
		{ model: reviewerOf(i.grant), piVersion: i.piVersion, tools: [], thinking: REVIEW_THINKING },
		prompt,
		"review-prompt-too-large",
	);
	if (!fits.ok) return record(unstarted(`${fits.check}: ${fits.detail}`), packet);
	const work = join(a.dir, "review-work");
	mkdirSync(work);
	const result = await runReview(a, i.spawner, {
		pi: i.pi,
		piVersion: i.piVersion,
		grant: i.grant,
		wsPath: work,
		env: i.env,
		prompt: () => prompt,
		checkClaim: i.checkClaim,
		tools: [],
		lookupEffort: null,
		startedFields: { subject: i.subject, packet },
		graceMs: i.graceMs,
		signal: i.signal,
	});
	try {
		readDocument(a.dir, i.subject, i.source);
	} catch {
		// A review of bytes no longer retained has no references a decision could name.
		const { session, providerConfig, local, effortLookup } = result;
		return record({ ok: false, reason: "review coverage stale", session, providerConfig, local, effortLookup }, packet);
	}
	return record(result, packet);
}

class RevisionLaunchRefusedError extends Error {
	readonly check: string;
	constructor(check: string, detail: string) {
		super(`${check}: ${detail}`);
		this.check = check;
	}
}

export type RevisionAttemptInput = {
	attempt: Attempt;
	kind: RevisionDocumentKind;
	grant: Grant & { procedure: "document-revision/1"; revision: RevisionGrant };
	admission: AdmissionStore;
	reservation: ReservationRef;
	recheckGrant: () => boolean;
	piVersion: string;
	pi: string;
	sealed: SealedInput;
	task: TaskShow["task"];
	source: SourceId;
	trackerDir: string;
	rubricPath: string;
	spawner: Spawner;
	env: Record<string, string>;
	userFiles: string[];
	graceMs: number;
	checkClaim: () => Promise<void>;
	signal: AbortSignal;
	now?: () => number;
	settledClarification?: SettledClarificationContext | null;
};

export type RevisionAttemptOutcome =
	| {
			kind: "terminal";
			ended: string;
			exitCode: 0 | 130;
			verdict: Verdict;
			next: string;
			selectedSubject: DocumentSubject | null;
	  }
	| {
			kind: "waiting";
			round: 1;
			subject: DocumentSubject;
			reviewEvent: BandEvent;
			reviewDigest: string;
			participant: string;
			criticSessionId: string;
			questionRoute: string;
			clarificationPrompt: string;
			deadlineMs: number;
	  };

/**
 * Bounded two-round producer + critic driver for `document-revision/1`.
 * Does not own the tracker claim, question publication or final settlement.
 */
export async function revisionDocumentAttempt(i: RevisionAttemptInput): Promise<RevisionAttemptOutcome> {
	const a = i.attempt;
	const now = i.now ?? (() => Date.now());
	const rev = i.grant.revision;
	const { goal, acceptance } = goalAndAcceptance(i.task);

	const isReservationCancelled = (): boolean => {
		const snap = readAdmission(i.admission);
		if (!snap.ok) return false;
		return snap.value.reservations.get(a.id)?.cancel !== null;
	};

	const snap0 = admissionValue(readAdmission(i.admission));
	const held0 = snap0.reservations.get(a.id);
	if (!held0?.revision) throw new Error("missing revision reservation in admission journal");
	const deadlineMs = held0.revision.deadlineMs;

	const initialProj = projectRounds(a.log.read().events, a.id);
	if (!initialProj.ok) throw new Error(`${initialProj.check}: ${initialProj.detail}`);
	const existingR1 = initialProj.rounds.find((r) => r.round === 1);
	const startRound: 1 | 2 =
		existingR1?.artifact && existingR1.reviewState === "reviewed" && existingR1.blockingReview ? 2 : 1;

	const leftovers: string[] = [];
	const configChangesAll: string[] = [];
	const postcheckFailuresAll: string[] = [];

	// Include any historical drift/leftovers from round 1 when resuming into round 2:
	if (startRound === 2) {
		const priorEvents = a.log.read().events;
		for (const ev of priorEvents.filter((e) => e.type === "runtime-ended")) {
			const exit = ev.exit as { leftover?: string } | undefined;
			if (exit?.leftover) leftovers.push(exit.leftover);
			const pc = ev.providerConfig as { changes?: string[] } | undefined;
			for (const ch of pc?.changes ?? []) configChangesAll.push(`worker ${ch}`);
			const after = (ev.local as { after?: LocalCheck | null } | undefined)?.after;
			if (after && !after.ok) postcheckFailuresAll.push(`worker ${after.check}: ${after.detail}`);
		}
		for (const ev of priorEvents.filter((e) => e.type === "review")) {
			const pc = ev.providerConfig as { changes?: string[] } | undefined;
			for (const ch of pc?.changes ?? []) configChangesAll.push(`reviewer ${ch}`);
			const after = (ev.local as { after?: LocalCheck | null } | undefined)?.after;
			if (after && !after.ok) postcheckFailuresAll.push(`reviewer ${after.check}: ${after.detail}`);
		}
	}

	const finalizeTerminal = (opts: {
		ended: string;
		verdict: Verdict;
	}): Extract<RevisionAttemptOutcome, { kind: "terminal" }> => {
		const recheck = recheckInput(i.sealed.input, i.trackerDir);
		a.log.append("input-recheck", { records: recheck });
		a.log.append("user-files", { phase: "after", digests: digestFiles(i.userFiles) });
		a.log.append("verdict", { ...opts.verdict });
		const proj = projectRounds(a.log.read().events, a.id);
		const selectedSubject = proj.ok ? proj.selectedSubject : null;
		const next = documentNextStep(
			a.id,
			opts.verdict.outcome,
			selectedSubject,
			recheck,
			proj.ok
				? {
						proposalPath: proj.selected?.artifact?.mdPath,
						selectedRound: proj.selected?.round ?? null,
						unreviewed: proj.unreviewed,
						laterInterruption: proj.laterInterruption,
					}
				: {},
		);
		return {
			kind: "terminal",
			ended: opts.ended,
			exitCode: opts.ended === "cancelled" ? 130 : 0,
			verdict: opts.verdict,
			next,
			selectedSubject,
		};
	};

	const buildLimitTerminal = (
		reason: string,
		hadProposalCheck: boolean,
	): Extract<RevisionAttemptOutcome, { kind: "terminal" }> => {
		const cancelled = i.signal.aborted || isReservationCancelled() || reason.includes("admission-cancelled");
		const judges = hadProposalCheck ? ["proposal checks (observed, band)"] : [];
		const reasons = [
			...(configChangesAll.length ? [`provider configuration changed: ${configChangesAll.join("; ")}`] : []),
			...(postcheckFailuresAll.length
				? [`local model observation after the session: ${postcheckFailuresAll.join("; ")}`]
				: []),
			...(leftovers.length ? [`processes left running: ${leftovers.join("; ")}`] : []),
			...(cancelled ? ["cancelled"] : [reason]),
		];
		return finalizeTerminal({
			ended: cancelled ? "cancelled" : "limit",
			verdict: { outcome: "not-passed", reasons, judges },
		});
	};

	for (const round of (startRound === 1 ? [1, 2] : [2]) as (1 | 2)[]) {
		const paths = revisionRoundPaths(a.dir, round);
		const producerRoleDigest = sha(rev.producer.role);
		const criticRoleDigest = sha(rev.reviewer.role);

		let brief: string;
		let r1ContextForRound2: {
			subject: DocumentSubject;
			reviewDigest: string;
			findings: { id: string; finding: import("../findings.ts").Finding }[];
			unverified: { id: string; item: import("../findings.ts").Unverified }[];
		} | null = null;

		if (round === 1) {
			brief = curationBrief({
				taskId: i.task.id,
				role: rev.producer.role,
				goal,
				acceptance,
				input: i.sealed.bytes,
			});
		} else {
			const proj = projectRounds(a.log.read().events, a.id);
			const r1 = proj.ok ? proj.rounds.find((r) => r.round === 1) : null;
			if (!proj.ok || !r1?.artifact || r1.reviewState !== "reviewed" || !r1.reviewDigest) {
				return buildLimitTerminal("round-1 verified evidence unavailable for round 2", true);
			}
			let prevBytes: { input: Buffer; document: Buffer };
			try {
				prevBytes = readDocument(a.dir, r1.artifact.subject, i.source, {
					requestId: i.sealed.input.request.id,
					revision: { round: 1 },
				});
			} catch (error) {
				return buildLimitTerminal(`round-1 sealed bytes unreadable: ${message(error)}`, true);
			}
			r1ContextForRound2 = {
				subject: r1.artifact.subject,
				reviewDigest: r1.reviewDigest,
				findings: r1.findings,
				unverified: r1.unverified,
			};
			brief = curationRevisionBrief({
				taskId: i.task.id,
				role: rev.producer.role,
				goal,
				acceptance,
				input: prevBytes.input,
				inputDigest: i.sealed.digest,
				previousDocument: prevBytes.document,
				previousDigest: r1.artifact.subject.digest,
				previousReview: {
					reviewDigest: r1.reviewDigest,
					participant: rev.reviewer.name,
					findings: r1.findings,
					unverified: r1.unverified,
				},
				clarification: i.settledClarification ?? null,
			});
		}

		// Exact prompt fit before producer dispatch
		const producerFit = fit(
			{
				model: rev.producer.model,
				piVersion: i.piVersion,
				tools: [],
				thinking: rev.producer.model.thinking,
			},
			brief,
			"worker-prompt-too-large",
		);
		if (!producerFit.ok) {
			a.log.append("prompt-fit-refused", {
				round,
				participant: rev.producer.name,
				check: producerFit.check,
				detail: producerFit.detail,
			});
			return buildLimitTerminal(`${producerFit.check}: ${producerFit.detail}`, round === 2);
		}

		const nowBeforeProducer = now();
		const remainingProducerMs = deadlineMs - nowBeforeProducer;
		if (remainingProducerMs <= 0) {
			a.log.append("deadline-exhausted", {
				round,
				participant: rev.producer.name,
				deadlineMs,
				nowMs: nowBeforeProducer,
			});
			return buildLimitTerminal("revision deadline elapsed", round === 2);
		}
		if (i.signal.aborted || isReservationCancelled()) {
			return buildLimitTerminal("admission-cancelled: cancelled before launch", round === 2);
		}

		mkdirSync(paths.workDir, { recursive: true });
		const producerUnit = revisionUnitName(a.id, "producer", round);
		const producerLaunchRef = { reservation: i.reservation, unit: producerUnit };
		const producerWallMs = Math.min(rev.producer.budget.wallSeconds * 1000, remainingProducerMs);

		let producerConsumed = false;
		let workerOut: Awaited<ReturnType<typeof runWorker>>;
		try {
			workerOut = await runWorker({
				attempt: a,
				spawner: i.spawner,
				pi: i.pi,
				piVersion: i.piVersion,
				graceMs: i.graceMs,
				signal: i.signal,
				grant: i.grant,
				cwd: paths.workDir,
				brief,
				env: i.env,
				extraArgs: ["--no-mcp", "--no-context-files"],
				contextFiles: [],
				userFiles: i.userFiles,
				revision: {
					round,
					participant: rev.producer.name,
					roleDigest: producerRoleDigest,
					agentDir: paths.agentDir,
					sessionDir: paths.workerSessionDir,
					expectedUnit: producerUnit,
					wallMs: producerWallMs,
					skipUserFilesBefore: round === 2,
					launchRef: producerLaunchRef,
					admitAndSpawn: (spawnScope) => {
						const snap = admissionValue(readAdmission(i.admission));
						const res = consumeRevisionLaunch(i.admission, snap, {
							ref: i.reservation,
							round,
							slot: "producer",
							participant: rev.producer.name,
							unit: producerUnit,
							promptDigest: sha(brief),
							nowMs: now(),
							signal: i.signal,
							recheckGrant: i.recheckGrant,
							spawn: () => spawnScope(),
						});
						if (!res.ok) throw new RevisionLaunchRefusedError(res.check, res.detail);
						producerConsumed = true;
						return res.value.spawned;
					},
				},
				endedFields: async () => ({}),
			});
		} catch (error) {
			if (error instanceof RevisionLaunchRefusedError && !producerConsumed) {
				return buildLimitTerminal(error.message, round === 2);
			}
			throw error;
		}

		const { session: sr, localAfter, configChanges } = workerOut;
		if (sr.exit.leftover) leftovers.push(sr.exit.leftover);
		for (const ch of configChanges) configChangesAll.push(`worker ${ch}`);
		if (localAfter && !localAfter.ok) postcheckFailuresAll.push(`worker ${localAfter.check}: ${localAfter.detail}`);

		const lastRuntimeEnded = a.log.read().events.findLast((e) => e.type === "runtime-ended");
		const producerExitKnown =
			(Number.isInteger(sr.exit.code) || typeof sr.exit.signal === "string") &&
			!sr.exit.error &&
			!sr.exit.stopError &&
			!sr.exit.leftover;
		const producerUsageKnown =
			sr.usageComplete === true &&
			typeof sr.usage?.tokens === "number" &&
			Number.isSafeInteger(sr.usage.tokens) &&
			sr.usage.tokens >= 0;
		const producerCancelled = i.signal.aborted || sr.stop === "cancelled" || isReservationCancelled();
		const producerUsable =
			!producerCancelled &&
			sr.stop === "settled" &&
			producerExitKnown &&
			producerUsageKnown &&
			localAfter?.ok !== false &&
			configChanges.length === 0;

		if (producerConsumed && producerExitKnown) {
			admissionValue(
				drainRevisionLaunch(i.admission, admissionValue(readAdmission(i.admission)), {
					ref: i.reservation,
					round,
					slot: "producer",
					participant: rev.producer.name,
					unit: producerUnit,
					evidence: {
						record: `attempt:${a.id}:runtime-ended:${round}`,
						digest: evidenceDigest(lastRuntimeEnded ?? { round }),
					},
					launchKnown: true,
					exitKnown: producerExitKnown,
					usageKnown: producerUsageKnown,
					tokens: producerUsageKnown ? (sr.usage?.tokens ?? 0) : null,
					usable: producerUsable,
				}),
			);
		}

		// Retain raw reply as evidence even after cancellation or stop, without sealing an authoritative proposal!
		if (sr.summary !== null) sealFile(a.dir, paths.workerReplyName, Buffer.from(sr.summary, "utf8"));

		if (!producerUsable) {
			const verdict = decideDocumentVerdict({
				proposal: { state: "absent" },
				workerStop: producerCancelled ? "cancelled" : sr.stop,
				review: null,
				reviewerModel: rev.reviewer.model.id,
				cancelled: producerCancelled,
				leftovers,
				providerConfigChanges: configChangesAll,
				localPostcheckFailures: postcheckFailuresAll,
			});
			// Unconfirmed exit/usage or a failed/cancelled round 2 must never return incomplete with empty reasons!
			const unusableReason = !producerExitKnown
				? "worker exit unconfirmed"
				: !producerUsageKnown
					? "worker usage incomplete"
					: `round ${round} producer stopped: ${sr.stop}`;
			const finalVerdict: Verdict =
				verdict.outcome !== "not-passed" && (round === 2 || !producerExitKnown || !producerUsageKnown)
					? {
							outcome: "not-passed",
							reasons: verdict.reasons.length ? verdict.reasons : [unusableReason],
							judges: verdict.judges,
						}
					: verdict;
			const ended = producerCancelled
				? "cancelled"
				: sr.stop === "errored"
					? "runtime-failed"
					: sr.stop === "settled"
						? "completed"
						: "limit";
			return finalizeTerminal({ ended, verdict: finalVerdict });
		}

		const read = readProposal(sr.summary, i.sealed.input);
		a.log.append(
			"validation",
			read.state === "valid"
				? {
						round,
						participant: rev.producer.name,
						ok: true,
						problems: [],
						inputDigest: i.sealed.digest,
						records: i.sealed.input.targets.map((id) => {
							const r = read.proposal.records.find((p) => p.id === id) as ProposalRecord;
							return { id, verdict: r.verdict, operations: counts(r) };
						}),
					}
				: {
						round,
						participant: rev.producer.name,
						ok: false,
						problems: read.state === "invalid" ? read.problems : [ABSENT],
						inputDigest: i.sealed.digest,
					},
		);

		if (read.state !== "valid") {
			const verdict = decideDocumentVerdict({
				proposal: read.state === "invalid" ? { state: "invalid", problems: read.problems.length } : { state: "absent" },
				workerStop: sr.stop,
				review: null,
				reviewerModel: rev.reviewer.model.id,
				cancelled: false,
				leftovers,
				providerConfigChanges: configChangesAll,
				localPostcheckFailures: postcheckFailuresAll,
			});
			return finalizeTerminal({ ended: "completed", verdict });
		}

		const revisionExpectation =
			round === 1
				? ({ round: 1 } as const)
				: ({
						round: 2,
						previousDigest: r1ContextForRound2?.subject.digest ?? "",
						previousReviewDigest: r1ContextForRound2?.reviewDigest ?? "",
					} as const);
		const doc = proposalDocument({
			attempt: a.id,
			sealed: i.sealed,
			proposal: read.proposal,
			revision: revisionExpectation,
		});
		const docDigest = sealFile(a.dir, paths.jsonName, Buffer.from(`${canonicalJson(doc)}\n`, "utf8"));
		writeFileSync(join(a.dir, paths.mdName), renderProposal(doc));
		const subject: DocumentSubject = {
			kind: "document",
			attempt: a.id,
			format: i.kind.format,
			inputDigest: i.sealed.digest,
			digest: docDigest,
		};
		a.log.append("artifact", {
			round,
			subject,
			path: paths.jsonName,
			mdPath: paths.mdName,
			inputPath: "input.json",
			...(round === 2
				? {
						previousDigest: revisionExpectation.previousDigest,
						previousReviewDigest: revisionExpectation.previousReviewDigest,
					}
				: {}),
		});

		// Build and fit-check critic packet from verified sealed bytes
		let criticPrompt: string;
		let packet: Record<string, string>;
		try {
			const { input: verifiedInput, document: verifiedDoc } = readDocument(a.dir, subject, i.source, {
				requestId: i.sealed.input.request.id,
				revision: revisionExpectation,
			});
			const rubricBytes = readFileSync(i.rubricPath);
			criticPrompt = curationCriticPacket({
				role: rev.reviewer.role,
				rubric: new TextDecoder("utf-8", { fatal: true }).decode(rubricBytes),
				round,
				allowClarification: round === 1 && rev.consult === "review-clarification",
				goal,
				acceptance,
				input: verifiedInput,
				document: verifiedDoc,
				status: REVIEWED,
				previous: r1ContextForRound2
					? {
							proposalDigest: r1ContextForRound2.subject.digest,
							reviewDigest: r1ContextForRound2.reviewDigest,
							findings: r1ContextForRound2.findings,
							unverified: r1ContextForRound2.unverified,
						}
					: null,
				clarification: round === 2 ? (i.settledClarification ?? null) : null,
			});
			packet = {
				inputDigest: subject.inputDigest,
				digest: subject.digest,
				rubricDigest: sha(rubricBytes),
				roleDigest: criticRoleDigest,
				packetDigest: sha(criticPrompt),
			};
			sealFile(a.dir, paths.reviewPacketName, Buffer.from(criticPrompt, "utf8"));
		} catch (error) {
			return buildLimitTerminal(`review evidence unreadable: ${message(error)}`, true);
		}

		const criticFit = fit(
			{ model: rev.reviewer.model, piVersion: i.piVersion, tools: [], thinking: REVIEW_THINKING },
			criticPrompt,
			"review-prompt-too-large",
		);
		if (!criticFit.ok) {
			a.log.append("prompt-fit-refused", {
				round,
				participant: rev.reviewer.name,
				check: criticFit.check,
				detail: criticFit.detail,
			});
			return buildLimitTerminal(`${criticFit.check}: ${criticFit.detail}`, true);
		}

		const nowBeforeCritic = now();
		const remainingCriticMs = deadlineMs - nowBeforeCritic;
		if (remainingCriticMs <= 0) {
			a.log.append("deadline-exhausted", { round, participant: rev.reviewer.name, deadlineMs, nowMs: nowBeforeCritic });
			return buildLimitTerminal("revision deadline elapsed", true);
		}
		if (i.signal.aborted || isReservationCancelled()) {
			return buildLimitTerminal("admission-cancelled: cancelled before review launch", true);
		}

		setState(a, "reviewing");
		mkdirSync(paths.reviewWorkDir, { recursive: true });
		const criticUnit = revisionUnitName(a.id, "reviewer", round);
		const criticLaunchRef = { reservation: i.reservation, unit: criticUnit };
		const criticWallMs = Math.min(rev.reviewer.budget.wallSeconds * 1000, remainingCriticMs);

		let criticConsumed = false;
		let launchRefusal: RevisionLaunchRefusedError | null = null;
		const reviewRes = await runReview(a, i.spawner, {
			pi: i.pi,
			piVersion: i.piVersion,
			grant: i.grant,
			wsPath: paths.reviewWorkDir,
			env: i.env,
			prompt: () => criticPrompt,
			checkClaim: i.checkClaim,
			tools: [],
			lookupEffort: null,
			startedFields: {
				round,
				participant: rev.reviewer.name,
				launch: criticLaunchRef,
				subject,
				packet,
				roleDigest: criticRoleDigest,
				requestedModel: rev.reviewer.model.id,
			},
			revision: {
				agentDir: paths.reviewAgentDir,
				sessionDir: paths.reviewSessionDir,
				replyPath: join(a.dir, paths.reviewReplyName),
				expectedUnit: criticUnit,
				wallMs: criticWallMs,
				allowClarification: round === 1 && rev.consult === "review-clarification",
				admitAndSpawn: (spawnScope): Running => {
					const snap = admissionValue(readAdmission(i.admission));
					const res = consumeRevisionLaunch(i.admission, snap, {
						ref: i.reservation,
						round,
						slot: "reviewer",
						participant: rev.reviewer.name,
						unit: criticUnit,
						promptDigest: packet.packetDigest,
						nowMs: now(),
						signal: i.signal,
						recheckGrant: i.recheckGrant,
						spawn: () => spawnScope(),
					});
					if (!res.ok) {
						launchRefusal = new RevisionLaunchRefusedError(res.check, res.detail);
						throw launchRefusal;
					}
					criticConsumed = true;
					return res.value.spawned;
				},
			},
			graceMs: i.graceMs,
			signal: i.signal,
		});

		if (!criticConsumed && launchRefusal !== null) {
			return buildLimitTerminal((launchRefusal as RevisionLaunchRefusedError).message, true);
		}

		// Re-verify sealed bytes after review before recording bound review!
		let finalReview: ReviewResult = reviewRes;
		try {
			readDocument(a.dir, subject, i.source, {
				requestId: i.sealed.input.request.id,
				revision: revisionExpectation,
			});
		} catch {
			finalReview = {
				ok: false,
				reason: "review coverage stale",
				session: reviewRes.session,
				sessionId: reviewRes.sessionId,
				providerConfig: reviewRes.providerConfig,
				local: reviewRes.local,
				effortLookup: reviewRes.effortLookup,
			};
		}

		if (finalReview.session?.exit.leftover) leftovers.push(finalReview.session.exit.leftover);
		for (const ch of finalReview.providerConfig?.changes ?? []) configChangesAll.push(`reviewer ${ch}`);
		if (finalReview.local.after && !finalReview.local.after.ok)
			postcheckFailuresAll.push(`reviewer ${finalReview.local.after.check}: ${finalReview.local.after.detail}`);

		const criticExit = finalReview.session?.exit;
		const criticExitKnown = Boolean(
			criticExit &&
				(Number.isInteger(criticExit.code) || typeof criticExit.signal === "string") &&
				!criticExit.error &&
				!criticExit.stopError &&
				!criticExit.leftover,
		);
		const criticUsageKnown = Boolean(
			finalReview.session &&
				finalReview.session.usageComplete === true &&
				typeof finalReview.session.usage?.tokens === "number" &&
				Number.isSafeInteger(finalReview.session.usage.tokens) &&
				finalReview.session.usage.tokens >= 0,
		);
		const criticCancelled = i.signal.aborted || finalReview.session?.stop === "cancelled" || isReservationCancelled();
		const criticPostcheckOk =
			(finalReview.providerConfig?.changes.length ?? 0) === 0 && finalReview.local.after?.ok !== false;
		const criticUsable = !criticCancelled && finalReview.ok && criticExitKnown && criticUsageKnown && criticPostcheckOk;

		if (finalReview.ok && !criticUsable) {
			const unusableReason = criticCancelled
				? "cancelled"
				: !criticExitKnown
					? "reviewer exit unconfirmed"
					: !criticUsageKnown
						? "reviewer usage incomplete"
						: "reviewer postcheck failed";
			finalReview = {
				ok: false,
				reason: unusableReason,
				session: reviewRes.session,
				sessionId: reviewRes.sessionId,
				providerConfig: reviewRes.providerConfig,
				local: reviewRes.local,
				effortLookup: reviewRes.effortLookup,
			};
		}

		const loggedReview = a.log.append(
			"review",
			reviewEvent(finalReview, subject, {
				round,
				participant: rev.reviewer.name,
				launch: criticLaunchRef,
				packet,
				roleDigest: criticRoleDigest,
				requestedModel: rev.reviewer.model.id,
				sessionId: finalReview.sessionId ?? null,
				...(finalReview.ok && finalReview.clarification !== undefined ? { clarificationRequested: true } : {}),
			}),
		);

		if (criticConsumed && criticExitKnown) {
			admissionValue(
				drainRevisionLaunch(i.admission, admissionValue(readAdmission(i.admission)), {
					ref: i.reservation,
					round,
					slot: "reviewer",
					participant: rev.reviewer.name,
					unit: criticUnit,
					evidence: {
						record: `attempt:${a.id}:review:${round}`,
						digest: reviewEventDigest(loggedReview),
					},
					launchKnown: finalReview.session !== null,
					exitKnown: criticExitKnown,
					usageKnown: criticUsageKnown,
					tokens: criticUsageKnown ? (finalReview.session?.usage?.tokens ?? 0) : null,
					usable: criticUsable,
				}),
			);
		}

		// Malformed/failed/stale review, cancellation, leftover, or drift stops immediately without starting another participant!
		if (!criticUsable || !finalReview.ok) {
			const verdict = decideDocumentVerdict({
				proposal: { state: "valid" },
				workerStop: sr.stop,
				review: finalReview,
				reviewerModel: rev.reviewer.model.id,
				cancelled: criticCancelled,
				leftovers,
				providerConfigChanges: configChangesAll,
				localPostcheckFailures: postcheckFailuresAll,
			});
			return finalizeTerminal({
				ended: criticCancelled ? "cancelled" : "completed",
				verdict,
			});
		}

		const blocking = isBlockingReview(finalReview);
		if (!blocking) {
			const verdict = decideDocumentVerdict({
				proposal: { state: "valid" },
				workerStop: sr.stop,
				review: finalReview,
				reviewerModel: rev.reviewer.model.id,
				cancelled: false,
				leftovers,
				providerConfigChanges: configChangesAll,
				localPostcheckFailures: postcheckFailuresAll,
			});
			return finalizeTerminal({ ended: "completed", verdict });
		}

		// Blocking review in round 1: yield waiting if clarification requested, otherwise loop to round 2!
		if (round === 1) {
			if (finalReview.clarification !== undefined) {
				const observedId = finalReview.sessionId ?? null;
				if (!observedId || !rev.questionRoute) {
					return buildLimitTerminal("clarification lacks observed critic session identity or granted route", true);
				}
				return {
					kind: "waiting",
					round: 1,
					subject,
					reviewEvent: loggedReview,
					reviewDigest: reviewEventDigest(loggedReview),
					participant: rev.reviewer.name,
					criticSessionId: observedId,
					questionRoute: rev.questionRoute,
					clarificationPrompt: finalReview.clarification,
					deadlineMs,
				};
			}
			continue;
		}

		// Blocking review in round 2: terminal not-passed!
		const verdict = decideDocumentVerdict({
			proposal: { state: "valid" },
			workerStop: sr.stop,
			review: finalReview,
			reviewerModel: rev.reviewer.model.id,
			cancelled: false,
			leftovers,
			providerConfigChanges: configChangesAll,
			localPostcheckFailures: postcheckFailuresAll,
		});
		return finalizeTerminal({ ended: "completed", verdict });
	}

	return buildLimitTerminal("revision rounds exhausted without terminal verdict", true);
}
