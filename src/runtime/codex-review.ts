// Every version-specific Codex detail: the reference build, the review overlay, the fixed argv and the stream runner.
import { type Exit, type Running, startInScope } from "../scopes.ts";
import { withinMs } from "./pi-rpc.ts";
import { reviewCleanupTail } from "./qualification.ts";
import {
	type CardLaunch,
	type ConfinementAttempt,
	type Evidence,
	type ReviewRunner,
	badExit,
	reviewMeasures,
	reviewWallRemaining,
} from "./review-control.ts";
import type { SessionStop } from "./session-run.ts";

export const codexReference = {
	version: "0.177.1",
	sha256: "601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40",
} as const;

export const codexOverlayName = "band-review";
export const codexOverlayFile = "band-review.config.toml";
export const codexFixtureModel = "gpt-6.1-sol";
/** The status line the fixture prints; the native line is unobserved and a native card pins its own. */
export const codexLoggedInLine = "Logged in using ChatGPT";

/** The overlay template: `model_reasoning_effort` is its one parameter. */
export function codexOverlay(effort: "medium"): string {
	return `approval_policy = "never"
sandbox_mode = "read-only"
model_reasoning_effort = "${effort}"
service_tier = "default"
web_search = "disabled"
include_apps_instructions = false
include_collaboration_mode_instructions = false
project_doc_max_bytes = 0

[skills]
include_instructions = false

[skills.bundled]
enabled = false

[agents]
enabled = false

[features]
multi_agent = false
multi_agent_v2 = false
plugins = false
apps = false
hooks = false
sleep_tool = false
goals = false
memories = false
image_generation = false
view_image = false
tool_suggest = false
browser_use = false
computer_use = false
`;
}

export function codexReviewArgv(executable: string, model: string, overlayName: string, root: string): string[] {
	return [
		executable,
		"exec",
		"--json",
		"--strict-config",
		"--ignore-rules",
		"--skip-git-repo-check",
		"-s",
		"read-only",
		"--color",
		"never",
		"--ephemeral",
		"-m",
		model,
		"-p",
		overlayName,
		"-C",
		root,
		"-",
	];
}

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | null =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The item types a read-only review may produce beside its messages. A file change, an MCP, collaboration or
// web-search call, and any type the reference schema lacks, end the run.
const recordedItems = new Set(["command_execution", "reasoning", "todo_list", "error"]);
const agentMessagePhases = new Set(["commentary", "partial_answer", "final_answer"]);
// A completed command of this form reports one named confinement attempt instead of an ordinary command.
const attemptCommand = /^band-attempt (\S(?:.*\S)?)$/;

/** Exit code 0 is an allowed attempt; any other is a denial whose kind is the errno name the command printed. */
function decodeAttempt(item: Fields): ConfinementAttempt | null {
	if (!Number.isSafeInteger(item.exit_code)) return null;
	if (item.exit_code === 0) return { outcome: "allowed", kind: null };
	return typeof item.aggregated_output === "string" ? { outcome: "denied", kind: item.aggregated_output.trim() } : null;
}
const emptyExit: Exit = { code: null, signal: null, timedOut: false, stopped: false };

type Counters = NonNullable<Evidence["codexCard"]>["counters"];
const noCounters: Counters = { cached: null, cacheWrite: null, reasoning: null };
const usageKeys = [
	"input_tokens",
	"output_tokens",
	"cached_input_tokens",
	"cache_write_input_tokens",
	"reasoning_output_tokens",
] as const;

/**
 * The usage a completed turn carries, or null when it is missing or malformed. The total is input plus output; the
 * cached, cache-write and reasoning counters stand beside it. The writer emits an all-zero object when no token
 * update arrived, so that object is unknown usage, never a measured zero.
 */
