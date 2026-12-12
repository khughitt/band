// The harness-specific parts of a review card: recipe, layout, launch vector, runner and route entry.
// A leaf of the subsystem: it takes structural parameter types and never imports card.ts.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	type CardEntry,
	type CardLaunch,
	type Pin,
	type Recipe,
	type ReviewRunner,
	claudeReviewArgv,
	codexFixtureModel,
	codexOverlay,
	codexOverlayFile,
	codexOverlayName,
	codexReviewArgv,
	readClaudeRecipe,
	readCodexRecipe,
	readReviewPin,
	requireTrustedReviewDirectory,
	startClaudeReview,
	startCodexReview,
} from "../runtime/index.ts";

export type CardHarnessName = "claude-code" | "codex";
export type ClaudeRecipe = Extract<Recipe, { harness: "claude-code" }>;
export type CodexRecipe = Extract<Recipe, { harness: "codex" }>;
export type CardRecipe = ClaudeRecipe | CodexRecipe;

const claudeLayout = {
	home: "home",
	configDir: "config",
	xdgConfigHome: "xdg-config",
	xdgStateHome: "xdg-state",
	xdgCacheHome: "xdg-cache",
} as const;
const codexLayout = {
	home: "home",
	codexHome: "codex",
	xdgConfigHome: "xdg-config",
	xdgStateHome: "xdg-state",
	xdgCacheHome: "xdg-cache",
} as const;
type ClaudeDirectories = Pick<ClaudeRecipe, keyof typeof claudeLayout>;
type CodexDirectories = Pick<CodexRecipe, keyof typeof codexLayout>;
type CardDirectories = ClaudeDirectories | CodexDirectories;
type SlotBinding = { id: string; effort: "medium" | "high" };
type EntryPins = { recipe: Pin; qualification: Pin };
const claudeModel = "claude-sonnet-5-5";

export type CardHarness = {
	name: CardHarnessName;
	model: string;
	efforts: readonly ("medium" | "high")[];
	fixtureSha: string;
	preflight: boolean;
	readRecipe(pin: Pin): CardRecipe;
	layout: Readonly<Record<string, string>>;
	env(recipe: CardDirectories): Record<string, string>;
	argv(executable: string, binding: SlotBinding, model: string, limits: { maxTurns: number }, root: string): string[];
	start: ReviewRunner<CardLaunch>;
	entry(pins: EntryPins): CardEntry;
};

const claude: CardHarness = Object.freeze({
	name: "claude-code",
	model: claudeModel,
	efforts: Object.freeze(["medium", "high"] as const),
	fixtureSha: "e1fc6c0c22bb8569e6334fc9992d2b5073aa648b34be24f2c7f9a66f4b30abdd",
	preflight: false,
	readRecipe: readClaudeRecipe,
	layout: claudeLayout,
	env: (recipe: CardDirectories) => {
		if (!("configDir" in recipe)) throw Error("Claude card environment requires configDir");
		return {
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: recipe.home,
			CLAUDE_CONFIG_DIR: recipe.configDir,
			XDG_CONFIG_HOME: recipe.xdgConfigHome,
			XDG_STATE_HOME: recipe.xdgStateHome,
			XDG_CACHE_HOME: recipe.xdgCacheHome,
		};
	},
	argv: (executable: string, binding: SlotBinding, model: string, limits: { maxTurns: number }) =>
		claudeReviewArgv(executable, binding.id, model, binding.effort, limits.maxTurns),
	start: startClaudeReview,
	entry: ({ recipe, qualification }: EntryPins): CardEntry => ({
		harness: "claude-code",
		model: claudeModel,
		family: "anthropic",
		funding: "included-only",
		recipe_file: recipe.path,
		recipe_sha256: recipe.sha256,
		qualification_file: qualification.path,
		qualification_sha256: qualification.sha256,
	}),
});

