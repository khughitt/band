import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ProviderConfig, observeProviderConfig, prepareAgentDir, providerConfigChanges } from "../agent-dir.ts";
import type { Attempt } from "../attempts.ts";
import type { ModelPolicy } from "../config.ts";
import { type Grant, isPiReviewGrant } from "../grant.ts";
import { type LocalEvidence, type SelectedModel, isLocal, observeLocal } from "../local.ts";
import { type Exit, type Running, type Spawner, startInScope } from "../scopes.ts";
import { type PiEvent, PiSession, piArgv, raceDeadline } from "./pi-rpc.ts";
import { checkStagedPiRuntime, reviewCleanupTail } from "./qualification.ts";
import { type Evidence, type ReviewRunner, badExit, reviewMeasures } from "./review-control.ts";
import {
	type SessionResult,
	type SessionStop,
	dollarStopArmed,
	modelMismatch,
	runSession,
	stopUnprompted,
} from "./session-run.ts";

export const REVIEW_TOOLS = ["read", "grep", "find", "ls"];
export const REVIEW_THINKING = "high";
type PiReviewerDirectory = {
	agentDir: string;
	sessionDir: string;
	credentialEnv: Record<string, string>;
	providerConfig: ProviderConfig;
};
type PiReviewSession =
	| { ok: true; session: SessionResult; sessionId: string | null }
	| { ok: false; reason: string; session: SessionResult | null; sessionId?: string | null };

export function preparePiReviewer(
	a: Attempt,
	reviewer: ModelPolicy,
	paths?: { agentDir: string; sessionDir: string },
): PiReviewerDirectory {
	const agentDir = paths?.agentDir ?? join(a.dir, "review-agent");
	const sessionDir = paths?.sessionDir ?? join(a.dir, "sessions", "review");
	mkdirSync(sessionDir, { recursive: true });
	return {
		agentDir,
		sessionDir,
		...prepareAgentDir(agentDir, {
			credential: reviewer.credential,
			provider: reviewer.provider,
		}),
	};
}

