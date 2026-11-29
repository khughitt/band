import type { Exit } from "../scopes.ts";
import {
	type PiEvent,
	type PiResponse,
	type PiSession,
	type PiStats,
	type Raced,
	isTextDelta,
	raceDeadline,
	withinMs,
} from "./pi-rpc.ts";

export interface SessionCeilings {
	tokens: number;
	usd: number;
	/** Whether band stops the session at the dollar ceiling; a stop in band's process, advisory (docs/policy.md#limits). */
	usdEnforced: boolean;
	wallMs: number;
}
export type SessionStop =
	| "settled"
	| "limit:tokens"
	| "limit:usd"
	| "limit:wall"
	| "limit:output"
	| "limit:turns"
	| "usage-unavailable"
	| "cancelled"
	| "errored";
export interface Usage {
	tokens: number;
	usd: number | null;
}
export interface AssistantUpdateMetric {
	count: number;
	firstAt: string | null;
	lastAt: string | null;
}
export type AssistantUpdatePhase = Record<
	| "start"
	| "nonemptyText"
	| "textOther"
	| "thinking"
	| "toolcall"
	| "other"
	| "turnStart"
	| "assistantMessageStart"
	| "assistantMessageEnd"
	| "turnEnd",
	AssistantUpdateMetric
>;
export interface AssistantUpdates {
	promptedAt: string;
	activeEndedAt: string;
	haltedAt: string | null;
	observationEndedAt: string;
	active: AssistantUpdatePhase;
	afterHalt: AssistantUpdatePhase;
}

function emptyUpdatePhase(): AssistantUpdatePhase {
	return Object.fromEntries(
		[
			"start",
			"nonemptyText",
			"textOther",
			"thinking",
			"toolcall",
			"other",
			"turnStart",
			"assistantMessageStart",
			"assistantMessageEnd",
			"turnEnd",
		].map((key) => [key, { count: 0, firstAt: null, lastAt: null }]),
	) as AssistantUpdatePhase;
}

function updateMetric(e: PiEvent): keyof AssistantUpdatePhase | null {
	if (e.type === "turn_start") return "turnStart";
	if (e.type === "turn_end") return "turnEnd";
	if (e.type === "message_start" || e.type === "message_end") {
		const m = e.message;
		return typeof m === "object" && m !== null && !Array.isArray(m) && "role" in m && m.role === "assistant"
			? e.type === "message_start"
				? "assistantMessageStart"
				: "assistantMessageEnd"
			: null;
	}
	if (e.type !== "message_update") return null;
	if (isTextDelta(e)) return "nonemptyText";
	const event = e.assistantMessageEvent;
	const type =
		typeof event === "object" && event !== null && !Array.isArray(event) && "type" in event ? event.type : null;
	switch (type) {
		case "start":
			return "start";
		case "text_start":
		case "text_end":
		case "text_delta":
			return "textOther";
		case "thinking_start":
		case "thinking_delta":
		case "thinking_end":
			return "thinking";
		case "toolcall_start":
		case "toolcall_delta":
		case "toolcall_end":
			return "toolcall";
		default:
			return "other";
	}
}

export interface SessionResult {
	stop: SessionStop;
	/** The last observed cumulative totals: a lower bound whenever usageComplete is not true. */
	usage: Usage | null;
	/**
	 * true: valid terminal stats after the session settled on its own, with no interrupted or errored turn.
	 * false: consumption is known only as a lower bound (aborted, interrupted, errored or unreadable).
	 * null: no prompt was sent, so there is no consumption evidence.
	 */
	usageComplete: boolean | null;
	/** pi's stop reason on the last assistant turn ("stop", "length", "aborted", "error", ...), if one ended. */
	assistantStopReason: string | null;
	assistantUpdates: AssistantUpdates | null;
	overshoot: { tokens: number; usd: number } | null;
	summary: string | null;
	exit: Exit;
	detail?: string;
}

export function readUsage(
	raw: PiStats | undefined,
	prev: Usage | null,
): { ok: true; usage: Usage } | { ok: false; detail: string } {
	const tokens = raw?.tokens?.total;
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0)
		return { ok: false, detail: `token total ${String(tokens)}` };
	if (prev && tokens < prev.tokens)
		return {
			ok: false,
			detail: `token total fell from ${prev.tokens} to ${tokens}`,
		};
	const cost = raw?.cost;
	let usd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
	// A falling total is not a cost band can trust: it reads as unknown, which stops a session whose dollar stop is armed.
	if (usd !== null && prev?.usd != null && usd < prev.usd) usd = null;
	return { ok: true, usage: { tokens, usd } };
}

