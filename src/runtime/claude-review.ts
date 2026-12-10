import { type Exit, type Running, startInScope } from "../scopes.ts";
import { observeClaudeCard } from "./claude-card-observations.ts";
import { withinMs } from "./pi-rpc.ts";
import { reviewCleanupTail } from "./qualification.ts";
import {
	type Evidence,
	type Launch,
	type ReviewRunner,
	badExit,
	measure,
	reviewMeasures,
	reviewWallRemaining,
} from "./review-control.ts";
import type { SessionStop } from "./session-run.ts";

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | null =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
const counter = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
function tokens(usage: unknown): number | null {
	const fields = object(usage);
	if (!fields) return null;
	const input = counter(fields.input_tokens);
	const output = counter(fields.output_tokens);
	const creation = counter(fields.cache_creation_input_tokens ?? 0);
	const read = counter(fields.cache_read_input_tokens ?? 0);
	if (input === null || output === null || creation === null || read === null) return null;
	const total = input + output + creation + read;
	return Number.isSafeInteger(total) ? total : null;
}

const emptyExit: Exit = { code: null, signal: null, timedOut: false, stopped: false };

export function claudeReviewArgv(
	executable: string,
	requestedId: string,
	model: string,
	effort: string,
	maxTurns?: number,
): string[] {
	return [
		executable,
		"-p",
		"--restricted",
		"--safe-mode",
		"--strict-mcp-config",
		"--tools",
		"Read",
		"--allowedTools",
		"Read",
		"--permission-prompts",
		"none",
		"--disable-slash-commands",
		"--output-format",
		"stream-json",
		"--verbose",
		"--session-id",
		requestedId,
		"--model",
		model,
		"--effort",
		effort,
		...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
	];
}

