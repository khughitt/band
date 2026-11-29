import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frontDoor, hookDoor, source } from "./helpers/front-door.ts";

describe("verification recipes", () => {
	it.each(["absent", "enabled"])("runs ordered children with %s policy and no composite timer", (policy) => {
		const f = frontDoor();
		if (policy === "enabled") f.policy(true);
		expect(f.run("gate").status).toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["hygiene", "code", "test"]);
		expect(f.rows().map((r) => r.target)).toEqual(["check-hygiene", "check-code", "test"]);
	});
	it("stops before broad work when mandatory hygiene fails", () => {
		const f = frontDoor();
		f.env.FAIL = "hygiene";
		expect(f.run("gate").status).not.toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["hygiene"]);
		expect(f.rows()).toMatchObject([{ target: "check-hygiene", exit: 7 }]);
	});
	it("propagates a broad failure and does not run the later suite", () => {
		const f = frontDoor();
		f.env.FAIL = "code";
		expect(f.run("gate").status).not.toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["hygiene", "code"]);
		expect(f.rows().at(-1)).toMatchObject({ target: "check-code", exit: 7 });
	});
	it.each(["gate", "hook-pre-commit", "hook-pre-push", "hook-pre-push-fast"])(
		"keeps %s hygiene while skipping broad children with null outcomes",
		(target) => {
			const f = frontDoor();
			f.policy();
			expect(f.run(target).status).toBe(0);
			expect(f.markers().map((m) => m.name)).toEqual(["hygiene"]);
			const rows = f.rows();
			expect(rows[0]).toMatchObject({ target: target === "gate" ? "check-hygiene" : target, execution: "ran" });
			const skipped = rows.filter((r) => r.execution === "skipped");
			expect(skipped.map((r) => r.target)).toEqual(
				target === "hook-pre-commit" ? ["check-code"] : ["check-code", "test"],
			);
			for (const r of skipped)
				expect(r).toMatchObject({
					execution_reason: "policy-disabled",
					exit: null,
					tests: null,
					selection: null,
					slowest: null,
				});
		},
	);
	it("docs hooks run only mandatory hygiene", () => {
		const f = frontDoor();
		f.policy();
		expect(f.run("hook-pre-commit-docs").status).toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["hygiene"]);
		expect(f.rows()).toMatchObject([{ target: "hook-pre-commit-docs", execution: "ran" }]);
	});
	it("test-full forces one inner test and preserves its failure", () => {
		const f = frontDoor();
		f.policy();
		f.env.FAIL = "test";
		expect(f.run("test-full").status).not.toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["test"]);
		expect(f.rows()).toMatchObject([{ target: "test", execution_reason: "forced", exit: 7 }]);
	});
	it("focused forwarding preserves literal arguments with policy off", () => {
		const f = frontDoor();
		f.policy();
		expect(
			f.just([
				"--set",
				"one_cmd",
				"node marker.cjs focused",
				"test-one",
				"tests/a file.test.ts",
				"-t",
				"literal $name [*]",
			]).status,
		).toBe(0);
		expect(f.markers()).toEqual([{ name: "focused", args: ["tests/a file.test.ts", "-t", "literal $name [*]"] }]);
		expect(f.rows()).toMatchObject([{ target: "test-one", execution: "ran" }]);
	});
	it("invalid policy fails even with force before executing commands", () => {
		const f = frontDoor();
		writeFileSync(join(f.root, ".tt.toml"), 'automatic_broad = "false"\nbroad_targets = ["test"]\n');
		f.env.TT_FORCE = "1";
		expect(f.run("gate").status).not.toBe(0);
		expect(f.markers()).toEqual([]);
	});
});

