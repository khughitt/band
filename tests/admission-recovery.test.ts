import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	admissionValue,
	consumeRevisionLaunch,
	drainRevisionLaunch,
	evidenceDigest,
	openAdmission,
	readAdmission,
	reserveAdmission,
	revisionUnitName,
} from "../src/admission/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { type ModelPolicy, loadPolicy } from "../src/config.ts";
import type { RevisionGrant } from "../src/grant.ts";
import { recoverAll } from "../src/recovery.ts";
import { settleUnderItem } from "../src/reservation-recovery.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import { hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it.each(["ended", "missing-ack", "partial-preflight", "unconfirmed-claim"])(
	"recovers the original %s reservation twice without replay",
	async (boundary) => {
		const p = await makeProject();
		const id = await addTask(p, "crash boundary");
		const { deps, dir, policyPath } = setup(p, hello);
		const result = await run(id, policyPath, { ...deps, readFact: async () => null });
		const journal = join(dir, "admission", "journal.jsonl");
		const lines = readFileSync(journal, "utf8").trimEnd().split("\n");
		expect(JSON.parse(lines[lines.length - 1]).event.type).toBe("settle");
		writeFileSync(journal, `${lines.slice(0, -1).join("\n")}\n`);
		if (!result.attemptId) throw Error(result.detail);
		const path = join(deps.attemptsRoot, result.attemptId, "events.jsonl");
		const events = readFileSync(path, "utf8").trimEnd().split("\n");
		if (boundary !== "ended") {
			const marker = boundary === "missing-ack" ? "reserved" : "preflight";
			const offset = events.findIndex((l) => JSON.parse(l).type === marker);
			expect(offset).toBeGreaterThan(0);
			const before = events.slice(0, offset);
			if (boundary === "unconfirmed-claim")
				before.push(events[offset], JSON.stringify({ type: "claiming", at: "t", ref: id, fence: 1 }));
			writeFileSync(path, `${before.join("\n")}\n`);
		}
		const source = await p.tasks.showNoFetch(id);
		const runRecovery = () => recoverAll(deps.attemptsRoot, { ...deps, policyPath });
		const read = () =>
			readFileSync(journal, "utf8")
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l).event);
		const first = await runRecovery();
		expect(first.map((x) => x.id)).toContain(result.attemptId);
		const settled = read().filter((e) => e.type === "settle");
		if (boundary === "partial-preflight") expect(settled).toHaveLength(0);
		else {
			expect(settled).toHaveLength(1);
			expect(settled[0].proof.execution).toBeTruthy();
			expect(Boolean(settled[0].proof.review)).toBe(boundary !== "unconfirmed-claim");
		}
		const bytes = readFileSync(journal);
		await runRecovery();
		expect(readFileSync(journal)).toEqual(bytes);
		expect(await p.tasks.showNoFetch(id)).toEqual(source);
	},
);

