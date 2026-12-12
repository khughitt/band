import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instructionMarker } from "./adapters/tasks/brief.ts";
import type { DiffShape } from "./adapters/tasks/change.ts";
import { type ProviderConfig, observeProviderConfig, providerConfigChanges } from "./agent-dir.ts";
import type { Attempt } from "./attempts.ts";
import { parseClarificationPrompt } from "./conversation/index.ts";
import type { CodeSubject, Subject } from "./frozen-subject.ts";
import { type Grant, isPiReviewGrant } from "./grant.ts";
import { type LocalEvidence, checkLocalQualification, isLocal } from "./local.ts";
import { canonicalJson } from "./request.ts";
import type { EffortLookup, lookupReviewerEffort } from "./reviewer-effort/index.ts";
import {
	type Checked,
	type Evidence,
	type Launch,
	type Packet,
	REVIEW_THINKING,
	type ReviewLaunchWindow,
	type ReviewRunner,
	type SessionResult,
	type SessionStop,
	type Snapshot,
	type Verified,
	checkStagedPiRuntime,
	preparePiReviewer,
	prepareReviewSnapshot,
	requireSealedReviewSnapshot,
	reviewFundingStamp,
	reviewMeasures,
	reviewRouteStamp,
	reviewWallRemaining,
	runDefaultPiReview,
	startClaudeReview,
	startCodexReview,
	startPiReview,
} from "./runtime/index.ts";
import type { Exit, Running, Spawner } from "./scopes.ts";
import { LEVELS, type Level } from "./severity.ts";

export interface Finding {
	severity: Level;
	file: string;
	line: number | null;
	summary: string;
	fix: string;
}
export interface Unverified {
	requirement: string;
	evidence: string;
}
export function isBlockingReview(r: { findings: readonly Finding[]; unverified: readonly Unverified[] }): boolean {
	return r.findings.some((f) => f.severity === "P1" || f.severity === "P2") || r.unverified.length > 0;
}

type ReviewOutcome =
	| {
			ok: true;
			findings: Finding[];
			unverified: Unverified[];
			verdict: string;
			clarification?: string;
			session: SessionResult;
			sessionId?: string | null;
	  }
	| { ok: false; reason: string; session: SessionResult | null; sessionId?: string | null };
/** The provider configuration band left in the review agent directory and found after; null if never prepared. */
export type ReviewProviderConfig = { before: ProviderConfig; after: ProviderConfig; changes: string[] } | null;
export type ReviewResult = ReviewOutcome & {
	providerConfig: ReviewProviderConfig;
	local: LocalEvidence;
	effortLookup: EffortLookup;
	routed?: RoutedReview;
};

