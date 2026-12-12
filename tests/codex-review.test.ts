import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	codexFixtureModel,
	codexLoggedInLine,
	codexOverlay,
	codexOverlayFile,
	codexOverlayName,
	codexReference,
	codexReviewArgv,
	readClaudeRecipe,
	readCodexRecipe,
} from "../src/runtime/index.ts";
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