it("refuses new work when settled capacity has lost its evidence", async () => {
	const p = await makeProject();
	const first = await addTask(p, "first");
	const next = await addTask(p, "next");
	const { deps, policyPath } = setup(p, hello);
	const refused = await run(first, policyPath, { ...deps, readFact: async () => null });
	if (!refused.attemptId) throw Error(refused.detail);
	const proof = join(deps.attemptsRoot, refused.attemptId, "admission-evidence.jsonl");
	writeFileSync(proof, "");
	const outcome = await run(next, policyPath, deps);
	expect(outcome.detail).toContain("review-capacity-unknown");
	expect((await p.tasks.showNoFetch(next)).claim).toBeNull();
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

function revisionGrantFixture(): RevisionGrant {
	return {
		maxRounds: 2,
		consult: "review-clarification",
		questionRoute: "operator",
		producer: {
			name: "curator",
			role: "Propose the smallest supported change.",
			model: { ...localModel("ollama/qwen3:8b", "qwen/qwen3"), thinking: "off" },
			budget: { usd: 1, tokens: 10, wallSeconds: 5 },
		},
		reviewer: {
			name: "critic",
			role: "Check each proposed operation.",
			model: localModel("gemma/gemma3:12b", "google/gemma"),
			budget: { usd: 1, tokens: 15, wallSeconds: 7 },
		},
		totals: {
			launches: 4,
			maxLaunches: 4,
			tokens: 50,
			tokenCeiling: 50,
			minWallSeconds: 24,
			wallSeconds: 24,
		},
	};
}

describe("document-revision/1 settlement and crash boundaries", () => {
	it("holds both capacities across a question park with no process or file lock held between commands", async () => {
		const p = await makeProject();
		const taskId = await addTask(p, "question park");
		const { deps, policyPath } = setup(p, hello);
		const policy = loadPolicy(policyPath);
		if (!policy.tasks.admission) throw Error("missing admission config");
		const store = admissionValue(openAdmission(policy.tasks.admission, policyPath, deps.attemptsRoot));
		const source = { kind: "tasks", project: p.prefix, ref: taskId };
		const sourceBasis = p.tasks.claimBasis(join(p.root, "tasks", `${taskId}.md`));
		const kindDigest = "1".repeat(64);
		const grantDigest = "2".repeat(64);
		const attemptId = "01K000000000000000000000QP";
		const a = createAttempt(
			deps.attemptsRoot,
			{
				project: p.prefix,
				root: p.root,
				item: { source: "tasks", ref: taskId },
				request: { id: "req-qp", reason: null },
				policyDigest: policy.digest,
				admission: { namespace: store.namespace, sourceBasis, kindDigest, grantDigest },
			},
			attemptId,
		);
		const reserved = admissionValue(
			reserveAdmission(store, admissionValue(readAdmission(store)), {
				attempt: attemptId,
				source,
				sourceBasis,
				request: { id: "req-qp", reason: null },
				retry: null,
				policyDigest: policy.digest,
				kindDigest,
				grantDigest,
				reviewIds: [],
				revision: { grant: revisionGrantFixture(), deadlineMs: 999_999 },
			}),
		);
		a.log.append("reserved", { reservation: reserved.ref });
		for (const [round, slot, participant, role] of [
			[1, "producer", "curator", "worker"],
			[1, "reviewer", "critic", "review"],
		] as const) {
			const unit = revisionUnitName(attemptId, slot, round);
			admissionValue(
				consumeRevisionLaunch(store, admissionValue(readAdmission(store)), {
					ref: reserved.ref,
					round,
					participant,
					promptDigest: "a".repeat(64),
					unit,
					nowMs: 1_000,
					spawn: () => {
						const scope = a.log.append("scope", { unit, role, argv: ["pi"], cwd: a.dir, timeoutMs: 5_000 });
						a.log.append("scope-ended", {
							unit,
							exit: { code: 0, signal: null, timedOut: false, stopped: false },
						});
						return scope;
					},
				}),
			);
			admissionValue(
				drainRevisionLaunch(store, admissionValue(readAdmission(store)), {
					ref: reserved.ref,
					round,
					participant,
					unit,
					evidence: { record: `attempt:${attemptId}:events.jsonl`, digest: evidenceDigest({ unit }) },
					launchKnown: true,
					exitKnown: true,
					usageKnown: true,
					tokens: 5,
					usable: true,
				}),
			);
		}
		a.log.append("question", { round: 1, questionId: "00000000-0000-4000-8000-000000000001" });
		// Release the attempt file lock so no process or file lock is held between commands.
		a.lock.release();
		const recheckItem = tryItemLock(deps.attemptsRoot, source);
		expect(recheckItem).toBeTruthy();
		recheckItem?.release();

		const parkedState = admissionValue(readAdmission(store)).reservations.get(attemptId);
		expect(parkedState).toMatchObject({
			executionHeld: true,
			reviewHeld: true,
			revision: { consumedCount: 2, drainedCount: 2, remainingLaunches: 2, returnedLaunches: 0 },
		});
		// Unended waiting history refuses terminal settlement, keeping both capacities held.
		const item = tryItemLock(deps.attemptsRoot, source);
		if (!item) throw Error("expected item lock free");
		try {
			await expect(
				settleUnderItem(store, reserved.ref, { env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] }, item),
			).rejects.toThrow(/ended history/);
		} finally {
			item.release();
		}
	});

	it("holds execution on crash between commit and spawn, and returns unused allocations after drain and terminal settlement", async () => {
		const p = await makeProject();
		const taskCrash = await addTask(p, "crash commit to spawn");
		const taskDone = await addTask(p, "two launches settled");
		const { deps, policyPath } = setup(p, hello);
		const policy = loadPolicy(policyPath);
		if (!policy.tasks.admission) throw Error("missing admission config");
		const store = admissionValue(openAdmission(policy.tasks.admission, policyPath, deps.attemptsRoot));
		const kindDigest = "1".repeat(64);
		const grantDigest = "2".repeat(64);

		// 1) Crash between commit and spawn (no scope event logged in attempt, ended by recovery)
		const idCrash = "01K000000000000000000000CS";
		const srcCrash = { kind: "tasks", project: p.prefix, ref: taskCrash };
		const basisCrash = p.tasks.claimBasis(join(p.root, "tasks", `${taskCrash}.md`));
		const aCrash = createAttempt(
			deps.attemptsRoot,
			{
				project: p.prefix,
				root: p.root,
				item: { source: "tasks", ref: taskCrash },
				request: { id: "req-cs", reason: null },
				policyDigest: policy.digest,
				admission: { namespace: store.namespace, sourceBasis: basisCrash, kindDigest, grantDigest },
			},
			idCrash,
		);
		const revCrash = admissionValue(
			reserveAdmission(store, admissionValue(readAdmission(store)), {
				attempt: idCrash,
				source: srcCrash,
				sourceBasis: basisCrash,
				request: { id: "req-cs", reason: null },
				retry: null,
				policyDigest: policy.digest,
				kindDigest,
				grantDigest,
				reviewIds: [],
				revision: { grant: revisionGrantFixture(), deadlineMs: 999_999 },
			}),
		);
		aCrash.log.append("reserved", { reservation: revCrash.ref });
		consumeRevisionLaunch(store, admissionValue(readAdmission(store)), {
			ref: revCrash.ref,
			round: 1,
			participant: "curator",
			promptDigest: "a".repeat(64),
			unit: revisionUnitName(idCrash, "producer", 1),
			nowMs: 1_000,
			spawn: () => {
				throw new Error("killed before startInScope");
			},
		});
		aCrash.log.append("ended", { reason: "interrupted" });
		aCrash.lock.release();

		const itemCrash = tryItemLock(deps.attemptsRoot, srcCrash);
		if (!itemCrash) throw Error("missing item lock");
		try {
			const settledCrash = await settleUnderItem(
				store,
				revCrash.ref,
				{ env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] },
				itemCrash,
			);
			// Execution liability stays held because committed unit never logged scope/drain!
			expect(settledCrash.executionHeld).toBe(true);
			expect(settledCrash.revision?.returnedLaunches).toBe(0);
		} finally {
			itemCrash.release();
		}

		// 2) Clean untouched/drained revision attempt returns unused allocations and records settlement proof separately from exit
		const idClean = "01K000000000000000000000CL";
		const srcClean = { kind: "tasks", project: p.prefix, ref: taskDone };
		const basisClean = p.tasks.claimBasis(join(p.root, "tasks", `${taskDone}.md`));
		const aClean = createAttempt(
			deps.attemptsRoot,
			{
				project: p.prefix,
				root: p.root,
				item: { source: "tasks", ref: taskDone },
				request: { id: "req-cl", reason: null },
				policyDigest: policy.digest,
				admission: { namespace: store.namespace, sourceBasis: basisClean, kindDigest, grantDigest },
			},
			idClean,
		);
		// Increase caps in policy? setup() uses review_cap=2, execution_cap=2, so 1 slot is still free!
		const revClean = admissionValue(
			reserveAdmission(store, admissionValue(readAdmission(store)), {
				attempt: idClean,
				source: srcClean,
				sourceBasis: basisClean,
				request: { id: "req-cl", reason: null },
				retry: null,
				policyDigest: policy.digest,
				kindDigest,
				grantDigest,
				reviewIds: [],
				revision: { grant: revisionGrantFixture(), deadlineMs: 999_999 },
			}),
		);
		aClean.log.append("reserved", { reservation: revClean.ref });
		aClean.log.append("ended", { reason: "refused-at-start" });
		aClean.lock.release();

		const itemClean = tryItemLock(deps.attemptsRoot, srcClean);
		if (!itemClean) throw Error("missing item lock");
		try {
			const settledClean = await settleUnderItem(
				store,
				revClean.ref,
				{ env: deps.env, tasksBin: TASKS_BIN, stopUnits: async () => [] },
				itemClean,
			);
			expect(settledClean.executionHeld).toBe(false);
			expect(settledClean.reviewHeld).toBe(false);
			expect(settledClean.settled.execution?.record).toContain("admission-evidence.jsonl");
			expect(settledClean.revision).toMatchObject({
				consumedCount: 0,
				returnedLaunches: 4,
				returnedTokens: 50,
			});
		} finally {
			itemClean.release();
		}
	});
});
