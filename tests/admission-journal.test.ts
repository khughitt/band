import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type Checked,
	admissionView,
	beginAdmissionScan,
	cancelAdmission,
	consumeRevisionLaunch,
	drainRevisionLaunch,
	evidenceDigest,
	initAdmission,
	missingAdmissionHistory,
	openAdmission,
	readAdmission,
	repairAdmission,
	reserveAdmission,
	revisionUnitName,
	settleAdmission,
} from "../src/admission/index.ts";
import { createAttempt, readAttemptSummaries } from "../src/attempts.ts";
import { type ModelPolicy, loadPolicy } from "../src/config.ts";
import type { RevisionGrant } from "../src/grant.ts";
import { plainSpawner, startInScope } from "../src/scopes.ts";
import { tmpDir } from "./helpers/tmp.ts";
function value<T>(result: Checked<T>): T {
	if (!result.ok) throw Error(result.detail);
	return result.value;
}
const evidence = { record: "fixture", digest: "a".repeat(64) };
function fixture(reviewCap = 2, execution = 2, reserve = 0) {
	const root = tmpDir();
	const attempts = join(root, "attempts");
	mkdirSync(attempts);
	const policy = join(root, "policy.toml");
	const draft = `${readFileSync("policy.example.toml", "utf8").replace("review_cap = 1", `review_cap = ${reviewCap}`)}\n[sources.tasks.dispatch.admission]\nstate_root = "${root}"\nexecution_cap = ${execution}\ninteractive_reserve = ${reserve}\n`;
	writeFileSync(policy, draft);
	const config = loadPolicy(policy, { bootstrap: true }).tasks.admission;
	if (!config) throw Error("missing draft policy");
	const init = () => initAdmission(config, policy, attempts, { history: evidence, attempts: [], reviewIds: [] });
	const namespace = value(init());
	expect(value(init())).toEqual(namespace);
	writeFileSync(policy, `${draft}namespace = "${namespace}"\n`);
	const pinned = loadPolicy(policy).tasks.admission;
	if (!pinned) throw Error("missing pinned policy");
	const store = value(openAdmission(pinned, policy, attempts));
	const journal = join(root, "admission/journal.jsonl");
	const snap = () => value(readAdmission(store));
	const input = (attempt: string, reviewIds: string[] = []) => ({
		attempt,
		source: { kind: "tasks", project: "foo", ref: `foo-${attempt}` },
		request: { id: attempt, reason: null },
		retry: null,
		sourceBasis: evidence,
		policyDigest: loadPolicy(policy).digest,
		kindDigest: evidence.digest,
		grantDigest: evidence.digest,
		reviewIds,
	});
	return { journal, snap, store, input, pinned, policy, attempts, namespace };
}
describe("durable admission", () => {
	it.each([
		[0, 2, 0, 0],
		[2, 0, 0, 0],
		[2, 2, 1, 1],
		[2, 2, 0, 2],
		[1, 2, 0, 1],
	])("commits both holds under caps %i/%i with reserve %i", (r, x, i, n) => {
		const f = fixture(r, x, i);
		for (let j = 0; j < n; j++)
			expect(value(reserveAdmission(f.store, f.snap(), f.input(String(j))))).toMatchObject({
				reviewHeld: true,
				executionHeld: true,
			});
		const before = readFileSync(f.journal);
		expect(reserveAdmission(f.store, f.snap(), f.input("loser")).ok).toBe(false);
		expect(readFileSync(f.journal)).toEqual(before);
	});
	it("checks revision and counts the union with the observed review backlog", () => {
		const f = fixture();
		const basis = f.snap();
		value(reserveAdmission(f.store, basis, f.input("a")));
		expect(reserveAdmission(f.store, basis, f.input("b"))).toMatchObject({ ok: false, check: "admission-stale" });
		expect(reserveAdmission(f.store, f.snap(), f.input("b", ["a", "other"])).ok).toBe(false);
		expect(reserveAdmission(f.store, f.snap(), f.input("b", ["a"])).ok).toBe(true);
	});
	it("replays exact cancel and partial settlement without releasing the review hold", () => {
		const f = fixture();
		const first = value(reserveAdmission(f.store, f.snap(), f.input("a")));
		value(cancelAdmission(f.store, f.snap(), first.ref, evidence));
		const proof = { execution: evidence, review: null };
		value(settleAdmission(f.store, f.snap(), first.ref, proof));
		const before = readFileSync(f.journal);
		expect(value(settleAdmission(f.store, f.snap(), first.ref, proof))).toMatchObject({
			executionHeld: false,
			reviewHeld: true,
		});
		expect(readFileSync(f.journal)).toEqual(before);
	});
	it("detects a changed or missing pre-cutover attempt while allowing later events", () => {
		const f = fixture();
		const a = createAttempt(f.attempts, { item: { source: "tasks", ref: "foo-abcdef" }, project: "foo" });
		try {
			a.log.append("ended", { reason: "refused-at-start" });
			const original = a.log.read().events;
			const opening = {
				history: evidence,
				reviewIds: [],
				attempts: [{ id: a.id, count: original.length, digest: evidenceDigest(original) }],
			};
			const snapshot = { ...f.snap(), opening };
			a.log.append("operator-observation", { detail: "later" });
			expect(missingAdmissionHistory(snapshot, readAttemptSummaries(f.attempts))).toEqual([]);
			const bytes = readFileSync(a.log.path, "utf8");
			writeFileSync(a.log.path, bytes.replace("refused-at-start", "completed"));
			expect(missingAdmissionHistory(snapshot, readAttemptSummaries(f.attempts))).toEqual([a.id]);
			expect(missingAdmissionHistory(snapshot, { attempts: [], storeError: null })).toEqual([a.id]);
		} finally {
			a.lock.release();
		}
	});
	it("refuses another namespace, root, replaced or missing journal", () => {
		const f = fixture();
		expect(openAdmission({ ...f.pinned, namespace: "foreign" }, f.policy, f.attempts).ok).toBe(false);
		expect(openAdmission(f.pinned, f.policy, tmpDir()).ok).toBe(false);
		renameSync(f.journal, `${f.journal}.old`);
		copyFileSync(`${f.journal}.old`, f.journal);
		expect(readAdmission(f.store).ok).toBe(false);
		rmSync(f.journal);
		expect(openAdmission(f.pinned, f.policy, f.attempts).ok).toBe(false);
	});
	it("repairs only an incomplete final record after preserving its bytes", () => {
		const f = fixture();
		const before = readFileSync(f.journal);
		appendFileSync(f.journal, '{"v":');
		expect(readAdmission(f.store).ok).toBe(false);
		expect(value(repairAdmission(f.store))).toBeTruthy();
		expect(readFileSync(f.journal)).toEqual(before);
		appendFileSync(f.journal, before);
		expect(readAdmission(f.store).ok).toBe(false);
		expect(repairAdmission(f.store).ok).toBe(false);
	});
});

