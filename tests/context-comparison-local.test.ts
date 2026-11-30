import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { executePair, privateLocalSpawner, reconcilePairUsage } from "../scripts/context-comparison-local.ts";
import { scoreSlugCase, slugCase } from "../scripts/context-comparison/index.ts";
import { smokeCommand } from "../scripts/smoke.ts";
import { initFixtureGit } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const cardSha256 = "a".repeat(64);
const fit = { originalSha256: "b".repeat(64), promptTokens: 31744, contextWindow: 36864, maxTokens: 1024 };

it("admits no scored request until both exact fits, then consumes and runs full before selected", async () => {
	const store = tmpDir();
	const event: string[] = [];
	const second = Promise.withResolvers<void>();
	const allowSecondFit = Promise.withResolvers<void>();
	const run = executePair({
		store,
		cardSha256,
		signal: AbortSignal.timeout(4000),
		reset: async (arm) => {
			event.push(`reset ${arm}`);
		},
		start: async (arm, hold, signal) => {
			if (arm === "selected") {
				second.resolve();
				await allowSecondFit.promise;
			}
			await hold(fit, signal);
			const marker = JSON.parse(readFileSync(join(store, `${arm}.spent`), "utf8"));
			expect(marker).toMatchObject({ arm, cardSha256, originalSha256: fit.originalSha256 });
			event.push(`sent ${arm}`, `released ${arm}`);
			return { backendReleased: true, row: arm };
		},
	});
	await Promise.race([
		second.promise,
		run.then((result) => {
			throw Error(JSON.stringify(result));
		}),
	]);
	expect(event).toEqual([]);
	expect(existsSync(join(store, "full.spent"))).toBe(false);
	allowSecondFit.resolve();
	expect(await run).toMatchObject({ complete: true, rows: { full: "full", selected: "selected" } });
	expect(event).toEqual([
		"reset full",
		"sent full",
		"released full",
		"reset selected",
		"sent selected",
		"released selected",
	]);
});

it("aborts both holds with zero consumption when the selected fit fails", async () => {
	const store = tmpDir();
	const sent: string[] = [];
	const result = await executePair({
		store,
		cardSha256,
		signal: AbortSignal.timeout(4000),
		reset: async () => {
			throw Error("unexpected reset");
		},
		start: async (arm, hold, signal) => {
			if (arm === "selected") throw new Error("truncated");
			await hold(fit, signal);
			sent.push(arm);
			return { backendReleased: true, row: arm };
		},
	});
	expect(result).toMatchObject({ complete: false, detail: expect.stringContaining("truncated") });
	expect(sent).toEqual([]);
	expect(existsSync(join(store, "full.spent"))).toBe(false);
});

it.each([
	{ ...fit, promptTokens: 31745 },
	{ ...fit, contextWindow: 32768 },
	{ ...fit, maxTokens: 1 },
])("refuses an invalid fit without releasing either arm: %j", async (invalid) => {
	const store = tmpDir();
	const result = await executePair({
		store,
		cardSha256,
		signal: AbortSignal.timeout(4000),
		reset: async () => {
			throw Error("unexpected reset");
		},
		start: async (arm, hold, signal) => {
			await hold(arm === "full" ? fit : invalid, signal);
			throw Error("invalid fit was released");
		},
	});
	expect(result).toMatchObject({ complete: false, detail: expect.stringContaining("selected fit") });
	expect(existsSync(join(store, "full.spent"))).toBe(false);
	expect(existsSync(join(store, "selected.spent"))).toBe(false);
});

it("leaves an interrupted release consumed and refuses it from a fresh controller", async () => {
	const store = tmpDir();
	const interrupted = await executePair({
		store,
		cardSha256,
		signal: AbortSignal.timeout(4000),
		reset: async () => {},
		start: async (arm, hold, signal) => {
			await hold(fit, signal);
			if (arm === "full") return { backendReleased: false, row: "incomplete" };
			throw new Error("second scored arm escaped");
		},
	});
	expect(interrupted).toMatchObject({ complete: false, rows: { full: "incomplete" } });
	expect(existsSync(join(store, "selected.spent"))).toBe(false);
	await expect(
		executePair({
			store,
			cardSha256,
			signal: AbortSignal.timeout(4000),
			reset: async () => {
				throw Error("must refuse before reset");
			},
			start: async () => {
				throw Error("must refuse before launch");
			},
		}),
	).rejects.toThrow(/already spent/);
});

it("isolates even a checker with writable fixture files from the controller TCP listener", async () => {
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
});

it("keeps the selected launch held if a complete Pi total contradicts native evidence", async () => {
	const store = tmpDir();
	const pi = { status: "complete", totalInput: 31744, cacheRead: 0, cacheWrite: 0, output: 7 };
	const matching = {
		fitPrompt: fit.promptTokens,
		firstNativePrompt: fit.promptTokens,
		native: { input: 31744, output: 7, cacheKnown: 0, cacheMissing: 0 },
		pi,
	};
	expect(reconcilePairUsage(matching).matches).toBe(true);
	expect(reconcilePairUsage({ ...matching, firstNativePrompt: fit.promptTokens + 1 }).matches).toBe(false);
	expect(
		reconcilePairUsage({ ...matching, native: { input: 31744, output: 7, cacheKnown: 0, cacheMissing: 1 } })
			.cacheObservation,
	).toContain("incomplete");
	const partial = { ...matching.native, cacheKnown: 12, cacheMissing: 1 };
	expect(reconcilePairUsage({ ...matching, native: partial }).matches).toBe(false);
	const mismatch = reconcilePairUsage({ ...matching, native: { ...matching.native, output: 8 } });
	expect(mismatch).toMatchObject({ matches: false, outputDelta: 1 });
	const result = await executePair({
		store,
		cardSha256,
		signal: AbortSignal.timeout(4000),
		reset: async () => {},
		start: async (arm, hold, signal) => {
			await hold(fit, signal);
			if (arm === "selected") throw Error("selected escaped the accounting gate");
			return { backendReleased: mismatch.matches, row: "usage differs" };
		},
	});
	expect(result).toMatchObject({ complete: false, rows: { full: "usage differs" } });
	expect(existsSync(join(store, "selected.spent"))).toBe(false);
});

it("keeps the worker deadline separate from fixture review after worker exit", async () => {
	vi.useFakeTimers();
	try {
		const store = tmpDir();
		const waiting = Promise.withResolvers<void>();
		const reviewed = Promise.withResolvers<void>();
		const run = executePair({
			store,
			cardSha256,
			signal: new AbortController().signal,
			reset: async () => {},
			start: async (arm, hold, signal, workerExited) => {
				await hold(fit, signal);
				workerExited();
				if (arm === "full") {
					waiting.resolve();
					await reviewed.promise;
				}
				return { backendReleased: true, row: arm };
			},
		});
		await waiting.promise;
		await vi.advanceTimersByTimeAsync(120001);
		expect(existsSync(join(store, "selected.spent"))).toBe(false);
		reviewed.resolve();
		expect(await run).toMatchObject({ complete: true });
	} finally {
		vi.useRealTimers();
	}
});

it.each([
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
