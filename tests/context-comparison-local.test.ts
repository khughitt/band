import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { privateLocalSpawner } from "../scripts/context-comparison-local.ts";
import { scoreSlugCase, slugCase } from "../scripts/context-comparison/index.ts";
import { smokeCommand } from "../scripts/smoke.ts";
import { initFixtureGit } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const hostEnabled = process.env.BAND_TEST_CONTEXT_COMPARISON_HOST === "1";

it.runIf(hostEnabled)(
	"isolates even a checker with writable fixture files from the controller TCP listener",
	async () => {
		const server = createServer((_req, reply) => reply.end("controller"));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw Error("missing canary port");
		const root = tmpDir();
		const cert = join(root, "unused.cert");
		writeFileSync(cert, "");
		try {
			const spawner = privateLocalSpawner({ writable: [root], readonly: [], reviewerCert: cert });
			const result = await smokeCommand(spawner, {
				unit: "fixture-isolation-probe",
				cwd: root,
				env: { PATH: "/usr/bin", HOME: root },
				timeoutMs: 4000,
				output: "pipe",
				argv: [
					"/usr/bin/sh",
					"-ec",
					'if curl -fsS --max-time 2 "$1" >/dev/null 2>&1; then echo reachable; else echo denied; fi',
					"canary",
					`http://127.0.0.1:${addr.port}`,
				],
			});
			expect(result.toString().trim()).toBe("denied");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
);

it.runIf(hostEnabled).each([
	{ failure: "an ignored dependency", error: "No module named 'helper'", mutates: false },
	{ failure: "a gate that rewrites the implementation", error: "Read-only file system", mutates: true },
])("rejects an artifact that passes in the worker checkout using $failure", async ({ error, mutates }) => {
	const root = tmpDir();
	const home = tmpDir();
	const env = {
		PATH: "/usr/bin",
		HOME: home,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		PYTHONDONTWRITEBYTECODE: "1",
	};
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
	initFixtureGit(env, root);
	mkdirSync(join(root, "src"));
	mkdirSync(join(root, "tests"));
	writeFileSync(join(root, "justfile"), slugCase.justfile);
	writeFileSync(join(root, "src/slug.py"), slugCase.seed);
	writeFileSync(join(root, "tests/test_slug.py"), slugCase.tests);
	git("add", "-A");
	git("commit", "-qm", "test: seed");
	const startCommit = git("rev-parse", "HEAD");
	if (mutates) {
		writeFileSync(
			join(root, "tests/test_slug.py"),
			`${slugCase.tests}
    def test_rewrite(self):
        from pathlib import Path
        Path("src/slug.py").write_text('def slug(text): return "-".join(text.lower().split())')
`,
		);
	} else {
		writeFileSync(join(root, ".gitignore"), "src/helper.py\n");
		writeFileSync(join(root, "src/helper.py"), 'def slug(text): return "-".join(text.lower().split())\n');
		writeFileSync(join(root, "src/slug.py"), "from helper import slug\n");
		writeFileSync(
			join(root, "tests/test_slug.py"),
			`${slugCase.tests}    def test_whitespace(self):\n        self.assertEqual(slug(" Alpha   BETA "), "alpha-beta")\n`,
		);
	}
	git("add", "-A");
	git("commit", "-qm", "test: demonstrate false-green gate");
	expect(git("status", "--porcelain")).toBe("");
	const spawner = privateLocalSpawner({ writable: [root, home], readonly: [] });
	await smokeCommand(spawner, {
		unit: "fixture-green",
		cwd: root,
		env,
		argv: ["just", "gate"],
		output: "pipe",
		timeoutMs: 5000,
	});
	if (mutates) {
		expect(readFileSync(join(root, "src/slug.py"), "utf8")).not.toBe(slugCase.seed);
		git("restore", "--", "src/slug.py");
	}
	const head = git("rev-parse", "HEAD");
	const artifact = {
		kind: "git",
		attempt: "01M8MKAQ0155S9KV5TGJ80PWMK",
		repository: "pair",
		startCommit,
		reviewBase: startCommit,
		head,
		tree: git("rev-parse", "HEAD^{tree}"),
		patchDigest: "a".repeat(64),
		manifestDigest: "b".repeat(64),
		dirtyDigest: null,
	};
	const result = await scoreSlugCase({ row: { artifact, worktree: root, startCommit }, spawner, env, state: tmpDir() });
	expect(result).toMatchObject({ accepted: false, detail: expect.stringContaining(error) });
});