it("rejects a caller using obsolete caps after a policy change", () => {
	const f = fixture();
	const prior = readFileSync(f.policy, "utf8");
	writeFileSync(f.policy, prior.replace("review_cap = 2", "review_cap = 0"));
	expect(readAdmission(f.store).ok).toBe(false);
	expect(openAdmission(f.pinned, f.policy, f.attempts).ok).toBe(false);
});
it("does not discard an unrelated or contradictory final fragment", () => {
	const f = fixture();
	appendFileSync(f.journal, '{"v":1,"seq":99');
	expect(repairAdmission(f.store).ok).toBe(false);
});
it("preserves a complete checksum-bound reservation missing only its newline", () => {
	const f = fixture();
	value(reserveAdmission(f.store, f.snap(), f.input("one")));
	const complete = readFileSync(f.journal);
	writeFileSync(f.journal, complete.subarray(0, -1));
	expect(value(repairAdmission(f.store))).toBe(true);
	expect(readFileSync(f.journal)).toEqual(complete);
	expect(f.snap().reservations.get("one")?.executionHeld).toBe(true);
});
it("refuses invalid data after the correct sequence and predecessor", () => {
	const f = fixture();
	const b = f.snap();
	appendFileSync(f.journal, `{"v":1,"seq":${b.sequence + 1},"prev":"${b.last}","event":garbage`);
	const before = readFileSync(f.journal);
	expect(repairAdmission(f.store).ok).toBe(false);
	expect(readFileSync(f.journal)).toEqual(before);
});
it("detects a changed last record without relying on a successor", () => {
	const f = fixture();
	value(reserveAdmission(f.store, f.snap(), f.input("a")));
	writeFileSync(f.journal, readFileSync(f.journal, "utf8").replace('"attempt":"a"', '"attempt":"b"'));
	expect(readAdmission(f.store).ok).toBe(false);
});

