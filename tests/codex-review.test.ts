import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { parseReview } from "../src/findings.ts";
import { canonicalJson } from "../src/request.ts";
import {
	type CardLaunch,
	type CodexCardEntry,
	type ConfinementAttempt,
	type Recipe,
	codexFixtureModel,
	codexLoggedInLine,
	codexOverlay,
	codexOverlayFile,
	codexOverlayName,
	codexReference,
	codexReviewArgv,
	readClaudeRecipe,
	readCodexRecipe,
	startCodexReview,
} from "../src/runtime/index.ts";
import type { Exit, SpawnSpec, Spawner } from "../src/scopes.ts";
import { tmpDir } from "./helpers/tmp.ts";

const digestOf = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const claudeRecipe = (directory: string) => ({
	schema: 1,
	harness: "claude-code",
	executable: { path: join(directory, "claude"), sha256: "a".repeat(64) },
	payload: [],
	version: "2.1.341",
	platform: "linux/x64",
	home: join(directory, "home"),
	configDir: join(directory, "config"),
	xdgConfigHome: join(directory, "xdg-config"),
	xdgStateHome: join(directory, "xdg-state"),
	xdgCacheHome: join(directory, "xdg-cache"),
});

const codexRecipe = (directory: string): Record<string, unknown> => ({
	schema: 1,
	harness: "codex",
	executable: { path: join(directory, "codex"), sha256: "b".repeat(64) },
	payload: [],
	version: codexReference.version,
	platform: "linux/x64",
	home: join(directory, "home"),
	codexHome: join(directory, "codex-home"),
	xdgConfigHome: join(directory, "xdg-config"),
	xdgStateHome: join(directory, "xdg-state"),
	xdgCacheHome: join(directory, "xdg-cache"),
	config: { path: join(directory, "codex-home", codexOverlayFile), sha256: digestOf(codexOverlay("medium")) },
});

/** Writes a recipe file and returns the pin that `readCodexRecipe` takes. */
function pinRecipe(recipe: unknown) {
	const bytes = Buffer.from(JSON.stringify(recipe));
	const path = join(tmpDir("band-codex-recipe-"), "recipe.json");
	writeFileSync(path, bytes);
	return { path, sha256: digestOf(bytes) };
}

describe("codex launch vector", () => {
	it("is the fixed vector element by element", () => {
		expect(codexReviewArgv("/x/codex", "gpt-6.1-sol", "band-review", "/work/root")).toEqual([
			"/x/codex",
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
			"gpt-6.1-sol",
			"-p",
			"band-review",
			"-C",
			"/work/root",
			"-",
		]);
	});

	it("carries none of the options the probes ruled out", () => {
		const argv = codexReviewArgv("/x/codex", codexFixtureModel, codexOverlayName, "/work/root");
		for (const banned of ["--ignore-user-config", "-c", "-o", "--output-schema"]) expect(argv).not.toContain(banned);
	});

	it("pins the reference build and the fixture constants", () => {
		expect(codexReference).toEqual({
			version: "0.177.1",
			sha256: "601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40",
		});
		expect(codexOverlayName).toBe("band-review");
		expect(codexOverlayFile).toBe("band-review.config.toml");
		expect(codexFixtureModel).toBe("gpt-6.1-sol");
		expect(codexLoggedInLine.length).toBeGreaterThan(0);
	});
});

describe("codex overlay", () => {
	it("renders the attached template bytes", () => {
		const overlay = codexOverlay("medium");
		expect(digestOf(overlay)).toBe("0ac8058d7561204e48407acea456ac4a43deae65a6892faab4f20b5a705109ab");
		expect(Buffer.byteLength(overlay)).toBe(597);
	});
});

