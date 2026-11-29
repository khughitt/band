import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { runChecks } from "../src/checks.ts";
import { workEnv, writeTasksShim } from "../src/environment.ts";
import { plainSpawner } from "../src/scopes.ts";
import { TASKS_BIN, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("runChecks", () => {
	it("runs just gate in its own scope and keeps the log", async () => {
		const p = await makeProject({ justfile: "gate:\n\techo checked\n" });
		const a = createAttempt(tmpDir(), {});
		const r = await runChecks(a, plainSpawner, p.root, p.env, 30_000);
		expect(r.exit.code).toBe(0);
		expect(readFileSync(r.logPath, "utf8")).toContain("checked");
		expect(a.log.read().events.filter((e) => e.type === "scope")).toMatchObject([
			{ role: "checks", argv: ["just", "gate"], cwd: p.root, timeoutMs: 30_000 },
		]);
		expect(a.log.read().events.at(-1)).toMatchObject({ type: "scope-ended", exit: { code: 0 } });
		a.lock.release();
	});
	it("stops at the checks' ceiling", async () => {
		const p = await makeProject({ justfile: "gate:\n\tsleep 30\n" });
		const a = createAttempt(tmpDir(), {});
		const r = await runChecks(a, plainSpawner, p.root, p.env, 300);
		expect(r.exit.timedOut).toBe(true);
		a.lock.release();
	});
});

describe("checks work environment", () => {
	it("keeps its supplied work environment and separate numbered logs", async () => {
		const p = await makeProject({
			justfile:
				'gate:\n\t@echo checked-$TEST_CHECK_VALUE\n\t@test -z "${TASKS_SESSION-}${SSH_AUTH_SOCK-}${GH_TOKEN-}${GITHUB_TOKEN-}"\n\t@tasks start tst-a || test $? -eq 3\n',
		});
		const a = createAttempt(tmpDir(), {});
		const shimDir = join(a.dir, "shim");
		writeTasksShim(shimDir, TASKS_BIN);
		const env = workEnv({
			base: { ...p.env, TASKS_SESSION: "foreign", SSH_AUTH_SOCK: "ssh", GH_TOKEN: "gh", GITHUB_TOKEN: "github" },
			shimDir,
			ghConfigDir: join(a.dir, "gh"),
			passthrough: { TEST_CHECK_VALUE: "work" },
		});
		try {
			const one = await runChecks(a, plainSpawner, p.root, env, 30_000);
			const before = readFileSync(one.logPath, "utf8");
			const two = await runChecks(a, plainSpawner, p.root, env, 30_000);
			expect(one.exit.code).toBe(0);
			expect(two.exit.code).toBe(0);
			expect(one.logPath).toBe(join(a.dir, "logs", "checks-1.log"));
			expect(two.logPath).toBe(join(a.dir, "logs", "checks-2.log"));
			expect(before).toContain("checked-work");
			expect(before).toContain("band: tasks start is refused");
			expect(readFileSync(one.logPath, "utf8")).toBe(before);
			expect(readFileSync(two.logPath, "utf8")).toContain("checked-work");
		} finally {
			a.lock.release();
		}
	});
});
