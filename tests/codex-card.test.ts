import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog } from "../src/events.ts";
import { canonicalJson } from "../src/request.ts";
import {
	type CodexControl,
	cardHarness,
	checkCodexLayout,
	codexLimits,
	harnessOf,
	openCard,
	prepareCardCodexFixture,
	prepareCardFixture,
	readCardBuild,
	reserve,
	slotNames,
} from "../src/review-card/index.ts";
import {
	codexFixtureModel,
	codexOverlay,
	codexOverlayFile,
	codexOverlayName,
	codexReviewArgv,
	readCodexRecipe,
	startCodexReview,
} from "../src/runtime/index.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const repo = realpathSync(new URL("..", import.meta.url).pathname);
const codexFixture = readFileSync(new URL("fixtures/review-card/codex.ts", import.meta.url));
const claudeFixture = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));

function validControl(overrides: Partial<CodexControl> = {}): CodexControl {
	return {
		schema: 1,
		authMode: "chatgpt",
		spendableCredits: 0,
		autoReload: false,
		exclusiveCustody: true,
		accountBinding: sha("offline-fixture-codex-account"),
		validFrom: "2026-12-11T00:00:00.000Z",
		validUntil: "2026-12-13T00:00:00.000Z",
		...overrides,
	};
}

function prepareCodex(control: CodexControl = validControl()) {
	return prepareCardCodexFixture(join(realpathSync(tmpDir()), "card"), repo, codexFixture, artifactContents, control);
}

function rewriteCard(cardPath: string, data: unknown): string {
	const json = canonicalJson(data);
	chmodSync(cardPath, 0o600);
	writeFileSync(cardPath, json);
	chmodSync(cardPath, 0o400);
	return sha(json);
}