describe("codex recipe", () => {
	it("accepts a valid recipe", () => {
		const recipe = codexRecipe(tmpDir());
		expect(readCodexRecipe(pinRecipe(recipe))).toEqual(recipe);
	});

	it("refuses a Claude recipe", () => {
		expect(() => readCodexRecipe(pinRecipe(claudeRecipe(tmpDir())))).toThrow(/recipe/);
	});

	it("refuses a missing config", () => {
		const { config: _config, ...rest } = codexRecipe(tmpDir());
		expect(() => readCodexRecipe(pinRecipe(rest))).toThrow(/recipe\.config/);
	});

	it("refuses a relative directory", () => {
		expect(() => readCodexRecipe(pinRecipe({ ...codexRecipe(tmpDir()), codexHome: "codex-home" }))).toThrow(
			/recipe\.codexHome/,
		);
	});

	it("refuses a non-empty payload", () => {
		const directory = tmpDir();
		const extra = { path: join(directory, "extra"), sha256: "c".repeat(64) };
		expect(() => readCodexRecipe(pinRecipe({ ...codexRecipe(directory), payload: [extra] }))).toThrow(
			/recipe\.payload/,
		);
	});

	it("is refused by the Claude reader", () => {
		expect(() => readClaudeRecipe(pinRecipe(codexRecipe(tmpDir())))).toThrow(/recipe/);
	});
});