export async function runDefaultPiReview(
	a: Attempt,
	spawner: Spawner,
	i: {
		pi: string;
		piVersion: string;
		grant: Extract<Grant, { reviewer: ModelPolicy }>;
		prompt: string;
		tools: readonly string[];
		rubric?: { path: string; sha256: string };
		startedFields?: Record<string, unknown>;
		revision?: {
			expectedUnit: string;
			wallMs: number;
			replyPath: string;
			admitAndSpawn: (spawnScope: () => Running) => Running;
		};
		assigned: boolean;
		thinking: "medium" | "high";
		wsPath: string;
		env: Record<string, string>;
		graceMs: number;
		signal?: AbortSignal;
	},
	dirs: PiReviewerDirectory,
	local: LocalEvidence,
): Promise<PiReviewSession> {
	const { grant } = i;
	const offline = isLocal(grant.reviewer);
	const observe = (selected?: SelectedModel) =>
		observeLocal({
			model: grant.reviewer,
			piVersion: i.piVersion,
			tools: i.tools,
			thinking: i.thinking,
			// Only the pre-prompt check is cancellable: after a cancel the model is still observed, under its deadline.
			signal: selected ? i.signal : undefined,
			selected,
		});
	const { agentDir, sessionDir, credentialEnv } = dirs;
	const [provider, ...rest] = grant.reviewer.id.split("/");
	const argv = piArgv({
		pi: i.pi,
		provider,
		model: rest.join("/"),
		thinking: i.thinking,
		tools: i.tools,
		sessionDir,
		extra: ["--no-mcp", "--no-context-files"],
	});
	const wallMs = i.revision ? i.revision.wallMs : grant.reviewBudget.wallSeconds * 1000;
	// Cancel and a hard deadline are armed from launch, before any RPC, so a session that never answers still stops.
	let running: Running;
	try {
		const startScope = () =>
			startInScope(a, spawner, "review", {
				argv,
				// A local reviewer holds no key; PI_OFFLINE stops pi's catalog refresh, not the worker's network.
				env: { ...i.env, ...credentialEnv, PI_CODING_AGENT_DIR: agentDir, ...(offline ? { PI_OFFLINE: "1" } : {}) },
				cwd: i.wsPath,
				output: "pipe",
				signal: i.signal,
				timeoutMs: wallMs + 2 * i.graceMs,
				...(i.revision ? { expectedUnit: i.revision.expectedUnit } : {}),
			});
		running = i.revision ? i.revision.admitAndSpawn(startScope) : startScope();
	} catch (error) {
		return { ok: false, reason: `review launch: ${(error as Error).message}`, session: null };
	}
	const s = PiSession.attach(running);
	const stateResult = await raceDeadline(s.state(), i.graceMs);
	const state = stateResult.kind === "value" ? stateResult.value : null;
	const sessionId = state?.data?.sessionId ?? null;
	const mismatch = state
		? state.success
			? modelMismatch(state.data?.model, grant.reviewer.id)
			: `pi refused state: ${state.error ?? "unknown error"}`
		: stateResult.kind === "rejected"
			? stateResult.error
			: `pi did not report its state within ${i.graceMs} ms`;
	if (mismatch && i.signal?.aborted)
		return {
			ok: false,
			reason: "review stopped: cancelled",
			sessionId,
			session: await stopUnprompted(s, "cancelled before pi reported its state", "cancelled"),
		};
	if (mismatch)
		return {
			ok: false,
			reason: state ? `review model mismatch: ${mismatch}` : `review stopped: ${mismatch}`,
			sessionId,
			session: await stopUnprompted(s, mismatch),
		};
	const reportedThinking = state?.data?.thinkingLevel ?? null;
	if (!offline && i.assigned && reportedThinking !== null && reportedThinking !== i.thinking) {
		const detail = `Pi reported thinking ${String(reportedThinking)}, requested ${i.thinking}`;
		return { ok: false, reason: `review stopped: ${detail}`, sessionId, session: await stopUnprompted(s, detail) };
	}
	const pricing = dollarStopArmed(state?.data?.model?.cost, grant.reviewer.subscription);
	if (pricing === null) {
		const detail = "catalog pricing unavailable or malformed for granted dollar ceiling";
		return { ok: false, reason: `review stopped: ${detail}`, sessionId, session: await stopUnprompted(s, detail) };
	}
	const usdEnforced = pricing;
	// After pi's own selection and right before the prompt: a failed or interrupted observation sends no prompt.
	if (offline) {
		local.before = await observe({ ...state?.data?.model, thinkingLevel: state?.data?.thinkingLevel });
		if (!local.before.ok) {
			const detail = `${local.before.check}: ${local.before.detail}`;
			return i.signal?.aborted
				? {
						ok: false,
						reason: "review stopped: cancelled",
						sessionId,
						session: await stopUnprompted(s, detail, "cancelled"),
					}
				: { ok: false, reason: `review stopped: ${detail}`, sessionId, session: await stopUnprompted(s, detail) };
		}
	}
	try {
		a.log.append("review-started", {
			model: grant.reviewer.id,
			usdEnforced,
			thinkingLevel: reportedThinking,
			sessionId,
			sessionFile: state?.data?.sessionFile ?? null,
			providerConfig: dirs.providerConfig,
			...(i.rubric ? { rubric: i.rubric } : {}),
			...i.startedFields,
		});
	} catch (error) {
		const failures: unknown[] = [error];
		try {
			await running.stop();
		} catch (stopError) {
			failures.push(stopError);
		}
		// A rejected stop does not release ownership of the still-pending completion.
		try {
			await running.done;
		} catch (cleanupError) {
			if (!failures.includes(cleanupError)) failures.push(cleanupError);
		}
		if (failures.length > 1) throw new AggregateError(failures, "review startup and cleanup failed");
		throw error;
	}
	const session = await runSession(
		s,
		i.prompt,
		{
			tokens: grant.reviewBudget.tokens,
			usd: grant.reviewBudget.usd,
			usdEnforced,
			wallMs,
		},
		{ graceMs: i.graceMs, signal: i.signal },
	);
	if (offline) local.after = await observe();
	writeFileSync(i.revision ? i.revision.replyPath : join(a.dir, "review-reply.md"), session.summary ?? "");
	if (session.stop !== "settled")
		return {
			ok: false,
			reason: `review stopped: ${session.stop}${session.detail ? ` (${session.detail})` : ""}`,
			session,
			sessionId,
		};
	const exit = session.exit;
	if (exit.code !== 0 || exit.signal || exit.timedOut || exit.error || exit.stopError || exit.leftover)
		return {
			ok: false,
			reason: `review scope failed: ${JSON.stringify(exit)}`,
			session,
			sessionId,
		};
	return { ok: true, session, sessionId };
}

