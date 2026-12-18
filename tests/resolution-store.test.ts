import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishSourceDecision, readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import { createAttempt, openLocked, unfinishedIds } from "../src/attempts.ts";
import type { Decision } from "../src/decision.ts";
import { tryLock } from "../src/lock.ts";
import { recoverOne } from "../src/recovery.ts";
import {
	consumeRetry,
	readRetryRecords,
	recordRetryDecision,
	repairPublication,
	tryItemLock,
} from "../src/resolution-store.ts";
import { decisionDigest } from "../src/resolution.ts";
import { attemptProcess } from "./helpers/attempt-process.ts";
import { ATTEMPT, NEXT_ATTEMPT, decisionFixture } from "./helpers/resolution.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const allow = async () => ({ ok: true as const, value: null });
async function fixture() {
	const p = await makeProject();
	const id = await addTask(p, "Retry publication");
	const source = { kind: "tasks", project: p.prefix, ref: id };
	const d = { ...decisionFixture("authorize-retry"), source };
	const root = join(tmpDir(), "attempts");
	const a = createAttempt(
		root,
		{ item: { source: "tasks", ref: id }, project: p.prefix, root: p.root, request: d.request },
		ATTEMPT,
	);
	return { ...p, id, source, d, root, a };
}
const ref = (d: Decision) => ({ attempt: d.subject.attempt, id: d.id, digest: decisionDigest(d) });

