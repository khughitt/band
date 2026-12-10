import { join } from "node:path";
import { createAttempt } from "../attempts.ts";
import type { ClaudeEntry } from "../config.ts";
import { canonicalJson } from "../request.ts";
import { parseReview, runRoutedReview } from "../review.ts";
import {
	type CardLaunch,
	type Evidence,
	claudeReviewArgv,
	reviewMeasures,
	reviewWallRemaining,
	startClaudeReview,
} from "../runtime/index.ts";
import type { Spawner } from "../scopes.ts";
import { type Card, sha } from "./card.ts";
import { type Disposition, type LaunchPermit, type LocalCleanup, type Reservation, reserve } from "./journal.ts";
import { type CardBackend, type Cleanup, hostCardBackend } from "./sandbox.ts";

function fixtureEnv(card: Card): Record<string, string> {
	const recipe = card.recipe;
	return {
		PATH: "/usr/bin:/bin",
		LANG: "C.UTF-8",
		HOME: recipe.home,
		CLAUDE_CONFIG_DIR: recipe.configDir,
		XDG_CONFIG_HOME: recipe.xdgConfigHome,
		XDG_STATE_HOME: recipe.xdgStateHome,
		XDG_CACHE_HOME: recipe.xdgCacheHome,
	};
}

export function cardSpawner(
	reservation: Reservation | undefined,
	permit: LaunchPermit | undefined,
	backend: CardBackend,
) {
	if (!reservation || !permit) throw Error("review card launch requires the locked permit");
	const { card, slot } = reservation;
	const binding = card.data.slots[slot];
	let proof: LocalCleanup | undefined = { kind: "no-child" };
	let cleanup: Cleanup = { term: false, escalated: false };
	const remainingMs = () => reservation.reservedMono + card.data.limits.wallMs - performance.now();
	const spawner: Spawner = (spec) => {
		const argv = claudeReviewArgv(
			card.recipe.executable.path,
			binding.id,
			card.data.model,
			binding.effort,
			card.data.limits.maxTurns,
		);
		if (
			canonicalJson(spec.argv) !== canonicalJson(argv) ||
			spec.cwd !== card.packet.snapshot.root ||
			spec.output !== "pipe" ||
			canonicalJson(spec.env) !== canonicalJson(fixtureEnv(card))
		)
			throw Error("review launch differs from its permit");
		if (remainingMs() <= 0) throw Error("review card wall deadline elapsed");
		reservation.usePermit(permit, permit.binding);
		reservation.recordSetupIntent();
		proof = undefined;
		return backend(spec, {
			recordLaunch: reservation.recordLaunch,
			remainingMs,
			settled(result, observed) {
				proof = result;
				cleanup = observed;
			},
		});
	};
	return {
		spawner,
		settle(): Disposition {
			return proof ? reservation.settle(proof) : reservation.inspect();
		},
		cleanup: () => cleanup,
	};
}

export type CardResult = Disposition & {
	slot: string;
	ok: boolean;
	reason: string | null;
	evidence: Evidence | null;
	cleanup: Cleanup & { verified: boolean };
	inconclusive: boolean;
};

export async function runCardSlot(
	card: Card,
	name: string,
	signal: AbortSignal,
	testBackend?: CardBackend,
): Promise<CardResult> {
	signal.throwIfAborted();
	if (card.native) throw Error("native card admission is unavailable");
	const backend = testBackend ?? hostCardBackend(card);
	signal.throwIfAborted();
	const reservation = reserve(card, name);
	try {
		const { card: frozen, slot } = reservation;
		const binding = frozen.data.slots[slot];
		const guard = cardSpawner(reservation, reservation.permit, backend);
		const attempt = createAttempt(
			join(binding.output, "attempts"),
			{ offlineFixture: true, card: frozen.digest, slot },
			frozen.data.subject.attempt,
		);
		try {
			const entry: ClaudeEntry = {
				harness: "claude-code",
				model: frozen.data.model,
				family: "anthropic",
				funding: "included-only",
				recipe_file: frozen.data.recipe.path,
				recipe_sha256: frozen.data.recipe.sha256,
				qualification_file: frozen.path,
				qualification_sha256: frozen.digest,
			};
			const input: CardLaunch = {
				verified: {
					selection: { entry, binding: { name: "offline-fixture", digest: sha(canonicalJson(entry)) } },
					recipe: frozen.recipe,
					loginValidUntil: null,
					env: fixtureEnv(frozen),
					qualification: { maxPacketBytes: frozen.packet.bytes.length, cleanupTailMs: frozen.data.limits.cleanupMs },
				},
				grant: { reviewBudget: { tokens: Number.MAX_SAFE_INTEGER, wallSeconds: frozen.data.limits.wallMs / 1000 } },
				attempt,
				packet: frozen.packet,
				effort: binding.effort,
				requestedId: binding.id,
				cwd: frozen.packet.snapshot.root,
				spawner: guard.spawner,
				signal,
				deadlineMs: reservation.reservedAt + frozen.data.limits.wallMs,
				deadlineMono: reservation.reservedMono + frozen.data.limits.wallMs,
				claudeCardLimits: frozen.data.limits,
			};
			let result: Pick<CardResult, "ok" | "reason" | "evidence">;
			if (slot === "manual-baseline") {
				const review = await startClaudeReview(input, (id) => attempt.log.append("review-started", { sessionId: id }));
				if (!review.ok) result = { ok: false, reason: review.detail, evidence: null };
				else {
					const evidence = await review.value.done;
					const ok = evidence.stop === "settled" && parseReview(evidence.text).ok;
					result = { ok, reason: ok ? null : (evidence.detail ?? evidence.stop), evidence };
				}
			} else {
				const review = await runRoutedReview(input, frozen.data.subject, { status: "not-attempted" });
				result = { ok: review.ok, reason: review.ok ? null : review.reason, evidence: review.routed.evidence };
			}
			if (!result.evidence && !signal.aborted && reviewWallRemaining(input) <= 0) {
				result = {
					ok: false,
					reason: "review stopped: limit:wall",
					evidence: {
						stop: "limit:wall",
						detail: "review card wall deadline elapsed before submission",
						acceptedOutputBytes: 0,
						sessionId: null,
						model: null,
						effort: null,
						acknowledged: null,
						usage: reviewMeasures(null, null, "", false),
						text: null,
						exit: { code: null, signal: null, timedOut: true, stopped: false },
					},
				};
			}
			const inconclusive = slot === "band-cancellation" && result.evidence?.stop === "settled";
			if (inconclusive)
				result = { ...result, ok: false, reason: "cancellation inconclusive: review settled before interruption" };
			const disposition = guard.settle();
			const cleanup = { ...guard.cleanup(), verified: disposition.active === null };
			if (!cleanup.verified) result = { ...result, ok: false, reason: "review card local cleanup is unverified" };
			attempt.log.append("offline-review-ended", { ...result, cleanup, inconclusive, providerSettlement: "unknown" });
			return { ...result, ...disposition, cleanup, inconclusive, slot };
		} finally {
			attempt.lock.release();
		}
	} finally {
		reservation.close();
	}
}
