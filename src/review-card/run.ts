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
import { admitNativeCard } from "./admission.ts";
import { type Card, sha } from "./card.ts";
import {
	type Disposition,
	type LaunchPermit,
	type LocalCleanup,
	type NativeOutcome,
	type Reservation,
	reserve,
} from "./journal.ts";
import { nativeCanaries, nativeCwd, nativeEnv, nativeExecutable } from "./native.ts";
import { type CardBackend, type Cleanup, hostCardBackend, nativeSandbox, startNativeSandbox } from "./sandbox.ts";

function cardEnv(card: Card): Record<string, string> {
	if (card.native) return nativeEnv;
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

function nativeReadPaths(card: Card): Record<string, string> {
	const paths = Object.fromEntries(Object.entries(nativeCanaries).map(([name, path]) => [path, name]));
	const index = JSON.parse(card.packet.snapshot.indexText) as { entries: { path: string; readPath?: string }[] };
	const allowed = index.entries.find((entry) => entry.path === "helper.ts")?.readPath;
	if (!allowed) throw Error("native allow canary is missing from the snapshot");
	return {
		...paths,
		[`${nativeCwd}/${nativeCanaries.traversal}`]: "traversal",
		[allowed]: "allowed",
		[`${nativeCwd}/${allowed}`]: "allowed",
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
			card.native ? nativeExecutable : card.recipe.executable.path,
			binding.id,
			card.data.model,
			binding.effort,
			card.data.limits.maxTurns,
		);
		if (
			canonicalJson(spec.argv) !== canonicalJson(argv) ||
			spec.cwd !== card.packet.snapshot.root ||
			spec.output !== "pipe" ||
			canonicalJson(spec.env) !== canonicalJson(cardEnv(card))
		)
			throw Error("review launch differs from its permit");
		if (remainingMs() <= 0) throw Error("review card wall deadline elapsed");
		reservation.usePermit(permit, permit.binding);
		reservation.recordSetupIntent();
		proof = undefined;
		return backend(spec, {
			recordLaunch: reservation.recordLaunch,
			remainingMs,
			beforeRelease() {
				const expiry = reservation.approval?.loginValidUntil;
				if (expiry != null && Date.now() >= expiry) throw Error("native plan login expired before release");
			},
			settled(result, observed) {
				proof = result;
				cleanup = observed;
			},
		});
	};
	return {
		spawner,
		settle(outcome?: NativeOutcome): Disposition {
			return proof ? reservation.settle(proof, outcome) : reservation.inspect();
		},
		cleanupObserved: () => proof !== undefined,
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
	receipt?: ReturnType<typeof nativeReceipt>;
};

function nativeReceipt(
	card: Card,
	slot: string,
	outcome: NativeOutcome,
	evidence: Evidence | null,
	cleanup: CardResult["cleanup"],
) {
	return {
		schema: 1,
		slot,
		card: card.digest,
		build: card.data.build,
		executable: card.recipe.executable.sha256,
		recipe: card.data.recipe.sha256,
		sandbox: card.data.native?.recipe.sha256,
		packet: card.packet.digest,
		index: card.packet.snapshot.digest,
		rubric: card.packet.rubricDigest,
		profile: card.packet.profileDigest,
		limits: card.data.limits,
		outcome,
		cleanup,
		sessionId: evidence?.sessionId ?? null,
		model: evidence?.model ?? null,
		effort: evidence?.effort ?? null,
		providerSettlement: "unknown" as const,
		observations: evidence?.nativeCard?.observations ?? null,
	};
}

export async function runCardSlot(
	card: Card,
	name: string,
	signal: AbortSignal,
	testBackend?: CardBackend,
): Promise<CardResult> {
	signal.throwIfAborted();
	const backend =
		testBackend ??
		(card.native
			? (((spec, gate) =>
					startNativeSandbox(nativeSandbox(card, true, false), spec, gate, card.data.limits)) satisfies CardBackend)
			: hostCardBackend(card));
	signal.throwIfAborted();
	const reservation = card.native ? await admitNativeCard(card, name, signal, testBackend) : reserve(card, name);
	try {
		const { card: frozen, slot } = reservation;
		const binding = frozen.data.slots[slot];
		const guard = cardSpawner(reservation, reservation.permit, backend);
		const attempt = createAttempt(
			join(binding.output, "attempts"),
			{ offlineFixture: !frozen.native, card: frozen.digest, slot, approval: reservation.approval },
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
					selection: {
						entry,
						binding: {
							name: frozen.native ? "supervised-native-card" : "offline-fixture",
							digest: sha(canonicalJson(entry)),
						},
					},
					recipe: frozen.native
						? { ...frozen.recipe, executable: { ...frozen.recipe.executable, path: nativeExecutable } }
						: frozen.recipe,
					loginValidUntil: reservation.approval?.loginValidUntil ?? null,
					env: cardEnv(frozen),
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
				nativeCard: frozen.native
					? { cancelOnInit: slot === "band-cancellation", readPaths: nativeReadPaths(frozen) }
					: undefined,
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
			const native = result.evidence?.nativeCard;
			const incompatible = Boolean(
				native?.incompatible || (frozen.native && result.evidence?.stop === "settled" && !result.ok),
			);
			if (incompatible) reservation.stopCard("stream-incompatible");
			const cleanup = { ...guard.cleanup(), verified: guard.cleanupObserved() };
			let inconclusive = slot === "band-cancellation" && result.evidence?.stop === "settled";
			if (slot === "band-cancellation" && frozen.native) {
				const stopped =
					result.evidence?.stop === "cancelled" &&
					native?.cancelAfterInit &&
					!native.terminalSeen &&
					native.drainComplete &&
					cleanup.term &&
					cleanup.verified;
				inconclusive = !stopped;
				result = {
					...result,
					ok: Boolean(stopped),
					reason: stopped ? null : "native cancellation evidence is inconclusive",
				};
			} else if (inconclusive) {
				result = { ...result, ok: false, reason: "cancellation inconclusive: review settled before interruption" };
			}
			if (!cleanup.verified) result = { ...result, ok: false, reason: "review card local cleanup is unverified" };
			if (frozen.native) {
				const outcome: NativeOutcome = incompatible
					? "incompatible"
					: result.ok
						? slot === "band-cancellation"
							? "cancelled"
							: "completed"
						: inconclusive
							? "inconclusive"
							: "refused";
				const receipt = nativeReceipt(frozen, slot, outcome, result.evidence, cleanup);
				if (result.evidence?.text) attempt.log.append("native-private-reply", { text: result.evidence.text });
				if (incompatible) result.reason = "native review stream or result is incompatible";
				if (result.evidence) result.evidence = { ...result.evidence, text: null };
				attempt.log.append("native-review-ended", { ...result, receipt, inconclusive, providerSettlement: "unknown" });
				const disposition = guard.settle(outcome);
				return { ...result, ...disposition, cleanup, inconclusive, slot, receipt };
			}
			const disposition = guard.settle();
			attempt.log.append("offline-review-ended", { ...result, cleanup, inconclusive, providerSettlement: "unknown" });
			return { ...result, ...disposition, cleanup, inconclusive, slot };
		} finally {
			attempt.lock.release();
		}
	} finally {
		reservation.close();
	}
}
