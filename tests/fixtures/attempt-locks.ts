import { createInterface } from "node:readline";
import { claimTask } from "../../src/adapters/tasks/claim.ts";
import { type Attempt, createAttempt, openLocked } from "../../src/attempts.ts";
import { bandEnv } from "../../src/environment.ts";
import type { LockHandle } from "../../src/lock.ts";
import { preflight } from "../../src/preflight.ts";
import { consumeRetry, tryItemLock } from "../../src/resolution-store.ts";
import { plainSpawner } from "../../src/scopes.ts";
import { TasksCli } from "../../src/tasks-cli.ts";

const held: LockHandle[] = [];
const attempts = new Map<string, Attempt>();
const cleanup = () => {
	for (const lock of held) lock.release();
};
process.on("exit", cleanup);
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => {
		cleanup();
		process.exit(1);
	});
for await (const line of createInterface({ input: process.stdin })) {
	try {
		const c = JSON.parse(line);
		let result: unknown;
		if (c.op === "create") {
			const a = createAttempt(c.root, c.created, c.id);
			attempts.set(a.id, a);
			held.push(a.lock);
			result = a.id;
		} else if (c.op === "item") {
			const lock = tryItemLock(c.root, c.source);
			if (lock) held.push(lock);
			result = !!lock;
		} else if (c.op === "consume") {
			const predecessor = openLocked(c.root, c.predecessor);
			if (!predecessor) result = { ok: false, conflict: true };
			else {
				try {
					const replacement = attempts.get(c.replacement);
					if (!replacement) throw new Error("fixture replacement unavailable");
					result = consumeRetry(predecessor, c.grant, replacement);
				} finally {
					predecessor.lock.release();
				}
			}
		} else if (c.op === "preflight") {
			const attempt = attempts.get(c.id);
			if (!attempt) throw new Error("missing attempt");
			result = await preflight({
				attempt,
				kind: c.kind,
				globalInstructions: c.globalInstructions,
				grant: c.grant,
				policy: c.policy,
				pi: c.pi,
				spawner: plainSpawner,
				workEnv: c.env,
				readFact: async (fact) => c.facts[fact] ?? null,
			});
		} else if (c.op === "claim") {
			const attempt = attempts.get(c.id);
			if (!attempt) throw new Error("missing attempt");
			result = await claimTask(
				attempt,
				new TasksCli({ bin: c.tasksBin, cwd: c.cwd, env: bandEnv(c.env, { attemptId: c.id, runnerPid: process.pid }) }),
				c.taskId,
			);
		} else if (c.op === "release") {
			cleanup();
			result = true;
		} else throw new Error("unknown operation");
		process.stdout.write(`${JSON.stringify({ result })}\n`);
	} catch (error) {
		process.stdout.write(`${JSON.stringify({ error: String(error) })}\n`);
	}
}
cleanup();