it.each([
	{ dependencyVerdict: null },
	{ pools: [{ unit: "provider-quota", headroom: null }] },
	{ parent: { attempt: "parent", reserved: 1 }, children: [{ attempt: "child", requested: 1 }] },
])("rejects unsupported proposal evidence without owing a slot", (extra) => {
	const f = fixture(1, 2, 1);
	const before = f.snap();
	expect(reserveAdmission(f.store, before, { ...f.input("proposal"), ...extra }).ok).toBe(false);
	expect(f.snap().sequence).toBe(before.sequence);
	expect(reserveAdmission(f.store, before, f.input("supervised")).ok).toBe(true);
	expect(reserveAdmission(f.store, f.snap(), f.input("another")).ok).toBe(false);
});

function localModel(id: string, family: string): ModelPolicy {
	return {
		id,
		family,
		credential: { mode: "none" },
		subscription: false,
		provider: { id: id.slice(0, id.indexOf("/")), file: "/p.json", sha256: "0".repeat(64) },
		local: { file: "/q.json", sha256: "1".repeat(64) },
	};
}

function revisionGrantFixture(maxLaunches = 4): RevisionGrant {
	const worker = { ...localModel("ollama/qwen3:8b", "qwen/qwen3"), thinking: "off" };
	const reviewer = localModel("gemma/gemma3:12b", "google/gemma");
	return {
		maxRounds: 2,
		consult: "review-clarification",
		questionRoute: "operator",
		producer: {
			name: "curator",
			role: "Propose the smallest supported change.",
			model: worker,
			budget: { usd: 1, tokens: 10, wallSeconds: 5 },
		},
		reviewer: {
			name: "critic",
			role: "Check each proposed operation.",
			model: reviewer,
			budget: { usd: 1, tokens: 15, wallSeconds: 7 },
		},
		totals: {
			launches: 4,
			maxLaunches,
			tokens: 50,
			tokenCeiling: 50,
			minWallSeconds: 24,
			wallSeconds: 24,
		},
	};
}

