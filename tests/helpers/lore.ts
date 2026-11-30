import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LoreSource } from "../../src/lore.ts";
import { initFixtureGit } from "./tasks-project.ts";
import { tmpDir } from "./tmp.ts";

/** A selector subprocess with the live record shape, running only on fixture bytes. */
export function fixtureLore(env: Record<string, string>, global: string, mode = "live"): LoreSource {
	const root = tmpDir("band-fake-lore-");
	initFixtureGit(env, root);
	execFileSync("git", ["commit", "--allow-empty", "-qm", "fixture: pin fake selector"], { cwd: root, env });
	const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, env, encoding: "utf8" }).trim();
	const launcher = join(root, ".git", "fixture-lore");
	writeFileSync(
		launcher,
		`#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
if (args.length !== 6 || args[0] !== "context" || args[1] !== "select" ||
	args[2] !== "--context" || args[4] !== "--record") process.exit(2);
const bytes = readFileSync(${JSON.stringify(global)});
const sha256 = createHash("sha256").update(bytes).digest("hex");
const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
	env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	encoding: "utf8"
}).trim();
const record = {
	schema: 1, mode: ${JSON.stringify(mode)}, replayable: true, delivery: null,
	context: JSON.parse(readFileSync(args[3], "utf8")),
	selector: { sha256: "a".repeat(64), commit: revision, clean: true },
	corpus: { artifact_sha256: sha256, manifest_sha256: "b".repeat(64), applicability_sha256: "c".repeat(64) },
	rules: [{ id: "rule:" + "d".repeat(32), decision: "include", reason: "no-entry", detail: null, bytes: bytes.length }],
	output: { sha256, bytes: bytes.length, artifact_bytes: bytes.length }
};
writeFileSync(args[5], JSON.stringify(record), { flag: "wx" });
process.stdout.write(bytes);
`,
		{ mode: 0o700 },
	);
	return { launcher, revision };
}