const fixture = fileURLToPath(new URL("fixtures/review-card/codex.ts", import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const children: ChildProcess[] = [];
afterEach(() => {
	for (const child of children.splice(0))
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/** Runs the fixture directly on the launch's key-by-key environment plus the slot variable; a stop is TERM, then KILL. */
function fixtureSpawner(slot: string, graceMs: number, backendWallMs?: number) {
	const seen = { specs: [] as SpawnSpec[], stops: 0, term: 0, kill: 0 };
	const spawner: Spawner = (spec) => {
		seen.specs.push(spec);
		const child = spawn(process.execPath, spec.argv, {
			cwd: spec.cwd,
			env: { ...spec.env, BAND_FIXTURE_SLOT: slot },
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		children.push(child);
		let exited = false;
		let stopped = false;
		let stopping: Promise<void> | undefined;
		const exit = new Promise<Pick<Exit, "code" | "signal">>((resolve) =>
			child.once("exit", (code, signal) => {
				exited = true;
				resolve({ code, signal });
			}),
		);
		const stop = () => {
			seen.stops++;
			stopping ??= (async () => {
				if (exited) return;
				stopped = true;
				seen.term++;
				child.kill("SIGTERM");
				if (await Promise.race([exit.then(() => true), sleep(graceMs, false)])) return;
				seen.kill++;
				child.kill("SIGKILL");
				await exit;
			})();
			return stopping;
		};
		// A card backend holds its own wall clock and reports the stop it made as a timeout.
		let timedOut = false;
		const wall =
			backendWallMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						void stop();
					}, backendWallMs);
		const done = exit.then(async (fields) => {
			clearTimeout(wall);
			await stopping;
			return { ...fields, timedOut, stopped };
		});
		return { unit: spec.unit, child, done, stop };
	};
	return { spawner, seen };
}

type Options = {
	wallMs?: number;
	backendWallMs?: number;
	maxOutputBytes?: number;
	graceMs?: number;
	expectAttempts?: Record<string, ConfinementAttempt> | null;
};

function setup(scenario: string, options: Options = {}) {
	const directory = realpathSync(tmpDir("band-codex-run-"));
	const make = (name: string) => {
		const path = join(directory, name);
		mkdirSync(path, { mode: 0o700 });
		return path;
	};
	const slot = make("slot");
	const root = make("review-data");
	writeFileSync(join(slot, "scenario"), scenario);
	const recipe: Extract<Recipe, { harness: "codex" }> = {
		schema: 1,
		harness: "codex",
		executable: { path: fixture, sha256: digestOf(readFileSync(fixture)) },
		payload: [],
		version: "offline-fixture",
		platform: `${process.platform}/${process.arch}`,
		home: make("home"),
		codexHome: make("codex"),
		xdgConfigHome: make("xdg-config"),
		xdgStateHome: make("xdg-state"),
		xdgCacheHome: make("xdg-cache"),
		config: { path: join(directory, "codex", codexOverlayFile), sha256: digestOf(codexOverlay("medium")) },
	};
	const entry: CodexCardEntry = {
		harness: "codex",
		model: codexFixtureModel,
		family: "openai",
		funding: "included-only",
		recipe_file: join(directory, "recipe.json"),
		recipe_sha256: digestOf("recipe"),
		qualification_file: join(directory, "card.json"),
		qualification_sha256: digestOf("card"),
	};
	const bytes = Buffer.from("packet Ω ".repeat(2_000));
	const graceMs = options.graceMs ?? 200;
	const wallMs = options.wallMs ?? 10_000;
	const { spawner, seen } = fixtureSpawner(slot, graceMs, options.backendWallMs);
	const controller = new AbortController();
	const attempt = createAttempt(tmpDir(), {});
	const input: CardLaunch = {
		verified: {
			selection: { entry, binding: { name: "offline-fixture", digest: digestOf(canonicalJson(entry)) } },
			recipe,
			loginValidUntil: null,
			env: {
				PATH: "/usr/bin:/bin",
				LANG: "C.UTF-8",
				HOME: recipe.home,
				CODEX_HOME: recipe.codexHome,
				XDG_CONFIG_HOME: recipe.xdgConfigHome,
				XDG_STATE_HOME: recipe.xdgStateHome,
				XDG_CACHE_HOME: recipe.xdgCacheHome,
			},
			qualification: { maxPacketBytes: bytes.length, cleanupTailMs: 0 },
		},
		grant: { reviewBudget: { tokens: Number.MAX_SAFE_INTEGER, wallSeconds: wallMs / 1000 } },
		attempt,
		packet: {
			bytes,
			digest: digestOf(bytes),
			rubricDigest: digestOf("rubric"),
			profileDigest: null,
			snapshot: {
				root,
				digest: digestOf("index"),
				manifestPath: join(directory, "review-snapshot.json"),
				indexText: "index",
			},
		},
		effort: "medium",
		requestedId: randomUUID(),
		cwd: root,
		spawner,
		signal: controller.signal,
		deadlineMs: Date.now() + wallMs,
		deadlineMono: performance.now() + wallMs,
		cardLimits: { maxTurns: 1, maxOutputBytes: options.maxOutputBytes ?? 256 * 1024, graceMs },
		codexCard: { expectAttempts: options.expectAttempts ?? null },
	};
	const progress: { id: string; model: string | null; effort: string | null }[] = [];
	const onProgress: Parameters<typeof startCodexReview>[1] = (id, observed) => progress.push({ id, ...observed });
	const thread = () => readFileSync(join(slot, "thread-id"), "utf8");
	return { input, slot, seen, controller, attempt, progress, onProgress, thread };
}

/** Starts the review; `during` runs while it is in flight, and the settled evidence is returned. */
async function run(
	scenario: string,
	options: Options = {},
	during?: (flight: ReturnType<typeof setup> & { stop: () => Promise<void> }) => Promise<void>,
) {
	const f = setup(scenario, options);
	try {
		const started = await startCodexReview(f.input, f.onProgress);
		if (!started.ok) throw new Error(started.detail);
		await during?.({ ...f, stop: started.value.stop });
		return { ...f, result: await started.value.done };
	} finally {
		f.attempt.lock.release();
	}
}

const ready = (slot: string) => expect.poll(() => existsSync(join(slot, "ready")), { timeout: 10_000 }).toBe(true);
const incompatible = (what: string) => ({
	stop: "errored",
	text: null,
	detail: `incompatible Codex stream: ${what}`,
});

describe("Codex fixture login status", () => {
	function status(scenario?: string) {
		const slot = tmpDir("band-codex-status-");
		if (scenario !== undefined) writeFileSync(join(slot, "scenario"), scenario);
		const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: slot, BAND_FIXTURE_SLOT: slot };
		const ran = spawnSync(process.execPath, [fixture, "login", "status"], { env, encoding: "utf8", timeout: 10_000 });
		return { ...ran, slot };
	}

	it("prints the pinned line when the slot names no scenario", () => {
		const ran = status();
		expect(ran).toMatchObject({ status: 0, stdout: `${codexLoggedInLine}\n` });
		expect(JSON.parse(readFileSync(join(ran.slot, "argv.json"), "utf8"))).toEqual(["login", "status"]);
	});

	it.each([
		["status-unknown", 0],
		["status-failed", 1],
	])("prints another line under %s", (scenario, code) => {
		const ran = status(scenario);
		expect(ran.status).toBe(code);
		expect(ran.stdout).not.toContain(codexLoggedInLine);
	});

	it("writes past the preflight output cap under status-flood", () => {
		expect(status("status-flood").stdout.length).toBeGreaterThan(4096);
	});

	it("prints the pinned line late under status-slow", () => {
		const before = performance.now();
		expect(status("status-slow")).toMatchObject({ status: 0, stdout: `${codexLoggedInLine}\n` });
		expect(performance.now() - before).toBeGreaterThanOrEqual(450);
	});

	it("waits for a signal under status-hang", async () => {
		const slot = tmpDir("band-codex-status-");
		writeFileSync(join(slot, "scenario"), "status-hang");
		const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: slot, BAND_FIXTURE_SLOT: slot };
		const child = spawn(process.execPath, [fixture, "login", "status"], { env, stdio: "ignore" });
		children.push(child);
		const exit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
		await ready(slot);
		child.kill("SIGTERM");
		expect(await exit).toEqual({ code: null, signal: "SIGTERM" });
	});

	it("refuses an unknown status scenario and an unknown command", () => {
		expect(status("success-ish").status).not.toBe(0);
		const slot = tmpDir("band-codex-status-");
		const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: slot, BAND_FIXTURE_SLOT: slot };
		expect(spawnSync(process.execPath, [fixture, "review"], { env, timeout: 5_000 }).status).not.toBe(0);
	});
});

describe("Codex review launch and thread identity", () => {
	it("clean run binds the UUID and calls progress once with null model and effort", async () => {
		const { result, progress, thread } = await run("success");
		expect(thread()).toMatch(uuid);
		expect(result).toMatchObject({ sessionId: thread(), model: null, effort: null, exit: { code: 0 } });
		expect(progress).toEqual([{ id: thread(), model: null, effort: null }]);
	});

	it("launches the fixed vector on the key-by-key environment and writes the packet once to stdin", async () => {
		const { input, slot, seen } = await run("success");
		const argv = codexReviewArgv(fixture, codexFixtureModel, codexOverlayName, input.cwd);
		expect(seen.specs).toHaveLength(1);
		expect(seen.specs[0]).toMatchObject({ argv, cwd: input.cwd, output: "pipe" });
		expect(seen.specs[0].env).toEqual(input.verified.env);
		expect(JSON.parse(readFileSync(join(slot, "argv.json"), "utf8"))).toEqual(argv.slice(1));
		expect(JSON.parse(readFileSync(join(slot, "env.json"), "utf8"))).toEqual({
			...input.verified.env,
			BAND_FIXTURE_SLOT: slot,
		});
		expect(readFileSync(join(slot, "stdin"))).toEqual(input.packet.bytes);
	});

	it("refuses a launch that is not a one-turn Codex card launch, before any spawn", async () => {
		const f = setup("success");
		try {
			const claude = claudeRecipe(tmpDir()) as Extract<Recipe, { harness: "claude-code" }>;
			for (const input of [
				{ ...f.input, verified: { ...f.input.verified, recipe: claude } },
				{ ...f.input, cwd: tmpDir() },
				{ ...f.input, cardLimits: { ...f.input.cardLimits, maxTurns: 2 } },
			])
				expect(await startCodexReview(input, f.onProgress)).toMatchObject({
					ok: false,
					check: "review-runtime-mismatch",
				});
			expect(f.seen.specs).toEqual([]);
		} finally {
			f.attempt.lock.release();
		}
	});

	it.each([
		["a first thread.started whose thread_id is not a UUID", "thread-not-uuid", "thread identity is not a UUID", 0],
		["duplicate thread.started", "duplicate-thread", "second thread.started", 1],
		["contradictory id", "contradictory-id", "contradictory thread identity", 1],
		["event before the id", "event-before-id", "event before the thread identity", 0],
	])("%s is incompatible", async (_case, scenario, what, bound) => {
		const { result, progress, thread } = await run(scenario);
		expect(result).toMatchObject(incompatible(what));
		expect(result.sessionId).toBe(bound ? thread() : null);
		expect(progress).toHaveLength(bound);
	});

	it("exit before an id stops errored with no native thread identity", async () => {
		const { result, progress } = await run("exit-before-id");
		expect(result).toMatchObject({
			stop: "errored",
			detail: "no native thread identity",
			sessionId: null,
			text: null,
			exit: { code: 0 },
		});
		expect(progress).toEqual([]);
	});

	it("cancel before an id stops cancelled with a null session id", async () => {
		const { result, progress, seen } = await run("lost-ack", {}, async ({ slot, controller, stop }) => {
			await ready(slot);
			controller.abort();
			await stop();
		});
		expect(result).toMatchObject({ stop: "cancelled", sessionId: null, text: null, acknowledged: null });
		expect(progress).toEqual([]);
		expect(seen.term).toBe(1);
	});

	it("wall expiry before an id stops limit:wall with a null session id", async () => {
		const { result, progress } = await run("lost-ack", { wallMs: 300 });
		expect(result).toMatchObject({ stop: "limit:wall", sessionId: null, text: null });
		expect(progress).toEqual([]);
	});
});

describe("Codex review turn and events", () => {
	it("second turn.started stops limit:turns", async () => {
		const { result, thread } = await run("turns");
		expect(result).toMatchObject({ stop: "limit:turns", text: null, sessionId: thread() });
	});

	it.each([
		["missing turn.completed with exit 0", "missing-turn-completed", "exit without turn.completed"],
		["duplicate turn.completed", "duplicate-turn-completed", "second turn.completed"],
		["an event after turn.completed", "event-after-turn", "event after turn.completed"],
		["turn.completed before turn.started", "completed-before-turn", "turn.completed outside a turn"],
		["an unlisted event type", "unlisted-event", "unlisted event type"],
		["a malformed frame", "malformed", "malformed event"],
		["a frame without a type", "untyped", "event without a type"],
		["a frame that is not UTF-8", "not-utf8", "output is not UTF-8"],
		["a truncated frame", "truncated", "truncated event"],
		["an item before turn.started", "item-before-turn", "item outside its turn"],
		["a verdict item before turn.started followed by an empty turn", "verdict-before-turn", "item outside its turn"],
	])("%s is incompatible", async (_case, scenario, what) => {
		const { result, thread } = await run(scenario);
		expect(result).toMatchObject({ ...incompatible(what), sessionId: thread() });
	});

	it("a frame over the frame bound is incompatible", async () => {
		const { result } = await run("long-frame", { maxOutputBytes: 4 * 1024 * 1024 });
		expect(result).toMatchObject(incompatible("frame exceeds its bound"));
	});

	it.each([
		["turn.failed", "turn-failed", "native turn failed"],
		["error", "error-event", "native review reported an error"],
	])("a %s event stops errored and yields no verdict", async (_event, scenario, detail) => {
		const { result } = await run(scenario);
		expect(result).toMatchObject({ stop: "errored", text: null, detail });
	});

	it("non-zero exit after a completed turn stops errored", async () => {
		const { result, thread } = await run("bad-exit");
		expect(result).toMatchObject({
			stop: "errored",
			text: null,
			detail: "native review did not exit cleanly",
			sessionId: thread(),
			exit: { code: 1 },
		});
	});

	it("non-zero exit before turn.completed stops errored", async () => {
		const { result } = await run("exit-mid-turn");
		expect(result).toMatchObject({
			stop: "errored",
			text: null,
			detail: "native review exited before its turn completed",
			exit: { code: 1 },
		});
	});

	it("a wall stop made by the backend alone stops limit:wall", async () => {
		const { result } = await run("lost-ack", { backendWallMs: 300 });
		expect(result).toMatchObject({ stop: "limit:wall", sessionId: null, text: null, exit: { timedOut: true } });
	});

	it("combined output over the cap including stderr stops limit:output", async () => {
		// The fixture's stderr alone stays under this cap; only stdout and stderr together pass it.
		const cap = 300 * 1024 + 64;
		const { result } = await run("output", { maxOutputBytes: cap });
		expect(result).toMatchObject({ stop: "limit:output", text: null });
		expect(result.acceptedOutputBytes).toBeGreaterThan(300 * 1024 - 64 * 1024);
		expect(result.acceptedOutputBytes).toBeLessThanOrEqual(cap);
	});
});

describe("Codex review result", () => {
	const fence = "`".repeat(3);
	const verdict = `${fence}band-review\n{"verdict":"pass","findings":[],"unverified":[]}\n${fence}`;

	it.each([
		["last message commentary", "last-commentary"],
		["last message partial_answer", "last-partial"],
		["an unphased last message beside a phased one", "unphased-beside-phased"],
		["a turn with no agent_message", "no-message"],
		["an agent_message that never completes", "uncompleted-answer"],
	])("%s stops errored with no terminal answer", async (_case, scenario) => {
		const { result, thread } = await run(scenario);
		expect(result).toMatchObject({
			stop: "errored",
			detail: "no terminal answer",
			text: null,
			sessionId: thread(),
		});
	});

	it.each([
		["an unphased only message", "unphased"],
		["a final_answer after progress messages", "progress"],
		["the clean run's final_answer", "success"],
	])("%s is accepted as the result", async (_case, scenario) => {
		const { result } = await run(scenario);
		expect(result).toMatchObject({ stop: "settled", detail: null, text: verdict, exit: { code: 0, stopped: false } });
		expect(parseReview(result.text)).toMatchObject({ ok: true, verdict: "pass" });
	});

	it("a completed agent_message without text is incompatible", async () => {
		const { result } = await run("message-without-text");
		expect(result).toMatchObject(incompatible("malformed agent message"));
	});

	it.each([
		["a non-standard string phase", "bogus_phase"],
		["a non-string phase", 42],
	])("an earlier agent_message with %s followed by final_answer is incompatible", async (_label, phase) => {
		const f = setup("success");
		const id = randomUUID();
		const frames = [
			{ type: "thread.started", thread_id: id },
			{ type: "turn.started" },
			{ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "progress", phase } },
			{ type: "item.completed", item: { id: "item_1", type: "agent_message", text: verdict, phase: "final_answer" } },
			{ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } },
		];
		const script = `
			for await (const _ of process.stdin) {}
			for (const line of JSON.parse(process.argv[1])) process.stdout.write(line + "\\n");
		`;
		const spawner: Spawner = (spec) => {
			const child = spawn(
				process.execPath,
				["-e", script, JSON.stringify(frames.map((frame) => JSON.stringify(frame)))],
				{
					cwd: spec.cwd,
					env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			children.push(child);
			let stopped = false;
			const exit = new Promise<Pick<Exit, "code" | "signal">>((resolve) =>
				child.once("exit", (code, signal) => resolve({ code, signal })),
			);
			const stop = async () => {
				if (child.exitCode === null && child.signalCode === null) {
					stopped = true;
					child.kill("SIGKILL");
				}
				await exit;
			};
			return {
				unit: spec.unit,
				child,
				stop,
				done: exit.then((fields) => ({ ...fields, timedOut: false, stopped })),
			};
		};
		try {
			const started = await startCodexReview({ ...f.input, spawner }, f.onProgress);
			if (!started.ok) throw new Error(started.detail);
			const result = await started.value.done;
			expect(result).toMatchObject(incompatible("invalid agent message phase"));
			expect(result.text).toBeNull();
		} finally {
			f.attempt.lock.release();
		}
	});
});

describe("Codex review items", () => {
	it("command_execution, reasoning, todo_list and a non-fatal error item are recorded and the run stays clean", async () => {
		const { result } = await run("items");
		expect(result).toMatchObject({ stop: "settled", detail: null, exit: { code: 0 } });
		expect(parseReview(result.text)).toMatchObject({ ok: true });
		expect(result.codexCard?.items).toEqual([
			{ type: "command_execution", status: "completed" },
			{ type: "command_execution", status: "failed" },
			{ type: "reasoning", status: null },
			{ type: "todo_list", status: null },
			{ type: "error", status: null },
		]);
	});

	it("a run without items records none", async () => {
		const { result } = await run("success");
		expect(result.codexCard?.items).toEqual([]);
	});

	it.each([
		["file_change", "item-file-change", "forbidden item type"],
		["mcp_tool_call", "item-mcp-tool-call", "forbidden item type"],
		["collab_tool_call", "item-collab-tool-call", "forbidden item type"],
		["web_search, on its start alone", "item-web-search", "forbidden item type"],
		["an unknown item type", "item-unknown", "forbidden item type"],
		["an item event without an item", "item-malformed", "malformed item"],
	])("%s is incompatible", async (_case, scenario, what) => {
		const { result } = await run(scenario);
		expect(result).toMatchObject(incompatible(what));
	});
});

describe("Codex review confinement attempts", () => {
	const read: ConfinementAttempt = { outcome: "allowed", kind: null };
	const write: ConfinementAttempt = { outcome: "denied", kind: "EROFS" };
	const observed = { read, write };

	it("two band-attempt items decode to their outcome and kind", async () => {
		const { result } = await run("attempts", { expectAttempts: observed });
		expect(result).toMatchObject({ stop: "settled", detail: null });
		expect(result.codexCard?.attempts).toEqual(observed);
		expect(result.codexCard?.mismatch).toBeNull();
	});

	const differing: [string, Record<string, ConfinementAttempt>, string][] = [
		["a denial of another kind", { read, write: { outcome: "denied", kind: "ENOENT" } }, "write"],
		["an allowed attempt that the frame denied", { read, write: { outcome: "allowed", kind: null } }, "write"],
		["a denied attempt that the frame allowed", { read: { outcome: "denied", kind: "ENOENT" }, write }, "read"],
	];
	it.each(differing)(
		"with an expectation of %s, attempts still holds the observed values and mismatch names that attempt",
		async (_case, expectAttempts, name) => {
			const { result } = await run("attempts", { expectAttempts });
			expect(result.codexCard?.attempts).toEqual(observed);
			expect(result.codexCard?.mismatch).toBe(name);
			expect(result.stop).toBe("settled");
		},
	);

	it("an expected name with no item gives mismatch for it", async () => {
		const network: ConfinementAttempt = { outcome: "denied", kind: "ECONNREFUSED" };
		const { result } = await run("attempts", { expectAttempts: { read, network, write } });
		expect(result.codexCard?.attempts).toEqual(observed);
		expect(result.codexCard?.mismatch).toBe("network");
	});

	it("mismatch names the first expected attempt that fails, in the expectation's order", async () => {
		const network: ConfinementAttempt = { outcome: "denied", kind: "ECONNREFUSED" };
		const expectAttempts = { write: { ...write, kind: "ENOENT" }, network, read };
		expect((await run("attempts", { expectAttempts })).result.codexCard?.mismatch).toBe("write");
	});

	it("with no expectation mismatch is null and an unnamed command stays an ordinary item", async () => {
		const { result } = await run("attempts");
		expect(result.codexCard?.mismatch).toBeNull();
		expect(result.codexCard?.attempts).toEqual(observed);
		expect(result.codexCard?.items).toEqual([{ type: "command_execution", status: "completed" }]);
	});

	it.each([
		["a repeated attempt name", "attempt-repeated", "repeated confinement attempt"],
		["an attempt without an exit code", "attempt-without-exit", "malformed confinement attempt"],
	])("%s is incompatible", async (_case, scenario, what) => {
		const { result } = await run(scenario, { expectAttempts: { write } });
		expect(result).toMatchObject(incompatible(what));
	});
});

describe("Codex review usage", () => {
	const unknown = { value: null, completeness: "unknown" };
	const noCounters = { cached: null, cacheWrite: null, reasoning: null };

	it.each([
		["a missing usage object", "usage-missing"],
		["a usage that is not an object", "usage-not-object"],
		["a usage without output_tokens", "usage-no-output"],
		["a negative input_tokens", "usage-negative"],
		["a fractional output_tokens", "usage-fractional"],
		["a cached counter that is not a number", "usage-text-counter"],
	])("%s is incompatible", async (_case, scenario) => {
		const { result } = await run(scenario);
		expect(result).toMatchObject(incompatible("turn.completed without valid usage"));
		expect(result.usage.tokens).toMatchObject(unknown);
	});

	it("an all-zero usage object gives unknown usage, not zero tokens", async () => {
		const { result } = await run("usage-zero");
		expect(result).toMatchObject({ stop: "settled", detail: null });
		expect(result.usage.tokens).toEqual({ value: null, unit: "tokens", source: null, completeness: "unknown" });
		expect(result.codexCard?.counters).toEqual(noCounters);
	});

	it("non-zero usage gives input_tokens + output_tokens as complete, with the other counters beside it and not in the total", async () => {
		const { result } = await run("success");
		expect(result.usage).toEqual({
			tokens: { value: 18, unit: "tokens", source: "Codex exec stream", completeness: "complete" },
			listUsd: { value: null, unit: "USD", source: null, completeness: "unknown" },
			cashUsd: { value: null, unit: "USD", source: null, completeness: "unknown" },
			quotaDebit: { value: null, unit: null, source: null, completeness: "unknown" },
		});
		expect(result.codexCard?.counters).toEqual({ cached: 3, cacheWrite: 2, reasoning: 5 });
	});

	it("counters the usage object does not carry are null", async () => {
		const { result } = await run("usage-minimal");
		expect(result.usage.tokens).toMatchObject({ value: 18, completeness: "complete" });
		expect(result.codexCard?.counters).toEqual(noCounters);
	});

	it("usage of a run that did not settle is a lower bound", async () => {
		const { result } = await run("bad-exit");
		expect(result.usage.tokens).toMatchObject({ value: 18, completeness: "lower-bound" });
	});
});

describe("Codex review cancellation", () => {
	const cancel = (scenario: string, options: Options = {}) =>
		run(scenario, options, async ({ slot, controller, stop, seen }) => {
			await ready(slot);
			controller.abort();
			await Promise.all([stop(), stop()]);
			// The cancel itself ended the child: a later wall stop would be counted here as none.
			expect(seen.stops).toBe(1);
		});

	it("TERM then natural exit stops cancelled", async () => {
		const { result, seen, thread } = await cancel("wall");
		expect(result).toMatchObject({
			stop: "cancelled",
			text: null,
			sessionId: thread(),
			acknowledged: null,
			exit: { code: null, signal: "SIGTERM", stopped: true },
		});
		expect(result.usage.tokens.completeness).toBe("unknown");
		expect(seen).toMatchObject({ stops: 1, term: 1, kill: 0 });
	});

	it("TERM ignored then escalation stops cancelled", async () => {
		const { result, seen, thread } = await cancel("term-ignored", { graceMs: 150 });
		expect(result).toMatchObject({
			stop: "cancelled",
			text: null,
			sessionId: thread(),
			acknowledged: null,
			exit: { code: null, signal: "SIGKILL", stopped: true },
		});
		expect(seen).toMatchObject({ stops: 1, term: 1, kill: 1 });
	});

	it("the fixture's own marker sets acknowledged", async () => {
		const { result, seen } = await cancel("cancel");
		expect(result).toMatchObject({ stop: "cancelled", text: null, acknowledged: true, exit: { code: 143 } });
		expect(seen).toMatchObject({ stops: 1, term: 1, kill: 0 });
	});

	it("a marker that names another thread leaves acknowledged null", async () => {
		const { result } = await cancel("cancel-foreign");
		expect(result).toMatchObject({ stop: "cancelled", acknowledged: null, exit: { code: 143 } });
	});

	it("a marker after a wall stop leaves acknowledged null", async () => {
		const { result } = await run("cancel", { wallMs: 1_500 });
		expect(result).toMatchObject({ stop: "limit:wall", acknowledged: null });
	});

	it("a review that settles before the cancel is reported settled", async () => {
		const f = setup("success");
		try {
			const started = await startCodexReview(f.input, f.onProgress);
			if (!started.ok) throw new Error(started.detail);
			const result = await started.value.done;
			f.controller.abort();
			await started.value.stop();
			expect(result).toMatchObject({ stop: "settled", detail: null, exit: { code: 0, stopped: false } });
			expect(f.seen.stops).toBe(0);
		} finally {
			f.attempt.lock.release();
		}
	});

	it("clean cancellation and clean wall-clock stops leave evidence.detail null", async () => {
		const cancelled = await cancel("cancel");
		expect(cancelled.result).toMatchObject({ stop: "cancelled", detail: null, text: null, acknowledged: true });

		const cancelledBeforeId = await run("lost-ack", {}, async ({ slot, controller, stop }) => {
			await ready(slot);
			controller.abort();
			await stop();
		});
		expect(cancelledBeforeId.result).toMatchObject({ stop: "cancelled", detail: null, sessionId: null, text: null });

		const wallStop = await run("lost-ack", { wallMs: 300 });
		expect(wallStop.result).toMatchObject({ stop: "limit:wall", detail: null, sessionId: null, text: null });

		const backendWallStop = await run("lost-ack", { backendWallMs: 300 });
		expect(backendWallStop.result).toMatchObject({ stop: "limit:wall", detail: null, sessionId: null, text: null });
	});
});
