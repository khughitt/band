// The pre-push lineage guard refuses any pushed commit that reaches a root other than the
// public one. Every case runs in an isolated repository whose public root is its first commit.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const GUARD = resolve(import.meta.dirname, "../scripts/lineage-guard.ts");
const ZERO = "0".repeat(40);

describe("lineage guard", () => {
	let base: string;
	let repo: string;
	let env: Record<string, string>;
	let publicRoot: string;
	let publicTip: string;
	let privateRoot: string;
	let privateTip: string;

	const git = (...args: string[]): string => {
		const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
		expect(result.status, result.stderr).toBe(0);
		return result.stdout.trim();
	};
	const commit = (message: string): string => {
		git("commit", "-q", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	};
	const guard = (lines: string[], root = publicRoot) =>
		spawnSync(process.execPath, [GUARD, root], {
			cwd: repo,
			env,
			encoding: "utf8",
			input: lines.map((line) => `${line}\n`).join(""),
			timeout: 30_000,
		});

	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "lineage-guard-")));
		const home = join(base, "home");
		mkdirSync(home);
		// Built key by key: no inherited GIT_* variable or credential reaches the fixture.
		env = {
			PATH: process.env.PATH ?? "",
			HOME: home,
			XDG_CONFIG_HOME: join(home, "config"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Fixture",
			GIT_AUTHOR_EMAIL: "fixture@example.invalid",
			GIT_COMMITTER_NAME: "Fixture",
			GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		};
		repo = join(base, "repo");
		mkdirSync(repo);
		git("init", "-q", "-b", "main");
		expect(git("rev-parse", "--show-toplevel")).toBe(repo);
		expect(git("rev-parse", "--absolute-git-dir").startsWith(`${repo}/`)).toBe(true);
		publicRoot = commit("public root");
		publicTip = commit("public work");
		git("checkout", "-q", "--orphan", "private");
		privateRoot = commit("private root");
		privateTip = commit("private work");
		git("checkout", "-q", "main");
	});

	afterEach(() => rmSync(base, { recursive: true, force: true }));

	it("passes a push on the public lineage", () => {
		const result = guard([`refs/heads/main ${publicTip} refs/heads/main ${ZERO}`]);
		expect(result.status, result.stderr).toBe(0);
	});

	it("refuses a commit rooted in the private lineage, naming the ref and root", () => {
		const result = guard([
			`refs/heads/main ${publicTip} refs/heads/main ${ZERO}`,
			`refs/heads/private ${privateTip} refs/heads/topic ${ZERO}`,
		]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("refs/heads/private");
		expect(result.stderr).toContain(privateRoot);
	});

	it("refuses a merge of both lineages", () => {
		git("merge", "-q", "--allow-unrelated-histories", "-m", "merge", "private");
		const result = guard([`refs/heads/main ${git("rev-parse", "HEAD")} refs/heads/main ${publicTip}`]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(privateRoot);
	});

	it("passes a deletion and an empty push", () => {
		expect(guard([`(delete) ${ZERO} refs/heads/topic ${privateTip}`]).status).toBe(0);
		expect(guard([]).status).toBe(0);
	});

	it("refuses a malformed line", () => {
		const result = guard(["refs/heads/main not-an-object refs/heads/main"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("malformed");
	});

	it("refuses when the declared public root is not the commit's root", () => {
		const result = guard([`refs/heads/main ${publicTip} refs/heads/main ${ZERO}`], "f".repeat(40));
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(publicRoot);
	});
});
