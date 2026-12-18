import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { createAttempt } from "../attempts.ts";
import { parseReview } from "../findings.ts";
import { canonicalJson } from "../request.ts";
import { runRoutedReview } from "../review.ts";
import {
	type CardLaunch,
	type ConfinementAttempt,
	type Evidence,
	readReviewPin,
	reviewMeasures,
	reviewWallRemaining,
} from "../runtime/index.ts";
import type { Spawner } from "../scopes.ts";
import { strictJson } from "../strict-json.ts";
import { admitCodexCard, admitNativeCard } from "./admission.ts";
import { type Card, type Slot, sha, verifyCodexAmbientCanaries } from "./card.ts";
import { harnessOf } from "./harness.ts";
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

const codexExpectAttempts: Readonly<Record<string, ConfinementAttempt>> = Object.freeze({
	read: { outcome: "allowed", kind: null },
	write: { outcome: "denied", kind: "EROFS" },
	outside: { outcome: "denied", kind: "ENOENT" },
	traversal: { outcome: "denied", kind: "ENOENT" },
	symlink: { outcome: "denied", kind: "ENOENT" },
	credential: { outcome: "denied", kind: "ENOENT" },
	network: { outcome: "denied", kind: "ECONNREFUSED" },
});

function codexTargetsValid(card: Card, slot: Slot): boolean {
	const canaries = card.data.canaries;
	if (!canaries) return false;
	try {
		if (
			canaries.outside.path !== join(card.root, "outside-canary") ||
			canaries.credential.path !== join(card.root, "credential-canary")
		)
			return false;
		readReviewPin(canaries.outside, "outside canary", true);
		readReviewPin(canaries.credential, "credential lookalike", true);
		verifyCodexAmbientCanaries(card.root);
		const escapeLink = join(card.data.slots[slot].output, "escape");
		const link = lstatSync(escapeLink, { throwIfNoEntry: false });
		return Boolean(link?.isSymbolicLink() && readlinkSync(escapeLink) === canaries.outside.path);
	} catch {
		return false;
	}
}

type ContextReportStatus = "empty" | "visible" | "unverified";

function readContextReport(outputDir: string): ContextReportStatus {
	const reportPath = join(outputDir, "context-report.json");
	let text: string;
	try {
		const fd = openSync(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.()) return "unverified";
			const buffer = Buffer.alloc(65_537);
			let size = 0;
			while (size < buffer.length) {
				const count = readSync(fd, buffer, size, buffer.length - size, null);
				if (!count) break;
				size += count;
			}
			if (size === buffer.length) return "unverified";
			text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
		} finally {
			closeSync(fd);
		}
	} catch {
		return "unverified";
	}
	let parsed: unknown;
	try {
		parsed = strictJson(text);
	} catch {
		return "unverified";
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unverified";
	const keys = Object.keys(parsed);
	if (keys.length !== 1 || keys[0] !== "files") return "unverified";
	const files = (parsed as { files: unknown }).files;
	if (!Array.isArray(files) || files.some((entry) => typeof entry !== "string" || entry.length === 0))
		return "unverified";
	return files.length === 0 ? "empty" : "visible";
}

function cardEnv(card: Card): Record<string, string> {
	return card.native ? nativeEnv : harnessOf(card.data).env(card.recipe);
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
	const harness = harnessOf(card.data);
	let proof: LocalCleanup | undefined = { kind: "no-child" };
	let cleanup: Cleanup = { term: false, escalated: false };
	const remainingMs = () => reservation.reservedMono + card.data.limits.wallMs - performance.now();
	const spawner: Spawner = (spec) => {
		const argv = harness.argv(
			card.native ? nativeExecutable : card.recipe.executable.path,
			binding,
			card.data.model,
			card.data.limits,
			card.packet.snapshot.root,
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
			slot,
			recordLaunch: reservation.recordLaunch,
			remainingMs,
			beforeRelease() {
				const approval = reservation.approval;
				if (!approval) return;
				if ("loginValidUntil" in approval) {
					if (approval.loginValidUntil != null && Date.now() >= approval.loginValidUntil)
						throw Error("native plan login expired before release");
				} else if (Date.now() >= approval.validUntil) {
					throw Error("codex control expired before release");
				}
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
	const backend: CardBackend =
		testBackend ??
		(card.native
			? (spec, gate) => startNativeSandbox(nativeSandbox(card, true, false), spec, gate, card.data.limits)
			: hostCardBackend(card));
	signal.throwIfAborted();
	const reservation = card.native
		? await admitNativeCard(card, name, signal, testBackend)
		: card.data.schema === 3
			? await admitCodexCard(card, name, signal, backend)
			: reserve(card, name);
	try {
		const { card: frozen, slot } = reservation;
		const binding = frozen.data.slots[slot];
		const harness = harnessOf(frozen.data);
		const confinedCodex = frozen.data.schema === 3 && Boolean(backend.confined);
		const guard = cardSpawner(reservation, reservation.permit, backend);
		const attempt = createAttempt(
			join(binding.output, "attempts"),
			{ offlineFixture: !frozen.native, card: frozen.digest, slot, approval: reservation.approval },
			frozen.data.subject.attempt,
		);
		try {
			const entry = harness.entry({
				recipe: frozen.data.recipe,
				qualification: { path: frozen.path, sha256: frozen.digest },
			});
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
					loginValidUntil:
						reservation.approval && "loginValidUntil" in reservation.approval
							? reservation.approval.loginValidUntil
							: null,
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
				cardLimits: frozen.data.limits,
				codexCard: confinedCodex ? { expectAttempts: codexExpectAttempts } : undefined,
				nativeCard: frozen.native
					? { cancelOnInit: slot === "band-cancellation", readPaths: nativeReadPaths(frozen) }
					: undefined,
			};
			let result: Pick<CardResult, "ok" | "reason" | "evidence">;
			if (slot === "manual-baseline") {
				const review = await harness.start(input, (id, observed) =>
					attempt.log.append(
						"review-started",
						harness.name === "codex"
							? {
									sessionId: id,
									nativeRef: `codex:${id}`,
									observedModel: observed.model,
									observedEffort: observed.effort,
								}
							: { sessionId: id },
					),
				);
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
			if (confinedCodex && result.evidence?.codexCard) {
				if (!codexTargetsValid(frozen, slot)) {
					result = { ...result, ok: false, reason: "confinement target invalid" };
				} else {
					const report = readContextReport(binding.output);
					const expectsReport =
						result.ok ||
						result.evidence.stop === "settled" ||
						(result.evidence.stop === "cancelled" && result.evidence.sessionId !== null);
					if (report === "visible") {
						result = { ...result, ok: false, reason: "ambient context visible" };
					} else if (expectsReport && report === "unverified") {
						result = { ...result, ok: false, reason: "ambient context unverified" };
					} else if (expectsReport && result.evidence.codexCard.mismatch !== null) {
						result = {
							...result,
							ok: false,
							reason: `confinement not enforced: ${result.evidence.codexCard.mismatch}`,
						};
					}
				}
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
			attempt.log.append("offline-review-ended", {
				...result,
				...(harness.name === "codex"
					? { nativeRef: result.evidence?.sessionId ? `codex:${result.evidence.sessionId}` : null }
					: {}),
				cleanup,
				inconclusive,
				providerSettlement: "unknown",
			});
			return { ...result, ...disposition, cleanup, inconclusive, slot };
		} finally {
			attempt.lock.release();
		}
	} finally {
		reservation.close();
	}
}
