import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog } from "../src/events.ts";
import { canonicalJson } from "../src/request.ts";
import { cardHarness, harnessOf } from "../src/review-card/harness.ts";
import { cardSpawner, prepareCardFixture, reserve, runCardSlot } from "../src/review-card/index.ts";
import { type CardBackend, type LaunchGate, hostCardBackend } from "../src/review-card/sandbox.ts";
import { claudeReviewArgv, readClaudeRecipe, startClaudeReview } from "../src/runtime/index.ts";
import { type SpawnSpec, plainSpawner } from "../src/scopes.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const root = realpathSync(new URL("..", import.meta.url).pathname);
const fixture = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));
const fake = { pid: 100_000_000, startTicks: "100" };
const portable: CardBackend = (spec, gate) => {
	gate.recordLaunch({ wrapper: fake, init: { ...fake, pid: fake.pid + 1 }, inner: { ...fake, pid: fake.pid + 2 } });
	const running = plainSpawner(spec);
	return {
		...running,
		done: running.done.then((exit) => {
			gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
			return exit;
		}),
	};
};

// The Claude card's values before the harness adapter existed, written out so the adapter cannot move them.
const claudeModel = "claude-sonnet-5-5";
const claudeFixtureSha = "e1fc6c0c22bb8569e6334fc9992d2b5073aa648b34be24f2c7f9a66f4b30abdd";
const fixtureLimits = { maxTurns: 2, maxOutputBytes: 256 * 1024, wallMs: 5000, cleanupMs: 3000, graceMs: 1000 };

function prepare() {
	return prepareCardFixture(join(realpathSync(tmpDir()), "card"), root, fixture, artifactContents);
}

function cardSpec(card: Awaited<ReturnType<typeof prepare>>, slot: keyof typeof card.data.slots): SpawnSpec {
	const { recipe } = card;
	const binding = card.data.slots[slot];
	return {
		unit: "fixture",
		output: "pipe",
		cwd: card.packet.snapshot.root,
		env: {
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: recipe.home,
			CLAUDE_CONFIG_DIR: recipe.configDir,
			XDG_CONFIG_HOME: recipe.xdgConfigHome,
			XDG_STATE_HOME: recipe.xdgStateHome,
			XDG_CACHE_HOME: recipe.xdgCacheHome,
		},
		argv: claudeReviewArgv(recipe.executable.path, binding.id, claudeModel, binding.effort, fixtureLimits.maxTurns),
	};
}

