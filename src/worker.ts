import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type ContextFile,
	observeProviderConfig,
	prepareAgentDir,
	providerConfigChanges,
	sessionContext,
} from "./agent-dir.ts";
import { type Attempt, setState } from "./attempts.ts";
import type { Grant } from "./grant.ts";
import { type LocalCheck, type SelectedModel, isLocal, observeLocal } from "./local.ts";
import {
	type PiEvent,
	PiSession,
	type SessionResult,
	dollarStopArmed,
	modelMismatch,
	piArgv,
	raceDeadline,
	runSession,
	stopUnprompted,
} from "./runtime/index.ts";
import { type Running, type Spawner, startInScope } from "./scopes.ts";
import { digestFiles } from "./userfiles.ts";

/** What the caller decides on after the worker session: its stop, the local postcheck and provider drift. */
export interface WorkerOutcome {
	session: SessionResult;
	sessionId: string | null;
	localAfter: LocalCheck | null;
	configChanges: string[];
}

export interface RevisionWorkerOptions {
	round: 1 | 2;
	participant: string;
	roleDigest: string;
	agentDir: string;
	sessionDir: string;
	expectedUnit: string;
	wallMs: number;
	skipUserFilesBefore?: boolean;
	launchRef: Record<string, unknown>;
	admitAndSpawn: (spawnScope: () => Running) => Running;
}

