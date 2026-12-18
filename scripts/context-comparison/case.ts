/** The frozen slug task and independent acceptance checks for local-model trials. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedBytes } from "../../src/document.ts";
import { parseSubject } from "../../src/frozen-subject.ts";
import type { Spawner } from "../../src/scopes.ts";
import { privateLocalSpawner } from "../context-comparison-local.ts";
import { smokeCommand } from "../smoke.ts";

export const slugCase = {
	title: "Normalize whitespace in slug.py",
	body: "Done: For src/slug.py, normalize arbitrary runs of whitespace between words to one hyphen, remove surrounding whitespace, keep existing hyphens and lowercase the input. Add one focused regression test, run just test-one and just gate, then commit a clean result.",
	seed: 'def slug(text: str) -> str:\n    return "-".join(text.lower().split(" "))\n',
	tests: `import sys
import unittest

sys.path.insert(0, "src")
from slug import slug


class SlugTest(unittest.TestCase):
    def test_baseline(self):
        self.assertEqual(slug("Alpha Beta"), "alpha-beta")
        self.assertEqual(slug("ALPHA-BETA"), "alpha-beta")
`,
	justfile: "test-one:\n\tpython3 -m unittest discover -s tests -p test_slug.py\ngate: test-one\n",
	guide: "Use just test-one for the slug regression before committing.\n",
	profile: "profile: context comparison fixture",
};

const acceptance = `from slug import slug
assert slug("Alpha Beta") == "alpha-beta"
assert slug("ALPHA-BETA") == "alpha-beta"
assert slug("  Alpha\\t\\nBETA  ") == "alpha-beta"
assert slug("\\t \\n") == ""
`;

export async function scoreSlugCase(i: {
	/** The attempt's recorded artifact subject, worker checkout and branch point, as its event log holds them. */
	row: { artifact: unknown; worktree: unknown; startCommit: unknown };
	spawner: Spawner;
	env: Record<string, string>;
	state: string;
}) {
	const subject = parseSubject(i.row.artifact);
	const worktree = i.row.worktree;
	if (!subject.ok || subject.value.kind !== "git" || typeof worktree !== "string")
		return { accepted: false, detail: "no committed worktree evidence" };
	const { head, tree, startCommit, dirtyDigest } = subject.value;
	if (startCommit !== i.row.startCommit || head === startCommit || dirtyDigest !== null)
		return { accepted: false, detail: "result is missing a clean commit on the frozen base" };
	const command = (spawner: Spawner, cwd: string, argv: string[], home: string) =>
		smokeCommand(spawner, {
			unit: "pair-acceptance",
			cwd,
			argv,
			env: { PATH: "/usr/bin", HOME: home, PYTHONDONTWRITEBYTECODE: "1" },
			timeoutMs: 10_000,
			output: "pipe",
		});
	const git = (argv: string[]) => command(i.spawner, worktree, ["git", ...argv], i.env.HOME);
	try {
		if (
			(await git(["rev-parse", "HEAD", "HEAD^{tree}"])).toString().trim() !== `${head}\n${tree}` ||
			(await git(["status", "--porcelain"])).toString().trim()
		)
			throw Error("result worktree disagrees with captured Git subject");

		// All generated code is executed from a fresh export inside a separate verifier view.
		const verifier = join(i.state, "verifier");
		const exported = join(verifier, "committed");
		const home = join(verifier, "home");
		mkdirSync(exported, { recursive: true });
		mkdirSync(home);
		const archive = join(verifier, "artifact.tar");
		writeFileSync(archive, await git(["archive", "--format=tar", head]), { flag: "wx" });
		const unpack = privateLocalSpawner({ writable: [exported], readonly: [archive, home] });
		await command(unpack, exported, ["tar", "--no-same-owner", "--no-same-permissions", "-xf", archive], home);
		if (ownedBytes(join(exported, "justfile"), exported).toString() !== slugCase.justfile)
			throw Error("fixture gate changed");

		const replay = join(verifier, "regression-on-seed");
		mkdirSync(join(replay, "src"), { recursive: true });
		mkdirSync(join(replay, "tests"));
		writeFileSync(join(replay, "justfile"), slugCase.justfile);
		writeFileSync(join(replay, "src/slug.py"), slugCase.seed);
		const tests = await git(["show", `${head}:tests/test_slug.py`]);
		if (!tests.toString().trim() || tests.toString() === slugCase.tests)
			throw Error("result did not commit a regression test");
		writeFileSync(join(replay, "tests/test_slug.py"), tests);
		const check = (cwd: string, argv: string[]) =>
			command(privateLocalSpawner({ writable: [], readonly: [cwd, home] }), cwd, argv, home);
		await check(exported, ["just", "gate"]);
		await check(exported, ["python3", "-B", "-c", `import sys\nsys.path.insert(0, "src")\n${acceptance}`]);
		const red = await check(replay, [
			"/usr/bin/sh",
			"-ec",
			'if just test-one >/tmp/seed.log 2>&1; then exit 1; fi\ncat /tmp/seed.log\ngrep -Eq "^FAILED \\(failures=[1-9][0-9]*\\)$" /tmp/seed.log',
		]);
		return { accepted: true, head, tree, gate: "passed", whitespace: "passed", regressionOnSeed: red.toString() };
	} catch (error) {
		return { accepted: false, detail: (error as Error).message };
	}
}

export async function verifySlugSeed(i: { root: string; env: Record<string, string>; spawner: Spawner }) {
	const regular = ownedBytes(join(i.root, "justfile"), i.root);
	if (regular.toString() !== slugCase.justfile) throw Error("fixture seed gate differs");
	const run = (argv: string[]) =>
		smokeCommand(i.spawner, {
			unit: "pair-seed",
			cwd: i.root,
			argv,
			env: i.env,
			timeoutMs: 10_000,
			output: "pipe",
		});
	await run(["just", "gate"]);
	await run([
		"python3",
		"-B",
		"-c",
		`import sys\nsys.path.insert(0, "src")\nfrom slug import slug\nassert slug("  Alpha\\t\\nBETA  ") != "alpha-beta"\n`,
	]);
}