export const startClaudeReview: ReviewRunner<Launch> = async (input, progress) => {
	const { verified, requestedId, cwd, signal, attempt, deadlineMs, claudeCardLimits } = input;
	const recipe = verified.recipe;
	if (
		recipe.harness !== "claude-code" ||
		cwd !== input.packet.snapshot.root ||
		requestedId === null ||
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestedId)
	)
		return { ok: false, check: "review-runtime-mismatch", detail: "Claude review launch configuration differs" };
	if (signal.aborted || reviewWallRemaining(input) <= 0)
		return { ok: false, check: "review-runtime-mismatch", detail: "review stopped before spawn" };

	const wantedModel = verified.selection.entry.model;
	const native = input.claudeCardLimits ? input.nativeCard : undefined;
	const observation = native ? observeClaudeCard(native.readPaths) : undefined;
	let submitted = false;
	let cancelAfterInit = false;
	let incompatible = false;
	const st: {
		id: string | null;
		effort: string | null;
		result: Fields | null;
		stop: SessionStop | null;
		detail: string | null;
		tokenFloor: number | null;
		assistantIds: Set<string>;
		finished: boolean;
	} = {
		id: null,
		effort: null,
		result: null,
		stop: null,
		detail: null,
		tokenFloor: null,
		assistantIds: new Set(),
		finished: false,
	};
	const graceMs = reviewCleanupTail(verified.qualification);
	let running: Running | undefined;
	let stopping: Promise<void> | undefined;
	let stopFailed = false;
	let cancelStarted: number | null = null;
	let acknowledged = false;
	let acceptedOutputBytes = 0;
	let outputCapped = false;
	const halt = (why: SessionStop, detail: string | null = null) => {
		if (!st.finished && st.stop === null) {
			st.stop = why;
			st.detail = detail;
			if (why === "cancelled") {
				cancelStarted = performance.now();
				cancelAfterInit = Boolean(native && st.id && submitted && !st.result);
			}
		}
		if (!st.finished && running)
			stopping ??= running.stop().catch(() => {
				stopFailed = true;
			});
		return stopping ?? Promise.resolve();
	};
	const onCancel = () => {
		void halt("cancelled");
	};
	const wall = setTimeout(
		() => {
			void halt("limit:wall");
		},
		Math.max(1, reviewWallRemaining(input)),
	);
	const clear = () => {
		clearTimeout(wall);
		signal.removeEventListener("abort", onCancel);
	};
	signal.addEventListener("abort", onCancel, { once: true });
	try {
		running = startInScope(attempt, input.spawner, "review", {
			argv: claudeReviewArgv(
				recipe.executable.path,
				requestedId,
				wantedModel,
				input.effort,
				claudeCardLimits?.maxTurns,
			),
			env: { ...verified.env },
			cwd,
			output: "pipe",
			stopTimeoutSec: Math.max(1, Math.floor(graceMs / 1000)),
			stopDeadlineMs: deadlineMs + graceMs,
			timeoutMs: Math.max(1, deadlineMs + graceMs - Date.now()),
		});
	} catch {
		clear();
		return { ok: false, check: "review-runtime-mismatch", detail: "native review scope could not start" };
	}
	const scope = running;
	const child = scope.child;
	const { stdout, stdin } = child;
	if (!stdout || !stdin) {
		await halt("errored", "native review needs piped stdio");
		await scope.done.catch(() => {});
		clear();
		return { ok: false, check: "review-runtime-mismatch", detail: "native review requires piped stdio" };
	}

	const invalid = (detail: string) => {
		incompatible = true;
		void halt("errored", detail);
	};
	// 2.1.341 stdout carries effort on assistant frames; earlier builds sent api-request frames.
	const observeEffort = (sent: unknown): boolean => {
		if (sent !== "medium" && sent !== "high") {
			invalid("native effort observation is malformed");
			return false;
		}
		if (sent !== input.effort) {
			invalid("observed native effort differs from requested effort");
			return false;
		}
		st.effort = sent;
		return true;
	};
	const cancelNative = () => {
		if (native?.cancelOnInit && st.id && submitted && !st.result && st.stop === null && !st.finished)
			void halt("cancelled");
	};
	const event = (line: string) => {
		const awaitingNativeDrain = native && st.stop === "cancelled";
		const awaitingCancel =
			!native &&
			claudeCardLimits &&
			st.stop === "cancelled" &&
			cancelStarted !== null &&
			performance.now() - cancelStarted <= claudeCardLimits.graceMs;
		if (st.stop !== null && !awaitingCancel && !awaitingNativeDrain) return;
		let record: Fields | null;
		try {
			record = object(JSON.parse(line));
		} catch {
			return invalid("malformed native review event");
		}
		if (awaitingCancel) {
			if (record?.type === "band-fixture-cancelled" && record.session_id === requestedId) acknowledged = true;
			return;
		}
		if (!record || typeof record.type !== "string" || record.session_id !== requestedId)
			return invalid("missing or foreign native review session id");
		if (st.result) return invalid("unexpected event after terminal native result");
		if (observation && !observation.record(record)) return invalid("unexpected native review tool or call identity");
		if (record.type === "system" && record.subtype === "init") {
			if (
				st.id !== null ||
				record.model !== wantedModel ||
				!Array.isArray(record.tools) ||
				record.tools.length !== 1 ||
				record.tools[0] !== "Read"
			)
				return invalid("native initialization differs from the granted model and tools");
			st.id = requestedId;
			try {
				progress(st.id, { model: wantedModel, effort: st.effort });
				queueMicrotask(cancelNative);
			} catch {
				return invalid("review progress write failed");
			}
		} else if (record.type === "api-request") {
			observeEffort(object(record.output_config)?.effort);
		} else if (record.type === "assistant") {
			const message = object(record.message);
			if (!message || message.model !== wantedModel || typeof message.id !== "string")
				return invalid("assistant model or message identity differs");
			if (record.effort !== undefined && !observeEffort(record.effort)) return;
			const seen = tokens(message.usage);
			if (seen !== null && !st.assistantIds.has(message.id)) {
				st.assistantIds.add(message.id);
				st.tokenFloor = (st.tokenFloor ?? 0) + seen;
				if (st.tokenFloor >= input.grant.reviewBudget.tokens) void halt("limit:tokens");
			}
		} else if (record.type === "result") {
			if (
				!st.id ||
				(record.model !== undefined && record.model !== wantedModel) ||
				Object.keys(object(record.modelUsage) ?? {}).some((model) => model !== wantedModel)
			)
				return invalid("terminal native model or session differs");
			st.result = record;
			if (claudeCardLimits && record.subtype === "error_max_turns") {
				void halt("limit:turns", "review turn limit exhausted");
				return;
			}
			const observed = tokens(record.usage);
			if (observed !== null && observed >= input.grant.reviewBudget.tokens) {
				st.tokenFloor = Math.max(st.tokenFloor ?? 0, observed);
				void halt("limit:tokens");
			}
		}
	};
	// Decode complete UTF-8 frames and wait for stream settlement even after a result.
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let pending = "";
	const maxFrame = Math.max(1024 * 1024, verified.qualification.maxPacketBytes * 4);
	const acceptOutput = (chunk: Buffer) => {
		if (!claudeCardLimits) return true;
		if (outputCapped) return false;
		if (acceptedOutputBytes + chunk.length > claudeCardLimits.maxOutputBytes) {
			outputCapped = true;
			void halt("limit:output", "combined review stdout/stderr byte limit exceeded");
			return false;
		}
		acceptedOutputBytes += chunk.length;
		return true;
	};
	stdout.on("data", (chunk: Buffer) => {
		if (!acceptOutput(chunk)) return;
		try {
			pending += decoder.decode(chunk, { stream: true });
			let cut = pending.indexOf("\n");
			while (cut !== -1) {
				if (cut > maxFrame) return invalid("native review frame exceeds its bound");
				event(pending.slice(0, cut));
				pending = pending.slice(cut + 1);
				cut = pending.indexOf("\n");
			}
			if (pending.length > maxFrame) invalid("native review frame exceeds its bound");
		} catch {
			invalid("native review stream is not UTF-8");
		}
	});
	const drained = new Promise<void>((resolve) => {
		stdout.once("end", () => {
			try {
				if (pending + decoder.decode() !== "") invalid("truncated native review event");
			} catch {
				invalid("native review stream is not UTF-8");
			}
			resolve();
		});
		stdout.once("close", resolve);
	});
	stdout.on("error", () => invalid("native review output failed"));
	const stderr = child.stderr;
	const drainedErr =
		claudeCardLimits && stderr
			? new Promise<void>((resolve) => {
					stderr.on("data", acceptOutput);
					stderr.once("end", resolve);
					stderr.once("close", resolve);
					stderr.once("error", () => invalid("native review stderr failed"));
				})
			: Promise.resolve();
	if (!claudeCardLimits) stderr?.resume();
	stdin.on("error", () => invalid("native review input closed"));
	child.once("error", () => invalid("native review process failed"));
	const done = (async (): Promise<Evidence> => {
		const exit = await scope.done.catch(() => ({ ...emptyExit, error: "review scope settlement failed" }));
		const drainedToEnd = await withinMs(
			Promise.all([drained, drainedErr]).then(() => true),
			graceMs,
		);
		if (drainedToEnd !== true) {
			invalid("native review stream did not close");
			stdout.destroy();
			if (claudeCardLimits) stderr?.destroy();
		}
		await stopping;
		st.finished = true;
		clear();
		if (claudeCardLimits && exit.timedOut && st.stop === null) st.stop = "limit:wall";
		const result = st.result;
		const rawTokens = tokens(result?.usage);
		const modelUsage = object(object(result?.modelUsage)?.[wantedModel]);
		const totalCost = counter(result?.total_cost_usd);
		const rawListUsd = modelUsage?.costBasis === "list" && counter(modelUsage.costUSD) === totalCost ? totalCost : null;
		const reason = result?.terminal_reason === "included_allowance_exhausted" ? "review-allowance-exhausted" : null;
		const valid =
			reason === null &&
			result?.subtype === "success" &&
			result.is_error === false &&
			typeof result.result === "string" &&
			result.result.length > 0 &&
			(rawTokens === null || rawTokens >= (st.tokenFloor ?? 0));
		const clean = valid && !st.stop && !badExit(exit) && !stopFailed;
		return {
			sessionId: st.id,
			model: st.id ? wantedModel : null,
			effort: st.effort,
			acknowledged: acknowledged ? true : null,
			...(claudeCardLimits ? { acceptedOutputBytes } : {}),
			...(observation
				? {
						nativeCard: {
							cancelAfterInit,
							terminalSeen: result !== null,
							drainComplete:
								drainedToEnd === true &&
								stdout.readableEnded &&
								Boolean(stderr?.readableEnded) &&
								!outputCapped &&
								!incompatible,
							incompatible: incompatible || (submitted && st.stop === null && !valid),
							observations: observation.receipt(submitted),
						},
					}
				: {}),
			exit: stopFailed ? { ...exit, stopError: "native review stop failed" } : exit,
			usage: {
				...reviewMeasures(null, rawListUsd, "Claude Code stream", clean),
				tokens: measure(
					rawTokens === null ? st.tokenFloor : Math.max(rawTokens, st.tokenFloor ?? 0),
					"tokens",
					rawTokens !== null || st.tokenFloor !== null ? "Claude Code stream" : null,
					clean && rawTokens !== null,
				),
			},
			text: clean && typeof result?.result === "string" ? result.result : null,
			stop: st.stop ?? (clean ? "settled" : "errored"),
			detail: clean ? null : (st.detail ?? reason ?? "native review did not settle with a valid result"),
		};
	})();
	if (input.claudeCardLimits && input.nativeCard && !(await scope.ready)) {
		void halt("errored", "native review child was not released for submission");
	} else if (signal.aborted || st.stop !== null) onCancel();
	else if (reviewWallRemaining(input) <= 0) void halt("limit:wall");
	else if (verified.loginValidUntil !== null && Date.now() >= verified.loginValidUntil)
		void halt("errored", "review-auth-mismatch: native plan login expired before prompting");
	else {
		try {
			stdin.end(input.packet.bytes, (error?: Error | null) => {
				if (error) return invalid("native review packet write failed");
				submitted = true;
				cancelNative();
			});
		} catch {
			invalid("native review input closed");
		}
	}
	return { ok: true, value: { stop: () => halt("cancelled"), done } };
};