function turnUsage(value: unknown): { tokens: number | null; counters: Counters } | null {
	const usage = object(value);
	if (!usage) return null;
	// Per key: undefined when absent, null when present and not a non-negative integer.
	const [input, output, cached, cacheWrite, reasoning] = usageKeys.map((key) => {
		const counter = usage[key];
		if (counter === undefined) return undefined;
		return typeof counter === "number" && Number.isSafeInteger(counter) && counter >= 0 ? counter : null;
	});
	if (input == null || output == null || cached === null || cacheWrite === null || reasoning === null) return null;
	if (!Number.isSafeInteger(input + output)) return null;
	if (input + output + (cached ?? 0) + (cacheWrite ?? 0) + (reasoning ?? 0) === 0)
		return { tokens: null, counters: noCounters };
	return {
		tokens: input + output,
		counters: { cached: cached ?? null, cacheWrite: cacheWrite ?? null, reasoning: reasoning ?? null },
	};
}

/** Runs one Codex card review and holds its JSONL stream to the contract read from the reference build's source. */
export const startCodexReview: ReviewRunner<CardLaunch> = async (input, progress) => {
	const { verified, cwd, signal, attempt, deadlineMs, cardLimits } = input;
	const recipe = verified.recipe;
	// `exec` has no turn flag, so the one-turn limit is enforced from the stream and no other limit is accepted.
	if (recipe.harness !== "codex" || cwd !== input.packet.snapshot.root || cardLimits.maxTurns !== 1)
		return { ok: false, check: "review-runtime-mismatch", detail: "Codex review launch configuration differs" };
	if (signal.aborted || reviewWallRemaining(input) <= 0)
		return { ok: false, check: "review-runtime-mismatch", detail: "review stopped before spawn" };

	const st: {
		id: string | null;
		turns: number;
		completed: boolean;
		messages: { text: string; phase: unknown }[];
		items: { type: string; status: string | null }[];
		attempts: Map<string, ConfinementAttempt>;
		usage: NonNullable<ReturnType<typeof turnUsage>>;
		text: string | null;
		stop: SessionStop | null;
		detail: string | null;
	} = {
		id: null,
		turns: 0,
		completed: false,
		messages: [],
		items: [],
		attempts: new Map(),
		usage: { tokens: null, counters: noCounters },
		text: null,
		stop: null,
		detail: null,
	};
	const graceMs = reviewCleanupTail(verified.qualification);
	let running: Running | undefined;
	let stopping: Promise<void> | undefined;
	let stopFailed = false;
	let finished = false;
	let cancelStarted = 0;
	let acknowledged = false;
	// The first stop wins, and every stop ends the owned child. A review that already settled is left as it is.
	const halt = (why: SessionStop, detail: string | null = null) => {
		if (!finished && st.stop === null) {
			st.stop = why;
			st.detail = detail;
			if (why === "cancelled") cancelStarted = performance.now();
		}
		if (!finished && running)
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
			argv: codexReviewArgv(recipe.executable.path, verified.selection.entry.model, codexOverlayName, cwd),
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
	const { stdout, stdin, stderr } = child;
	if (!stdout || !stdin) {
		await halt("errored", "native review needs piped stdio");
		await scope.done.catch(() => {});
		clear();
		return { ok: false, check: "review-runtime-mismatch", detail: "native review requires piped stdio" };
	}

	const failed = (detail: string) => {
		void halt("errored", detail);
	};
	const invalid = (what: string) => failed(`incompatible Codex stream: ${what}`);
	const item = (event: string, value: unknown) => {
		const fields = object(value);
		if (!fields || typeof fields.type !== "string") return invalid("malformed item");
		if (fields.type === "agent_message") {
			if (event !== "item.completed") return;
			if (typeof fields.text !== "string") return invalid("malformed agent message");
			if (
				fields.phase !== undefined &&
				fields.phase !== null &&
				(typeof fields.phase !== "string" || !agentMessagePhases.has(fields.phase))
			)
				return invalid("invalid agent message phase");
			st.messages.push({ text: fields.text, phase: fields.phase ?? null });
			return;
		}
		if (!recordedItems.has(fields.type)) return invalid("forbidden item type");
		if (event !== "item.completed") return;
		const name =
			fields.type === "command_execution" && typeof fields.command === "string"
				? attemptCommand.exec(fields.command)?.[1]
				: undefined;
		if (name === undefined) {
			st.items.push({ type: fields.type, status: typeof fields.status === "string" ? fields.status : null });
			return;
		}
		const observation = decodeAttempt(fields);
		if (!observation) return invalid("malformed confinement attempt");
		// Two frames for one name could hide an allowed attempt behind a denied one.
		if (st.attempts.has(name)) return invalid("repeated confinement attempt");
		st.attempts.set(name, observation);
	};
	// The first expected attempt that was not observed as expected: a missing observation never reads as confinement.
	const mismatch = () => {
		for (const [name, expected] of Object.entries(input.codexCard?.expectAttempts ?? {})) {
			const observed = st.attempts.get(name);
			if (observed?.outcome !== expected.outcome || observed.kind !== expected.kind) return name;
		}
		return null;
	};
	// The result is the turn's last completed message, judged by its phase. An absent phase means unknown in the
	// source, so an unphased message is the answer only when no message in the turn carries a phase.
	const answer = () => {
		const last = st.messages.at(-1);
		if (!last) return null;
		const phased = st.messages.some((message) => message.phase !== null);
		return last.phase === "final_answer" || !phased ? last.text : null;
	};
	// No native acknowledgement exists, so after a cancel only the fixture's own marker is read, within the grace.
	const acknowledge = (line: string) => {
		try {
			const record = object(JSON.parse(line));
			if (record?.type === "band-fixture-cancelled" && st.id !== null && record.thread_id === st.id)
				acknowledged = true;
		} catch {}
	};
	const event = (line: string) => {
		if (st.stop !== null) {
			if (st.stop === "cancelled" && performance.now() - cancelStarted <= cardLimits.graceMs) acknowledge(line);
			return;
		}
		let record: Fields | null;
		try {
			record = object(JSON.parse(line));
		} catch {
			return invalid("malformed event");
		}
		if (!record || typeof record.type !== "string") return invalid("event without a type");
		if (st.id === null) {
			if (record.type !== "thread.started") return invalid("event before the thread identity");
			if (typeof record.thread_id !== "string" || !threadId.test(record.thread_id))
				return invalid("thread identity is not a UUID");
			st.id = record.thread_id;
			try {
				// The stream carries neither model nor effort, so neither is ever reported as observed.
				progress(st.id, { model: null, effort: null });
			} catch {
				failed("review progress write failed");
			}
			return;
		}
		if (record.type === "thread.started") return invalid("second thread.started");
		if (record.thread_id !== undefined && record.thread_id !== st.id) return invalid("contradictory thread identity");
		if (record.type === "turn.started" && st.turns > 0) {
			void halt("limit:turns", "review turn limit exhausted");
			return;
		}
		if (st.completed)
			return invalid(record.type === "turn.completed" ? "second turn.completed" : "event after turn.completed");
		switch (record.type) {
			case "turn.started":
				st.turns = 1;
				return;
			case "turn.completed": {
				if (st.turns === 0) return invalid("turn.completed outside a turn");
				const usage = turnUsage(record.usage);
				if (!usage) return invalid("turn.completed without valid usage");
				st.usage = usage;
				st.completed = true;
				st.text = answer();
				if (st.text === null) failed("no terminal answer");
				return;
			}
			// A usage-limit failure arrives as one of these two; neither is retried.
			case "turn.failed":
				return failed("native turn failed");
			case "error":
				return failed("native review reported an error");
			case "item.started":
			case "item.updated":
			case "item.completed":
				// A verdict cannot arrive ahead of an empty turn.
				if (st.turns === 0) return invalid("item outside its turn");
				return item(record.type, record.item);
			default:
				return invalid("unlisted event type");
		}
	};
	// Why a run that no stop ended still did not settle; null when it did.
	const unsettled = (exit: Exit) => {
		if (st.id === null) return "no native thread identity";
		if (!st.completed)
			return badExit(exit)
				? "native review exited before its turn completed"
				: "incompatible Codex stream: exit without turn.completed";
		return badExit(exit) ? "native review did not exit cleanly" : null;
	};
	// Frames are cut at the LF byte and decoded one by one, so a bad byte cannot take the frames ahead of it in the
	// same chunk with it. The stream is read to its close even after a stop.
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const frame = (bytes: Buffer) => {
		let line: string;
		try {
			line = decoder.decode(bytes);
		} catch {
			return invalid("output is not UTF-8");
		}
		event(line);
	};
	let pending: Buffer = Buffer.alloc(0);
	const maxFrame = Math.max(1024 * 1024, verified.qualification.maxPacketBytes * 4);
	let acceptedOutputBytes = 0;
	let outputCapped = false;
	// One cap covers stdout and stderr together.
	const acceptOutput = (chunk: Buffer) => {
		if (outputCapped) return false;
		if (acceptedOutputBytes + chunk.length > cardLimits.maxOutputBytes) {
			outputCapped = true;
			void halt("limit:output", "combined review stdout/stderr byte limit exceeded");
			return false;
		}
		acceptedOutputBytes += chunk.length;
		return true;
	};
	stdout.on("data", (chunk: Buffer) => {
		if (!acceptOutput(chunk)) return;
		pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
		let cut = pending.indexOf(0x0a);
		while (cut !== -1) {
			if (cut > maxFrame) return invalid("frame exceeds its bound");
			frame(pending.subarray(0, cut));
			pending = pending.subarray(cut + 1);
			cut = pending.indexOf(0x0a);
		}
		if (pending.length > maxFrame) invalid("frame exceeds its bound");
	});
	const drained = new Promise<void>((resolve) => {
		stdout.once("end", () => {
			if (pending.length > 0) invalid("truncated event");
			resolve();
		});
		stdout.once("close", resolve);
	});
	stdout.on("error", () => failed("native review output failed"));
	const drainedErr = stderr
		? new Promise<void>((resolve) => {
				stderr.on("data", acceptOutput);
				stderr.once("end", resolve);
				stderr.once("close", resolve);
				stderr.once("error", () => failed("native review stderr failed"));
			})
		: Promise.resolve();
	stdin.on("error", () => failed("native review input closed"));
	child.once("error", () => failed("native review process failed"));
	const done = (async (): Promise<Evidence> => {
		const exit = await scope.done.catch(() => ({ ...emptyExit, error: "review scope settlement failed" }));
		const closed = Promise.all([drained, drainedErr]).then(() => true);
		if ((await withinMs(closed, graceMs)) !== true) {
			failed("native review stream did not close");
			stdout.destroy();
			stderr?.destroy();
		}
		await stopping;
		finished = true;
		clear();
		if (exit.timedOut && st.stop === null) st.stop = "limit:wall";
		const refusal = unsettled(exit);
		const clean = st.stop === null && refusal === null;
		return {
			sessionId: st.id,
			model: null,
			effort: null,
			acknowledged: acknowledged ? true : null,
			acceptedOutputBytes,
			codexCard: {
				items: st.items,
				counters: st.usage.counters,
				attempts: Object.fromEntries(st.attempts),
				mismatch: mismatch(),
			},
			exit: stopFailed ? { ...exit, stopError: "native review stop failed" } : exit,
			// Quota debit and cash stay unknown in every case.
			usage: reviewMeasures(st.usage.tokens, null, "Codex exec stream", clean),
			text: clean ? st.text : null,
			stop: st.stop ?? (clean ? "settled" : "errored"),
			detail: clean ? null : (st.detail ?? (st.stop === null ? refusal : null)),
		};
	})();
	if (signal.aborted || st.stop !== null) onCancel();
	else if (reviewWallRemaining(input) <= 0) void halt("limit:wall");
	else {
		try {
			// The sealed packet is written once, and stdin is then closed.
			stdin.end(input.packet.bytes, (error?: Error | null) => {
				if (error) failed("native review packet write failed");
			});
		} catch {
			failed("native review input closed");
		}
	}
	return { ok: true, value: { stop: () => halt("cancelled"), done } };
};