/** Zero catalog prices/subscriptions meter dollars without a stop; null means pricing cannot be trusted (docs/policy.md#limits). */
export function dollarStopArmed(modelCost: unknown, subscription: boolean): boolean | null {
	if (subscription) return false;
	if (typeof modelCost !== "object" || modelCost === null || Array.isArray(modelCost)) return null;
	const cost = modelCost as Record<string, unknown>;
	if (cost.tiers !== undefined && !Array.isArray(cost.tiers)) return null;
	const rows = [cost, ...((cost.tiers ?? []) as unknown[])];
	let paid = false;
	for (const [index, row] of rows.entries()) {
		if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
		const rates = row as Record<string, unknown>;
		if (
			index > 0 &&
			(typeof rates.inputTokensAbove !== "number" ||
				!Number.isFinite(rates.inputTokensAbove) ||
				rates.inputTokensAbove < 0)
		)
			return null;
		for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
			const rate = rates[field];
			if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return null;
			if (rate > 0) paid = true;
		}
	}
	return paid;
}

/** pi's --model also matches fuzzily, so the model it actually selected is checked against the grant. */
export function modelMismatch(model: { id?: string; provider?: string } | undefined, granted: string): string | null {
	const got = model?.provider && model?.id ? `${model.provider}/${model.id}` : null;
	return got === granted ? null : `pi selected ${got ?? "no model"}, the grant is ${granted}`;
}

/** Ends a session that was never prompted (a model mismatch), as an `errored` result. */
export async function stopUnprompted(
	s: PiSession,
	detail: string,
	stop: SessionStop = "errored",
): Promise<SessionResult> {
	const done = s.running.done;
	void done.catch(() => {});
	await s.running.stop();
	return {
		stop,
		usage: null,
		usageComplete: null,
		assistantStopReason: null,
		assistantUpdates: null,
		overshoot: null,
		summary: null,
		exit: await s.running.done,
		detail,
	};
}