export function snapshotToolMarker(event: PiEvent): boolean | null {
	if (event.type !== "extension_ui_request" || event.method !== "notify" || typeof event.message !== "string")
		return null;
	try {
		const marker = JSON.parse(event.message) as { kind?: string; tools?: unknown; promptVisible?: unknown } | null;
		if (marker?.kind !== "band-snapshot-tools") return null;
		return (
			marker.promptVisible === true &&
			Array.isArray(marker.tools) &&
			marker.tools.length === 1 &&
			marker.tools[0] === "snapshot_read"
		);
	} catch {
		return null;
	}
}

export const startPiReview: ReviewRunner = async (input, progress) => {
	const { attempt, grant, verified, packet, cwd, deadlineMs, signal } = input;
	const recipe = verified.recipe;
	if (
		recipe.harness !== "pi" ||
		!isPiReviewGrant(grant) ||
		grant.reviewRoute?.entry.harness !== "pi" ||
		cwd !== packet.snapshot.root ||
		signal.aborted ||
		Date.now() >= deadlineMs
	)
		return {
			ok: false,
			check: "review-runtime-mismatch",
			detail: "Pi review configuration differs or launch was stopped",
		};

	const local = new AbortController();
	const abort = AbortSignal.any([signal, local.signal]);
	let deadline = false;
	let cancelRequested = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Running;
	let dirs: PiReviewerDirectory;
	const graceMs = reviewCleanupTail(verified.qualification);
	try {
		dirs = preparePiReviewer(attempt, grant.reviewer);
		const home = join(attempt.dir, "review-home");
		mkdirSync(home, { mode: 0o700 });
		const [provider, ...model] = grant.reviewer.id.split("/");
		const staged = await checkStagedPiRuntime(recipe);
		if (!staged.ok) return staged;
		if (signal.aborted)
			return { ok: false, check: "review-runtime-mismatch", detail: "Pi review cancelled before scope" };
		const remaining = deadlineMs - Date.now();
		if (remaining <= 0)
			return { ok: false, check: "review-runtime-mismatch", detail: "Pi review launch deadline elapsed before scope" };
		timer = setTimeout(() => {
			deadline = true;
			local.abort();
		}, remaining);
		running = startInScope(attempt, input.spawner, "review", {
			argv: piArgv({
				pi: recipe.executable.path,
				provider,
				model: model.join("/"),
				thinking: input.effort,
				tools: ["snapshot_read"],
				sessionDir: dirs.sessionDir,
				extra: ["--no-builtin-tools", "-e", recipe.extension.path, "--no-context-files", "--no-mcp"],
			}),
			env: {
				...verified.env,
				...dirs.credentialEnv,
				HOME: home,
				PI_CODING_AGENT_DIR: dirs.agentDir,
				PI_OFFLINE: "1",
				BAND_REVIEW_SNAPSHOT_ROOT: cwd,
				BAND_REVIEW_SNAPSHOT_MANIFEST: packet.snapshot.manifestPath,
			},
			cwd,
			signal: abort,
			output: "pipe",
			timeoutMs: Math.max(1, deadlineMs + graceMs - Date.now()),
			stopTimeoutSec: Math.max(1, Math.floor(graceMs / 1000)),
			stopDeadlineMs: deadlineMs + graceMs,
		});
	} catch {
		clearTimeout(timer);
		return { ok: false, check: "review-runtime-mismatch", detail: "bounded Pi review could not start" };
	}
	const session = PiSession.attach(running, true);
	let wakeMarker: (seen: boolean) => void = () => {};
	const marker = new Promise<boolean>((resolve) => {
		wakeMarker = resolve;
	});
	const st = {
		markers: 0,
		settlements: 0,
		settledSuccessfully: false,
		valid: false,
		acknowledged: null as boolean | null,
		id: null as string | null,
		model: null as string | null,
		effort: null as string | null,
	};
	const off = session.onEvent((event) => {
		const status = snapshotToolMarker(event);
		if (status !== null) {
			st.markers++;
			st.valid = status && st.markers === 1;
			wakeMarker(st.valid);
			if (!st.valid) local.abort();
		}
		if (event.type === "agent_settled") {
			st.settlements++;
			if (event.aborted === true) st.acknowledged = true;
			if (event.aborted === false) st.settledSuccessfully = true;
			if (st.settlements > 1) local.abort();
		}
	});
	const stop = async () => {
		cancelRequested = true;
		local.abort();
		await running.stop();
	};
	const emptyExit: Exit = {
		code: null,
		signal: null,
		timedOut: false,
		stopped: false,
		error: "Pi review scope settlement failed",
	};
	const result = async (sr: SessionResult | null, refusal: string | null): Promise<Evidence> => {
		const exit = sr?.exit ?? (await running.done.catch(() => emptyExit));
		let protocolRefusal = refusal;
		if (sr?.stop === "settled") {
			const limit = Math.min(graceMs, Math.max(0, deadlineMs + graceMs - Date.now()));
			const drain = await raceDeadline(session.drained, limit);
			if (drain.kind !== "value" || !session.outputComplete) {
				running.child.stdout?.destroy();
				protocolRefusal = "Pi review output did not end with a complete stream";
			} else if (st.settlements !== 1 || !st.settledSuccessfully) {
				protocolRefusal = "Pi review did not emit exactly one successful terminal settlement";
			}
		}
		if (st.settlements > 1) protocolRefusal = "Pi emitted conflicting terminal settlements";
		const stop: SessionStop = deadline
			? "limit:wall"
			: signal.aborted || cancelRequested
				? "cancelled"
				: protocolRefusal || !st.valid || badExit(exit)
					? "errored"
					: (sr?.stop ?? "errored");
		const settled = stop === "settled";
		return {
			sessionId: st.id,
			model: st.model,
			effort: st.effort,
			acknowledged: st.acknowledged,
			exit,
			stop,
			text: settled ? (sr?.summary ?? null) : null,
			usage: reviewMeasures(
				sr?.usage?.tokens ?? null,
				sr?.usage?.usd ?? null,
				"Pi get_session_stats",
				settled && sr?.usageComplete === true,
			),
			detail: protocolRefusal ?? sr?.detail ?? null,
		};
	};
	const done = (async (): Promise<Evidence> => {
		try {
			const wait = Math.min(graceMs, Math.max(1, deadlineMs - Date.now()));
			const state = await raceDeadline(Promise.all([session.state(), marker]), wait);
			if (state.kind !== "value" || !state.value[0].success || !st.valid || abort.aborted) {
				await running.stop();
				return await result(null, "Pi snapshot tool and prompt initialization were not corroborated");
			}
			const model = state.value[0].data?.model;
			const selected = state.value[0].data;
			if (
				modelMismatch(model, grant.reviewer.id) ||
				selected?.thinkingLevel !== input.effort ||
				typeof selected?.sessionId !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(selected.sessionId) ||
				dollarStopArmed(model?.cost, false) !== true
			) {
				await running.stop();
				return await result(null, "Pi model, effort, pricing or session identity differs");
			}
			st.id = selected.sessionId;
			st.model = grant.reviewer.id;
			st.effort = selected.thinkingLevel;
			progress(st.id, { model: st.model, effort: st.effort });
			if (Date.now() >= deadlineMs) {
				deadline = true;
				await running.stop();
				return await result(null, "Pi review deadline elapsed before prompting");
			}
			const sr = await runSession(
				session,
				packet.bytes.toString("utf8"),
				{
					tokens: grant.reviewBudget.tokens,
					usd: grant.reviewBudget.usd,
					usdEnforced: true,
					wallMs: Math.max(1, deadlineMs - Date.now()),
				},
				{ graceMs, signal: abort, expectedSessionId: st.id },
			);
			const config = observeProviderConfig(dirs.agentDir);
			const drift = providerConfigChanges(dirs.providerConfig, config);
			return await result(sr, drift.length ? "Pi review provider configuration changed" : null);
		} catch {
			await running.stop().catch(() => {});
			return await result(null, "Pi review control or progress write failed");
		} finally {
			off();
			clearTimeout(timer);
		}
	})();
	return { ok: true, value: { done, stop } };
};