describe("document-revision/1 reservations and fenced launches", () => {
	const ATTEMPT = "01K0000000000000000000000R";
	const PROMPT = "b".repeat(64);
	const DRAIN = { record: `attempt:${ATTEMPT}:events.jsonl`, digest: "c".repeat(64) };

	it("refuses 3 launches under 1 execution slot and reserves 1 parent with 4 unique launch identities under 4 launches", () => {
		const f = fixture(2, 1, 0);
		const before = readFileSync(f.journal);
		const three = reserveAdmission(f.store, f.snap(), {
			...f.input(ATTEMPT),
			revision: { grant: revisionGrantFixture(3), deadlineMs: 100_000 },
		});
		expect(three).toMatchObject({ ok: false, check: "revision-allowance-insufficient" });
		expect(f.snap().reservations.size).toBe(0);
		expect(readFileSync(f.journal)).toEqual(before);

		const four = value(
			reserveAdmission(f.store, f.snap(), {
				...f.input(ATTEMPT),
				revision: { grant: revisionGrantFixture(4), deadlineMs: 100_000 },
			}),
		);
		expect(f.snap().reservations.size).toBe(1);
		expect(four.executionHeld).toBe(true);
		expect(four.reviewHeld).toBe(true);
		expect(four.revision).not.toBeNull();
		const units = four.revision?.launches.map((l) => l.unit) ?? [];
		expect(new Set(units).size).toBe(4);
		expect(
			four.revision?.launches.map(({ index, round, slot, participant, role, unit }) => ({
				index,
				round,
				slot,
				participant,
				role,
				unit,
			})),
		).toEqual([
			{
				index: 0,
				round: 1,
				slot: "producer",
				participant: "curator",
				role: "worker",
				unit: revisionUnitName(ATTEMPT, "producer", 1),
			},
			{
				index: 1,
				round: 1,
				slot: "reviewer",
				participant: "critic",
				role: "review",
				unit: revisionUnitName(ATTEMPT, "reviewer", 1),
			},
			{
				index: 2,
				round: 2,
				slot: "producer",
				participant: "curator",
				role: "worker",
				unit: revisionUnitName(ATTEMPT, "producer", 2),
			},
			{
				index: 3,
				round: 2,
				slot: "reviewer",
				participant: "critic",
				role: "review",
				unit: revisionUnitName(ATTEMPT, "reviewer", 2),
			},
		]);
		// Concurrency is 1, so another attempt cannot reserve while the revision holds its 1 execution slot,
		// yet all 4 sequential launches of this parent run under that 1 execution slot.
		expect(reserveAdmission(f.store, f.snap(), f.input("second"))).toMatchObject({
			ok: false,
			check: "admission-execution-cap",
		});
		// All 4 sequential launches execute under that single concurrency slot.
		for (const [round, slot, participant] of [
			[1, "producer", "curator"],
			[1, "reviewer", "critic"],
			[2, "producer", "curator"],
			[2, "reviewer", "critic"],
		] as const) {
			const unit = revisionUnitName(ATTEMPT, slot, round);
			value(
				consumeRevisionLaunch(f.store, f.snap(), {
					ref: four.ref,
					round,
					participant,
					promptDigest: PROMPT,
					unit,
					nowMs: 1_000,
					spawn: () => unit,
				}),
			);
			value(
				drainRevisionLaunch(f.store, f.snap(), {
					ref: four.ref,
					round,
					participant,
					unit,
					evidence: DRAIN,
					launchKnown: true,
					exitKnown: true,
					usageKnown: true,
					tokens: 5,
					usable: true,
				}),
			);
		}
		expect(f.snap().reservations.get(ATTEMPT)?.revision).toMatchObject({
			consumedCount: 4,
			drainedCount: 4,
			remainingLaunches: 0,
		});
	});

	it("replays old reserve, cancel and settle records without revision fields alongside new revision entries", () => {
		const f = fixture(3, 3, 0);
		const old = value(reserveAdmission(f.store, f.snap(), f.input("legacy")));
		expect(old.revision).toBeNull();
		value(cancelAdmission(f.store, f.snap(), old.ref, evidence));
		value(settleAdmission(f.store, f.snap(), old.ref, { execution: evidence, review: evidence }));

		const rev = value(
			reserveAdmission(f.store, f.snap(), {
				...f.input(ATTEMPT),
				revision: { grant: revisionGrantFixture(4), deadlineMs: 100_000 },
			}),
		);
		const reopened = value(openAdmission(f.pinned, f.policy, f.attempts));
		const replayed = value(readAdmission(reopened));
		expect(replayed.reservations.get("legacy")).toMatchObject({
			revision: null,
			executionHeld: false,
			reviewHeld: false,
		});
		expect(replayed.reservations.get(ATTEMPT)?.ref).toEqual(rev.ref);
		expect(replayed.reservations.get(ATTEMPT)?.revision?.deadlineMs).toBe(100_000);
	});

	it("commits consumption before invoking startInScope with the exact recorded unit and awaits child outside the lock", async () => {
		const f = fixture(2, 1, 0);
		const grant = revisionGrantFixture(4);
		const input = f.input(ATTEMPT);
		const a = createAttempt(
			f.attempts,
			{
				item: { source: "tasks", ref: input.source.ref },
				project: "foo",
				root: f.attempts,
				request: input.request,
				policyDigest: input.policyDigest,
				admission: {
					namespace: f.namespace,
					sourceBasis: input.sourceBasis,
					kindDigest: input.kindDigest,
					grantDigest: input.grantDigest,
				},
			},
			ATTEMPT,
		);
		try {
			const reserved = value(
				reserveAdmission(f.store, f.snap(), {
					...input,
					revision: { grant, deadlineMs: 50_000 },
				}),
			);
			a.log.append("reserved", { reservation: reserved.ref });
			let journalCommittedBeforeSpawn = false;
			const expectedUnit = revisionUnitName(ATTEMPT, "producer", 1);
			const consumed = value(
				consumeRevisionLaunch(f.store, f.snap(), {
					ref: reserved.ref,
					round: 1,
					participant: "curator",
					promptDigest: PROMPT,
					unit: expectedUnit,
					nowMs: 10_000,
					grantDigest: input.grantDigest,
					spawn: () => {
						const disk = readFileSync(f.journal, "utf8").trimEnd().split("\n");
						journalCommittedBeforeSpawn = JSON.parse(disk.at(-1) as string).event.type === "revision-launch";
						return startInScope(a, plainSpawner, "worker", {
							argv: [process.execPath, "-e", "setTimeout(() => process.exit(0), 40)"],
							env: { PATH: process.env.PATH ?? "" },
							cwd: a.dir,
							output: "pipe",
							expectedUnit,
						});
					},
				}),
			);
			expect(journalCommittedBeforeSpawn).toBe(true);
			expect(consumed.spawned.unit).toBe(expectedUnit);
			// Journal lock is already released while child is still running; readAdmission succeeds immediately.
			expect(f.snap().reservations.get(ATTEMPT)?.revision?.consumedCount).toBe(1);
			const exit = await consumed.spawned.done;
			expect(exit.code).toBe(0);
			expect(a.log.read().events.find((e) => e.type === "scope")?.unit).toBe(expectedUnit);
		} finally {
			a.lock.release();
		}
	});

	it("refuses wrong generation, invalid order, missing predecessor drain, repeated consume, conflicting identity, deadline, cancellation and stale grant", () => {
		const f = fixture(2, 2, 0);
		const input = f.input(ATTEMPT);
		const reserved = value(
			reserveAdmission(f.store, f.snap(), {
				...input,
				revision: { grant: revisionGrantFixture(4), deadlineMs: 20_000 },
			}),
		);
		const u1 = revisionUnitName(ATTEMPT, "producer", 1);
		const u2 = revisionUnitName(ATTEMPT, "reviewer", 1);
		const u3 = revisionUnitName(ATTEMPT, "producer", 2);

		// Wrong generation
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: { ...reserved.ref, sequence: reserved.ref.sequence + 9 },
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				spawn: () => "never",
			}).ok,
		).toBe(false);

		// Out of order: round 1 reviewer or round 2 producer before round 1 producer
		for (const [round, participant, unit] of [
			[1, "critic", u2],
			[2, "curator", u3],
		] as const) {
			expect(
				consumeRevisionLaunch(f.store, f.snap(), {
					ref: reserved.ref,
					round,
					participant,
					promptDigest: PROMPT,
					unit,
					nowMs: 1_000,
					spawn: () => "never",
				}).ok,
			).toBe(false);
		}

		// Conflicting participant or unit identity
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "critic",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				spawn: () => "never",
			}).ok,
		).toBe(false);
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: `${u1}-wrong`,
				nowMs: 1_000,
				spawn: () => "never",
			}).ok,
		).toBe(false);

		// Stale grant digest / failed grant revalidation / expired deadline
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				grantDigest: "f".repeat(64),
				spawn: () => "never",
			}),
		).toMatchObject({ ok: false, check: "admission-grant-stale" });
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				recheckGrant: () => false,
				spawn: () => "never",
			}),
		).toMatchObject({ ok: false, check: "admission-grant-stale" });
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 20_000,
				spawn: () => "never",
			}),
		).toMatchObject({ ok: false, check: "admission-deadline" });

		// Consume slot 0
		value(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				spawn: () => "ok",
			}),
		);

		// Repeated consume of slot 0 refuses
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_000,
				spawn: () => "never",
			}).ok,
		).toBe(false);

		// Predecessor (slot 0) not yet drained -> slot 1 refuses, and settle execution refuses
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "critic",
				promptDigest: PROMPT,
				unit: u2,
				nowMs: 2_000,
				spawn: () => "never",
			}).ok,
		).toBe(false);
		expect(settleAdmission(f.store, f.snap(), reserved.ref, { execution: evidence, review: null }).ok).toBe(false);

		// Drain slot 0 cleanly -> slot 1 can now launch unless cancelled first
		value(
			drainRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				unit: u1,
				evidence: DRAIN,
				launchKnown: true,
				exitKnown: true,
				usageKnown: true,
				tokens: 6,
				usable: true,
			}),
		);
		value(cancelAdmission(f.store, f.snap(), reserved.ref, evidence));
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "critic",
				promptDigest: PROMPT,
				unit: u2,
				nowMs: 2_000,
				spawn: () => "never",
			}),
		).toMatchObject({ ok: false, check: "admission-cancelled" });
	});

	it("races cancellation vs dispatch and two drivers consuming the same identity, and keeps crashed/unknown leaves spent and unreleased", () => {
		const f = fixture(2, 2, 0);
		const input = f.input(ATTEMPT);
		const reserved = value(
			reserveAdmission(f.store, f.snap(), {
				...input,
				revision: { grant: revisionGrantFixture(4), deadlineMs: 50_000 },
			}),
		);
		const u1 = revisionUnitName(ATTEMPT, "producer", 1);
		const u2 = revisionUnitName(ATTEMPT, "reviewer", 1);

		// Two drivers read the same snapshot and race to consume u1: exactly one wins, the second gets admission-stale
		const sharedSnap = f.snap();
		let spawns = 0;
		const driverA = consumeRevisionLaunch(f.store, sharedSnap, {
			ref: reserved.ref,
			round: 1,
			participant: "curator",
			promptDigest: PROMPT,
			unit: u1,
			nowMs: 1_000,
			spawn: () => ++spawns,
		});
		const driverB = consumeRevisionLaunch(f.store, sharedSnap, {
			ref: reserved.ref,
			round: 1,
			participant: "curator",
			promptDigest: PROMPT,
			unit: u1,
			nowMs: 1_000,
			spawn: () => ++spawns,
		});
		expect(driverA.ok).toBe(true);
		expect(driverB).toMatchObject({ ok: false, check: "admission-stale" });
		expect(spawns).toBe(1);

		// Drain u1 with known exit and usage so u2 is eligible, then race cancel vs dispatch on the same snapshot
		value(
			drainRevisionLaunch(f.store, f.snap(), {
				ref: reserved.ref,
				round: 1,
				participant: "curator",
				unit: u1,
				evidence: DRAIN,
				launchKnown: true,
				exitKnown: true,
				usageKnown: true,
				tokens: 7,
				usable: true,
			}),
		);
		const raceSnap = f.snap();
		expect(cancelAdmission(f.store, raceSnap, reserved.ref, evidence).ok).toBe(true);
		expect(
			consumeRevisionLaunch(f.store, raceSnap, {
				ref: reserved.ref,
				round: 1,
				participant: "critic",
				promptDigest: PROMPT,
				unit: u2,
				nowMs: 2_000,
				spawn: () => {
					spawns++;
					return "bad";
				},
			}),
		).toMatchObject({ ok: false, check: "admission-stale" });
		expect(spawns).toBe(1);

		// Unused allocations (3 launches, 40 tokens) return only AFTER drain and settlement
		expect(f.snap().reservations.get(ATTEMPT)?.revision).toMatchObject({
			consumedCount: 1,
			drainedCount: 1,
			remainingLaunches: 3,
			returnedLaunches: 0,
			returnedTokens: 0,
		});
		const settled = value(settleAdmission(f.store, f.snap(), reserved.ref, { execution: evidence, review: evidence }));
		expect(settled.executionHeld).toBe(false);
		expect(settled.revision).toMatchObject({
			consumedCount: 1,
			drainedCount: 1,
			returnedLaunches: 3,
			returnedTokens: 40,
		});
	});

	it("preserves spent identity and unreleased liability across crash between commit and spawn, crash after spawn before receipt, and unknown usage", () => {
		const f = fixture(3, 3, 0);
		// Case 1: crash between commit and spawn
		const a1 = "01K000000000000000000000C1";
		const in1 = f.input(a1);
		const r1 = value(
			reserveAdmission(f.store, f.snap(), {
				...in1,
				revision: { grant: revisionGrantFixture(4), deadlineMs: 50_000 },
			}),
		);
		const u1 = revisionUnitName(a1, "producer", 1);
		const crashedCommitToSpawn = consumeRevisionLaunch(f.store, f.snap(), {
			ref: r1.ref,
			round: 1,
			participant: "curator",
			promptDigest: PROMPT,
			unit: u1,
			nowMs: 1_000,
			spawn: () => {
				throw new Error("driver died between journal commit and spawn");
			},
		});
		expect(crashedCommitToSpawn.ok).toBe(false);
		const afterCrash1 = f.snap().reservations.get(a1);
		expect(afterCrash1?.revision?.consumedCount).toBe(1);
		expect(afterCrash1?.revision?.launches[0]).toMatchObject({
			consumed: { promptDigest: PROMPT },
			drained: null,
		});
		// Cannot respawn u1, cannot spawn reviewer, cannot settle execution
		expect(
			consumeRevisionLaunch(f.store, f.snap(), {
				ref: r1.ref,
				round: 1,
				participant: "curator",
				promptDigest: PROMPT,
				unit: u1,
				nowMs: 1_500,
				spawn: () => "never",
			}).ok,
		).toBe(false);
		expect(settleAdmission(f.store, f.snap(), r1.ref, { execution: evidence, review: null }).ok).toBe(false);

		// Case 2: crash after spawn before receipt (scope logged in attempt, no scope-ended / no drain) and unknown usage
		const a2 = "01K000000000000000000000C2";
		const in2 = f.input(a2);
		const att2 = createAttempt(
			f.attempts,
			{
				item: { source: "tasks", ref: in2.source.ref },
				project: "foo",
				root: f.attempts,
				request: in2.request,
				policyDigest: in2.policyDigest,
				admission: {
					namespace: f.namespace,
					sourceBasis: in2.sourceBasis,
					kindDigest: in2.kindDigest,
					grantDigest: in2.grantDigest,
				},
			},
			a2,
		);
		const att1 = createAttempt(
			f.attempts,
			{
				item: { source: "tasks", ref: in1.source.ref },
				project: "foo",
				root: f.attempts,
				request: in1.request,
				policyDigest: in1.policyDigest,
				admission: {
					namespace: f.namespace,
					sourceBasis: in1.sourceBasis,
					kindDigest: in1.kindDigest,
					grantDigest: in1.grantDigest,
				},
			},
			a1,
		);
		try {
			att1.log.append("reserved", { reservation: r1.ref });
			const r2 = value(
				reserveAdmission(f.store, f.snap(), {
					...in2,
					revision: { grant: revisionGrantFixture(4), deadlineMs: 50_000 },
				}),
			);
			att2.log.append("reserved", { reservation: r2.ref });
			const u2 = revisionUnitName(a2, "producer", 1);
			value(
				consumeRevisionLaunch(f.store, f.snap(), {
					ref: r2.ref,
					round: 1,
					participant: "curator",
					promptDigest: PROMPT,
					unit: u2,
					nowMs: 1_000,
					spawn: () => {
						att2.log.append("scope", { unit: u2, role: "worker", argv: ["pi"], cwd: att2.dir, timeoutMs: 5_000 });
						return "spawned-then-died";
					},
				}),
			);
			// Observe both through admissionView: a1 has launchKnown=false, a2 has launchKnown=true & exitKnown=false & usageKnown=false
			const view = admissionView(beginAdmissionScan(f.pinned, f.policy, f.attempts), readAttemptSummaries(f.attempts), {
				attempts: [],
				lower_bound: false,
			});
			expect(view.status).toBe("observed");
			if (view.status === "observed") {
				const v1 = view.reservations.find((r) => r.ref.attempt === a1)?.revision?.launches[0];
				const v2 = view.reservations.find((r) => r.ref.attempt === a2)?.revision?.launches[0];
				expect(v1).toMatchObject({ consumed: true, launchKnown: false, exitKnown: false, usageKnown: false });
				expect(v2).toMatchObject({ consumed: true, launchKnown: true, exitKnown: false, usageKnown: false });
			}

			// Unknown usage cannot set usable=true or release that leaf's 10-token liability
			expect(
				drainRevisionLaunch(f.store, f.snap(), {
					ref: r2.ref,
					round: 1,
					participant: "curator",
					unit: u2,
					evidence: DRAIN,
					launchKnown: true,
					exitKnown: true,
					usageKnown: false,
					tokens: null,
					usable: true,
				}).ok,
			).toBe(false);
			value(
				drainRevisionLaunch(f.store, f.snap(), {
					ref: r2.ref,
					round: 1,
					participant: "curator",
					unit: u2,
					evidence: DRAIN,
					launchKnown: true,
					exitKnown: true,
					usageKnown: false,
					tokens: null,
					usable: false,
				}),
			);
			// Cannot spawn reviewer after unknown usage
			expect(
				consumeRevisionLaunch(f.store, f.snap(), {
					ref: r2.ref,
					round: 1,
					participant: "critic",
					promptDigest: PROMPT,
					unit: revisionUnitName(a2, "reviewer", 1),
					nowMs: 2_000,
					spawn: () => "never",
				}).ok,
			).toBe(false);
			const settled2 = value(settleAdmission(f.store, f.snap(), r2.ref, { execution: evidence, review: evidence }));
			// Leaf 0's 10 tokens remain encumbered (50 - 40 = 10), only the 3 unconsumed leaves (40 tokens) return
			expect(settled2.revision).toMatchObject({
				consumedCount: 1,
				encumberedTokens: 10,
				returnedLaunches: 3,
				returnedTokens: 40,
			});
		} finally {
			att1.lock.release();
			att2.lock.release();
		}
	});

	it("rejects malformed revision journal entries on replay even with a valid checksum", () => {
		const f = fixture(2, 2, 0);
		value(
			reserveAdmission(f.store, f.snap(), {
				...f.input(ATTEMPT),
				revision: { grant: revisionGrantFixture(4), deadlineMs: 50_000 },
			}),
		);
		const raw = readFileSync(f.journal, "utf8");
		const lines = raw.trimEnd().split("\n");
		const resign = (record: Record<string, unknown>) => {
			const { checksum: _old, ...copy } = record;
			const checksum = createHash("sha256").update(JSON.stringify(copy)).digest("hex");
			return JSON.stringify({ ...copy, checksum });
		};
		for (const mutate of [
			(r: Record<string, unknown>) => {
				(r.event as { revision: { maxLaunches: number } }).revision.maxLaunches = 3;
			},
			(r: Record<string, unknown>) => {
				const rev = (r.event as { revision: { allocations: unknown[] } }).revision;
				rev.allocations = rev.allocations.slice(0, 3);
			},
			(r: Record<string, unknown>) => {
				const rev = (r.event as { revision: { allocations: { unit: string }[] } }).revision;
				rev.allocations[1].unit = rev.allocations[0].unit;
			},
		]) {
			const parsed = JSON.parse(lines[1]) as Record<string, unknown>;
			mutate(parsed);
			writeFileSync(f.journal, `${lines[0]}\n${resign(parsed)}\n`);
			expect(readAdmission(f.store).ok).toBe(false);
		}
	});
});
