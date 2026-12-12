// The harness-specific parts of a review card: recipe, layout, launch vector, runner and route entry.
// A leaf of the subsystem: it takes structural parameter types and never imports card.ts.
import type { ClaudeEntry } from "../config.ts";
import {
	type CardLaunch,
	type Pin,
	type Recipe,
	type ReviewRunner,
	claudeReviewArgv,
	readClaudeRecipe,
	startClaudeReview,
} from "../runtime/index.ts";

export type CardHarnessName = "claude-code";
export type ClaudeRecipe = Extract<Recipe, { harness: "claude-code" }>;
export type CardRecipe = ClaudeRecipe;

const claudeLayout = {
	home: "home",
	configDir: "config",
	xdgConfigHome: "xdg-config",
	xdgStateHome: "xdg-state",
	xdgCacheHome: "xdg-cache",
} as const;
type ClaudeDirectories = Pick<ClaudeRecipe, keyof typeof claudeLayout>;
type SlotBinding = { id: string; effort: "medium" | "high" };
type EntryPins = { recipe: Pin; qualification: Pin };
const claudeModel = "claude-sonnet-5-5";

export type CardHarness = {
	name: CardHarnessName;
	model: string;
	efforts: readonly ("medium" | "high")[];
	fixtureSha: string;
	readRecipe(pin: Pin): CardRecipe;
	layout: Readonly<Record<string, string>>;
	env(recipe: ClaudeDirectories): Record<string, string>;
	argv(executable: string, binding: SlotBinding, model: string, limits: { maxTurns: number }, root: string): string[];
	start: ReviewRunner<CardLaunch>;
	entry(pins: EntryPins): ClaudeEntry;
};

const claude: CardHarness = Object.freeze({
	name: "claude-code",
	model: claudeModel,
	efforts: Object.freeze(["medium", "high"] as const),
	fixtureSha: "e1fc6c0c22bb8569e6334fc9992d2b5073aa648b34be24f2c7f9a66f4b30abdd",
	readRecipe: readClaudeRecipe,
	layout: claudeLayout,
	env: (recipe: ClaudeDirectories) => ({
		PATH: "/usr/bin:/bin",
		LANG: "C.UTF-8",
		HOME: recipe.home,
		CLAUDE_CONFIG_DIR: recipe.configDir,
		XDG_CONFIG_HOME: recipe.xdgConfigHome,
		XDG_STATE_HOME: recipe.xdgStateHome,
		XDG_CACHE_HOME: recipe.xdgCacheHome,
	}),
	argv: (executable: string, binding: SlotBinding, model: string, limits: { maxTurns: number }) =>
		claudeReviewArgv(executable, binding.id, model, binding.effort, limits.maxTurns),
	start: startClaudeReview,
	entry: ({ recipe, qualification }: EntryPins): ClaudeEntry => ({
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

const harnesses: Record<CardHarnessName, CardHarness> = { "claude-code": claude };

export function cardHarness(name: CardHarnessName): CardHarness {
	return harnesses[name];
}

/** Schemas 1 and 2 are Claude cards and name no harness; any other combination is refused. */
export function harnessOf(data: { schema: number; harness?: string }): CardHarness {
	if ((data.schema === 1 || data.schema === 2) && data.harness === undefined) return claude;
	throw Error("review card harness differs from its schema");
}
