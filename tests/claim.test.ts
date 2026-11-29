import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimTask } from "../src/adapters/tasks/claim.ts";
import { createAttempt } from "../src/attempts.ts";
import { bandEnv } from "../src/environment.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("claimTask", () => {
	it("logs claiming before the start and claimed after it", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const a = createAttempt(tmpDir(), {});
		const tasks = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }) });
		expect(await claimTask(a, tasks, id)).toEqual({ ok: true, session: `band:${a.id}` });
		const types = a.log.read().events.map((e) => e.type);
		expect(types.indexOf("claiming")).toBeLessThan(types.indexOf("claimed"));
		a.lock.release();
	});
	it("refuses a second band attempt while the first holds a live claim (Review Focus 3)", async () => {
		const p = await makeProject();
		const { flags, sentinel } = externalPlan(p);
		const id = await addTask(p, "x", flags);
		const first = createAttempt(tmpDir(), {});
		await claimTask(
			first,
			p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: first.id, runnerPid: process.pid }) }),
			id,
		);
		resetProvider(sentinel);
		const second = createAttempt(tmpDir(), {});
		const r = await claimTask(
			second,
			p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: second.id, runnerPid: process.pid }) }),
			id,
		);
		expect(r.ok).toBe(false);
		expect(existsSync(sentinel)).toBe(false);
		expect(second.log.read().events.at(-1)?.type).toBe("claim-refused");
		expect((await p.tasks.showNoFetch(id)).claim?.session).toBe(`band:${first.id}`);
		first.lock.release();
		second.lock.release();
	});
});

describe("claim verification", () => {
	it.each([null, { session: "band:other", live: true }, { session: "band:expected", live: false }])(
		"propagates an unverified claim without falsely logging refusal: %j",
		async (claim) => {
			const a = createAttempt(tmpDir(), {}, "expected");
			const bin = join(tmpDir(), "tasks");
			writeFileSync(
				bin,
				`#!/bin/sh
if [ "$1" = show ]; then
cat <<'JSON'
${JSON.stringify({ task: { id: "tst-abc", notes: [] }, claim })}
JSON
fi
`,
				{ mode: 0o755 },
			);
			const tasks = new TasksCli({
				bin,
				cwd: tmpDir(),
				env: bandEnv(process.env, { attemptId: a.id, runnerPid: process.pid }),
			});
			try {
				await expect(claimTask(a, tasks, "tst-abc")).rejects.toThrow(/claim/i);
				expect(
					a.log
						.read()
						.events.filter((e) => ["claiming", "claimed", "claim-refused"].includes(e.type))
						.map((e) => e.type),
				).toEqual(["claiming"]);
			} finally {
				a.lock.release();
			}
		},
	);
	it("persists claiming before the task CLI can acquire the source claim", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const a = createAttempt(tmpDir(), {});
		const claimed = p.tasks.withEnv(bandEnv(p.env, { attemptId: a.id, runnerPid: process.pid }));
		const start = claimed.start.bind(claimed);
		claimed.start = async (taskId) => {
			expect(a.log.read().events.at(-1)).toMatchObject({ type: "claiming", ref: id });
			await start(taskId);
		};
		try {
			expect(await claimTask(a, claimed, id)).toEqual({ ok: true, session: `band:${a.id}` });
		} finally {
			a.lock.release();
		}
	});
});