describe("recoverable resolution store", () => {
	it("locks source identity outside attempt scans, independent of request id", () => {
		const root = join(tmpDir(), "attempts");
		mkdirSync(root);
		const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
		const lock = tryItemLock(root, source);
		expect(lock).not.toBeNull();
		try {
			expect(dirname(lock?.path as string)).toBe(join(dirname(root), "item-locks"));
			expect(tryItemLock(root, source)).toBeNull();
			const anotherRequest = { ...source, request: "another-request" };
			expect(tryItemLock(root, anotherRequest)).toBeNull();
			const other = tryItemLock(root, { ...source, project: "other" });
			expect(other).not.toBeNull();
			other?.release();
			expect(unfinishedIds(root)).toEqual([]);
		} finally {
			lock?.release();
		}
		const reacquired = tryItemLock(root, source);
		expect(reacquired).not.toBeNull();
		reacquired?.release();
	});
	it("unconfirmed grant is classified by the shared local retry owner and never usable", () => {
		const d = decisionFixture("authorize-retry");
		const events = [{ type: "retry-authorized", at: d.at, decision: d, digest: decisionDigest(d) }];
		expect(readRetryRecords(events)).toMatchObject({ ok: true, value: [{ usable: false, confirmed: false }] });
		expect(readRetryRecords([...events, { type: "retry-published", at: d.at, reference: ref(d) }])).toMatchObject({
			ok: true,
			value: [{ usable: true, confirmed: true }],
		});
		expect(
			readRetryRecords([
				...events,
				{ type: "retry-published", at: d.at, reference: ref(d) },
				{ type: "retry-consumed", at: d.at, grant: ref(d), replacement: NEXT_ATTEMPT },
			]),
		).toMatchObject({ ok: true, value: [{ usable: false, consumedBy: NEXT_ATTEMPT }] });
		expect(readRetryRecords([{ ...events[0], digest: "b".repeat(64) }])).toMatchObject({ ok: false });
	});
	it("appends durable authority before source index and confirms only after verified reread", async () => {
		const p = await fixture();
		try {
			const note = p.tasks.note.bind(p.tasks);
			p.tasks.note = async (id, text) => {
				expect(p.a.log.read().events.map((e) => e.type)).toContain("retry-authorized");
				expect(p.a.log.read().events.map((e) => e.type)).not.toContain("retry-published");
				await note(id, text);
			};
			expect(await recordRetryDecision(p.a, p.tasks, p.d, allow)).toEqual({ ok: true, value: ref(p.d) });
			expect((await readSourceDecisions(p.tasks, p.source)).retryRefs).toEqual([ref(p.d)]);
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({ ok: true, value: [{ usable: true }] });
			const before = p.a.log.read().events.length;
			expect((await recordRetryDecision(p.a, p.tasks, p.d, allow)).ok).toBe(true);
			expect(p.a.log.read().events).toHaveLength(before);
			expect((await p.tasks.showNoFetch(p.id)).task.notes.filter((n) => n.text.includes("— resolution"))).toHaveLength(
				1,
			);
		} finally {
			p.a.lock.release();
		}
	});
	it("validator refusal leaves authoritative log and source bytes untouched", async () => {
		const p = await fixture();
		try {
			const before = readFileSync(p.a.log.path);
			const detail = await p.tasks.showNoFetch(p.id);
			const deny = async () => ({
				ok: false as const,
				issues: [{ check: "evidence-missing", detail: "No frozen subject evidence", attempt: ATTEMPT }],
			});
			expect(await recordRetryDecision(p.a, p.tasks, p.d, deny)).toMatchObject({ ok: false });
			expect(readFileSync(p.a.log.path)).toEqual(before);
			expect(await p.tasks.showNoFetch(p.id)).toEqual(detail);
		} finally {
			p.a.lock.release();
		}
	});
	it("recovers crash after source success before local confirmation without reusing stale expectations", async () => {
		const p = await fixture();
		try {
			p.a.log.append("retry-authorized", { decision: p.d, digest: decisionDigest(p.d) });
			await p.tasks.note(
				p.id,
				`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: p.d.action, actorDisplay: "operator", id: p.d.id, retry: ref(p.d) })}`,
			);
			const judgment = { ...decisionFixture("defer"), source: p.source };
			expect((await publishSourceDecision(p.tasks, judgment, allow)).ok).toBe(true);
			const count = (await p.tasks.showNoFetch(p.id)).task.notes.length;
			const deny = async () => ({
				ok: false as const,
				issues: [{ check: "unavailable", detail: "old manifest absent", attempt: ATTEMPT }],
			});
			expect(await repairPublication(p.a, p.tasks, deny)).toEqual({ ok: true, value: [ref(p.d)] });
			expect((await p.tasks.showNoFetch(p.id)).task.notes).toHaveLength(count);
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({ ok: true, value: [{ usable: true }] });
		} finally {
			p.a.lock.release();
		}
	});
	it("repairs authoritative append before source index but refuses stale intents and conflicting IDs", async () => {
		const p = await fixture();
		try {
			const note = p.tasks.note.bind(p.tasks);
			p.tasks.note = async () => {
				throw new Error("source offline");
			};
			await expect(recordRetryDecision(p.a, p.tasks, p.d, allow)).rejects.toThrow("offline");
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({ ok: true, value: [{ usable: false }] });
			p.tasks.note = note;
			const d = { ...decisionFixture("defer"), source: p.source };
			expect((await publishSourceDecision(p.tasks, d, allow)).ok).toBe(true);
			const before = await p.tasks.showNoFetch(p.id);
			expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
			expect(await recordRetryDecision(p.a, p.tasks, { ...p.d, reason: "different payload" }, allow)).toMatchObject({
				ok: false,
			});
		} finally {
			p.a.lock.release();
		}
	});
	it("recovers uncommitted source intent only after current validation; committed source survives missing receipt", async () => {
		const p = await fixture();
		try {
			const d = { ...decisionFixture("accept"), source: p.source };
			p.a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
			expect(await repairPublication(p.a, p.tasks, allow)).toEqual({ ok: true, value: [ref(d)] });
			expect((await readSourceDecisions(p.tasks, p.source)).decisions).toEqual([d]);
			expect(p.a.log.read().events.at(-1)).toMatchObject({ type: "resolution-published", reference: ref(d) });
			expect(await repairPublication(p.a, p.tasks, allow)).toEqual({ ok: true, value: [] });
		} finally {
			p.a.lock.release();
		}
	});
	it("torn tail is repaired under attempt lock; corrupt interior refuses without source write", async () => {
		const p = await fixture();
		try {
			appendFileSync(p.a.log.path, '{"type":"retry');
			expect((await recordRetryDecision(p.a, p.tasks, p.d, allow)).ok).toBe(true);
			expect(p.a.log.read().tornTail).toBe(false);
			expect(p.a.log.read().events.some((e) => e.type === "torn-tail-dropped")).toBe(true);
			appendFileSync(p.a.log.path, "not json\n");
			const before = await p.tasks.showNoFetch(p.id);
			expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
		} finally {
			p.a.lock.release();
		}
	});
	it("durable consumption survives display publication failure and revocation cannot restore it", async () => {
		const p = await fixture();
		try {
			expect((await recordRetryDecision(p.a, p.tasks, p.d, allow)).ok).toBe(true);
			p.a.log.append("retry-consumed", { grant: ref(p.d), replacement: NEXT_ATTEMPT });
			const revoke = { ...decisionFixture("revoke-retry"), source: p.source, grant: ref(p.d) };
			p.tasks.note = async () => {
				throw new Error("display offline");
			};
			await expect(recordRetryDecision(p.a, p.tasks, revoke, allow)).rejects.toThrow("offline");
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({
				ok: true,
				value: [{ usable: false, revoked: true, consumedBy: NEXT_ATTEMPT }],
			});
		} finally {
			p.a.lock.release();
		}
	});
});

