// Every version-specific Codex detail: the reference build, the review overlay, the fixed argv and the stream runner.
import { type Exit, type Running, startInScope } from "../scopes.ts";
import { withinMs } from "./pi-rpc.ts";
import { reviewCleanupTail } from "./qualification.ts";
import {
	type CardLaunch,
	type Evidence,
	type ReviewRunner,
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
const emptyExit: Exit = { code: null, signal: null, timedOut: false, stopped: false };

/** Runs one Codex card review and holds its JSONL stream to the contract read from the reference build's source. */
export const startCodexReview: ReviewRunner<CardLaunch> = async (input, progress) => {
	const { verified, cwd, signal, attempt, deadlineMs, cardLimits } = input;
	const recipe = verified.recipe;
	// `exec` has no turn flag, so the one-turn limit is enforced from the stream and no other limit is accepted.
	if (recipe.harness !== "codex" || cwd !== input.packet.snapshot.root || cardLimits.maxTurns !== 1)
		return { ok: false, check: "review-runtime-mismatch", detail: "Codex review launch configuration differs" };
	if (signal.aborted || reviewWallRemaining(input) <= 0)
		return { ok: false, check: "review-runtime-mismatch", detail: "review stopped before spawn" };

	const st: { id: string | null; stop: SessionStop | null; detail: string | null } = {
		id: null,
		stop: null,
		detail: null,
	};
	const graceMs = reviewCleanupTail(verified.qualification);
	let running: Running | undefined;
	let stopping: Promise<void> | undefined;
	let stopFailed = false;
	// The first stop wins, and every stop ends the owned child.
	const halt = (why: SessionStop, detail: string | null = null) => {
		if (st.stop === null) {
			st.stop = why;
			st.detail = detail;
		}
		if (running)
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
	const event = (line: string) => {
		if (st.stop !== null) return;
		let record: Fields | null;
		try {
			record = object(JSON.parse(line));
		} catch {
			return;
		}
		if (st.id === null) {
			if (record?.type !== "thread.started") return invalid("event before the thread identity");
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
		if (record?.type === "thread.started") return invalid("second thread.started");
		if (record?.thread_id !== undefined && record.thread_id !== st.id) return invalid("contradictory thread identity");
	};
	// Decode complete UTF-8 frames and wait for the stream to close even after a stop.
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let pending = "";
	stdout.on("data", (chunk: Buffer) => {
		try {
			pending += decoder.decode(chunk, { stream: true });
			let cut = pending.indexOf("\n");
			while (cut !== -1) {
				event(pending.slice(0, cut));
				pending = pending.slice(cut + 1);
				cut = pending.indexOf("\n");
			}
		} catch {
			invalid("stream is not UTF-8");
		}
	});
	const drained = new Promise<void>((resolve) => {
		stdout.once("end", resolve);
		stdout.once("close", resolve);
	});
	stdout.on("error", () => failed("native review output failed"));
	stderr?.resume();
	stdin.on("error", () => failed("native review input closed"));
	child.once("error", () => failed("native review process failed"));
	const done = (async (): Promise<Evidence> => {
		const exit = await scope.done.catch(() => ({ ...emptyExit, error: "review scope settlement failed" }));
		if ((await withinMs(drained, graceMs)) === null) {
			failed("native review stream did not close");
			stdout.destroy();
		}
		await stopping;
		clear();
		if (exit.timedOut && st.stop === null) st.stop = "limit:wall";
		const refusal = st.id === null ? "no native thread identity" : null;
		const clean = st.stop === null && refusal === null;
		return {
			sessionId: st.id,
			model: null,
			effort: null,
			acknowledged: null,
			exit: stopFailed ? { ...exit, stopError: "native review stop failed" } : exit,
			usage: reviewMeasures(null, null, "Codex exec stream", clean),
			text: null,
			stop: st.stop ?? (clean ? "settled" : "errored"),
			detail: clean ? null : (st.detail ?? refusal),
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