describe("Claude card harness", () => {
	it("carries the existing model, fixture pin, layout, environment, argv and entry", () => {
		const claude = cardHarness("claude-code");
		expect(claude.name).toBe("claude-code");
		expect(claude.model).toBe(claudeModel);
		expect(claude.efforts).toEqual(["medium", "high"]);
		expect(claude.fixtureSha).toBe(claudeFixtureSha);
		expect(sha(fixture)).toBe(claudeFixtureSha);
		expect(claude.layout).toEqual({
			home: "home",
			configDir: "config",
			xdgConfigHome: "xdg-config",
			xdgStateHome: "xdg-state",
			xdgCacheHome: "xdg-cache",
		});
		expect(claude.readRecipe).toBe(readClaudeRecipe);
		expect(claude.start).toBe(startClaudeReview);
		const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
		expect(
			claude.argv("/card/fixture.ts", { id, effort: "high" }, claudeModel, fixtureLimits, "/card/review-data"),
		).toEqual([
			"/card/fixture.ts",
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
			id,
			"--model",
			claudeModel,
			"--effort",
			"high",
			"--max-turns",
			"2",
		]);
		expect(
			claude.env({
				home: "/c/home",
				configDir: "/c/config",
				xdgConfigHome: "/c/xdg-config",
				xdgStateHome: "/c/xdg-state",
				xdgCacheHome: "/c/xdg-cache",
			}),
		).toEqual({
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: "/c/home",
			CLAUDE_CONFIG_DIR: "/c/config",
			XDG_CONFIG_HOME: "/c/xdg-config",
			XDG_STATE_HOME: "/c/xdg-state",
			XDG_CACHE_HOME: "/c/xdg-cache",
		});
		const recipe = { path: "/c/recipe.json", sha256: "a".repeat(64) };
		const qualification = { path: "/c/state/card.json", sha256: "b".repeat(64) };
		expect(claude.entry({ recipe, qualification })).toEqual({
			harness: "claude-code",
			model: claudeModel,
			family: "anthropic",
			funding: "included-only",
			recipe_file: recipe.path,
			recipe_sha256: recipe.sha256,
			qualification_file: qualification.path,
			qualification_sha256: qualification.sha256,
		});
	});

	it("selects Claude for schemas 1 and 2 and refuses anything else", () => {
		const claude = cardHarness("claude-code");
		expect(harnessOf({ schema: 1 })).toBe(claude);
		expect(harnessOf({ schema: 2 })).toBe(claude);
		expect(() => harnessOf({ schema: 1, harness: "claude-code" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3 })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3, harness: "claude-code" })).toThrow(/harness/);
	});

	it("keeps a schema-1 card's digest and permit binding on the pre-adapter formula", async () => {
		const card = await prepare();
		const bytes = readFileSync(card.path, "utf8");
		const { data } = card;
		const expected = {
			schema: 1,
			host: data.host,
			bootId: data.bootId,
			state: data.state,
			build: data.build,
			subject: data.subject,
			model: claudeModel,
			limits: fixtureLimits,
			recipe: data.recipe,
			interpreter: data.interpreter,
			packet: data.packet,
			index: data.index,
			rubric: data.rubric,
			profile: null,
			slots: data.slots,
		};
		expect(bytes).toBe(canonicalJson(expected));
		expect(card.digest).toBe(sha(canonicalJson(expected)));
		expect(cardHarness("claude-code").readRecipe(data.recipe)).toEqual(card.recipe);
		const reserved = reserve(card, "manual-baseline");
		try {
			expect(reserved.permit.binding).toBe(
				sha(
					canonicalJson({
						card: card.digest,
						input: card.packet.digest,
						slot: "manual-baseline",
						binding: data.slots["manual-baseline"],
						recipe: data.recipe,
						limits: fixtureLimits,
					}),
				),
			);
		} finally {
			reserved.close();
		}
	});

	it("leaves the pre-adapter journal record types and key sets after a slot settles", async () => {
		const card = await prepare();
		const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, portable);
		expect(result).toMatchObject({ ok: true, consumed: ["manual-baseline"], active: null });
		const { events, tornTail } = new EventLog(join(card.root, "state", "journal.jsonl")).read();
		expect(tornTail).toBe(false);
		expect(events.map((event) => [event.type, Object.keys(event).sort()])).toEqual([
			["genesis", ["at", "card", "packet", "type"]],
			["reserve", ["at", "card", "controller", "packet", "previous", "session", "slot", "type"]],
			["setup-intent", ["at", "card", "packet", "previous", "slot", "type"]],
			["launch", ["at", "card", "identities", "packet", "previous", "slot", "type"]],
			["settle", ["at", "card", "packet", "previous", "proof", "slot", "type"]],
		]);
		expect(events[1]).toMatchObject({ slot: "manual-baseline", session: card.data.slots["manual-baseline"].id });
		expect(events[4]).toMatchObject({ slot: "manual-baseline", proof: "scope-empty" });
	});

	it("hands the reservation's slot to the backend through the launch gate", async () => {
		const card = await prepare();
		const reserved = reserve(card, "band-completion");
		try {
			const seen: LaunchGate["slot"][] = [];
			const capturing: CardBackend = (spec, gate) => {
				seen.push(gate.slot);
				return portable(spec, gate);
			};
			const guard = cardSpawner(reserved, reserved.permit, capturing);
			const running = guard.spawner(cardSpec(card, "band-completion"));
			running.child.stdout?.resume();
			running.child.stdin?.end();
			await running.done;
			expect(seen).toEqual(["band-completion"]);
			expect(guard.settle()).toMatchObject({ consumed: ["band-completion"], active: null });
		} finally {
			reserved.close();
		}
	});
});

const hostEnabled = process.env.BAND_TEST_REVIEW_CARD_HOST === "1";
it.runIf(hostEnabled)("refuses a host launch whose gate binds no fixture slot", async () => {
	const card = await prepare();
	const backend = hostCardBackend(card);
	const gate: LaunchGate = { recordLaunch() {}, remainingMs: () => 1000, settled() {} };
	// The argv names a real slot's session id: the slot must come from the gate, not the argv.
	expect(() => backend(cardSpec(card, "manual-baseline"), gate)).toThrow("sandbox lacks a bound fixture slot");
	expect(() => backend(cardSpec(card, "manual-baseline"), { ...gate, slot: "preflight" })).toThrow(
		"sandbox lacks a bound fixture slot",
	);
});