describe("publication recovery refusals", () => {
	it("retry index display must agree with local payload before confirmation", async () => {
		for (const field of ["action", "actorDisplay"]) {
			const p = await fixture();
			try {
				p.a.log.append("retry-authorized", { decision: p.d, digest: decisionDigest(p.d) });
				await p.tasks.note(
					p.id,
					`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: field === "action" ? "revoke-retry" : p.d.action, actorDisplay: field === "actorDisplay" ? "forged" : "operator", id: p.d.id, retry: ref(p.d) })}`,
				);
				expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
				expect(readRetryRecords(p.a.log.read().events)).toMatchObject({
					ok: true,
					value: [{ usable: false, confirmed: false }],
				});
			} finally {
				p.a.lock.release();
			}
		}
	});
	it("a source index cannot recreate absent local retry authority", async () => {
		const p = await fixture();
		try {
			await p.tasks.note(
				p.id,
				`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: p.d.action, actorDisplay: "operator", id: p.d.id, retry: ref(p.d) })}`,
			);
			expect(await repairPublication(p.a, p.tasks, allow)).toEqual({ ok: true, value: [] });
			expect(readRetryRecords(p.a.log.read().events)).toEqual({ ok: true, value: [] });
		} finally {
			p.a.lock.release();
		}
	});
	it("a stale source intent never overrides a later conflicting source judgment", async () => {
		const p = await fixture();
		try {
			const d = { ...decisionFixture("accept"), source: p.source };
			p.a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
			const conflict = { ...d, reason: "actual source decision differs" };
			expect((await publishSourceDecision(p.tasks, conflict, allow)).ok).toBe(true);
			const before = await p.tasks.showNoFetch(p.id);
			expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
		} finally {
			p.a.lock.release();
		}
	});
	it("failed verified reread leaves the grant unconfirmed, including when the writer returned success", async () => {
		const p = await fixture();
		try {
			p.tasks.note = async () => {};
			expect(await recordRetryDecision(p.a, p.tasks, p.d, allow)).toMatchObject({ ok: false });
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({
				ok: true,
				value: [{ usable: false, confirmed: false }],
			});
		} finally {
			p.a.lock.release();
		}
	});
	it("duplicate exact authoritative records keep one meaning; malformed references refuse", () => {
		const d = decisionFixture("authorize-retry");
		const e = { type: "retry-authorized", at: d.at, decision: d, digest: decisionDigest(d) };
		expect(readRetryRecords([e, e])).toMatchObject({ ok: true, value: [{ usable: false }] });
		const result = readRetryRecords([e, e]);
		if (result.ok) expect(result.value).toHaveLength(1);
		expect(
			readRetryRecords([e, { type: "retry-published", at: d.at, reference: { ...ref(d), digest: "wrong" } }]),
		).toMatchObject({ ok: false });
	});
});

