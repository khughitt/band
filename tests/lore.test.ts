import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loreLauncher } from "../src/lore.ts";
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