export async function runSession(
	s: PiSession,
	message: string,
	c: SessionCeilings,
	o: {
		graceMs: number;
		signal?: AbortSignal;
		onUsage?: (u: Usage) => void;
		onTextDelta?: () => void;
		expectedSessionId?: string;
	},
): Promise<SessionResult> {
	let updates:
		| (Omit<AssistantUpdates, "activeEndedAt" | "observationEndedAt"> & {
				activeEndedAt: string | null;
				observationEndedAt: string | null;
		  })
		| null = null;
	const closeActive = (at = new Date().toISOString()) => {
		if (updates) updates.activeEndedAt ??= at;
	};
	// Mutable run state lives in one object: closures update it, and TypeScript does not narrow its fields away.
	const st: {
		usage: Usage | null;
		stop: SessionStop | null;
		detail?: string;
		stopping: Promise<void> | null;
		closing: boolean;
		settledOk: boolean;
		costFloor: number | null;
		metering: Promise<void>[];
		finished: boolean;
		lastReason: string | null;
		interrupted: boolean;
		interruptedReason: string | null;
		prompted: boolean;
		observationError?: { error: unknown };
	} = {
		usage: null,
		stop: null,
		stopping: null,
		closing: false,
		settledOk: false,
		costFloor: null,
		metering: [],
		finished: false,
		lastReason: null,
		interrupted: false,
		interruptedReason: null,
		prompted: false,
	};
	let settle: () => void = () => {};
	const settled = new Promise<void>((r) => {
		settle = r;
	});
	let haltNotify: () => void = () => {};
	const halted = new Promise<void>((r) => {
		haltNotify = r;
	});

	const child = s.running.child;
	let childExited = child.exitCode !== null || child.signalCode !== null;
	let exitNotify: () => void = () => {};
	const childExit = new Promise<void>((resolve) => {
		exitNotify = resolve;
	});
	const onExit = () => {
		childExited = true;
		exitNotify();
	};
	child.once("exit", onExit);
	child.once("error", onExit);
	if (childExited) exitNotify();

	const halt = (why: SessionStop, how: "abort" | "now", d?: string): Promise<void> => {
		if (st.stopping) return st.stopping;
		// An outcome already decided (pi exited mid-run) is not overwritten by a later stop.
		if (st.stop) return Promise.resolve();
		// Child exit ends the run; wall/cancel during remaining scope cleanup cannot reclassify it.
		if (childExited && (why === "limit:wall" || why === "cancelled")) return Promise.resolve();
		// Once the run settled on its own, the wall clock no longer decides it. The last turn's metering
		// (whose stats answer usually lands just after agent_settled) and a cancel still do.
		if (st.settledOk && why === "limit:wall") return Promise.resolve();
		st.stop = why;
		st.detail = d;
		if (updates) {
			updates.haltedAt = new Date().toISOString();
			closeActive(updates.haltedAt);
		}
		st.stopping = (async () => {
			if (how === "abort") {
				void s.abort().catch(() => {});
				if ((await raceDeadline(settled, o.graceMs)).kind === "value") return;
			}
			await s.running.stop();
		})();
		void st.stopping.catch(() => {});
		haltNotify();
		return st.stopping;
	};

	void s.failed.then((error) => {
		if (!st.finished) void halt("errored", "now", error.message);
	});

	const meter = (res: Raced<PiResponse<PiStats>>, final = false): void => {
		if (st.finished) return;
		if (res.kind === "timeout") {
			void halt("usage-unavailable", "abort", `stats did not answer within ${o.graceMs} ms`);
			return;
		}
		if (res.kind === "rejected") {
			if (res.error.startsWith("pi exited") && !st.settledOk) {
				void halt("errored", "now", `pi exited before settling: ${s.stderrTail().trim().slice(-300)}`);
			} else {
				void halt(
					"usage-unavailable",
					"abort",
					!final && res.error.startsWith("pi exited")
						? "pi exited before the last turn's usage was read"
						: `stats call failed: ${res.error}`,
				);
			}
			return;
		}
		if (!res.value.success) {
			void halt("usage-unavailable", "abort", `stats call failed: ${res.value.error ?? "unknown error"}`);
			return;
		}
		if (o.expectedSessionId !== undefined && res.value.data?.sessionId !== o.expectedSessionId) {
			void halt("errored", "now", "Pi usage belongs to a different or unconfirmed session");
			return;
		}
		const floor = st.usage ? { tokens: st.usage.tokens, usd: st.costFloor } : null;
		const read = readUsage(res.value.data, floor);
		if (!read.ok) {
			void halt("usage-unavailable", "abort", read.detail);
			return;
		}
		if (read.usage.usd !== null) st.costFloor = Math.max(st.costFloor ?? 0, read.usage.usd);
		st.usage = read.usage;
		if (!final) o.onUsage?.(read.usage);
		if (read.usage.tokens >= c.tokens) {
			void halt("limit:tokens", "abort");
			return;
		}
		if (c.usdEnforced && read.usage.usd === null) {
			void halt("usage-unavailable", "abort", "cost unreadable");
			return;
		}
		if (c.usdEnforced && read.usage.usd !== null && read.usage.usd >= c.usd) void halt("limit:usd", "abort");
	};
	let observing = true;
	const detach = s.onEvent((e) => {
		if (!observing) return;
		if (updates && !st.finished) {
			const phase =
				updates.haltedAt !== null
					? updates.afterHalt
					: st.prompted && !st.stop && !st.stopping && !st.settledOk
						? updates.active
						: null;
			const key = phase && updateMetric(e);
			if (phase && key) {
				const at = new Date().toISOString();
				const metric = phase[key];
				metric.count++;
				metric.firstAt ??= at;
				metric.lastAt = at;
			}
		}
		if (st.prompted && !st.stop && !st.stopping && !st.settledOk && !st.finished && isTextDelta(e)) {
			try {
				o.onTextDelta?.();
			} catch (error) {
				st.observationError = { error };
				void halt("errored", "now", "text observation failed");
			}
		}
		if (e.type === "agent_settled") {
			closeActive();
			st.prompted = false;
			if (e.aborted !== true && !st.stop) st.settledOk = true;
			settle();
		}
		// Terminal reasons are tracked even while stopping: an aborted turn's zero is never a complete total.
		if (e.type === "turn_end") {
			const m = e.message as { role?: unknown; stopReason?: unknown } | undefined;
			if (m?.role === "assistant" && typeof m.stopReason === "string") {
				st.lastReason = m.stopReason;
				if (m.stopReason === "aborted" || m.stopReason === "error") {
					st.interrupted = true;
					st.interruptedReason ??= m.stopReason;
				}
			}
		}
		if (e.type !== "turn_end" || st.stopping) return;
		const metered = raceDeadline(s.stats(), o.graceMs).then((res) => meter(res));
		// An onUsage failure must reach the caller without an unhandled derived rejection.
		void metered.catch(() => {
			void halt("errored", "now");
		});
		st.metering.push(metered);
	});
	const off = () => {
		if (!observing) return;
		observing = false;
		const at = new Date().toISOString();
		closeActive(at);
		if (updates) updates.observationEndedAt = at;
		detach();
	};
	const wall = setTimeout(() => void halt("limit:wall", "abort"), c.wallMs);
	const onCancel = () => void halt("cancelled", "now");
	if (o.signal?.aborted) onCancel();
	o.signal?.addEventListener("abort", onCancel, { once: true });
	// Scope completion includes cleanup and may fail after the child has exited.
	const completed = s.running.done.then(
		(exit) => ({ ok: true as const, exit }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	const exited = childExit.then(async () => {
		await withinMs(s.drained, o.graceMs);
		if (!st.stop && !st.closing && !st.settledOk) {
			st.stop = "errored";
			closeActive();
			st.detail = s.stderrTail().trim().slice(-500);
		}
	});
	let summary: string | null = null;
	try {
		if (!st.stop) {
			updates = {
				promptedAt: new Date().toISOString(),
				activeEndedAt: null,
				haltedAt: null,
				observationEndedAt: null,
				active: emptyUpdatePhase(),
				afterHalt: emptyUpdatePhase(),
			};
			st.prompted = true;
			const accepted = await raceDeadline(s.prompt(message), o.graceMs);
			if (accepted.kind !== "value")
				void halt(
					"errored",
					"now",
					accepted.kind === "timeout"
						? `prompt did not answer within ${o.graceMs} ms`
						: `prompt refused: ${accepted.error}`,
				);
			else if (!accepted.value.success) void halt("errored", "now", `prompt refused: ${accepted.value.error ?? ""}`);
		}
		await Promise.race([settled, exited, halted]);
		if (st.observationError) throw st.observationError.error;
		// Turn totals must be applied before the final reading, even if the run settled first.
		await Promise.all(st.metering);
		if (st.stopping) await st.stopping;
		off();
		const alive = !childExited;
		if (alive && !st.stop) {
			meter(await raceDeadline(s.stats(), o.graceMs), true);
			if (!st.stop) summary = (await withinMs(s.lastText(), o.graceMs))?.data?.text ?? null;
		} else if (!st.stop && !st.usage) {
			void halt("usage-unavailable", "abort", "pi exited before usage was read");
		}
		if (st.stopping) await st.stopping;
		st.closing = true;
		s.closeInput();
		if ((await raceDeadline(completed, o.graceMs)).kind === "timeout") await s.running.stop();
		const done = await completed;
		if (!done.ok) throw done.error;
		// Only a session that ended on its own is classified by its last turn; a decided stop always stands.
		let stop: SessionStop = st.stop ?? "settled";
		// Any aborted or errored turn denies success (local attempt design), even when pi retried and settled.
		if (!st.stop && st.interrupted) {
			stop = "errored";
			st.detail = `an assistant turn ended ${st.interruptedReason}`;
		} else if (!st.stop && st.lastReason === "length") stop = "limit:output";
		const u = st.usage;
		const overshoot =
			u && (stop === "limit:tokens" || stop === "limit:usd")
				? { tokens: Math.max(0, u.tokens - c.tokens), usd: u.usd === null ? 0 : Math.max(0, u.usd - c.usd) }
				: null;
		const usageComplete = u !== null && !st.interrupted && (stop === "settled" || stop === "limit:output");
		if (updates && (updates.activeEndedAt === null || updates.observationEndedAt === null))
			throw new Error("session diagnostic observation did not close");
		return {
			stop,
			usage: u,
			usageComplete,
			assistantStopReason: st.lastReason,
			assistantUpdates: updates
				? {
						...updates,
						activeEndedAt: updates.activeEndedAt as string,
						observationEndedAt: updates.observationEndedAt as string,
					}
				: null,
			overshoot,
			summary,
			exit: done.exit,
			detail: st.detail,
		};
	} catch (error) {
		st.finished = true;
		off();
		try {
			await s.running.stop();
			const done = await completed;
			if (!done.ok) throw done.error;
		} catch (cleanupError) {
			if (cleanupError !== error) throw new AggregateError([error, cleanupError], "session and cleanup failed");
		}
		throw error;
	} finally {
		st.finished = true;
		off();
		clearTimeout(wall);
		o.signal?.removeEventListener("abort", onCancel);
		child.off("exit", onExit);
		child.off("error", onExit);
	}
}
