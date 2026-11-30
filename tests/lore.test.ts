import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureCommand } from "../src/capture.ts";
import { loreLauncher, selectWorkerInstructions } from "../src/lore.ts";
import { fixtureLore } from "./helpers/lore.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** A tasks stand-in that prints `out` and exits `code` for `resolve lore --json`, and refuses anything else. */
function tasks(dir: string, out: string, code = 0): string {
	const path = join(dir, "tasks");
	writeFileSync(
		path,
		`#!/bin/sh\n[ "$1 $2 $3" = "resolve lore --json" ] || exit 64\nprintf '%s\\n' '${out}'\nexit ${code}\n`,
		{ mode: 0o755 },
	);
	return path;
}

const env = { PATH: process.env.PATH ?? "" };
const resolved = (root: unknown) => JSON.stringify({ results: [{ input: "lore", status: "resolved", root }] });

describe("loreLauncher", () => {
	it("returns the resolved root's bin/lore", () => {
		const dir = tmpDir();
		const root = join(dir, "lore");
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(join(root, "bin", "lore"), "#!/bin/sh\n", { mode: 0o755 });
		expect(loreLauncher(tasks(dir, resolved(root)), env)).toBe(join(root, "bin", "lore"));
	});

	it.each([
		[
			"an unregistered lore",
			JSON.stringify({ results: [{ status: "unregistered", detail: "no project" }] }),
			/unregistered: no project/,
		],
		["no result", JSON.stringify({ results: [] }), /exactly one result/],
		[
			"two results",
			JSON.stringify({ results: [{ status: "resolved" }, { status: "resolved" }] }),
			/exactly one result/,
		],
		["a relative root", resolved("lore"), /no absolute root/],
		["unparsable output", "not json", /unparsable/],
	])("refuses %s", (_, out, error) => {
		expect(() => loreLauncher(tasks(tmpDir(), out), env)).toThrow(error);
	});

	it("refuses a failing resolution", () => {
		expect(() => loreLauncher(tasks(tmpDir(), "", 3), env)).toThrow(/tasks resolve lore: exit 3/);
	});

	it("refuses a root without an executable launcher", () => {
		const dir = tmpDir();
		const root = join(dir, "lore");
		mkdirSync(join(root, "bin"), { recursive: true });
		expect(() => loreLauncher(tasks(dir, resolved(root)), env)).toThrow(/lore launcher .*bin\/lore/);
		writeFileSync(join(root, "bin", "lore"), "#!/bin/sh\n");
		chmodSync(join(root, "bin", "lore"), 0o644);
		expect(() => loreLauncher(tasks(dir, resolved(root)), env)).toThrow(/lore launcher/);
	});
});

it.each([
	["shadow", { mode: "shadow" }, /live and replayable/],
	["staged inputs", { replayable: false }, /live and replayable/],
	["wrong revision", { selector: { clean: true, commit: "f".repeat(40), sha256: "a".repeat(64) } }, /pinned revision/],
	["wrong context", { context: { schema: 1, name: "other" } }, /wrong context/],
	["wrong corpus", { corpus: { artifact_sha256: "f".repeat(64) } }, /configured source/],
	["wrong output", { output: { sha256: "f".repeat(64), bytes: 6, artifact_bytes: 6 } }, /differs from its record/],
	["incomplete decisions", { rules: [] }, /no rule decisions/],
])("refuses %s from the selector", async (_name, change, error) => {
	const dir = tmpDir();
	const globalPath = join(dir, "AGENTS.md");
	writeFileSync(globalPath, "hello\n");
	const env = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	await expect(
		selectWorkerInstructions({
			source: fixtureLore(env, globalPath),
			globalPath,
			context: { schema: 1, name: "worker" },
			dir,
			env,
			capture: async (...args) => {
				const result = await captureCommand(...args);
				const record = args[1][5];
				writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...change }));
				return result;
			},
		}),
	).rejects.toThrow(error);
});