describe("hosted verification", () => {
	it.each([false, true])("copies JUnit before wrapper cleanup when test failure is %s", (failure) => {
		const f = frontDoor();
		f.policy();
		f.env.TT_FORCE = "1";
		f.env.WRITE_XML = "1";
		if (failure) f.env.FAIL = "test";
		const r = f.run("ci-test");
		expect(r.status === 0, r.stderr).toBe(!failure);
		expect(f.markers().map((m) => m.name)).toEqual(["ci-hygiene", "code", "test"]);
		expect(f.rows().map((row) => row.target)).toEqual(["ci-hygiene", "check-code", "test"]);
		expect(f.rows().at(-1)).toMatchObject({ exit: failure ? 7 : 0, execution_reason: "forced" });
		expect(readFileSync(join(f.env.EVIDENCE_DIR, "vitest.xml"), "utf8")).toBe(
			'<testsuites><testsuite name="tests/example.test.ts"><testcase name="marker" time="0.01"/></testsuite></testsuites>',
		);
	});
	it.each(["missing XML", "copy failure", "test and copy failure"])(
		"rejects %s without losing a test failure",
		(kind) => {
			const f = frontDoor();
			f.env.TT_FORCE = "1";
			if (kind !== "missing XML") {
				f.env.WRITE_XML = "1";
				f.env.EVIDENCE_DIR = join(f.root, "not-a-directory");
				writeFileSync(f.env.EVIDENCE_DIR, "occupied");
			}
			if (kind === "test and copy failure") f.env.FAIL = "test";
			expect(f.run("ci-test").status).not.toBe(0);
			expect(f.markers().map((m) => m.name)).toEqual(["ci-hygiene", "code", "test"]);
			if (kind === "test and copy failure") expect(f.rows().at(-1)).toMatchObject({ target: "test", exit: 7 });
			else expect(f.rows().at(-1)?.exit).not.toBe(0);
		},
	);
	it.each(["test", "ci-test"])("refuses hosted policy skips directly or nested through %s", (target) => {
		const f = frontDoor();
		f.policy();
		f.env.GITHUB_ACTIONS = "true";
		const r = f.run(target);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("TT_FORCE=1");
		expect(f.markers().map((m) => m.name)).toEqual(target === "test" ? [] : ["ci-hygiene"]);
	});
	it("a generic CI variable does not force local policy off", () => {
		const f = frontDoor();
		f.policy();
		f.env.CI = "true";
		expect(f.run("test").status).toBe(0);
		expect(f.markers()).toEqual([]);
		expect(f.rows()).toMatchObject([{ target: "test", execution: "skipped" }]);
	});
	it("hosted force propagates failure before a later child", () => {
		const f = frontDoor();
		f.policy();
		f.env.GITHUB_ACTIONS = "true";
		f.env.TT_FORCE = "1";
		f.env.FAIL = "code";
		expect(f.run("ci-test").status).not.toBe(0);
		expect(f.markers().map((m) => m.name)).toEqual(["ci-hygiene", "code"]);
		expect(f.rows().at(-1)).toMatchObject({ target: "check-code", exit: 7 });
	});
	it("declares one forced complete-suite workflow and retained evidence", () => {
		const path = join(source, ".github/workflows/ci.yml");
		expect(existsSync(path)).toBe(true);
		const text = readFileSync(path, "utf8");
		for (const required of [
			"branches: ['**']",
			"workflow_dispatch:",
			"contents: read",
			"cancel-in-progress: true",
			"${{ github.workflow }}-${{ github.ref }}",
			"runs-on: ubuntu-24.04",
			"timeout-minutes: 35",
			"TT_FORCE: '1'",
			"node-version: '26.5.0'",
			"just-version: '1.59.0'",
			"repository: khughitt/tasks",
			"repository: khughitt/dotfiles",
			"ref: 2a686c0c4915ba0daae9f6455cfe45233780fc33",
			"ref: bc96397008c72f9a7660ce85c93d5b9cd5e4e0fd",
			"ref: fa58ab31acd757f59798537b6957e540fdccb9fb",
			"path: tasks-old",
			'BAND_FIXTURE_OLD_TASKS_BIN="$BAND_FIXTURE_OLD_TASKS_BIN"',
			"persist-credentials: false",
			"just setup",
			"just ci-test 2>&1",
			"set -o pipefail",
			"GIT_CONFIG_GLOBAL=",
			"XDG_CONFIG_HOME=",
			"XDG_STATE_HOME=",
			"TT_LOG=",
			"HOME=",
			"TMPDIR=",
			"retention-days: 30",
			"if-no-files-found: error",
			"if: always()",
		])
			expect(text).toContain(required);
		expect(text).not.toContain("pull_request:");
		expect(text.indexOf("command -v attr")).toBeLessThan(text.indexOf("-- just setup"));
		expect(text).toContain("git ls-files");
	});
});