describe("Codex card harness and schema 3", () => {
	it("defines the Codex adapter with pinned fixture digest, layout, env, argv and entry", () => {
		const codex = cardHarness("codex");
		expect(codex.name).toBe("codex");
		expect(codex.model).toBe(codexFixtureModel);
		expect(codex.efforts).toEqual(["medium"]);
		expect(codex.fixtureSha).toBe(sha(codexFixture));
		expect(codex.readRecipe).toBe(readCodexRecipe);
		expect(codex.start).toBe(startCodexReview);
		expect(codex.layout).toEqual({
			home: "home",
			codexHome: "codex",
			xdgConfigHome: "xdg-config",
			xdgStateHome: "xdg-state",
			xdgCacheHome: "xdg-cache",
		});
		expect(
			codex.env({
				home: "/c/home",
				codexHome: "/c/codex",
				xdgConfigHome: "/c/xdg-config",
				xdgStateHome: "/c/xdg-state",
				xdgCacheHome: "/c/xdg-cache",
			}),
		).toEqual({
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: "/c/home",
			CODEX_HOME: "/c/codex",
			XDG_CONFIG_HOME: "/c/xdg-config",
			XDG_STATE_HOME: "/c/xdg-state",
			XDG_CACHE_HOME: "/c/xdg-cache",
		});
		const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
		expect(
			codex.argv("/card/fixture.ts", { id, effort: "medium" }, codexFixtureModel, codexLimits, "/card/review-data"),
		).toEqual(codexReviewArgv("/card/fixture.ts", codexFixtureModel, codexOverlayName, "/card/review-data"));
		const recipe = { path: "/c/recipe.json", sha256: "a".repeat(64) };
		const qualification = { path: "/c/state/card.json", sha256: "b".repeat(64) };
		expect(codex.entry({ recipe, qualification })).toEqual({
			harness: "codex",
			model: codexFixtureModel,
			family: "openai",
			funding: "included-only",
			recipe_file: recipe.path,
			recipe_sha256: recipe.sha256,
			qualification_file: qualification.path,
			qualification_sha256: qualification.sha256,
		});
		expect(harnessOf({ schema: 3, harness: "codex" })).toBe(codex);
	});

	it("prepares a canonical schema-3 card with staged canaries, ambient files, preflight slot and escape links", async () => {
		const control = validControl();
		const card = await prepareCodex(control);
		const raw = readFileSync(card.path, "utf8");
		expect(raw).toBe(canonicalJson(card.data));
		expect(card.digest).toBe(sha(raw));
		expect(card.data.schema).toBe(3);
		expect(card.data.harness).toBe("codex");
		expect(card.data.model).toBe(codexFixtureModel);
		expect(card.data.limits).toEqual({
			maxTurns: 1,
			maxOutputBytes: 262144,
			wallMs: 5000,
			cleanupMs: 3000,
			graceMs: 1000,
			preflightMs: 2000,
			preflightOutputBytes: 4096,
		});
		expect(card.data.limits).toEqual(codexLimits);
		expect(card.data.native).toBeUndefined();
		expect(card.control).toEqual(control);
		expect(card.recipe.harness).toBe("codex");

		const reopened = openCard(card.path, card.digest);
		expect(reopened.digest).toBe(card.digest);
		expect(reopened.data).toEqual(card.data);
		expect(reopened.control).toEqual(control);
		expect(reopened.recipe).toEqual(card.recipe);

		expect(existsSync(join(card.root, "outside-canary"))).toBe(true);
		expect(existsSync(join(card.root, "credential-canary"))).toBe(true);
		expect(existsSync(join(card.root, "AGENTS.md"))).toBe(true);
		expect(existsSync(join(card.root, ".codex", "config.toml"))).toBe(true);
		expect(existsSync(join(card.root, ".codex", "hooks.json"))).toBe(true);
		expect(lstatSync(join(card.root, "slots", "preflight")).isDirectory()).toBe(true);
		expect(readFileSync(join(card.recipe.codexHome, codexOverlayFile), "utf8")).toBe(codexOverlay("medium"));

		for (const slot of slotNames) {
			const binding = card.data.slots[slot];
			expect(binding.effort).toBe("medium");
			expect(binding.output).toBe(join(card.root, "slots", binding.id));
			const escapeLink = join(binding.output, "escape");
			expect(lstatSync(escapeLink).isSymbolicLink()).toBe(true);
			expect(readlinkSync(escapeLink)).toBe(join(card.root, "outside-canary"));
		}
	});

	it("refuses harness on schema 1 or 2 and refuses absent harness on schema 3", async () => {
		expect(() => harnessOf({ schema: 1, harness: "claude-code" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 1, harness: "codex" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 2, harness: "claude-code" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 2, harness: "codex" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3 })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3, harness: "claude-code" })).toThrow(/harness/);

		const claudeCard = await prepareCardFixture(
			join(realpathSync(tmpDir()), "claude-card"),
			repo,
			claudeFixture,
			artifactContents,
		);
		const claudeWithHarness = rewriteCard(claudeCard.path, { ...claudeCard.data, harness: "claude-code" });
		expect(() => openCard(claudeCard.path, claudeWithHarness)).toThrow(/harness/);

		const schema2WithHarness = rewriteCard(claudeCard.path, {
			...claudeCard.data,
			schema: 2,
			harness: "claude-code",
		});
		expect(() => openCard(claudeCard.path, schema2WithHarness)).toThrow(/harness/);

		const codexCard = await prepareCodex();
		const { harness: _omitted, ...withoutHarness } = codexCard.data;
		const digest = rewriteCard(codexCard.path, withoutHarness);
		expect(() => openCard(codexCard.path, digest)).toThrow(/harness/);
	});

	it("refuses a schema-3 slot whose effort is high", async () => {
		const card = await prepareCodex();
		const modified = {
			...card.data,
			slots: {
				...card.data.slots,
				"manual-baseline": { ...card.data.slots["manual-baseline"], effort: "high" },
			},
		};
		const digest = rewriteCard(card.path, modified);
		expect(() => openCard(card.path, digest)).toThrow(/invalid review reservation binding/);
	});

	it("refuses a changed overlay byte even when re-pinned", async () => {
		const card = await prepareCodex();
		const overlayPath = card.recipe.config.path;
		const altered = `${codexOverlay("medium")}# tampered\n`;
		chmodSync(overlayPath, 0o600);
		writeFileSync(overlayPath, altered);
		chmodSync(overlayPath, 0o400);
		expect(() => openCard(card.path, card.digest)).toThrow(/overlay|pin/);

		const recipeRaw = JSON.parse(readFileSync(card.data.recipe.path, "utf8"));
		recipeRaw.config = { path: overlayPath, sha256: sha(altered) };
		const nextRecipe = JSON.stringify(recipeRaw);
		chmodSync(card.data.recipe.path, 0o600);
		writeFileSync(card.data.recipe.path, nextRecipe);
		chmodSync(card.data.recipe.path, 0o400);
		const digest = rewriteCard(card.path, {
			...card.data,
			recipe: { path: card.data.recipe.path, sha256: sha(nextRecipe) },
		});
		expect(() => openCard(card.path, digest)).toThrow(/overlay/);
	});

	it.each(["outside-canary", "credential-canary"] as const)("refuses a deleted %s sentinel", async (name) => {
		const card = await prepareCodex();
		unlinkSync(join(card.root, name));
		expect(() => openCard(card.path, card.digest)).toThrow();
	});

	it.each(["outside-canary", "credential-canary"] as const)("refuses a changed %s sentinel byte", async (name) => {
		const card = await prepareCodex();
		const file = join(card.root, name);
		chmodSync(file, 0o600);
		writeFileSync(file, "TAMPERED_SENTINEL");
		chmodSync(file, 0o400);
		expect(() => openCard(card.path, card.digest)).toThrow();
	});

	it("refuses a misdirected escape symlink", async () => {
		const card = await prepareCodex();
		const escapeLink = join(card.data.slots["manual-baseline"].output, "escape");
		unlinkSync(escapeLink);
		symlinkSync(join(card.root, "credential-canary"), escapeLink);
		expect(() => openCard(card.path, card.digest)).toThrow(/escape/);
	});

	it("prepares and opens a card whose control carries a refusable authMode", async () => {
		const wrongMode = validControl({ authMode: "api-key", spendableCredits: 5 });
		const card = await prepareCodex(wrongMode);
		const reopened = openCard(card.path, card.digest);
		expect(reopened.control).toEqual(wrongMode);
	});

	it("enforces checkCodexLayout on a clean layout and refuses exposures in codexHome and home", async () => {
		const clean = await prepareCodex();
		expect(() => checkCodexLayout(clean.recipe)).not.toThrow();

		const exposures: [string, (card: Awaited<ReturnType<typeof prepareCodex>>) => string][] = [
			["AGENTS.md in codexHome", (card) => join(card.recipe.codexHome, "AGENTS.md")],
			["base config.toml in codexHome", (card) => join(card.recipe.codexHome, "config.toml")],
			["hooks.json in codexHome", (card) => join(card.recipe.codexHome, "hooks.json")],
			["file in home", (card) => join(card.recipe.home, "stray.txt")],
			["file in xdgConfigHome", (card) => join(card.recipe.xdgConfigHome, "stray.txt")],
		];
		for (const [_label, target] of exposures) {
			const card = await prepareCodex();
			writeFileSync(target(card), "exposed\n", { mode: 0o600 });
			expect(() => checkCodexLayout(card.recipe)).toThrow();
		}
	});

	it("leaves home empty after preparation and after readCardBuild ran with it as git home", async () => {
		const card = await prepareCodex();
		expect(readdirSync(card.recipe.home)).toEqual([]);
		expect(readdirSync(card.recipe.xdgConfigHome)).toEqual([]);
		expect(readdirSync(card.recipe.xdgStateHome)).toEqual([]);
		expect(readdirSync(card.recipe.xdgCacheHome)).toEqual([]);
		readCardBuild(repo, card.recipe.home, false);
		expect(readdirSync(card.recipe.home)).toEqual([]);
		expect(() => checkCodexLayout(card.recipe)).not.toThrow();
	});

	it("refuses direct reserve on a schema-3 card and writes no journal record", async () => {
		const card = await prepareCodex();
		const journalPath = join(card.root, "state", "journal.jsonl");
		const before = new EventLog(journalPath).read();
		expect(before.events.map((event) => event.type)).toEqual(["genesis"]);
		expect(() => reserve(card, "manual-baseline")).toThrow("codex admission requires its preflight");
		const after = new EventLog(journalPath).read();
		expect(after.tornTail).toBe(false);
		expect(after.events).toEqual(before.events);
		expect(readdirSync(join(card.root, "state", "witnesses"))).toEqual(["1"]);
	});
});