describe("source intent recovery integrity", () => {
	it("a matching retry index cannot commit a source intent or produce a publication receipt", async () => {
		const p = await fixture();
		try {
			const d = { ...decisionFixture("accept"), source: p.source };
			p.a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
			await p.tasks.note(
				p.id,
				`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: "authorize-retry", actorDisplay: "operator", id: d.id, retry: ref(d) })}`,
			);
			const sourceBefore = await p.tasks.showNoFetch(p.id);
			const logBefore = readFileSync(p.a.log.path);
			expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(sourceBefore);
			expect(readFileSync(p.a.log.path)).toEqual(logBefore);
			expect((await readSourceDecisions(p.tasks, p.source)).decisions).toEqual([]);
			expect(p.a.log.read().events.some((e) => e.type === "resolution-published")).toBe(false);
		} finally {
			p.a.lock.release();
		}
	});
	it("conflicting local intents refuse before the first source write", async () => {
		const p = await fixture();
		try {
			const d = { ...decisionFixture("accept"), source: p.source };
			const conflict = { ...d, reason: "different payload" };
			p.a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
			p.a.log.append("resolution-intent", { decision: conflict, digest: decisionDigest(conflict) });
			const before = await p.tasks.showNoFetch(p.id);
			expect(await repairPublication(p.a, p.tasks, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
		} finally {
			p.a.lock.release();
		}
	});
	it("source success before local receipt is recovered without requiring old evidence again", async () => {
		const p = await fixture();
		try {
			const d = { ...decisionFixture("accept"), source: p.source };
			p.a.log.append("resolution-intent", { decision: d, digest: decisionDigest(d) });
			expect((await publishSourceDecision(p.tasks, d, allow)).ok).toBe(true);
			const before = await p.tasks.showNoFetch(p.id);
			const deny = async () => ({
				ok: false as const,
				issues: [{ check: "unavailable", detail: "No old evidence", attempt: ATTEMPT }],
			});
			expect(await repairPublication(p.a, p.tasks, deny)).toEqual({ ok: true, value: [ref(d)] });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
			expect(p.a.log.read().events.at(-1)).toMatchObject({ type: "resolution-published", reference: ref(d) });
		} finally {
			p.a.lock.release();
		}
	});
});

describe("retry publication revalidation", () => {
	it("an incorrect newly written index remains unconfirmed", async () => {
		const p = await fixture();
		try {
			const note = p.tasks.note.bind(p.tasks);
			p.tasks.note = async (id, text) => note(id, text.replace('"actorDisplay":"operator"', '"actorDisplay":"forged"'));
			expect(await recordRetryDecision(p.a, p.tasks, p.d, allow)).toMatchObject({ ok: false });
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({
				ok: true,
				value: [{ usable: false, confirmed: false }],
			});
		} finally {
			p.a.lock.release();
		}
	});
	it("revalidates before index write and keeps a refused publication's durable grant unusable", async () => {
		const p = await fixture();
		try {
			let calls = 0;
			const validate = async () =>
				++calls === 1
					? { ok: true as const, value: null }
					: {
							ok: false as const,
							issues: [
								{ check: "authority-withdrawn", detail: "Instruction withdrawn after append", attempt: ATTEMPT },
							],
						};
			const before = await p.tasks.showNoFetch(p.id);
			expect(await recordRetryDecision(p.a, p.tasks, p.d, validate)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({
				ok: true,
				value: [{ usable: false, confirmed: false }],
			});
		} finally {
			p.a.lock.release();
		}
	});
});

describe("missing local retry authority", () => {
	it("never reconstructs an unused grant from a portable index, even through explicit replay", async () => {
		const p = await fixture();
		try {
			await p.tasks.note(
				p.id,
				`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: p.d.action, actorDisplay: "operator", id: p.d.id, retry: ref(p.d) })}`,
			);
			const before = readFileSync(p.a.log.path);
			const source = await p.tasks.showNoFetch(p.id);
			expect(await recordRetryDecision(p.a, p.tasks, p.d, allow)).toMatchObject({ ok: false });
			expect(readFileSync(p.a.log.path)).toEqual(before);
			expect(await p.tasks.showNoFetch(p.id)).toEqual(source);
		} finally {
			p.a.lock.release();
		}
	});
});

describe("durable single-use retry consumption", () => {
	it("requires an exact reciprocal created binding and refuses unconfirmed, revoked, consumed or corrupt evidence", async () => {
		const p = await fixture();
		const replacement = createAttempt(
			p.root,
			{
				project: p.prefix,
				item: { source: "tasks", ref: p.id },
				request: p.d.request,
				retry: { predecessor: ATTEMPT, grant: ref(p.d) },
			},
			NEXT_ATTEMPT,
		);
		try {
			expect(consumeRetry(p.a, ref(p.d), replacement)).toMatchObject({ ok: false });
			await recordRetryDecision(p.a, p.tasks, p.d, allow);
			const bad = createAttempt(
				p.root,
				{ project: p.prefix, item: { source: "tasks", ref: p.id }, request: p.d.request },
				"01K0000000000000000000000C",
			);
			try {
				expect(consumeRetry(p.a, ref(p.d), bad)).toMatchObject({ ok: false });
			} finally {
				bad.lock.release();
			}
			expect(consumeRetry(p.a, { ...ref(p.d), digest: "b".repeat(64) }, replacement)).toMatchObject({ ok: false });
			expect(consumeRetry(p.a, ref(p.d), replacement)).toEqual({ ok: true, value: ref(p.d) });
			expect(p.a.log.read().events.at(-1)).toMatchObject({
				type: "retry-consumed",
				grant: ref(p.d),
				replacement: NEXT_ATTEMPT,
			});
			expect(consumeRetry(p.a, ref(p.d), replacement)).toMatchObject({ ok: false });
			expect(p.a.log.read().events.filter((e) => e.type === "retry-consumed")).toHaveLength(1);
		} finally {
			replacement.lock.release();
			p.a.lock.release();
		}
	});
	it("refuses revoked grants and corrupt replacement logs without consuming", async () => {
		const p = await fixture();
		const replacement = createAttempt(
			p.root,
			{
				project: p.prefix,
				item: { source: "tasks", ref: p.id },
				request: p.d.request,
				retry: { predecessor: ATTEMPT, grant: ref(p.d) },
			},
			NEXT_ATTEMPT,
		);
		try {
			await recordRetryDecision(p.a, p.tasks, p.d, allow);
			appendFileSync(replacement.log.path, "invalid\n");
			expect(consumeRetry(p.a, ref(p.d), replacement)).toMatchObject({ ok: false });
			const revoke = { ...decisionFixture("revoke-retry"), source: p.source, grant: ref(p.d) };
			p.a.log.append("retry-revoked", { decision: revoke, digest: decisionDigest(revoke) });
			expect(consumeRetry(p.a, ref(p.d), replacement)).toMatchObject({ ok: false });
			expect(p.a.log.read().events.some((e) => e.type === "retry-consumed")).toBe(false);
		} finally {
			replacement.lock.release();
			p.a.lock.release();
		}
	});
	it("keeps the new lock through preflight/consume, excludes recovery and competing consumers, and preserves grants on predecessor conflict", async () => {
		const p = await fixture();
		await recordRetryDecision(p.a, p.tasks, p.d, allow);
		p.a.log.append("ended", { reason: "completed" });
		const children = [attemptProcess(p.env), attemptProcess(p.env)];
		try {
			for (const [index, child] of children.entries()) {
				await child.call({
					op: "create",
					root: p.root,
					id: index ? "01K00000000000000000000009" : NEXT_ATTEMPT,
					created: {
						project: p.prefix,
						root: p.root,
						item: { source: "tasks", ref: p.id },
						request: p.d.request,
						retry: { predecessor: ATTEMPT, grant: ref(p.d) },
					},
				});
			}
			const replacement = NEXT_ATTEMPT;
			p.a.lock.release();
			expect(tryLock(join(p.root, replacement, "lock"))).toBeNull();
			expect(
				await recoverOne(p.root, replacement, { env: p.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }),
			).toMatchObject({ skipped: "locked" });
			const blocked = openLocked(p.root, ATTEMPT);
			if (!blocked) throw new Error("fixture predecessor locked");
			try {
				expect(
					await children[0].call({ op: "consume", root: p.root, predecessor: ATTEMPT, replacement, grant: ref(p.d) }),
				).toEqual({ ok: false, conflict: true });
			} finally {
				blocked.lock.release();
			}
			expect(readRetryRecords(p.a.log.read().events)).toMatchObject({ ok: true, value: [{ usable: true }] });
			expect(p.a.log.read().events.some((e) => e.type === "claiming")).toBe(false);
			p.a.lock.release();
			const results = await Promise.all(
				children.map((child, index) =>
					child.call({
						op: "consume",
						root: p.root,
						predecessor: ATTEMPT,
						replacement: index ? "01K00000000000000000000009" : NEXT_ATTEMPT,
						grant: ref(p.d),
					}),
				),
			);
			expect(results.filter((r) => (r as { ok: boolean }).ok)).toHaveLength(1);
			expect(p.a.log.read().events.filter((e) => e.type === "retry-consumed")).toHaveLength(1);
			expect(tryLock(join(p.root, replacement, "lock"))).toBeNull();
		} finally {
			p.a.lock.release();
			await Promise.all(children.map((c) => c.stop()));
		}
	});
	it.each([false, true])(
		"crash before claim, consumed=%s: recovery preserves use state and never reopens predecessor execution",
		async (consumed) => {
			const p = await fixture();
			await recordRetryDecision(p.a, p.tasks, p.d, allow);
			p.a.log.append("ended", { reason: "completed" });
			const replacement = createAttempt(
				p.root,
				{
					project: p.prefix,
					root: p.root,
					item: { source: "tasks", ref: p.id },
					request: p.d.request,
					retry: { predecessor: ATTEMPT, grant: ref(p.d) },
				},
				NEXT_ATTEMPT,
			);
			if (consumed) expect(consumeRetry(p.a, ref(p.d), replacement).ok).toBe(true);
			const before = readFileSync(p.a.log.path);
			replacement.lock.release();
			p.a.lock.release();
			const failedCleanup = await recoverOne(p.root, NEXT_ATTEMPT, {
				env: p.env,
				tasksBin: TASKS_BIN,
				stopUnits: async () => {
					throw new Error("termination unconfirmed");
				},
			});
			expect(failedCleanup).toMatchObject({ ended: null, error: "termination unconfirmed" });
			expect(replacement.log.read().events.some((e) => e.type === "ended")).toBe(false);
			expect(unfinishedIds(p.root)).toContain(NEXT_ATTEMPT);
			expect(readFileSync(p.a.log.path)).toEqual(before);
			expect(
				await recoverOne(p.root, NEXT_ATTEMPT, { env: p.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }),
			).toMatchObject({ ended: "interrupted", case: 4 });
			expect(readFileSync(p.a.log.path)).toEqual(before);
			const historical = openLocked(p.root, ATTEMPT);
			if (!historical) throw new Error("fixture predecessor locked");
			const next = createAttempt(
				p.root,
				{
					project: p.prefix,
					item: { source: "tasks", ref: p.id },
					request: p.d.request,
					retry: { predecessor: ATTEMPT, grant: ref(p.d) },
				},
				"01K0000000000000000000000C",
			);
			try {
				expect(consumeRetry(historical, ref(p.d), next).ok).toBe(!consumed);
			} finally {
				historical.lock.release();
				next.lock.release();
			}
		},
	);
});

describe("retry consumption binding refusals", () => {
	it.each([
		"unconfirmed",
		"revoked",
		"wrong-source",
		"wrong-request",
		"wrong-reference",
		"claiming",
		"duplicate-predecessor-created",
		"torn-predecessor",
		"dropped-predecessor-tail",
		"corrupt-predecessor",
	])("does not consume with %s", async (kind) => {
		const p = await fixture();
		const replacement = createAttempt(
			p.root,
			{
				project: p.prefix,
				root: p.root,
				item: { source: "tasks", ref: p.id },
				request: p.d.request,
				retry: { predecessor: ATTEMPT, grant: ref(p.d) },
			},
			NEXT_ATTEMPT,
		);
		try {
			await recordRetryDecision(p.a, p.tasks, p.d, allow);
			const rewrite = (a: typeof replacement, change: (events: ReturnType<typeof a.log.read>["events"]) => void) => {
				const events = a.log.read().events;
				change(events);
				writeFileSync(a.log.path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
			};
			if (kind === "unconfirmed")
				rewrite(p.a, (events) => {
					events.splice(
						events.findIndex((e) => e.type === "retry-published"),
						1,
					);
				});
			if (kind === "revoked") {
				const d = { ...decisionFixture("revoke-retry"), source: p.source, grant: ref(p.d) };
				p.a.log.append("retry-revoked", { decision: d, digest: decisionDigest(d) });
			}
			if (kind === "wrong-source")
				rewrite(replacement, (events) => {
					events[0].project = "other";
				});
			if (kind === "wrong-request")
				rewrite(replacement, (events) => {
					events[0].request = { id: `req-${"b".repeat(64)}`, reason: null };
				});
			if (kind === "wrong-reference")
				rewrite(replacement, (events) => {
					events[0].retry = { predecessor: ATTEMPT, grant: { ...ref(p.d), id: "other" } };
				});
			if (kind === "claiming") replacement.log.append("claiming", { ref: p.id });
			if (kind === "duplicate-predecessor-created")
				rewrite(p.a, (events) => {
					events.push({ ...events[0] });
				});
			if (kind === "torn-predecessor") appendFileSync(p.a.log.path, '{"type":"retry-consumed"');
			if (kind === "dropped-predecessor-tail")
				p.a.log.append("torn-tail-dropped", { text: '{"type":"retry-consumed"' });
			if (kind === "corrupt-predecessor") appendFileSync(p.a.log.path, "invalid\n");
			const before = readFileSync(p.a.log.path);
			expect(consumeRetry(p.a, ref(p.d), replacement)).toMatchObject({ ok: false });
			expect(readFileSync(p.a.log.path)).toEqual(before);
		} finally {
			replacement.lock.release();
			p.a.lock.release();
		}
	});
});

describe("retry process crash boundaries", () => {
	it.each([false, true])("recovers an abruptly killed replacement without restoring consumed=%s", async (consumed) => {
		const p = await fixture();
		const child = attemptProcess(p.env);
		try {
			await recordRetryDecision(p.a, p.tasks, p.d, allow);
			p.a.log.append("ended", { reason: "completed" });
			p.a.lock.release();
			await child.call({
				op: "create",
				root: p.root,
				id: NEXT_ATTEMPT,
				created: {
					project: p.prefix,
					root: p.root,
					item: { source: "tasks", ref: p.id },
					request: p.d.request,
					retry: { predecessor: ATTEMPT, grant: ref(p.d) },
				},
			});
			if (consumed)
				expect(
					await child.call({
						op: "consume",
						root: p.root,
						predecessor: ATTEMPT,
						replacement: NEXT_ATTEMPT,
						grant: ref(p.d),
					}),
				).toMatchObject({ ok: true });
			const before = readFileSync(p.a.log.path);
			await child.crash();
			expect(
				await recoverOne(p.root, NEXT_ATTEMPT, { env: p.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }),
			).toMatchObject({ ended: "interrupted", case: 4, retry: { consumed } });
			expect(readFileSync(p.a.log.path)).toEqual(before);
			const historical = openLocked(p.root, ATTEMPT);
			if (!historical) throw new Error("fixture predecessor locked");
			const next = createAttempt(
				p.root,
				{
					project: p.prefix,
					root: p.root,
					item: { source: "tasks", ref: p.id },
					request: p.d.request,
					retry: { predecessor: ATTEMPT, grant: ref(p.d) },
				},
				"01K0000000000000000000000C",
			);
			try {
				expect(consumeRetry(historical, ref(p.d), next).ok).toBe(!consumed);
			} finally {
				historical.lock.release();
				next.lock.release();
			}
		} finally {
			p.a.lock.release();
			await child.stop();
		}
	});
});