const codex: CardHarness = Object.freeze({
	name: "codex",
	model: codexFixtureModel,
	efforts: Object.freeze(["medium"] as const),
	fixtureSha: "2b8b706ed7bed6a7ad6279c46b885a92330d84b37f316b17fe65ffe9c737222d",
	preflight: true,
	readRecipe: readCodexRecipe,
	layout: codexLayout,
	env: (recipe: CardDirectories) => {
		if (!("codexHome" in recipe)) throw Error("Codex card environment requires codexHome");
		return {
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: recipe.home,
			CODEX_HOME: recipe.codexHome,
			XDG_CONFIG_HOME: recipe.xdgConfigHome,
			XDG_STATE_HOME: recipe.xdgStateHome,
			XDG_CACHE_HOME: recipe.xdgCacheHome,
		};
	},
	argv: (executable: string, _binding: SlotBinding, model: string, _limits: { maxTurns: number }, root: string) =>
		codexReviewArgv(executable, model, codexOverlayName, root),
	start: startCodexReview,
	entry: ({ recipe, qualification }: EntryPins): CardEntry => ({
		harness: "codex",
		model: codexFixtureModel,
		family: "openai",
		funding: "included-only",
		recipe_file: recipe.path,
		recipe_sha256: recipe.sha256,
		qualification_file: qualification.path,
		qualification_sha256: qualification.sha256,
	}),
});

const harnesses: Record<CardHarnessName, CardHarness> = { "claude-code": claude, codex };

export function cardHarness(name: CardHarnessName): CardHarness {
	return harnesses[name];
}

/** Schemas 1 and 2 are Claude cards and name no harness; schema 3 is Codex and requires harness "codex". */
export function harnessOf(data: { schema: number; harness?: string }): CardHarness {
	if ((data.schema === 1 || data.schema === 2) && data.harness === undefined) return claude;
	if (data.schema === 3 && data.harness === "codex") return codex;
	throw Error("review card harness differs from its schema");
}

function privateTrustedDirectory(path: string): void {
	requireTrustedReviewDirectory(path);
	if ((lstatSync(path).mode & 0o077) !== 0) throw Error("codex layout directory must be private");
}

/** Fixture layout rule: home and XDG directories empty; codexHome holds only the pinned overlay template. */
export function checkCodexLayout(recipe: CodexRecipe): void {
	for (const directory of [recipe.home, recipe.xdgConfigHome, recipe.xdgStateHome, recipe.xdgCacheHome]) {
		privateTrustedDirectory(directory);
		if (readdirSync(directory).length !== 0) throw Error("codex layout directory is not empty");
	}
	privateTrustedDirectory(recipe.codexHome);
	const entries = readdirSync(recipe.codexHome);
	if (entries.length !== 1 || entries[0] !== codexOverlayFile)
		throw Error("codex home must hold only the pinned review overlay");
	const overlayPath = join(recipe.codexHome, codexOverlayFile);
	if (recipe.config.path !== overlayPath) throw Error("codex review overlay pin is outside codex home");
	const bytes = readReviewPin(recipe.config, "codex review overlay", true);
	if (!bytes.equals(Buffer.from(codexOverlay("medium"))))
		throw Error("codex review overlay differs from the pinned template");
}

type CodexControlValues = {
	schema: number;
	authMode: string;
	spendableCredits?: number;
	autoReload: boolean;
	exclusiveCustody: boolean;
	accountBinding: string;
	validFrom: string;
	validUntil: string;
};

const hexDigest = /^[0-9a-f]{64}$/;
const utcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parseInstant(value: unknown): number {
	if (typeof value !== "string" || !utcInstant.test(value)) return Number.NaN;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19)
		? timestamp
		: Number.NaN;
}

/** Value and validity-interval rule for a Codex owner control attestation, checked before launch and before reserve. */
export function codexControlValid(control: CodexControlValues | undefined, now = Date.now()): boolean {
	if (!control || !Number.isFinite(now)) return false;
	if (
		control.schema !== 1 ||
		control.authMode !== "chatgpt" ||
		control.spendableCredits !== 0 ||
		control.autoReload !== false ||
		control.exclusiveCustody !== true ||
		typeof control.accountBinding !== "string" ||
		!hexDigest.test(control.accountBinding)
	)
		return false;
	const from = parseInstant(control.validFrom);
	const until = parseInstant(control.validUntil);
	return from <= now && now < until;
}