describe("Git hooks", () => {
	const sha = "a".repeat(40);
	const ref = (name: string, local = sha) => `${name} ${local} ${name} ${sha}\n`;
	it.each([
		["feature/x", "origin", ref("refs/heads/feature/x"), "refs/heads/*", "hook-pre-push-fast", false],
		["tag", "origin", ref("refs/tags/v1"), "refs/heads/*", "hook-pre-push", true],
		["alternate remote", "mirror", ref("refs/heads/main"), "refs/heads/*", "hook-pre-push", true],
		["mixed refs", "origin", ref("refs/heads/main") + ref("refs/tags/v1"), "refs/heads/*", "hook-pre-push", true],
		["deletion", "origin", ref("refs/heads/main", "0".repeat(40)), "refs/heads/*", "hook-pre-push-fast", false],
		["malformed", "origin", "malformed\n", "refs/heads/*", "hook-pre-push", true],
		["empty", "origin", "", "refs/heads/*", "hook-pre-push", true],
		["no coverage", "origin", ref("refs/heads/main"), "", "hook-pre-push", true],
	])("routes %s and preserves all input bytes", (_label, remote, refs, coverage, recipe, warn) => {
		const f = hookDoor();
		f.policy();
		f.env.COVERAGE = coverage as string;
		f.env.GIT_DIR = join(f.root, ".git");
		f.env.GIT_INDEX_FILE = join(f.root, ".git/index");
		f.env.GIT_WORK_TREE = f.root;
		const r = f.hook("pre-push", [remote as string, "https://example.invalid/repo"], refs as string);
		expect(r.status, r.stderr).toBe(0);
		expect(JSON.parse(r.stdout)).toEqual({ recipe, refs });
		expect(r.stderr.includes("remote full-suite coverage is not declared")).toBe(warn);
	});
	it("uncovered pushes with absent policy do not warn", () => {
		const f = hookDoor();
		const r = f.hook("pre-push", ["mirror", "https://example.invalid/repo"], ref("refs/heads/main"));
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
	});
	it("invalid policy refuses an uncovered push", () => {
		const f = hookDoor();
		writeFileSync(join(f.root, ".tt.toml"), "invalid = true\n");
		const r = f.hook("pre-push", ["mirror", "https://example.invalid/repo"], ref("refs/heads/main"));
		expect(r.status).not.toBe(0);
		expect(r.stdout).toBe("");
	});
	it("retains SSH keepalive refusal before running recipes", () => {
		const f = hookDoor();
		f.env.NO_KEEPALIVE = "1";
		const r = f.hook("pre-push", ["origin", "git@example.invalid:repo"], ref("refs/heads/main"));
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("no SSH keepalive");
		expect(r.stdout).toBe("");
	});
	it("classifies docs conservatively and includes both sides of renames", () => {
		const f = hookDoor();
		writeFileSync(join(f.root, "notes.md"), "notes\n");
		f.git("add", "notes.md");
		expect(JSON.parse(f.hook("pre-commit").stdout).recipe).toBe("hook-pre-commit-docs");
		f.env.FAIL_EVALUATE = "1";
		expect(JSON.parse(f.hook("pre-commit").stdout).recipe).toBe("hook-pre-commit");
		f.env.FAIL_EVALUATE = "";
		f.git("commit", "-qm", "docs: fixture");
		writeFileSync(join(f.root, "code.ts"), "export {};\n");
		f.git("add", "code.ts");
		f.git("commit", "-qm", "test: fixture");
		f.git("mv", "code.ts", "code.md");
		expect(JSON.parse(f.hook("pre-commit").stdout).recipe).toBe("hook-pre-commit");
	});
});
