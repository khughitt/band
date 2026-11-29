import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadKind, loadPolicy } from "../src/config.ts";
import { computeRetryGrant } from "../src/grant.ts";
import { recoverAll } from "../src/recovery.ts";
import { decisionDigest } from "../src/resolution.ts";
import { bandRun } from "../src/run.ts";
import { attemptProcess } from "./helpers/attempt-process.ts";
import { workflow } from "./helpers/resolution-run.ts";
import { facts, handback } from "./helpers/run.ts";
import { events } from "./helpers/run.ts";

it("recovers preflight probe cleanup without consuming R and later runs it once", async () => {
	const f = await workflow();
	f.cap(1);
	const originalSpawner = f.deps.spawner;
	f.deps.spawner = (spec) => {
		const running = originalSpawner(spec);
		if (spec.unit.includes("-probe-")) running.done = running.done.then((exit) => ({ ...exit, code: 1 }));
		return running;
	};
	f.deps.stopUnits = async () => {
		throw new Error("fixture probe cleanup unavailable");
	};
	const refused = await f.retry();
	expect(refused.detail).toContain("scope-probe");
	expect(events(f.deps, refused.attemptId).some((e) => e.type === "scope" && e.role === "probe")).toBe(true);
	expect(events(f.deps, refused.attemptId).some((e) => e.type === "ended")).toBe(false);
	expect(events(f.deps, refused.attemptId).some((e) => e.type === "claiming")).toBe(false);
	f.assertUnused();
	f.deps.stopUnits = async () => [];
	f.deps.spawner = originalSpawner;
	const B = await f.retry();
	expect(B.recovered).toEqual(expect.arrayContaining([expect.objectContaining({ id: refused.attemptId })]));
	expect(events(f.deps, refused.attemptId).some((e) => e.type === "ended")).toBe(true);
	await f.finish(B);
}, 120_000);

it("recovers a confirmed claim crash to exact no-artifact evidence without restoring consumed authority", async () => {
	const f = await workflow();
	// Expired-claim recovery compares source notes at whole-second precision.
	const sourceBeforeClaim = await f.p.tasks.showNoFetch(f.id);
	const afterNotes = Math.max(
		...sourceBeforeClaim.task.notes.map((n) => Math.floor(Date.parse(n.at) / 1000) * 1000 + 1000),
	);
	if (Date.now() < afterNotes) await new Promise((resolve) => setTimeout(resolve, afterNotes - Date.now()));
	const child = attemptProcess(f.p.env);
	const reference = { attempt: f.A.id, id: f.grant.id, digest: decisionDigest(f.grant) };
	let id: string;
	try {
		id = (await child.call({
			op: "create",
			root: f.deps.attemptsRoot,
			created: {
				project: f.p.prefix,
				root: f.p.root,
				item: { source: "tasks", ref: f.id },
				request: { id: f.grant.request.id, idReason: null },
				retry: { predecessor: f.A.id, grant: reference },
			},
		})) as string;
		const policy = loadPolicy(f.policyPath);
		const kind = loadKind(join(f.deps.bandRoot, "kinds", "code-xs.toml"));
		expect(
			await child.call({
				op: "preflight",
				id,
				policy,
				kind,
				grant: computeRetryGrant(kind, f.grant.constraints, policy.tasks, f.p.prefix),
				pi: f.deps.pi,
				globalInstructions: f.deps.globalInstructions,
				env: f.deps.env,
				facts: {
					"headless-controls": await facts("headless-controls"),
					"usage-reported": await facts("usage-reported"),
				},
			}),
		).toMatchObject({ ok: true });
		expect(
			await child.call({
				op: "consume",
				root: f.deps.attemptsRoot,
				predecessor: f.A.id,
				replacement: id,
				grant: reference,
			}),
		).toMatchObject({ ok: true });
		expect(
			await child.call({ op: "claim", id, taskId: f.id, tasksBin: f.deps.tasksBin, cwd: f.p.root, env: f.deps.env }),
		).toMatchObject({ ok: true });
		await child.crash();
	} finally {
		await child.stop();
	}
	expect(events(f.deps, id).some((e) => e.type === "workspace-intent")).toBe(false);
	expect(
		await recoverAll(f.deps.attemptsRoot, { env: f.deps.env, tasksBin: f.deps.tasksBin, stopUnits: async () => [] }),
	).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: id,
				ended: "interrupted",
				retry: { predecessor: f.A.id, consumed: true, replacement: id },
			}),
		]),
	);
	const trail = events(f.deps, id);
	const terminal = trail.find((e) => e.type === "terminal-subject")?.subject;
	expect(terminal).toMatchObject({ kind: "no-artifact", attempt: id });
	const bytes = readFileSync(join(f.deps.attemptsRoot, id, "events.jsonl"));
	const lines = bytes.toString("utf8").split("\n");
	const end = lines.findIndex((line) => line && JSON.parse(line).type === "ended");
	expect(terminal).toMatchObject({
		terminalDigest: createHash("sha256")
			.update(`${lines.slice(0, end + 1).join("\n")}\n`)
			.digest("hex"),
	});
	expect((await f.p.tasks.showNoFetch(f.id)).claim).toBeNull();
	await f.decision("acknowledge-no-artifact", id, { subject: terminal });
	const fresh = await f.decision("authorize-retry", id, {
		id: "separate-new-grant",
		subject: terminal,
		constraints: f.grant.constraints,
		startCommit: f.grant.startCommit,
		reviewBase: f.grant.reviewBase,
	});
	handback(f.p, f.id);
	expect(await f.retry()).toMatchObject({ ended: "retry-consumed", attemptId: id });
	const next = await bandRun(
		{ taskId: f.id, retry: fresh.id, policyPath: f.policyPath, overrides: {}, signal: new AbortController().signal },
		f.deps,
	);
	expect(next, next.detail).toMatchObject({ ended: "completed" });
	expect(events(f.deps, f.A.id).filter((e) => e.type === "retry-consumed")).toEqual([
		expect.objectContaining({ replacement: id }),
	]);
}, 120_000);