/** Runs one worker pi session under the grant and records it, from the agent directory to the runtime context. */
export async function runWorker(i: {
	attempt: Attempt;
	spawner: Spawner;
	pi: string;
	piVersion: string;
	graceMs: number;
	signal: AbortSignal;
	grant: Grant;
	cwd: string;
	brief: string;
	env: Record<string, string>;
	extraArgs: string[];
	contextFiles: ContextFile[];
	userFiles: string[];
	revision?: RevisionWorkerOptions;
	observeEvent?: (event: PiEvent) => void;
	/** Appended to runtime-ended: commits and status for a change, nothing for a document. */
	endedFields: () => Promise<Record<string, unknown>>;
}): Promise<WorkerOutcome> {
	const a = i.attempt;
	const agentDir = i.revision?.agentDir ?? join(a.dir, "agent");
	const agent = prepareAgentDir(agentDir, {
		credential: i.grant.worker.credential,
		provider: i.grant.worker.provider,
	});
	if (!i.revision?.skipUserFilesBefore) {
		a.log.append("user-files", {
			phase: "before",
			digests: digestFiles(i.userFiles),
		});
	}

	setState(a, "working");
	const sessionDir = i.revision?.sessionDir ?? join(a.dir, "sessions", "worker");
	mkdirSync(sessionDir, { recursive: true });
	const [provider, ...model] = i.grant.worker.id.split("/");
	const local = isLocal(i.grant.worker);
	const observe = (selected?: SelectedModel) =>
		observeLocal({
			model: i.grant.worker,
			piVersion: i.piVersion,
			tools: i.grant.tools,
			thinking: i.grant.worker.thinking,
			// Only the pre-prompt check is cancellable: after a cancel the model is still observed, under its deadline.
			signal: selected ? i.signal : undefined,
			selected,
		});
	const argv = piArgv({
		pi: i.pi,
		provider,
		model: model.join("/"),
		thinking: i.grant.worker.thinking,
		tools: i.grant.tools,
		sessionDir,
		extra: i.extraArgs,
	});
	const wallMs = i.revision ? i.revision.wallMs : i.grant.budget.wallSeconds * 1000;
	// Cancel and a hard deadline are armed from launch, before any RPC, so a session that never answers still stops.
	const startScope = () =>
		startInScope(a, i.spawner, "worker", {
			argv,
			// A local worker holds no key; PI_OFFLINE stops pi's catalog refresh, not the worker's network.
			env: { ...i.env, ...agent.credentialEnv, PI_CODING_AGENT_DIR: agentDir, ...(local ? { PI_OFFLINE: "1" } : {}) },
			cwd: i.cwd,
			output: "pipe",
			signal: i.signal,
			timeoutMs: wallMs + 2 * i.graceMs,
			...(i.revision ? { expectedUnit: i.revision.expectedUnit } : {}),
		});
	const running = i.revision ? i.revision.admitAndSpawn(startScope) : startScope();
	const s = PiSession.attach(running);
	if (i.observeEvent) s.onEvent(i.observeEvent);
	const stateResult = await raceDeadline(s.state(), i.graceMs);
	const state = stateResult.kind === "value" ? stateResult.value : null;
	const selected = state?.data?.model;
	let mismatch = state
		? state.success
			? modelMismatch(selected, i.grant.worker.id)
			: `pi refused state: ${state.error ?? "unknown error"}`
		: stateResult.kind === "rejected"
			? stateResult.error
			: `pi did not report its state within ${i.graceMs} ms`;
	const pricing =
		i.grant.budget.usd === undefined ? false : dollarStopArmed(selected?.cost, i.grant.worker.subscription);
	if (pricing === null) mismatch ??= "catalog pricing unavailable or malformed for granted dollar ceiling";
	const usdEnforced = pricing === true;
	// After setup, baseline and pi's own selection, right before the prompt: a failed observation sends no prompt.
	const localBefore =
		local && !mismatch ? await observe({ ...selected, thinkingLevel: state?.data?.thinkingLevel }) : null;
	if (localBefore && !localBefore.ok) mismatch = `${localBefore.check}: ${localBefore.detail}`;
	const observedSessionId = state?.data?.sessionId ?? null;
	const revFields = i.revision
		? {
				round: i.revision.round,
				participant: i.revision.participant,
				roleDigest: i.revision.roleDigest,
				requestedModel: i.grant.worker.id,
				launch: i.revision.launchRef,
			}
		: {};
	a.log.append("runtime-started", {
		runtime: "pi-cli-rpc",
		piVersion: i.piVersion,
		model: selected?.provider && selected?.id ? `${selected.provider}/${selected.id}` : null,
		thinkingLevel: state?.data?.thinkingLevel ?? null,
		sessionId: observedSessionId,
		sessionFile: state?.data?.sessionFile ?? null,
		usdEnforced: pricing,
		contextFiles: i.contextFiles,
		providerConfig: agent.providerConfig,
		...revFields,
	});
	const result = mismatch
		? i.signal.aborted
			? await stopUnprompted(s, "cancelled before pi reported its state", "cancelled")
			: await stopUnprompted(s, mismatch)
		: await runSession(
				s,
				i.brief,
				{
					tokens: i.grant.budget.tokens,
					usd: i.grant.budget.usd ?? Number.POSITIVE_INFINITY,
					usdEnforced,
					wallMs,
				},
				{
					graceMs: i.graceMs,
					signal: i.signal,
					onUsage: (u) => a.log.append("usage", { ...(i.revision ? { round: i.revision.round } : {}), ...u }),
					onTextDelta: () => {
						a.log.append("runtime-text-delta", i.revision ? { round: i.revision.round } : {});
					},
				},
			);
	const sr: SessionResult =
		result.stop === "settled" &&
		(result.exit.code !== 0 ||
			result.exit.signal ||
			result.exit.timedOut ||
			result.exit.error ||
			result.exit.stopError ||
			result.exit.leftover)
			? {
					...result,
					stop: "errored" as const,
					detail: [result.detail, `worker scope failed: ${JSON.stringify(result.exit)}`].filter(Boolean).join("; "),
				}
			: result;

	// Only a prompted local session is observed again; its failure is retained for the verdict.
	const localAfter = localBefore?.ok ? await observe() : null;
	// Usage is only as trustworthy as the configuration pi priced it by (docs/attempt-record.md#provider-configuration).
	const configAfter = observeProviderConfig(agentDir);
	const configChanges = providerConfigChanges(agent.providerConfig, configAfter);
	const ended = await i.endedFields();
	a.log.append("runtime-ended", {
		stop: sr.stop,
		detail: sr.detail ?? null,
		usage: sr.usage,
		usageComplete: sr.usageComplete,
		assistantStopReason: sr.assistantStopReason,
		assistantUpdates: sr.assistantUpdates,
		overshoot: sr.overshoot,
		summary: sr.summary,
		exit: sr.exit,
		local: { before: localBefore, after: localAfter },
		...revFields,
		...ended,
		providerConfig: { after: configAfter, changes: configChanges },
	});
	const sessionFile = state?.data?.sessionFile ?? null;
	a.log.append("runtime-context", {
		...(i.revision ? { round: i.revision.round, participant: i.revision.participant } : {}),
		sessionFile,
		...sessionContext(sessionFile),
	});
	return { session: sr, sessionId: observedSessionId, localAfter, configChanges };
}
