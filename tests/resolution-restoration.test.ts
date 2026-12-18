import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import { resolveMain } from "../src/commands/resolve.ts";
import type { Decision } from "../src/decision.ts";
import { activeDecisions, decisionDigest, projectResolution, verifyEvidenceRestoration } from "../src/resolution.ts";
import { readResolution } from "../src/resolve.ts";
import { bandRun } from "../src/run.ts";
import { workflow } from "./helpers/resolution-run.ts";
import { decisionFixture } from "./helpers/resolution.ts";
import { events, handback } from "./helpers/run.ts";

it("restores an exact declared loss without erasing history or consumed authority", async () => {
	const f = await workflow();
	const B = await f.retry();
	expect(B, B.detail).toMatchObject({ ended: "completed" });
	const b = B.attemptId as string;
	await f.decision("request-changes", b);
	const destination = {
		repository: f.p.prefix,
		ref: "refs/heads/main",
		commit: (await f.resolveDeps.run("git", ["rev-parse", "main"], f.p.root)).out.trim(),
	};
	await f.decision("not-integrated", b, { destination });
	const fresh = await f.decision("authorize-retry", b, {
		id: "after-restoration",
		constraints: f.grant.constraints,
		startCommit: destination.commit,
		reviewBase: destination.commit,
	});
	const source = f.grant.source;
	const put = async (d: Decision) => {
		d.expectedDecisionIds = activeDecisions((await readSourceDecisions(f.p.tasks, source)).decisions)
			.active.map((d) => d.id)
			.sort();
		const path = join(f.dir, "restoration.json");
		writeFileSync(path, JSON.stringify(d));
		return resolveMain(["record", path], f.resolveDeps);
	};
	const original = f.subject(f.A.id);
	const dir = join(f.deps.attemptsRoot, f.A.id);
	const bytes = readFileSync(join(dir, "events.jsonl"));
	const loss = {
		...decisionFixture("evidence-unavailable"),
		id: "lost-A",
		source,
		request: f.grant.request,
		subject: { kind: "unknown" as const, attempt: f.A.id },
		missing: [
			`execution-log:${f.A.id}:${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`,
			`artifact:${original.manifestDigest}`,
			`retry-consumption:${f.grant.id}:${decisionDigest(f.grant)}`,
		],
		affectedOperations: ["resolution", "retry"],
	};
	const originalLoss = {
		...loss,
		id: "lost-A-prose",
		missing: ["original execution evidence"],
		request: { id: null, reason: "request lost with log" },
	};
	loss.replaces = originalLoss.id;
	renameSync(dir, join(f.dir, "saved-A"));
	expect((await put(originalLoss)).exitCode).toBe(0);
	expect((await put(loss)).exitCode).toBe(0);
	const restored = {
		...decisionFixture("retract-reconciliation"),
		id: "restored-A",
		source,
		request: f.grant.request,
		subject: original,
		decisionId: loss.id,
	};
	mkdirSync(dir);
	writeFileSync(join(dir, "events.jsonl"), bytes);
	expect((await put(restored)).exitCode).not.toBe(0);
	rmSync(dir, { recursive: true });
	renameSync(join(f.dir, "saved-A"), dir);
	const badBytes = Buffer.from(bytes);
	badBytes[bytes.indexOf(Buffer.from('"at":"')) + 6] = "3".charCodeAt(0);
	writeFileSync(join(dir, "events.jsonl"), badBytes);
	expect((await put(restored)).exitCode).not.toBe(0);
	writeFileSync(join(dir, "events.jsonl"), bytes);
	for (const invalid of [
		{ ...restored, subject: f.subject(b) },
		{ ...restored, request: { id: `req-${"f".repeat(64)}`, reason: null } },
		{ ...restored, source: { ...source, ref: `${f.p.prefix}-ffffff` } },
	])
		expect((await put(invalid)).exitCode).not.toBe(0);
	const complete = await put(restored);
	expect(complete.exitCode, JSON.stringify(complete.output)).toBe(0);
	const input = await readResolution(source, f.resolveDeps);
	const resolution = projectResolution(input);
	expect(resolution.decisions).toEqual(expect.arrayContaining([originalLoss, loss, restored]));
	for (const changedLoss of [
		{ ...loss, missing: ["untyped missing effect"] },
		{ ...loss, affectedOperations: ["external-effects"] },
	]) {
		const changed = { ...input, decisions: input.decisions.map((d) => (d.id === loss.id ? changedLoss : d)) };
		expect(verifyEvidenceRestoration(changedLoss, restored, changed).ok).toBe(false);
	}
	for (const change of [
		"source",
		"request",
		"reciprocal",
		"prefix",
		"unfinished-own",
		"unfinished-consumed",
	] as const) {
		const changed = structuredClone(input);
		const a = changed.store.attempts.find(
			(a) => a.ok && a.summary.id === (["reciprocal", "unfinished-consumed"].includes(change) ? b : f.A.id),
		);
		if (!a?.ok) throw new Error("fixture attempt missing");
		const created = a.events.find((e) => e.type === "created");
		if (!created) throw new Error("fixture created missing");
		if (change === "source") created.item = { source: "tasks", ref: "wrong-abcdef" };
		if (change === "request") created.request = { id: `req-${"f".repeat(64)}`, idReason: null };
		if (change === "reciprocal")
			created.retry = { predecessor: f.A.id, grant: { attempt: f.A.id, id: f.grant.id, digest: "f".repeat(64) } };
		if (change === "prefix") changed.executionPrefixes = [];
		if (change.startsWith("unfinished-")) a.summary.ended = null;
		expect(verifyEvidenceRestoration(loss, restored, changed).ok).toBe(false);
	}

	expect(resolution.issues.filter((i) => i.check === "evidence-unavailable")).toEqual([]);
	expect(resolution.retryGrants.find((g) => g.grant.id === f.grant.id)).toMatchObject({ consumedBy: b, usable: false });
	const manifest = events(f.deps, f.A.id).findLast((e) => e.type === "artifact")?.manifestPath as string;
	renameSync(manifest, `${manifest}.missing`);
	expect(projectResolution(await readResolution(source, f.resolveDeps)).issues.map((i) => i.check)).toContain(
		"evidence-unavailable",
	);
	renameSync(`${manifest}.missing`, manifest);
	handback(f.p, f.id);
	const launched = await bandRun(
		{ taskId: f.id, retry: fresh.id, policyPath: f.policyPath, overrides: {}, signal: new AbortController().signal },
		f.deps,
	);
	expect(launched, launched.detail).toMatchObject({ ended: "completed" });
	expect(events(f.deps, f.A.id).filter((e) => e.type === "retry-consumed")).toEqual([
		expect.objectContaining({ replacement: b }),
	]);
}, 120_000);