export function parseReview(
	text: string | null,
	options: { allowClarification?: boolean } = {},
):
	| { ok: true; findings: Finding[]; unverified: Unverified[]; verdict: string; clarification?: string }
	| { ok: false; detail: string } {
	if (!text) return { ok: false, detail: "no reply" };
	const blocks = [...text.matchAll(/```band-review\n([\s\S]*?)\n```/g)];
	if (blocks.length === 0) return { ok: false, detail: "no band-review block" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(blocks[blocks.length - 1][1]);
	} catch (e) {
		return { ok: false, detail: `block is not JSON: ${(e as Error).message}` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return { ok: false, detail: "block is not a JSON object" };
	const data = parsed as {
		findings?: unknown;
		unverified?: unknown;
		verdict?: unknown;
		clarification?: unknown;
	};
	if (!Array.isArray(data.findings) || !Array.isArray(data.unverified) || typeof data.verdict !== "string")
		return { ok: false, detail: "block lacks findings, unverified or verdict" };
	let clarification: string | undefined;
	if (Object.hasOwn(data, "clarification") && data.clarification !== undefined) {
		if (!options.allowClarification) {
			return { ok: false, detail: "clarification is not permitted on this review" };
		}
		if (data.clarification !== null) {
			try {
				clarification = parseClarificationPrompt(data.clarification);
			} catch (error) {
				return { ok: false, detail: `malformed clarification: ${(error as Error).message}` };
			}
		}
	}
	for (const item of data.findings as unknown[]) {
		if (typeof item !== "object" || item === null)
			return { ok: false, detail: `malformed finding ${JSON.stringify(item)}` };
		const f = item as Record<string, unknown>;
		if (
			!(LEVELS as readonly unknown[]).includes(f.severity) ||
			typeof f.file !== "string" ||
			typeof f.summary !== "string" ||
			typeof f.fix !== "string" ||
			!(f.line === null || Number.isInteger(f.line))
		)
			return { ok: false, detail: `malformed finding ${JSON.stringify(f)}` };
	}
	for (const item of data.unverified as unknown[]) {
		if (typeof item !== "object" || item === null)
			return { ok: false, detail: `malformed unverified item ${JSON.stringify(item)}` };
		const u = item as Record<string, unknown>;
		if (typeof u.requirement !== "string" || u.requirement === "" || typeof u.evidence !== "string")
			return { ok: false, detail: `malformed unverified item ${JSON.stringify(u)}` };
	}
	return {
		ok: true,
		findings: data.findings as Finding[],
		unverified: data.unverified as Unverified[],
		verdict: data.verdict,
		...(clarification !== undefined ? { clarification } : {}),
	};
}

/**
 * The fields of the one `review` event: finding and unverified references bound to `subject`, the session's
 * measures and evidence. `bound` (a document's packet) follows the subject; route evidence is the caller's.
 */
export function reviewEvent(
	review: ReviewResult,
	subject: Subject | null,
	bound: Record<string, unknown> = {},
): Record<string, unknown> {
	const ref = (prefix: string, value: Record<string, unknown>) =>
		`${prefix}-${createHash("sha256")
			.update(canonicalJson({ subject, ...value }))
			.digest("hex")}`;
	return review.ok
		? {
				ok: true,
				subject,
				...bound,
				findingRefs: review.findings.map((finding, index) => ref("finding", { index, finding })),
				unverifiedRefs: review.unverified.map((unverified, index) => ref("unverified", { index, unverified })),
				findings: review.findings,
				unverified: review.unverified,
				verdict: review.verdict,
				usage: review.session.usage,
				usageComplete: review.session.usageComplete,
				assistantStopReason: review.session.assistantStopReason,
				overshoot: review.session.overshoot,
				providerConfig: review.providerConfig,
				local: review.local,
				effortLookup: review.effortLookup,
			}
		: {
				ok: false,
				subject,
				...bound,
				reason: review.reason,
				sessionId: review.sessionId,
				usage: review.session?.usage ?? null,
				usageComplete: review.session?.usageComplete ?? null,
				assistantStopReason: review.session?.assistantStopReason ?? null,
				overshoot: review.session?.overshoot ?? null,
				providerConfig: review.providerConfig,
				local: review.local,
				effortLookup: review.effortLookup,
			};
}

export interface ReviewStatus {
	worker: string;
	checks: string;
	uncommitted: boolean;
}

export const CHECKS_CEILING = "reached their ceiling";

/** How the checks ended, in words: a ceiling, a signal, an exit status, or checks that never ran (`null`). */
export function checksStatus(exit: Exit | null): string {
	if (exit === null) return "not run";
	if (exit.timedOut) return CHECKS_CEILING;
	if (exit.signal) return `signal ${exit.signal}`;
	return exit.code === null ? "no exit status" : `exit ${exit.code}`;
}

/** What band observed of the worker and the checks, for the reviewer to read the packet by. */
export function reviewStatus(i: { workerStop: SessionStop; checks: Exit; uncommitted: boolean }): ReviewStatus {
	return {
		worker: i.workerStop === "settled" ? "settled" : `stopped: ${i.workerStop}`,
		checks: checksStatus(i.checks),
		uncommitted: i.uncommitted,
	};
}

export function reviewPrompt(i: {
	subject?: CodeSubject;
	agentsMd: string | null;
	goal: string;
	acceptance: string[];
	diff: string;
	diffShape: DiffShape[];
	checkLog: string;
	rubric: string;
	status: ReviewStatus;
}): string {
	return [
		instructionMarker(i.goal, i.acceptance),
		"",
		i.rubric,
		"## The project's guide (AGENTS.md)",
		i.agentsMd ?? "(none)",
		"## Goal",
		i.goal,
		"## Acceptance",
		i.acceptance.length ? i.acceptance.map((a) => `- ${a}`).join("\n") : "(none stated beyond the goal)",
		"## Check log (observed by band)",
		"```text",
		i.checkLog.slice(-20_000),
		"```",
		"## Status (observed by band)",
		[
			`- worker: ${i.status.worker}`,
			`- checks: ${i.status.checks}`,
			`- uncommitted work: ${i.status.uncommitted ? "yes" : "no"}`,
		].join("\n"),
		"## Diff shape (observed by band)",
		"Lengths count Unicode characters, excluding the diff prefix and line ending. Binary line metrics are n/a; final-newline changes are n/a for binary, added, deleted or type-changed files. Lockfiles are identified by known file names only.",
		[
			"| Path | Lines added | Lines removed | Longest added line | Final newline | Lockfile (by name) |",
			"| --- | ---: | ---: | ---: | --- | --- |",
			...i.diffShape.map(
				(s) =>
					`| ${JSON.stringify(s.path).replaceAll("|", "\\|")} | ${s.added ?? "n/a"} | ${s.removed ?? "n/a"} | ${s.longestAddedLine ?? "n/a"} | ${s.finalNewline} | ${s.lockfile ? "yes" : "no"} |`,
			),
		].join("\n"),
		...(i.subject
			? [
					"## Whole deliverable against the review base",
					JSON.stringify(i.subject),
					"Review the whole output, including inherited defects; the repair delta from startCommit is not the acceptance packet.",
				]
			: []),
		i.subject ? "## Diff against the review base" : "## Diff against the branch point",
		"```diff",
		i.diff,
		"```",
	].join("\n\n");
}

/** Bind the exact rubric and optional profile bytes into the common, route-neutral packet. */
export function sealReviewPacket(
	input: Parameters<typeof reviewPrompt>[0],
	snapshot: Snapshot,
	rubricBytes: Buffer,
	profileBytes: Buffer | null,
	maxPacketBytes: number,
): Checked<Packet> {
	const fail = (detail: string): Checked<Packet> => ({ ok: false, check: "review-snapshot-refused", detail });
	const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
	try {
		const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const rubric = utf8.decode(rubricBytes);
		if (rubric !== input.rubric || sha(snapshot.indexText) !== snapshot.digest)
			return fail("rubric or snapshot index differs from its bound bytes");
		const index = JSON.parse(snapshot.indexText) as {
			tree: string;
			entries: { path: string; readPath?: string; sha256?: string }[];
		};
		if (input.subject && input.subject.tree !== index.tree)
			return fail("snapshot tree differs from the review subject");
		const guide = index.entries.find((entry) => entry.path === "AGENTS.md");
		let agentsMd: string | null = null;
		if (guide) {
			if (!guide.readPath || !/^files\/(?:[a-f0-9]{40}|[a-f0-9]{64})\.txt$/.test(guide.readPath))
				return fail("the review guide is not a readable file in the captured tree");
			const bytes = readFileSync(join(snapshot.root, guide.readPath));
			if (sha(bytes) !== guide.sha256) return fail("the review guide differs from the captured snapshot");
			agentsMd = utf8.decode(bytes);
		}
		const sections = [reviewPrompt({ ...input, rubric, agentsMd })];
		if (profileBytes !== null) sections.push("## Selected profile", utf8.decode(profileBytes));
		sections.push(
			"Read files using the index below. Pass the indexed read path to your file-read tool. If your tool requires an absolute path, join that read path to this session’s working directory. Cite the logical repository path in findings.",
			snapshot.indexText,
		);
		const bytes = Buffer.from(sections.join("\n\n"));
		if (!Number.isSafeInteger(maxPacketBytes) || bytes.length > maxPacketBytes)
			return fail("packet exceeds the qualified byte limit");
		return {
			ok: true,
			value: {
				bytes,
				digest: sha(bytes),
				rubricDigest: sha(rubricBytes),
				profileDigest: profileBytes === null ? null : sha(profileBytes),
				snapshot,
			},
		};
	} catch {
		return fail("snapshot guide, rubric or profile could not be read as UTF-8");
	}
}

export interface RevisionReviewOptions {
	agentDir: string;
	sessionDir: string;
	replyPath: string;
	expectedUnit: string;
	wallMs: number;
	allowClarification: boolean;
	admitAndSpawn: (spawnScope: () => Running) => Running;
}

interface ReviewInput {
	pi: string;
	piVersion: string;
	grant: Grant;
	wsPath: string;
	env: Record<string, string>;
	prompt: () => string;
	checkClaim: () => Promise<void>;
	/** The reviewer's tools: `REVIEW_TOOLS` for a code review, none for a document packet. */
	tools: readonly string[];
	/** The reviewer-effort assignment; null when the trial does not cover this review (`not-applicable`, level high). */
	lookupEffort: (() => ReturnType<typeof lookupReviewerEffort>) | null;
	/** Fields merged into the `review-started` event, such as a document's subject and packet. */
	startedFields?: Record<string, unknown>;
	revision?: RevisionReviewOptions;
	graceMs: number;
	signal?: AbortSignal;
}

/**
 * A separate session, another model family, the passed tools, no context files (docs/attempts.md#checks-and-review). Once the agent
 * directory is prepared, the result carries its initial and final provider configuration, including on refusal before launch
 * (docs/attempt-record.md#provider-configuration).
 */
export async function runReview(a: Attempt, spawner: Spawner, i: ReviewInput): Promise<ReviewResult> {
	const local: LocalEvidence = { before: null, after: null };
	let effortLookup: EffortLookup = { status: "not-attempted" };
	let prepared: ReturnType<typeof preparePiReviewer> | undefined;
	const finish = (outcome: ReviewOutcome): ReviewResult => {
		let providerConfig: ReviewProviderConfig = null;
		if (prepared) {
			const before = prepared.providerConfig;
			const after = observeProviderConfig(prepared.agentDir);
			providerConfig = { before, after, changes: providerConfigChanges(before, after) };
		}
		return { ...outcome, providerConfig, local, effortLookup };
	};
	const fail = (reason: string) => finish({ ok: false, reason, session: null });
	const grant = i.grant;
	if (!isPiReviewGrant(grant)) return fail("review-route-not-enabled");
	let prompt: string;
	try {
		prompt = i.prompt();
		await i.checkClaim();
		prepared = preparePiReviewer(
			a,
			grant.reviewer,
			i.revision ? { agentDir: i.revision.agentDir, sessionDir: i.revision.sessionDir } : undefined,
		);
	} catch (error) {
		return fail(`reviewer preparation: ${(error as Error).message}`);
	}

	const pin = isLocal(grant.reviewer)
		? checkLocalQualification({
				model: grant.reviewer,
				piVersion: i.piVersion,
				tools: i.tools,
				thinking: REVIEW_THINKING,
			})
		: null;
	if (pin && !pin.ok) return fail(`reviewer preparation: ${pin.check}: ${pin.detail}`);
	if (i.lookupEffort === null) effortLookup = { status: "not-applicable" };
	else if (pin && !pin.q.thinking.includes("medium")) effortLookup = { status: "local-high-only" };
	else {
		const lookup = await i.lookupEffort();
		effortLookup = lookup.effortLookup;
		if (!lookup.ok) return fail(i.signal?.aborted ? "review stopped: cancelled" : lookup.reason);
	}
	const thinking = effortLookup.status === "assigned" ? effortLookup.arm : REVIEW_THINKING;
	try {
		await i.checkClaim();
	} catch (error) {
		return fail(`review stopped: ${(error as Error).message}`);
	}
	if (i.signal?.aborted) return fail("review stopped: cancelled");

	const outcome = await runDefaultPiReview(
		a,
		spawner,
		{
			...i,
			grant,
			prompt,
			assigned: effortLookup.status === "assigned",
			thinking,
			revision: i.revision,
		},
		prepared,
		local,
	);
	if (!outcome.ok) return finish(outcome);
	const parsed = parseReview(outcome.session.summary, {
		allowClarification: i.revision?.allowClarification === true,
	});
	if (!parsed.ok) {
		return finish({
			ok: false,
			reason: `review unparseable: ${parsed.detail}`,
			session: outcome.session,
			sessionId: outcome.sessionId,
		});
	}
	if (parsed.clarification !== undefined && !isBlockingReview(parsed)) {
		return finish({
			ok: false,
			reason: "review invalid: clarification is not permitted on a passing review",
			session: outcome.session,
			sessionId: outcome.sessionId,
		});
	}
	return finish({ ...parsed, session: outcome.session, sessionId: outcome.sessionId });
}

export type RoutedReview = {
	packet: {
		tree: string;
		snapshotDigest: string;
		packetDigest: string;
		rubricDigest: string;
		profileDigest: string | null;
	} | null;
	reviewRoute: Omit<ReturnType<typeof reviewRouteStamp>, "funding"> & {
		funding: ReturnType<typeof reviewRouteStamp>["funding"] | "offline-fixture";
	};
	reviewFunding: ReturnType<typeof reviewFundingStamp> | null;
	requestedEffort: "medium" | "high" | null;
	evidence: Evidence | null;
	submitted: boolean;
	cancelRequested: boolean;
};

export async function runRoutedReview(
	input: Launch,
	subject: CodeSubject,
	effortLookup: EffortLookup,
): Promise<ReviewResult & { routed: RoutedReview }> {
	const { attempt, packet, verified } = input;
	const routed: RoutedReview = {
		packet: {
			tree: subject.tree,
			snapshotDigest: packet.snapshot.digest,
			packetDigest: packet.digest,
			rubricDigest: packet.rubricDigest,
			profileDigest: packet.profileDigest,
		},
		reviewRoute: {
			...reviewRouteStamp(verified.selection),
			funding: input.cardLimits && !input.nativeCard ? "offline-fixture" : verified.selection.entry.funding,
		},
		reviewFunding: input.cardLimits ? null : reviewFundingStamp(input.verified),
		requestedEffort: input.effort,
		evidence: null,
		submitted: false,
		cancelRequested: false,
	};
	const shared = { local: { before: null, after: null }, effortLookup, providerConfig: null, routed };
	const refuse = (reason: string): ReviewResult & { routed: RoutedReview } => ({
		ok: false,
		reason,
		session: null,
		...shared,
	});
	if (input.signal.aborted) return refuse("review stopped: cancelled");
	if (reviewWallRemaining(input) <= 0) return refuse("review stopped: launch deadline elapsed");
	if (!input.cardLimits && (input.verified.recipe.harness === "codex" || routed.reviewRoute.harness === "codex"))
		return refuse("review-route-not-enabled: Codex review is restricted to supervised cards");
	if (attempt.log.read().events.some((e) => e.type === "review-submit-intent"))
		return refuse("the attempt's single review submission was already reserved");
	try {
		attempt.log.append("review-submit-intent", {
			reviewRoute: routed.reviewRoute,
			reviewFunding: routed.reviewFunding,
			packet: routed.packet,
			requestedId: input.requestedId,
			requestedEffort: input.effort,
		});
	} catch {
		return refuse("review submission intent could not be recorded");
	}
	routed.submitted = true;
	const isCodex = Boolean(input.cardLimits && input.verified.recipe.harness === "codex");
	const progress: Parameters<ReviewRunner>[1] = (id, observed) => {
		attempt.log.append("review-started", {
			model: routed.reviewRoute.model,
			reviewRoute: routed.reviewRoute,
			packet: routed.packet,
			sessionId: id,
			...(isCodex ? { nativeRef: `codex:${id}` } : {}),
			requestedEffort: input.effort,
			observedModel: observed.model,
			observedEffort: observed.effort,
		});
	};
	const started =
		input.cardLimits && input.verified.recipe.harness === "codex"
			? await startCodexReview(input, progress)
			: !input.cardLimits && input.verified.recipe.harness === "pi"
				? await startPiReview(input, progress)
				: await startClaudeReview(input, progress);
	if (!started.ok) {
		routed.cancelRequested = input.signal.aborted;
		return refuse(`${started.check}: ${started.detail}`);
	}
	const evidence = await started.value.done;
	routed.evidence = evidence;
	routed.cancelRequested = input.signal.aborted || evidence.stop === "cancelled";
	if (evidence.stop !== "settled")
		return refuse(`review stopped: ${evidence.stop}${evidence.detail ? ` (${evidence.detail})` : ""}`);
	if (input.signal.aborted) return refuse("review stopped: cancelled");
	if (effortLookup.status === "assigned" && evidence.effort !== effortLookup.arm)
		return refuse("the assigned effort was not corroborated by the native review");
	const parsed = parseReview(evidence.text);
	writeFileSync(join(attempt.dir, "review-reply.md"), evidence.text ?? "", { mode: 0o600 });
	if (!parsed.ok) return refuse(`review unparseable: ${parsed.detail}`);
	return {
		...parsed,
		...shared,
		session: {
			stop: evidence.stop,
			usage: evidence.usage.tokens.value === null ? null : { tokens: evidence.usage.tokens.value, usd: null },
			usageComplete: evidence.usage.tokens.completeness === "complete",
			summary: evidence.text,
			assistantStopReason: null,
			assistantUpdates: null,
			overshoot: null,
			exit: evidence.exit,
		},
	};
}

export async function reviewCaptured(i: {
	attempt: Attempt;
	grant: Grant;
	verified: Verified;
	subject: CodeSubject;
	repo: string;
	rubricBytes: Buffer;
	prompt: (rubric: string) => Parameters<typeof reviewPrompt>[0];
	checkClaim: () => Promise<void>;
	lookupEffort: () => ReturnType<typeof lookupReviewerEffort>;
	verify: (window: ReviewLaunchWindow) => Promise<Checked<Verified>>;
	checkAuthority: () => Checked<null>;
	spawner: Spawner;
	signal: AbortSignal;
}): Promise<ReviewResult> {
	const routed: RoutedReview = {
		reviewRoute: reviewRouteStamp(i.verified.selection),
		reviewFunding: reviewFundingStamp(i.verified),
		packet: null,
		requestedEffort: null,
		evidence: null,
		submitted: false,
		cancelRequested: false,
	};
	let effortLookup: EffortLookup = { status: "not-attempted" };
	const fail = (reason: string): ReviewResult => ({
		ok: false,
		reason,
		session: null,
		providerConfig: null,
		local: { before: null, after: null },
		effortLookup,
		routed: { ...routed, cancelRequested: i.signal.aborted },
	});
	let staging: string | undefined;
	try {
		await i.checkClaim();
		const snap = await prepareReviewSnapshot(i.repo, i.subject.tree, i.attempt.dir, i.signal);
		if (!snap.ok) return fail(`${snap.check}: ${snap.detail}`);
		const rubric = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(i.rubricBytes);
		const packet = sealReviewPacket(
			i.prompt(rubric),
			snap.value,
			i.rubricBytes,
			null,
			i.verified.qualification.maxPacketBytes,
		);
		if (!packet.ok) return fail(`${packet.check}: ${packet.detail}`);
		routed.packet = {
			tree: i.subject.tree,
			snapshotDigest: snap.value.digest,
			packetDigest: packet.value.digest,
			rubricDigest: packet.value.rubricDigest,
			profileDigest: packet.value.profileDigest,
		};
		writeFileSync(join(i.attempt.dir, "review-request.md"), packet.value.bytes, { mode: 0o400, flag: "wx" });
		const lookup = await i.lookupEffort();
		effortLookup = lookup.effortLookup;
		if (!lookup.ok) return fail(lookup.reason);
		const effort = effortLookup.status === "assigned" ? effortLookup.arm : REVIEW_THINKING;
		routed.requestedEffort = effort;
		await i.checkClaim();
		const before = i.checkAuthority();
		if (!before.ok) return fail(`${before.check}: ${before.detail}`);
		const deadlineMs = Date.now() + i.grant.reviewBudget.wallSeconds * 1000;
		staging = mkdtempSync(join(i.attempt.dir, "review-runtime-"));
		const latest = await i.verify({ deadlineMs, directory: staging });
		if (!latest.ok) return fail(`${latest.check}: ${latest.detail}`);
		if (latest.value.recipe.harness === "claude-code") chmodSync(staging, 0o500);
		await i.checkClaim();
		requireSealedReviewSnapshot(snap.value);
		const after = i.checkAuthority();
		if (!after.ok) return fail(`${after.check}: ${after.detail}`);
		if (latest.value.recipe.harness === "pi") {
			const staged = await checkStagedPiRuntime(latest.value.recipe);
			if (!staged.ok) return fail(`${staged.check}: ${staged.detail}`);
			if (i.signal.aborted) return fail("review stopped: cancelled");
		}
		const loginExpired = () => latest.value.loginValidUntil !== null && Date.now() >= latest.value.loginValidUntil;
		if (loginExpired()) return fail("review-auth-mismatch: native plan login expired before submission");
		if (Date.now() >= deadlineMs) return fail("review stopped: launch deadline elapsed during verification");

		return await runRoutedReview(
			{
				verified: latest.value,
				grant: i.grant,
				packet: packet.value,
				effort,
				requestedId: latest.value.recipe.harness === "claude-code" ? randomUUID() : null,
				cwd: snap.value.root,
				spawner: (spec) => {
					i.signal.throwIfAborted();
					if (loginExpired()) throw new Error("native plan login expired before spawn");
					if (Date.now() >= deadlineMs) throw new Error("review launch deadline elapsed");
					return i.spawner(spec);
				},
				attempt: i.attempt,
				signal: i.signal,
				deadlineMs,
			},
			i.subject,
			effortLookup,
		);
	} catch (error) {
		// Startup/settlement failures leave the durable intent visible to recovery.
		if (i.attempt.log.read().events.some((event) => event.type === "review-submit-intent")) throw error;
		return fail(`review preparation failed: ${error instanceof Error ? error.message : "unknown failure"}`);
	} finally {
		if (staging) {
			if (lstatSync(staging, { throwIfNoEntry: false })?.isDirectory()) chmodSync(staging, 0o700);
			rmSync(staging, { recursive: true, force: true });
		}
	}
}

export function routedReviewFields(review: RoutedReview) {
	const { evidence } = review;
	return {
		reviewRoute: review.reviewRoute,
		reviewFunding: review.reviewFunding,
		packet: review.packet,
		nativeRef: evidence?.sessionId ? `${review.reviewRoute.harness}:${evidence.sessionId}` : null,
		observedModel: evidence?.model ?? null,
		requestedEffort: review.requestedEffort,
		observedEffort: evidence?.effort ?? null,
		measures: evidence?.usage ?? reviewMeasures(null, null, "unobserved", false),
		usageComplete: evidence?.usage.tokens.completeness === "complete",
		sessionPossiblyConsumed: review.submitted ? 1 : 0,
		cancelRequested: review.cancelRequested,
		cancelAcknowledged: evidence?.acknowledged ?? null,
		exit: evidence?.exit ?? null,
	};
}
