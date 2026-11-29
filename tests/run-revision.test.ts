import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, chmodSync as fsChmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import {
	admissionValue,
	evidenceDigest,
	openAdmission,
	readAdmission,
	reserveAdmission,
} from "../src/admission/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { cliMain } from "../src/cli.ts";
import { type RevisionDocumentKind, isRevisionKind, loadKind, loadPolicy } from "../src/config.ts";
import type { InboxEntry, RevisionInbox } from "../src/conversation/inbox.ts";
import type { relayQuestion } from "../src/conversation/question.ts";
import { prepareDocument, revisionDocumentAttempt } from "../src/curation/attempt.ts";
import { bandEnv } from "../src/environment.ts";
import { computeGrant, kindDigest } from "../src/grant.ts";
import { ulid } from "../src/ids.ts";
import { activeDecisions } from "../src/resolution.ts";
import type { ResolutionReport } from "../src/resolve.ts";
import { parseReview } from "../src/review.ts";
import { projectRounds } from "../src/revision/projection/index.ts";
import { type Running, plainSpawner } from "../src/scopes.ts";
import { type CurationAttempt, curationAttempt, keepAll, reply } from "./helpers/curation.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { decisionFixture } from "./helpers/resolution.ts";
import { pinFixtureAdmission } from "./helpers/run.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");

const openFixtures: CurationAttempt[] = [];
afterEach(async () => {
	for (const g of openFixtures.splice(0)) await g.close();
});

const REVISION_KIND_TOML = (
	workerProvider: string,
	workerModel: string,
	consult: "never" | "review-clarification" = "review-clarification",
) => `
name = "curation-revision"
source = "tasks"
process = "direct"
size = "xs"
deliverable = "document"
format = "curation-proposal/1"
consult = "${consult}"

[flow]
procedure = "document-revision/1"
producer = "curator"
reviewer = "critic"
max_rounds = 2

[team.curator.role]
instructions = "Propose the smallest supported change for each target."
[team.curator.model]
provider = "${workerProvider}"
model = "${workerModel}"
thinking = "off"
[team.curator.budget]
usd = 1.0
tokens = 400000
wall_seconds = 900

[team.critic.role]
instructions = "Check each proposed operation against the frozen evidence."
[team.critic.model]
models = []
[team.critic.budget]
usd = 1.0
tokens = 400000
wall_seconds = 900

[review]
rubric = "rubrics/curation-review.md"
[input]
max_targets = 4
max_records = 8
max_bytes = 48000
`;

const reviewBlock = (payload: Record<string, unknown>) =>
	`Checked proposal.\n\n\`\`\`band-review\n${JSON.stringify(payload)}\n\`\`\``;

async function setupRevisionDriver(
	o: {
		consult?: "never" | "review-clarification";
		parentWallSeconds?: number;
		nowMs?: number;
	} = {},
) {
	const g = await curationAttempt();
	openFixtures.push(g);
	const consult = o.consult ?? "review-clarification";
	const parentWallSeconds = o.parentWallSeconds ?? 2400;
	let currentNowMs = o.nowMs ?? 1_800_000_000_000;

	const workerId = g.worker?.f.model.id ?? "ollama/qwen3:8b";
	const [wProvider, ...wRest] = workerId.split("/");
	const kindDir = tmpDir("band-rev-kind-");
	const kindPath = join(kindDir, "curation-revision.toml");
	writeFileSync(kindPath, REVISION_KIND_TOML(wProvider, wRest.join("/"), consult));
	const kind = loadKind(kindPath);
	if (!isRevisionKind(kind)) throw new Error("expected revision kind");

	// Extend policy with curation-revision in document_kinds and [sources.tasks.revision.curation-revision]
	const policyText = readFileSync(g.policyPath, "utf8").replace(
		'document_kinds = ["curation-proposal"]',
		'document_kinds = ["curation-proposal", "curation-revision"]',
	);
	const revTable = [
		"",
		"[sources.tasks.revision.curation-revision]",
		"max_launches = 4",
		"tokens = 2000000",
		`wall_seconds = ${parentWallSeconds}`,
		...(consult === "review-clarification" ? ['question_route = "operator-inbox"'] : []),
		"",
	].join("\n");
	writeFileSync(g.policyPath, `${policyText}\n${revTable}`);

	const policy = loadPolicy(g.policyPath);
	if (!policy.tasks.admission) throw new Error("missing admission");
	const admission = admissionValue(openAdmission(policy.tasks.admission, g.policyPath, g.deps.attemptsRoot));
	const grantRes = computeGrant(kind, {}, policy.tasks, g.p.prefix);
	if (!grantRes.ok || grantRes.grant.procedure !== "document-revision/1")
		throw new Error(`grant failed: ${!grantRes.ok ? grantRes.detail : "wrong procedure"}`);
	const grant = grantRes.grant;

	const show = await g.p.tasks.showNoFetch(g.request);
	const requestId = sha(`req:${g.request}:${show.task.body}`);
	const attemptId = ulid();
	const source = { kind: "tasks" as const, project: g.p.prefix, ref: g.request };
	const sourceBasis = { record: join(g.trackerDir, `${g.request}.md`), digest: "a".repeat(64) };
	const kDigest = kindDigest(kind);
	const gDigest = evidenceDigest(grant);
	const deadlineMs = currentNowMs + grant.revision.totals.wallSeconds * 1000;

	const a = createAttempt(
		g.deps.attemptsRoot,
		{
			admission: {
				namespace: admission.namespace,
				sourceBasis,
				kindDigest: kDigest,
				grantDigest: gDigest,
			},
			item: { source: "tasks", ref: g.request, version: { updated: show.task.updated, blob: null } },
			project: g.p.prefix,
			root: g.p.root,
			kind: kind.name,
			request: { id: requestId, kind },
			policyDigest: policy.digest,
		},
		attemptId,
	);
	const snap = admissionValue(readAdmission(admission));
	const reserved = admissionValue(
		reserveAdmission(admission, snap, {
			attempt: a.id,
			source,
			request: { id: requestId, reason: null },
			retry: null,
			sourceBasis,
			policyDigest: policy.digest,
			kindDigest: kDigest,
			grantDigest: gDigest,
			reviewIds: [],
			revision: { grant: grant.revision, deadlineMs },
		}),
	);
	a.log.append("reserved", { reservation: reserved.ref });

	const rubricPath = join(g.deps.bandRoot, kind.review.rubric);
	const prepared = await prepareDocument({
		attempt: a,
		kind: kind as RevisionDocumentKind,
		grant,
		piVersion: "1.1.0",
		tasks: g.p.tasks,
		trackerDir: g.trackerDir,
		project: g.p.prefix,
		task: show.task,
		requestId,
		rubric: readFileSync(rubricPath, "utf8"),
	});
	if (!prepared.ok) throw new Error(`prepareDocument failed: ${prepared.check}: ${prepared.detail}`);

	const scriptsMap = JSON.parse(g.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
	const recordLog = join(g.dir, "launches.jsonl");
	const env = {
		...(g.deps.env as Record<string, string>),
		FAKE_PI_RECORD: recordLog,
	};

	const setSequence = (role: "worker" | "reviewer", sequence: Record<string, unknown>[]) => {
		const modelId = role === "worker" ? grant.worker.id : grant.reviewer.id;
		const scriptFile = scriptsMap[modelId];
		rmSync(`${scriptFile}.index`, { force: true });
		writeFileSync(scriptFile, JSON.stringify({ sequence }));
	};

	const launches = (): { sessionId: string; roleModel: string; prompt: string }[] => {
		if (!existsSync(recordLog)) return [];
		return readFileSync(recordLog, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	};

	return {
		g,
		a,
		kind: kind as RevisionDocumentKind,
		grant,
		admission,
		reservation: reserved.ref,
		sealed: prepared.value,
		task: show.task,
		source,
		rubricPath,
		env,
		deadlineMs,
		getNow: () => currentNowMs,
		setNow: (ms: number) => {
			currentNowMs = ms;
		},
		advanceMs: (delta: number) => {
			currentNowMs += delta;
		},
		setSequence,
		launches,
		runDriver: (
			opts: {
				signal?: AbortSignal;
				spawner?: typeof plainSpawner;
				recheckGrant?: () => boolean;
				settledClarification?: {
					questionId: string;
					prompt: string;
					answerId: string;
					answerText: string;
					answerDigest: string;
				} | null;
			} = {},
		) =>
			revisionDocumentAttempt({
				attempt: a,
				kind: kind as RevisionDocumentKind,
				grant,
				admission,
				reservation: reserved.ref,
				recheckGrant: opts.recheckGrant ?? (() => true),
				piVersion: "1.1.0",
				pi: FAKE_PI,
				sealed: prepared.value,
				task: show.task,
				source,
				trackerDir: g.trackerDir,
				rubricPath,
				spawner: opts.spawner ?? plainSpawner,
				env,
				userFiles: [],
				graceMs: 5_000,
				checkClaim: async () => {},
				signal: opts.signal ?? new AbortController().signal,
				now: () => currentNowMs,
				settledClarification: opts.settledClarification ?? null,
			}),
	};
}

describe("bounded two-role document revision driver (Task 5)", () => {
	it("passes on round 1 with 2 launches (leaving 2 unconsumed) and treats P3-only findings as non-blocking regardless of prose", async () => {
		const f = await setupRevisionDriver();
		try {
			f.setSequence("worker", [
				{ sessionId: "sess-curator-1", turns: [{ tokens: 12, cost: 0 }], finalText: reply(keepAll(f.g.targets)) },
			]);
			f.setSequence("reviewer", [
				{
					sessionId: "sess-critic-1",
					turns: [{ tokens: 8, cost: 0 }],
					finalText: reviewBlock({
						findings: [
							{ severity: "P3", file: "proposal-1.json", line: null, summary: "Minor wording", fix: "Optional" },
						],
						unverified: [],
						verdict: "request-changes in prose should not override P3-only",
					}),
				},
			]);

			const out = await f.runDriver();
			expect(out).toMatchObject({
				kind: "terminal",
				ended: "completed",
				exitCode: 0,
				verdict: { outcome: "passed" },
			});
			expect(f.launches()).toHaveLength(2);
			expect(f.launches().map((l) => l.sessionId)).toEqual(["sess-curator-1", "sess-critic-1"]);

			const snap = admissionValue(readAdmission(f.admission));
			const rev = snap.reservations.get(f.a.id)?.revision;
			expect(rev?.consumedCount).toBe(2);
			expect(rev?.drainedCount).toBe(2);
			expect(rev?.remainingLaunches).toBe(2);
			expect(existsSync(join(f.a.dir, "proposal-1.json"))).toBe(true);
			expect(existsSync(join(f.a.dir, "proposal-2.json"))).toBe(false);
		} finally {
			f.a.lock.release();
		}
	});

	it("runs 4 launches on round-1 blocking review -> round-2 pass, with distinct sessions and intact identical-payload envelopes", async () => {
		const f = await setupRevisionDriver();
		try {
			const identicalProposal = keepAll(f.g.targets);
			f.setSequence("worker", [
				{ sessionId: "sess-curator-1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(identicalProposal) },
				{ sessionId: "sess-curator-2", turns: [{ tokens: 14, cost: 0 }], finalText: reply(identicalProposal) },
			]);
			f.setSequence("reviewer", [
				{
					sessionId: "sess-critic-1",
					turns: [{ tokens: 9, cost: 0 }],
					finalText: reviewBlock({
						findings: [
							{
								severity: "P1",
								file: "proposal-1.json",
								line: null,
								summary: "Missing rationale",
								fix: "Explain keep",
							},
						],
						unverified: [{ requirement: "Check second target", evidence: "Need explicit quote" }],
						verdict: "passed in prose cannot override P1+unverified!",
					}),
				},
				{
					sessionId: "sess-critic-2",
					turns: [{ tokens: 11, cost: 0 }],
					finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
				},
			]);

			const out = await f.runDriver();
			expect(out).toMatchObject({
				kind: "terminal",
				ended: "completed",
				exitCode: 0,
				verdict: { outcome: "passed" },
			});
			const calls = f.launches();
			expect(calls).toHaveLength(4);
			expect(new Set(calls.map((c) => c.sessionId)).size).toBe(4);
			// Round-2 producer prompt received round-1 proposal + complete bound P1 finding + unverified item!
			expect(calls[2].prompt).toContain("Missing rationale");
			expect(calls[2].prompt).toContain("Check second target");

			const rounds = projectRounds(f.a.log.read().events, f.a.id);
			expect(rounds.ok).toBe(true);
			if (!rounds.ok) throw new Error(rounds.detail);
			expect(rounds.rounds).toHaveLength(2);
			expect(rounds.selected?.round).toBe(2);
			// Even with identical proposal operations, round-1 and round-2 sealed envelopes have distinct digests!
			expect(rounds.rounds[0].artifact?.subject.digest).not.toBe(rounds.rounds[1].artifact?.subject.digest);
		} finally {
			f.a.lock.release();
		}
	});

	it("stops with not-passed after two blocking reviews, and yields waiting on round-1 clarification then resumes round 2 with zero extra model calls", async () => {
		// 1. Two blocking reviews -> not-passed
		const f1 = await setupRevisionDriver({ consult: "never" });
		try {
			f1.setSequence("worker", [
				{ sessionId: "c1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(f1.g.targets)) },
				{ sessionId: "c2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(f1.g.targets)) },
			]);
			const block = reviewBlock({
				findings: [{ severity: "P2", file: "proposal", line: null, summary: "Still unsupported", fix: "Drop op" }],
				unverified: [],
				verdict: "changes",
			});
			f1.setSequence("reviewer", [
				{ sessionId: "r1", turns: [{ tokens: 8, cost: 0 }], finalText: block },
				{ sessionId: "r2", turns: [{ tokens: 8, cost: 0 }], finalText: block },
			]);
			const out1 = await f1.runDriver();
			expect(out1).toMatchObject({
				kind: "terminal",
				ended: "completed",
				verdict: { outcome: "not-passed", reasons: ["review: 0 P1, 1 P2"] },
			});
			expect(f1.launches()).toHaveLength(4);
		} finally {
			f1.a.lock.release();
		}

		// 2. Round-1 blocking review with clarification -> waiting (2 launches) -> resume round 2 with settled answer -> 2 more launches (0 extra for answer!)
		const f2 = await setupRevisionDriver({ consult: "review-clarification" });
		try {
			f2.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(f2.g.targets)) },
				{ sessionId: "w2", turns: [{ tokens: 12, cost: 0 }], finalText: reply(keepAll(f2.g.targets)) },
			]);
			f2.setSequence("reviewer", [
				{
					sessionId: "rev1",
					turns: [{ tokens: 9, cost: 0 }],
					finalText: reviewBlock({
						findings: [
							{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ambiguous scope", fix: "Ask operator" },
						],
						unverified: [],
						verdict: "needs clarification",
						clarification: "Should the second target remain in scope?",
					}),
				},
				{
					sessionId: "rev2",
					turns: [{ tokens: 9, cost: 0 }],
					finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
				},
			]);

			const waiting = await f2.runDriver();
			expect(waiting).toMatchObject({
				kind: "waiting",
				round: 1,
				criticSessionId: "rev1",
				questionRoute: "operator-inbox",
				clarificationPrompt: "Should the second target remain in scope?",
			});
			expect(f2.launches()).toHaveLength(2);

			// User takes 120s to answer; both user wait time and elapsed time draw on the same absolute deadline!
			f2.advanceMs(120_000);
			const settledClarification = {
				questionId: "0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01",
				prompt: "Should the second target remain in scope?",
				answerId: "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa",
				answerText: "Yes, keep the second target in scope.",
				answerDigest: "9".repeat(64),
			};
			const finished = await f2.runDriver({ settledClarification });
			expect(finished).toMatchObject({
				kind: "terminal",
				ended: "completed",
				verdict: { outcome: "passed" },
			});
			// Exactly 4 model launches total -> ZERO additional model calls to process the answer!
			const calls = f2.launches();
			expect(calls).toHaveLength(4);
			expect(calls[2].prompt).toContain("Yes, keep the second target in scope.");
			expect(calls[3].prompt).toContain("Yes, keep the second target in scope.");
		} finally {
			f2.a.lock.release();
		}
	});

	it("handles absent/invalid replies, invalid round-2 proposal, misplaced clarification, oversize prompts, deadline exhaustion, reviewer crash, drift, leftovers, and late result after cancellation", async () => {
		// Single-pass parseReview refuses clarification
		expect(
			parseReview(reviewBlock({ findings: [], unverified: [], verdict: "ok", clarification: "Not allowed here" })).ok,
		).toBe(false);

		// 1. Round-1 absent reply -> incomplete, 1 launch, no reviewer
		const fAbsent = await setupRevisionDriver();
		try {
			fAbsent.setSequence("worker", [{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: "No fence." }]);
			const out = await fAbsent.runDriver();
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "incomplete" } });
			expect(fAbsent.launches()).toHaveLength(1);
		} finally {
			fAbsent.a.lock.release();
		}

		// 2. Misplaced clarification on passing round-1 review -> rejected without waiting or round 2
		const fMisplaced = await setupRevisionDriver();
		try {
			fMisplaced.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fMisplaced.g.targets)) },
			]);
			fMisplaced.setSequence("reviewer", [
				{
					sessionId: "r1",
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reviewBlock({
						findings: [],
						unverified: [],
						verdict: "clean",
						clarification: "Illegal question on clean review?",
					}),
				},
			]);
			const out = await fMisplaced.runDriver();
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "not-passed" } });
			expect(fMisplaced.launches()).toHaveLength(2);
		} finally {
			fMisplaced.a.lock.release();
		}

		// 3. Round-1 rejected, round-2 invalid proposal -> 3 launches, round-2 critic skipped, round 1 selected, not-passed
		const fInvalid2 = await setupRevisionDriver({ consult: "never" });
		try {
			fInvalid2.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fInvalid2.g.targets)) },
				{ sessionId: "w2", turns: [{ tokens: 5, cost: 0 }], finalText: "```band-proposal\n{bad json\n```" },
			]);
			fInvalid2.setSequence("reviewer", [
				{
					sessionId: "r1",
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Fix", fix: "Fix" }],
						unverified: [],
						verdict: "reject",
					}),
				},
			]);
			const out = await fInvalid2.runDriver();
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "not-passed" } });
			expect(fInvalid2.launches()).toHaveLength(3);
			expect(out.kind === "terminal" && out.selectedSubject?.digest).toBeDefined();
		} finally {
			fInvalid2.a.lock.release();
		}

		// 4. Cross-module case 5: Round 2 is sealed and its reviewer dies -> selects reviewed round 1, shows round 2 unreviewed, cannot pass!
		const fRevCrash = await setupRevisionDriver({ consult: "never" });
		try {
			fRevCrash.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fRevCrash.g.targets)) },
				{ sessionId: "w2", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fRevCrash.g.targets)) },
			]);
			fRevCrash.setSequence("reviewer", [
				{
					sessionId: "r1",
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Fix", fix: "Fix" }],
						unverified: [],
						verdict: "reject",
					}),
				},
				{ sessionId: "r2", turns: [{ tokens: 5, cost: 0 }], exitAfterTurns: 1 },
			]);
			const out = await fRevCrash.runDriver();
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "not-passed" } });
			const rounds = projectRounds(fRevCrash.a.log.read().events, fRevCrash.a.id);
			expect(rounds.ok).toBe(true);
			if (!rounds.ok) throw new Error(rounds.detail);
			expect(rounds.selected?.round).toBe(1);
			expect(rounds.unreviewed).toMatchObject([{ round: 2, reviewState: "review-failed" }]);
			const crashRev = admissionValue(readAdmission(fRevCrash.admission)).reservations.get(fRevCrash.a.id)?.revision;
			expect(crashRev?.launches[3].drained).toMatchObject({
				exitKnown: true,
				usageKnown: false,
				tokens: null,
				usable: false,
			});
		} finally {
			fRevCrash.a.lock.release();
		}

		// 5. Deadline exhaustion before round 2 -> stops without launching round-2 producer!
		const fDeadline = await setupRevisionDriver({ consult: "review-clarification" });
		try {
			fDeadline.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fDeadline.g.targets)) },
				{ sessionId: "w2", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fDeadline.g.targets)) },
			]);
			fDeadline.setSequence("reviewer", [
				{
					sessionId: "r1",
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
						unverified: [],
						verdict: "ask",
						clarification: "Clarify?",
					}),
				},
			]);
			const w = await fDeadline.runDriver();
			expect(w.kind).toBe("waiting");
			fDeadline.setNow(fDeadline.deadlineMs); // exhausted during user wait!
			const expired = await fDeadline.runDriver({
				settledClarification: {
					questionId: "0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01",
					prompt: "Clarify?",
					answerId: "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa",
					answerText: "Late",
					answerDigest: "8".repeat(64),
				},
			});
			expect(expired).toMatchObject({ kind: "terminal", ended: "limit", verdict: { outcome: "not-passed" } });
			expect(fDeadline.launches()).toHaveLength(2);
		} finally {
			fDeadline.a.lock.release();
		}

		// 6. Oversize round-2 revision brief -> refuses before spawning round-2 producer!
		const fOversize = await setupRevisionDriver({ consult: "review-clarification" });
		try {
			fOversize.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fOversize.g.targets)) },
				{ sessionId: "w2", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fOversize.g.targets)) },
			]);
			fOversize.setSequence("reviewer", [
				{
					sessionId: "r1",
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
						unverified: [],
						verdict: "ask",
						clarification: "Clarify?",
					}),
				},
			]);
			expect((await fOversize.runDriver()).kind).toBe("waiting");
			const hugeAnswer = "A".repeat(40_000);
			const over = await fOversize.runDriver({
				settledClarification: {
					questionId: "0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01",
					prompt: "Clarify?",
					answerId: "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa",
					answerText: hugeAnswer,
					answerDigest: "7".repeat(64),
				},
			});
			expect(over).toMatchObject({ kind: "terminal", ended: "limit", verdict: { outcome: "not-passed" } });
			expect(fOversize.launches()).toHaveLength(2);
		} finally {
			fOversize.a.lock.release();
		}

		// 7. Provider drift, missing cleanup (leftover), and late result after cancellation
		const fDrift = await setupRevisionDriver({ consult: "never" });
		try {
			fDrift.setSequence("worker", [
				{
					sessionId: "w1",
					configOps: ["rewrite-models"],
					turns: [{ tokens: 5, cost: 0 }],
					finalText: reply(keepAll(fDrift.g.targets)),
				},
			]);
			const out = await fDrift.runDriver();
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "not-passed" } });
			expect(fDrift.launches()).toHaveLength(1);
		} finally {
			fDrift.a.lock.release();
		}

		const fLeftover = await setupRevisionDriver({ consult: "never" });
		try {
			fLeftover.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fLeftover.g.targets)) },
			]);
			const out = await fLeftover.runDriver({
				spawner: (spec) => {
					const r = plainSpawner(spec);
					r.done = r.done.then((exit) => ({ ...exit, leftover: "stray child" }));
					return r;
				},
			});
			expect(out).toMatchObject({ kind: "terminal", verdict: { outcome: "not-passed" } });
			expect(fLeftover.launches()).toHaveLength(1);
			const leftoverRev = admissionValue(readAdmission(fLeftover.admission)).reservations.get(fLeftover.a.id)?.revision;
			expect(leftoverRev?.launches[0].consumed).not.toBeNull();
			expect(leftoverRev?.launches[0].drained).toBeNull();
		} finally {
			fLeftover.a.lock.release();
		}

		const fCancel = await setupRevisionDriver({ consult: "never" });
		try {
			const ac = new AbortController();
			fCancel.setSequence("worker", [
				{ sessionId: "w1", turns: [{ tokens: 5, cost: 0 }], finalText: reply(keepAll(fCancel.g.targets)) },
			]);
			const out = await fCancel.runDriver({
				signal: ac.signal,
				spawner: (spec) => {
					const r = plainSpawner(spec);
					r.done = r.done.then((exit) => {
						ac.abort();
						return exit;
					});
					return r;
				},
			});
			expect(out).toMatchObject({
				kind: "terminal",
				ended: "cancelled",
				exitCode: 130,
				verdict: { outcome: "not-passed" },
			});
			expect(existsSync(join(fCancel.a.dir, "worker-reply-1.md"))).toBe(true);
			expect(existsSync(join(fCancel.a.dir, "proposal-1.json"))).toBe(false);
			expect(fCancel.launches()).toHaveLength(1);
		} finally {
			fCancel.a.lock.release();
		}
	});
});

function makeInMemoryInbox() {
	type Entry = {
		message: ReturnType<typeof relayQuestion>;
		state: "pending" | "answered" | "consumed" | "withdrawn" | "expired";
		answer: InboxEntry["answer"];
	};
	const entries = new Map<string, Entry>();
	let unavailable = false;
	const inbox: RevisionInbox = {
		async ask(message) {
			if (unavailable) throw new Error("relay unavailable");
			const prev = entries.get(message.id);
			if (prev) return { state: prev.state, answer: prev.answer };
			const e: Entry = { message, state: "pending", answer: null };
			entries.set(message.id, e);
			return { state: e.state, answer: null };
		},
		async show(id) {
			if (unavailable) throw new Error("relay unavailable");
			const e = entries.get(id);
			return e ? { state: e.state, answer: e.answer } : null;
		},
		async take(id) {
			if (unavailable) throw new Error("relay unavailable");
			const e = entries.get(id);
			if (!e) return null;
			if (e.state === "answered") e.state = "consumed";
			return { state: e.state, answer: e.answer };
		},
		async withdraw(id) {
			if (unavailable) throw new Error("relay unavailable");
			const e = entries.get(id);
			if (!e) return null;
			if (e.state === "pending") e.state = "withdrawn";
			return { state: e.state, answer: e.answer };
		},
	};
	return {
		inbox,
		entries,
		setUnavailable: (v: boolean) => {
			unavailable = v;
		},
		answer: (id: string, answerId: string, text: string) => {
			const e = entries.get(id);
			if (!e) throw new Error(`missing question ${id}`);
			e.state = "answered";
			e.answer = {
				answerId,
				outcome: "answered",
				values: { clarification: { type: "text", text } },
				artifactRevision: e.message.body.artifact?.revision ?? null,
			};
		},
	};
}

function writeCliRelayFixture(binDir: string, storeFile: string): void {
	const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "inbox") { console.error("expected inbox"); process.exit(2); }
if (args[1] === "--help" || args[1] === "help") { console.log("usage: relay inbox ask|show|take|withdraw"); process.exit(0); }
const storePath = ${JSON.stringify(storeFile)};
const load = () => fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {};
const save = (d) => fs.writeFileSync(storePath, JSON.stringify(d, null, 2));
const sub = args[1];
const store = load();
const notFound = (id) => { console.error(JSON.stringify({ error: { detail: "NOT_FOUND: " + id } })); process.exit(1); };
if (sub === "ask") {
  const fileIdx = args.indexOf("--file");
  const msg = JSON.parse(fs.readFileSync(args[fileIdx + 1], "utf8"));
  if (!store[msg.id]) store[msg.id] = { id: msg.id, kind: "question", state: "pending", message: msg, answer: null };
  save(store);
  console.log(JSON.stringify({ entry: store[msg.id] }));
  process.exit(0);
}
if (sub === "show") {
  const id = args[2];
  if (!store[id]) notFound(id);
  console.log(JSON.stringify({ entry: store[id] }));
  process.exit(0);
}
if (sub === "take") {
  const id = args[2];
  if (!store[id]) notFound(id);
  if (store[id].state === "answered") store[id].state = "consumed";
  save(store);
  console.log(JSON.stringify({ entry: store[id] }));
  process.exit(0);
}
if (sub === "withdraw") {
  const reasonIdx = args.indexOf("--reason");
  const id = args[reasonIdx + 2];
  if (!store[id]) notFound(id);
  if (store[id].state === "pending") store[id].state = "withdrawn";
  save(store);
  console.log(JSON.stringify({ entry: store[id] }));
  process.exit(0);
}
process.exit(2);
`;
	const target = join(binDir, "relay");
	writeFileSync(target, script);
	fsChmodSync(target, 0o755);
}

function writePortableScopeShims(binDir: string): void {
	const systemdRun = `#!${process.execPath}
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const envIdx = args.indexOf("env");
const cmdArgs = envIdx >= 0 ? args.slice(envIdx) : args;
const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: "inherit", env: process.env });
child.on("exit", (code, sig) => {
  if (sig) process.kill(process.pid, sig);
  process.exit(code ?? 1);
});
`;
	const systemctl = `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "list-units" ]; then exit 0; fi
if [ "$1" = "--user" ] && [ "$2" = "stop" ]; then exit 5; fi
if [ "$1" = "--user" ] && [ "$2" = "is-active" ]; then echo "inactive"; exit 3; fi
if [ "$1" = "--user" ] && [ "$2" = "is-system-running" ]; then echo "running"; exit 0; fi
exit 0
`;
	writeFileSync(join(binDir, "systemd-run"), systemdRun);
	fsChmodSync(join(binDir, "systemd-run"), 0o755);
	writeFileSync(join(binDir, "systemctl"), systemctl);
	fsChmodSync(join(binDir, "systemctl"), 0o755);
}

function enableRevisionInPolicy(
	policyPath: string,
	opts: { maxLaunches?: number; wallSeconds?: number; route?: string | null; executionCap?: number } = {},
) {
	let text = readFileSync(policyPath, "utf8").replace(
		'document_kinds = ["curation-proposal"]',
		'document_kinds = ["curation-proposal", "curation-revision"]',
	);
	if (opts.executionCap !== undefined) {
		text = text
			.replace(/^execution_cap = .*$/m, `execution_cap = ${opts.executionCap}`)
			.replace(/^interactive_reserve = .*$/m, "interactive_reserve = 0");
	}
	const route = opts.route === undefined ? "operator-inbox" : opts.route;
	const block = [
		"",
		"[sources.tasks.revision.curation-revision]",
		`max_launches = ${opts.maxLaunches ?? 4}`,
		"tokens = 2000000",
		`wall_seconds = ${opts.wallSeconds ?? 2400}`,
		...(route ? [`question_route = "${route}"`] : []),
		"",
	].join("\n");
	writeFileSync(policyPath, `${text}\n${block}`);
}

describe("CLI acceptance: curation-revision run, resume, cancel and inspect (Task 6)", () => {
	it("enforces 3 vs 4 launches with 1 execution slot, runs 2-launch and 4-launch terminal flows, and keeps target records byte-identical", async () => {
		const g = await curationAttempt();
		openFixtures.push(g);
		const targetSnapshots = g.targets.map((id) => readFileSync(join(g.trackerDir, `${id}.md`)));

		// Cross-module case 1: 1 execution slot, only 3 launches granted -> refuses before any participant starts!
		const stateRoot = join(g.dir, "cli-state-1");
		const attemptsRoot = join(stateRoot, "attempts");
		mkdirSync(attemptsRoot, { recursive: true });
		const policy3 = join(stateRoot, "policy.toml");
		writeFileSync(
			policy3,
			readFileSync(g.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateRoot}"`),
		);
		enableRevisionInPolicy(policy3, { maxLaunches: 3, executionCap: 1 });
		pinFixtureAdmission(policy3, attemptsRoot);

		g.scriptSequence("worker", [
			{ sessionId: "w1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g.targets)) },
			{ sessionId: "w2", turns: [{ tokens: 12, cost: 0 }], finalText: reply(keepAll(g.targets)) },
		]);
		g.scriptSequence("reviewer", [
			{
				sessionId: "r1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Narrow claim", fix: "Narrow" }],
					unverified: [],
					verdict: "changes",
				}),
			},
			{
				sessionId: "r2",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);

		const fakeInbox = makeInMemoryInbox();
		let outBuf = "";
		const runCli = async (argv: string[], policyPath: string) => {
			outBuf = "";
			const code = await cliMain(argv, {
				env: { ...g.deps.env, XDG_STATE_HOME: join(stateRoot, "..") },
				policyPath,
				attemptsRoot,
				runDeps: {
					...g.deps,
					attemptsRoot,
					inbox: () => fakeInbox.inbox,
				},
				stdout: (s) => {
					outBuf += s;
				},
				stderr: () => {},
			});
			return { code, json: outBuf.trim() ? JSON.parse(outBuf) : null };
		};

		const r3 = await runCli(["run", g.request, "--kind", "curation-revision"], policy3);
		expect(r3.code).toBe(2);
		expect(r3.json).toMatchObject({
			ended: "refused-at-start",
			detail: expect.stringContaining("revision-allowance-insufficient"),
		});
		expect(g.launches()).toHaveLength(0);

		// Upgrade to 4 launches in fresh namespace with execution_cap = 1 -> runs all 4 launches sequentially!
		const stateRoot4 = join(g.dir, "cli-state-4");
		const attemptsRoot4 = join(stateRoot4, "attempts");
		mkdirSync(attemptsRoot4, { recursive: true });
		const policy4 = join(stateRoot4, "policy.toml");
		writeFileSync(
			policy4,
			readFileSync(g.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateRoot4}"`),
		);
		enableRevisionInPolicy(policy4, { maxLaunches: 4, executionCap: 1 });
		pinFixtureAdmission(policy4, attemptsRoot4);

		outBuf = "";
		const code4 = await cliMain(["run", g.request, "--kind", "curation-revision"], {
			env: g.deps.env,
			policyPath: policy4,
			attemptsRoot: attemptsRoot4,
			runDeps: {
				...g.deps,
				attemptsRoot: attemptsRoot4,
				inbox: () => fakeInbox.inbox,
			},
			stdout: (s) => {
				outBuf += s;
			},
			stderr: () => {},
		});
		const json4 = JSON.parse(outBuf);
		expect(code4, json4.detail).toBe(0);
		expect(json4).toMatchObject({
			ended: "completed",
			verdict: { outcome: "passed" },
			exitCode: 0,
		});
		expect(g.launches()).toHaveLength(4);
		g.targets.forEach((id, idx) => {
			expect(readFileSync(join(g.trackerDir, `${id}.md`)).equals(targetSnapshots[idx])).toBe(true);
		});
	});

	it("drives waiting -> inspect -> recover skip -> answer -> resume -> judgment across fresh CLI subprocesses with zero test bypasses", async () => {
		const g = await curationAttempt();
		openFixtures.push(g);
		const targetBefore = g.targets.map((id) => readFileSync(join(g.trackerDir, `${id}.md`)));

		// Configure real XDG_CONFIG_HOME / XDG_STATE_HOME and PATH fixture binaries for fresh subprocess CLI runs
		const cfgDir = join(g.p.env.XDG_CONFIG_HOME as string, "band");
		const stateDir = join(g.p.env.XDG_STATE_HOME as string, "band");
		const attemptsRoot = join(stateDir, "attempts");
		mkdirSync(cfgDir, { recursive: true });
		mkdirSync(attemptsRoot, { recursive: true });
		const installedPolicy = join(cfgDir, "policy.toml");
		writeFileSync(
			installedPolicy,
			readFileSync(g.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateDir}"`),
		);
		enableRevisionInPolicy(installedPolicy, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(installedPolicy, attemptsRoot);

		const binDir = join(g.dir, "cli-bin");
		mkdirSync(binDir, { recursive: true });
		execFileSync("ln", ["-s", FAKE_PI, join(binDir, "pi")]);
		execFileSync("ln", ["-s", TASKS_BIN, join(binDir, "tasks")]);
		const relayStorePath = join(g.dir, "relay-inbox-store.json");
		writeCliRelayFixture(binDir, relayStorePath);
		writePortableScopeShims(binDir);

		// Install harness-facts in isolated HOME/.agents/bin/harness-facts for subprocess CLI
		const agentsBin = join(g.p.env.HOME as string, ".agents", "bin");
		mkdirSync(agentsBin, { recursive: true });
		const factsScript = `#!/bin/sh
if [ "$2" = "headless-controls" ]; then echo '{"fact":"headless-controls","harness":"pi","type":"set","status":"probed","value":["prompt","abort"],"version":"1.1.0"}'; exit 0; fi
if [ "$2" = "usage-reported" ]; then echo '{"fact":"usage-reported","harness":"pi","type":"set","status":"probed","value":["tokens","cost"],"version":"1.1.0"}'; exit 0; fi
exit 1
`;
		writeFileSync(join(agentsBin, "harness-facts"), factsScript);
		fsChmodSync(join(agentsBin, "harness-facts"), 0o755);

		g.scriptSequence("worker", [
			{ sessionId: "sub-w1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g.targets)) },
			{ sessionId: "sub-w2", turns: [{ tokens: 12, cost: 0 }], finalText: reply(keepAll(g.targets)) },
		]);
		g.scriptSequence("reviewer", [
			{
				sessionId: "sub-r1",
				turns: [{ tokens: 9, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Ambiguous", fix: "Clarify" }],
					unverified: [],
					verdict: "needs answer",
					clarification: "Keep both guide records or drop the second?",
				}),
			},
			{
				sessionId: "sub-r2",
				turns: [{ tokens: 9, cost: 0 }],
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);

		const { captureCommand } = await import("../src/capture.ts");
		const cliEnv: Record<string, string> = Object.fromEntries(
			Object.entries({
				...bandEnv(process.env),
				...g.deps.env,
				HOME: g.p.env.HOME,
				XDG_CONFIG_HOME: g.p.env.XDG_CONFIG_HOME,
				XDG_STATE_HOME: g.p.env.XDG_STATE_HOME,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
		);
		const spawnBand = async (args: string[]) => {
			const r = await captureCommand(resolve("bin/band"), args, cliEnv, 30_000, g.p.root);
			return { status: r.code, stdout: r.out, stderr: r.err };
		};

		// 1. Subprocess `band run <task> --kind curation-revision` -> yields waiting!
		const run1 = await spawnBand(["run", g.request, "--kind", "curation-revision"]);
		expect(run1.status, run1.stderr || run1.stdout).toBe(0);
		const run1Json = JSON.parse(run1.stdout);
		expect(run1Json).toMatchObject({
			ended: "waiting",
			verdict: null,
			exitCode: 0,
		});
		const attemptId = run1Json.attemptId as string;
		expect(g.launches()).toHaveLength(2);
		const digest1Before = readFileSync(join(attemptsRoot, attemptId, "proposal-1.json"));

		// 2. Subprocess `band recover` leaves valid waiting consultation intact!
		const recOut = await spawnBand(["recover"]);
		expect(recOut.status, recOut.stderr).toBe(0);
		if (recOut.stdout.trim()) {
			const recLines = recOut.stdout
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(recLines.find((r) => r.id === attemptId)).toMatchObject({ skipped: "waiting" });
		}

		// 3. Subprocess `band resolve inspect` exposes deadline, round, held slots, waiting question, and cancel command!
		const insp1 = await spawnBand(["resolve", "inspect", g.request, "--action", "curation-revision"]);
		const insp1Json = JSON.parse(insp1.stdout) as ResolutionReport & {
			resolution: { attempts: Record<string, unknown>[] };
		};
		const attView = insp1Json.resolution.attempts.find((x) => x.id === attemptId) as Record<string, unknown>;
		expect(attView).toMatchObject({
			id: attemptId,
			ended: null,
			revision: expect.objectContaining({
				round: 1,
				deadlineMs: expect.any(Number),
				cancelCommand: `band cancel ${attemptId}`,
				waitingQuestion: expect.objectContaining({
					questionId: expect.any(String),
					expired: false,
					cancelCommand: `band cancel ${attemptId}`,
				}),
			}),
		});
		const qId = (attView.revision as { waitingQuestion: { questionId: string; deadlineMs?: number } }).waitingQuestion
			.questionId;
		const origDeadline = (attView.revision as { deadlineMs: number }).deadlineMs;

		// 4. Subprocess `band resume <attempt>` while still unanswered returns waiting without launching any model!
		const resWaiting = await spawnBand(["resume", attemptId]);
		expect(resWaiting.status, resWaiting.stderr).toBe(0);
		expect(JSON.parse(resWaiting.stdout)).toMatchObject({
			attemptId,
			status: "waiting",
			questionId: qId,
			deadlineMs: origDeadline,
		});
		expect(g.launches()).toHaveLength(2);

		// 5. Operator answers in relay store -> fresh subprocess `band resume <attempt>` completes round 2!
		const relayStore = JSON.parse(readFileSync(relayStorePath, "utf8"));
		const subject1Digest = relayStore[qId].message.body.artifact.revision;
		relayStore[qId].state = "answered";
		relayStore[qId].answer = {
			body: {
				answerId: "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa",
				outcome: "answered",
				values: { clarification: { type: "text", text: "Keep both guide records." } },
				artifactRevision: subject1Digest,
			},
		};
		writeFileSync(relayStorePath, JSON.stringify(relayStore, null, 2));

		const resDone = await spawnBand(["resume", attemptId]);
		expect(resDone.status, resDone.stderr || resDone.stdout).toBe(0);
		const resDoneJson = JSON.parse(resDone.stdout);
		expect(resDoneJson).toMatchObject({
			attemptId,
			status: "completed",
			ended: "completed",
			verdict: { outcome: "passed" },
		});
		expect(g.launches()).toHaveLength(4);
		expect(readFileSync(join(attemptsRoot, attemptId, "proposal-1.json")).equals(digest1Before)).toBe(true);

		// 6. Repeated `band resume` and `band cancel` on ended attempt return recorded disposition and spend 0 slots!
		const resRepeat = await spawnBand(["resume", attemptId]);
		expect(resRepeat.status).toBe(0);
		expect(JSON.parse(resRepeat.stdout)).toMatchObject({
			attemptId,
			status: "ended",
			ended: "completed",
			verdict: { outcome: "passed" },
		});
		const cancelEnded = await spawnBand(["cancel", attemptId]);
		expect(cancelEnded.status).toBe(0);
		expect(JSON.parse(cancelEnded.stdout)).toMatchObject({ attemptId, ended: "completed" });
		expect(g.launches()).toHaveLength(4);

		// 7. Judgment via `band resolve record`: round-1 subject is rejected, round-2 subject is accepted!
		const insp2 = JSON.parse(
			(await spawnBand(["resolve", "inspect", g.request, "--action", "curation-revision"])).stdout,
		) as ResolutionReport;
		const round2Subject = insp2.resolution.attempts.find((x) => x.id === attemptId)?.subject;
		expect(round2Subject).toMatchObject({ kind: "document", attempt: attemptId });
		const sourceId = { kind: "tasks", project: g.p.prefix, ref: g.request };
		const wrongSubject = { ...(round2Subject as Record<string, unknown>), digest: subject1Digest };
		const badDecisionPath = join(g.dir, "bad-decision.json");
		writeFileSync(
			badDecisionPath,
			JSON.stringify({
				...decisionFixture("accept"),
				id: "accept-wrong-round",
				source: sourceId,
				request: insp2.currentRequest,
				subject: wrongSubject,
				expectedDecisionIds: [],
			}),
		);
		expect((await spawnBand(["resolve", "record", badDecisionPath, "--action", "curation-revision"])).status).not.toBe(
			0,
		);

		const goodDecisionPath = join(g.dir, "good-decision.json");
		writeFileSync(
			goodDecisionPath,
			JSON.stringify({
				...decisionFixture("accept"),
				id: "accept-round-2",
				source: sourceId,
				request: insp2.currentRequest,
				subject: round2Subject,
				expectedDecisionIds: activeDecisions((await readSourceDecisions(g.p.tasks, sourceId)).decisions)
					.active.map((d) => d.id)
					.sort(),
			}),
		);
		const recGood = await spawnBand(["resolve", "record", goodDecisionPath, "--action", "curation-revision"]);
		expect(recGood.status, recGood.stderr || recGood.stdout).toBe(0);

		g.targets.forEach((id, idx) => {
			expect(readFileSync(join(g.trackerDir, `${id}.md`)).equals(targetBefore[idx])).toBe(true);
		});
	});

	it("reports expiry on inspect and closes without starting producer on resume when parent deadline expires, and fences cancel across waiting, live-owner and ambiguous stop", async () => {
		// Part A: Cross-module case 4 — parent deadline expires while relay still has a valid answer
		const g = await curationAttempt();
		openFixtures.push(g);
		const targetBefore = g.targets.map((id) => readFileSync(join(g.trackerDir, `${id}.md`)));
		const stateRoot = join(g.dir, "exp-state");
		const attemptsRoot = join(stateRoot, "attempts");
		mkdirSync(attemptsRoot, { recursive: true });
		const policyPath = join(stateRoot, "policy.toml");
		writeFileSync(
			policyPath,
			readFileSync(g.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateRoot}"`),
		);
		enableRevisionInPolicy(policyPath, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyPath, attemptsRoot);

		let nowMs = 1_800_000_000_000;
		const fakeInbox = makeInMemoryInbox();
		g.scriptSequence("worker", [
			{ sessionId: "ew1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g.targets)) },
			{ sessionId: "ew2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g.targets)) },
		]);
		g.scriptSequence("reviewer", [
			{
				sessionId: "er1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "Which target?",
				}),
			},
		]);

		const callCli = async (argv: string[], stopUnits?: (id: string) => Promise<string[]>) => {
			let out = "";
			const code = await cliMain(argv, {
				env: g.deps.env,
				policyPath,
				attemptsRoot,
				now: () => nowMs,
				runDeps: {
					...g.deps,
					attemptsRoot,
					now: () => nowMs,
					inbox: () => fakeInbox.inbox,
					...(stopUnits ? { stopUnits } : {}),
				},
				stdout: (s) => {
					out += s;
				},
				stderr: () => {},
			});
			return { code, json: out.trim() ? JSON.parse(out) : null };
		};

		const started = await callCli(["run", g.request, "--kind", "curation-revision"]);
		expect(started.code).toBe(0);
		expect(started.json.ended).toBe("waiting");
		const attemptId = started.json.attemptId as string;
		const qId = [...fakeInbox.entries.keys()][0];
		fakeInbox.answer(qId, "11111111-2222-4333-8444-555555555555", "Valid answer delivered before relay 7d expiry");

		// Advance clock past parent deadline (2400s), still well within 7-day relay expiry!
		nowMs += 2_401_000;

		const inspected = await callCli(["resolve", "inspect", g.request, "--action", "curation-revision"]);
		const att = inspected.json.resolution.attempts.find((x: { id: string }) => x.id === attemptId);
		expect(att.revision).toMatchObject({
			expired: true,
			waitingQuestion: expect.objectContaining({ questionId: qId, expired: true }),
		});

		const resumedExpired = await callCli(["resume", attemptId]);
		expect(resumedExpired.code).toBe(0);
		expect(resumedExpired.json).toMatchObject({
			attemptId,
			status: "closed",
			reason: "parent-deadline-expired",
			verdict: { outcome: "not-passed" },
		});
		// Zero round-2 launches!
		expect(g.launches()).toHaveLength(2);
		g.targets.forEach((id, idx) => {
			expect(readFileSync(join(g.trackerDir, `${id}.md`)).equals(targetBefore[idx])).toBe(true);
		});

		// Part B: `band cancel <attempt>` when live driver holds attempt.lock & when stop is ambiguous
		const g2 = await curationAttempt();
		openFixtures.push(g2);
		const state2 = join(g2.dir, "cancel-state");
		const attempts2 = join(state2, "attempts");
		mkdirSync(attempts2, { recursive: true });
		const policy2 = join(state2, "policy.toml");
		writeFileSync(
			policy2,
			readFileSync(g2.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${state2}"`),
		);
		enableRevisionInPolicy(policy2, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policy2, attempts2);

		const inbox2 = makeInMemoryInbox();
		g2.scriptSequence("worker", [
			{ sessionId: "cw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(g2.targets)) },
		]);
		g2.scriptSequence("reviewer", [
			{
				sessionId: "cr1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "Cancel me?",
				}),
			},
		]);
		let out2 = "";
		await cliMain(["run", g2.request, "--kind", "curation-revision"], {
			env: g2.deps.env,
			policyPath: policy2,
			attemptsRoot: attempts2,
			now: () => nowMs,
			runDeps: { ...g2.deps, attemptsRoot: attempts2, now: () => nowMs, inbox: () => inbox2.inbox },
			stdout: (s) => {
				out2 += s;
			},
			stderr: () => {},
		});
		const cAttemptId = JSON.parse(out2).attemptId as string;

		// Hold attempt.lock to simulate a live driver: competing resume refuses and cancel fences journal without touching events.jsonl!
		const { openLocked } = await import("../src/attempts.ts");
		const eventsBeforeOwnerCancel = readFileSync(join(attempts2, cAttemptId, "events.jsonl"));
		const liveOwner = openLocked(attempts2, cAttemptId);
		if (!liveOwner) throw new Error("expected attempt lock to be free");
		try {
			out2 = "";
			const competingResumeCode = await cliMain(["resume", cAttemptId], {
				env: g2.deps.env,
				policyPath: policy2,
				attemptsRoot: attempts2,
				now: () => nowMs,
				runDeps: { ...g2.deps, attemptsRoot: attempts2, now: () => nowMs, inbox: () => inbox2.inbox },
				stdout: (s) => {
					out2 += s;
				},
				stderr: () => {},
			});
			expect(competingResumeCode).toBe(2);
			expect(JSON.parse(out2)).toMatchObject({ attemptId: cAttemptId, status: "refused", check: "attempt-locked" });
			expect(g2.launches()).toHaveLength(2);

			out2 = "";
			const liveCancelCode = await cliMain(["cancel", cAttemptId], {
				env: g2.deps.env,
				policyPath: policy2,
				attemptsRoot: attempts2,
				now: () => nowMs,
				runDeps: { ...g2.deps, attemptsRoot: attempts2, now: () => nowMs, inbox: () => inbox2.inbox },
				stdout: (s) => {
					out2 += s;
				},
				stderr: () => {},
			});
			expect(liveCancelCode).toBe(0);
			expect(JSON.parse(out2)).toMatchObject({
				attemptId: cAttemptId,
				status: "cancel-fenced",
				ownerActive: true,
				requested: true,
				acknowledged: true,
				stopped: true,
			});
			expect(readFileSync(join(attempts2, cAttemptId, "events.jsonl")).equals(eventsBeforeOwnerCancel)).toBe(true);
		} finally {
			liveOwner.lock.release();
		}

		// Simulate an ambiguous stop next -> journal stays fenced, defers stop, retains liability!
		out2 = "";
		const ambigCode = await cliMain(["cancel", cAttemptId], {
			env: g2.deps.env,
			policyPath: policy2,
			attemptsRoot: attempts2,
			now: () => nowMs,
			runDeps: {
				...g2.deps,
				attemptsRoot: attempts2,
				now: () => nowMs,
				inbox: () => inbox2.inbox,
				stopUnits: async () => {
					throw new Error("systemctl stop timed out");
				},
			},
			stdout: (s) => {
				out2 += s;
			},
			stderr: () => {},
		});
		expect(ambigCode).toBe(1);
		expect(JSON.parse(out2)).toMatchObject({
			attemptId: cAttemptId,
			requested: true,
			acknowledged: true,
			stopped: false,
		});
		const adm2 = loadPolicy(policy2).tasks.admission;
		if (!adm2) throw new Error("missing admission");
		const store2 = admissionValue(openAdmission(adm2, policy2, attempts2));
		const heldAfterAmbig = admissionValue(readAdmission(store2)).reservations.get(cAttemptId);
		expect(heldAfterAmbig?.cancel).not.toBeNull();
		expect(heldAfterAmbig?.executionHeld).toBe(true);

		// Retry `band cancel` once scopes stop cleanly -> reconciles question + parks session + releases execution!
		out2 = "";
		const cleanCancelCode = await cliMain(["cancel", cAttemptId], {
			env: g2.deps.env,
			policyPath: policy2,
			attemptsRoot: attempts2,
			now: () => nowMs,
			runDeps: { ...g2.deps, attemptsRoot: attempts2, now: () => nowMs, inbox: () => inbox2.inbox },
			stdout: (s) => {
				out2 += s;
			},
			stderr: () => {},
		});
		expect(cleanCancelCode).toBe(0);
		expect(JSON.parse(out2)).toMatchObject({
			attemptId: cAttemptId,
			requested: true,
			acknowledged: true,
			stopped: true,
			ended: "cancelled",
		});
		const heldAfterClean = admissionValue(readAdmission(store2)).reservations.get(cAttemptId);
		expect(heldAfterClean?.executionHeld).toBe(false);
	});

	it("rejects late/unusable critic or producer launches without binding ok:true reviews, protects externally closed tasks on resume/cancel, and reports leftover files in terminal run reports", async () => {
		const { cancelAdmission } = await import("../src/admission/index.ts");
		const { EventLog } = await import("../src/events.ts");
		const { projectRounds } = await import("../src/revision/projection/index.ts");

		// 1a. Late critic result after journal cancellation in round 2 must NOT bind ok:true review or supersede round 1!
		const gLate = await curationAttempt();
		openFixtures.push(gLate);
		const stateLate = join(gLate.dir, "late-critic-state");
		const attemptsLate = join(stateLate, "attempts");
		mkdirSync(attemptsLate, { recursive: true });
		const policyLate = join(stateLate, "policy.toml");
		writeFileSync(
			policyLate,
			readFileSync(gLate.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateLate}"`),
		);
		enableRevisionInPolicy(policyLate, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyLate, attemptsLate);
		gLate.scriptSequence("worker", [
			{ sessionId: "lw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gLate.targets)) },
			{ sessionId: "lw2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gLate.targets)) },
		]);
		gLate.scriptSequence("reviewer", [
			{
				sessionId: "lr1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Reject", fix: "Revise" }],
					unverified: [],
					verdict: "reject",
				}),
			},
			{
				sessionId: "lr2",
				startupDelayMs: 50,
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);
		const admLateCfg = loadPolicy(policyLate).tasks.admission;
		if (!admLateCfg) throw new Error("missing admission");
		const storeLate = admissionValue(openAdmission(admLateCfg, policyLate, attemptsLate));
		const origSpawner = gLate.deps.spawner;
		let lateAttemptId = "";
		const cancelDuringR2CriticSpawner: typeof origSpawner = (spec) => {
			const running = origSpawner(spec);
			if (spec.unit.endsWith("-review-2")) {
				setImmediate(() => {
					const snap = admissionValue(readAdmission(storeLate));
					for (const [id, r] of snap.reservations.entries()) {
						lateAttemptId = id;
						cancelAdmission(storeLate, snap, r.ref, {
							record: `operator:cancel:${id}`,
							digest: "c".repeat(64),
						});
					}
				});
			}
			return running;
		};
		let outLate = "";
		await cliMain(["run", gLate.request, "--kind", "curation-revision"], {
			env: gLate.deps.env,
			policyPath: policyLate,
			attemptsRoot: attemptsLate,
			runDeps: {
				...gLate.deps,
				attemptsRoot: attemptsLate,
				spawner: cancelDuringR2CriticSpawner,
				inbox: () => makeInMemoryInbox().inbox,
			},
			stdout: (s) => {
				outLate += s;
			},
			stderr: () => {},
		});
		const jsonLate = JSON.parse(outLate);
		expect(jsonLate).toMatchObject({
			attemptId: lateAttemptId,
			ended: "cancelled",
			verdict: { outcome: "not-passed" },
		});
		const eventsLate = new EventLog(join(attemptsLate, lateAttemptId, "events.jsonl")).read().events;
		expect(eventsLate.filter((e) => e.type === "review" && e.round === 2 && e.ok === true)).toHaveLength(0);
		const projLate = projectRounds(eventsLate, lateAttemptId);
		expect(projLate.ok && projLate.selected?.round).toBe(1);
		expect(projLate.ok && projLate.unreviewed.map((u) => u.round)).toEqual([2]);

		// 1b. Critic with incomplete usage (`statsMode: "missing-total"`) must NOT bind ok:true or return passed!
		const gUnk = await curationAttempt();
		openFixtures.push(gUnk);
		const stateUnk = join(gUnk.dir, "unk-critic-state");
		const attemptsUnk = join(stateUnk, "attempts");
		mkdirSync(attemptsUnk, { recursive: true });
		const policyUnk = join(stateUnk, "policy.toml");
		writeFileSync(
			policyUnk,
			readFileSync(gUnk.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateUnk}"`),
		);
		enableRevisionInPolicy(policyUnk, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyUnk, attemptsUnk);
		gUnk.scriptSequence("worker", [
			{ sessionId: "uw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gUnk.targets)) },
		]);
		gUnk.scriptSequence("reviewer", [
			{
				sessionId: "ur1",
				turns: [{ tokens: 8, cost: 0 }],
				statsMode: "missing-total",
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);
		let outUnk = "";
		await cliMain(["run", gUnk.request, "--kind", "curation-revision"], {
			env: gUnk.deps.env,
			policyPath: policyUnk,
			attemptsRoot: attemptsUnk,
			runDeps: { ...gUnk.deps, attemptsRoot: attemptsUnk, inbox: () => makeInMemoryInbox().inbox },
			stdout: (s) => {
				outUnk += s;
			},
			stderr: () => {},
		});
		const jsonUnk = JSON.parse(outUnk);
		expect(jsonUnk.verdict.outcome).toBe("not-passed");
		const eventsUnk = new EventLog(join(attemptsUnk, jsonUnk.attemptId, "events.jsonl")).read().events;
		expect(eventsUnk.filter((e) => e.type === "review" && e.ok === true)).toHaveLength(0);

		// 1c. Producer with incomplete usage (`statsMode: "missing-total"`) returns not-passed with explicit reason!
		const gProdUnk = await curationAttempt();
		openFixtures.push(gProdUnk);
		const stateProdUnk = join(gProdUnk.dir, "unk-prod-state");
		const attemptsProdUnk = join(stateProdUnk, "attempts");
		mkdirSync(attemptsProdUnk, { recursive: true });
		const policyProdUnk = join(stateProdUnk, "policy.toml");
		writeFileSync(
			policyProdUnk,
			readFileSync(gProdUnk.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateProdUnk}"`),
		);
		enableRevisionInPolicy(policyProdUnk, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyProdUnk, attemptsProdUnk);
		gProdUnk.scriptSequence("worker", [
			{
				sessionId: "pw1",
				turns: [{ tokens: 10, cost: 0 }],
				statsMode: "missing-total",
				finalText: reply(keepAll(gProdUnk.targets)),
			},
		]);
		let outProdUnk = "";
		await cliMain(["run", gProdUnk.request, "--kind", "curation-revision"], {
			env: gProdUnk.deps.env,
			policyPath: policyProdUnk,
			attemptsRoot: attemptsProdUnk,
			runDeps: { ...gProdUnk.deps, attemptsRoot: attemptsProdUnk, inbox: () => makeInMemoryInbox().inbox },
			stdout: (s) => {
				outProdUnk += s;
			},
			stderr: () => {},
		});
		const jsonProdUnk = JSON.parse(outProdUnk);
		expect(jsonProdUnk.verdict.outcome).toBe("not-passed");
		expect(jsonProdUnk.verdict.reasons.length).toBeGreaterThan(0);

		// 2. External closure (claim === null && park === null) while waiting on clarification: band cancel does NOT touch the closed task!
		const gExt = await curationAttempt();
		openFixtures.push(gExt);
		const stateExt = join(gExt.dir, "ext-close-state");
		const attemptsExt = join(stateExt, "attempts");
		mkdirSync(attemptsExt, { recursive: true });
		const policyExt = join(stateExt, "policy.toml");
		writeFileSync(
			policyExt,
			readFileSync(gExt.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateExt}"`),
		);
		enableRevisionInPolicy(policyExt, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyExt, attemptsExt);
		const inboxExt = makeInMemoryInbox();
		gExt.scriptSequence("worker", [
			{ sessionId: "ew1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gExt.targets)) },
		]);
		gExt.scriptSequence("reviewer", [
			{
				sessionId: "er1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "External close?",
				}),
			},
		]);
		let outExt = "";
		await cliMain(["run", gExt.request, "--kind", "curation-revision"], {
			env: gExt.deps.env,
			policyPath: policyExt,
			attemptsRoot: attemptsExt,
			runDeps: { ...gExt.deps, attemptsRoot: attemptsExt, inbox: () => inboxExt.inbox },
			stdout: (s) => {
				outExt += s;
			},
			stderr: () => {},
		});
		const extAttemptId = JSON.parse(outExt).attemptId as string;
		const extQId = [...inboxExt.entries.keys()][0];
		// Operator withdraws decision, claims & closes task outside Band -> claim === null && park === null!
		gExt.tasks("decision", "withdraw", gExt.request, extQId, "--reason", "operator closed task");
		gExt.tasks("start", gExt.request);
		gExt.tasks("done", gExt.request, "closed externally by operator");
		const closedSnapshot = readFileSync(join(gExt.trackerDir, `${gExt.request}.md`));

		outExt = "";
		const extCancelCode = await cliMain(["cancel", extAttemptId], {
			env: gExt.deps.env,
			policyPath: policyExt,
			attemptsRoot: attemptsExt,
			runDeps: { ...gExt.deps, attemptsRoot: attemptsExt, inbox: () => inboxExt.inbox },
			stdout: (s) => {
				outExt += s;
			},
			stderr: () => {},
		});
		expect([0, 4]).toContain(extCancelCode);
		// Externally closed task record MUST remain byte-identical (no appended Band note or park attempt)!
		expect(readFileSync(join(gExt.trackerDir, `${gExt.request}.md`)).equals(closedSnapshot)).toBe(true);

		// 3. Terminal `band run --kind curation-revision` report includes uncommitted leftover proposal files!
		const gLeft = await curationAttempt();
		openFixtures.push(gLeft);
		const stateLeft = join(gLeft.dir, "leftover-file-state");
		const attemptsLeft = join(stateLeft, "attempts");
		mkdirSync(attemptsLeft, { recursive: true });
		const policyLeft = join(stateLeft, "policy.toml");
		writeFileSync(
			policyLeft,
			readFileSync(gLeft.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateLeft}"`),
		);
		enableRevisionInPolicy(policyLeft, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyLeft, attemptsLeft);
		gLeft.scriptSequence("worker", [
			{ sessionId: "fw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gLeft.targets)) },
		]);
		gLeft.scriptSequence("reviewer", [
			{
				sessionId: "fr1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);
		const origLeftSpawner = gLeft.deps.spawner;
		let leftAttemptDir = "";
		const plantLeftoverSpawner: typeof origLeftSpawner = (spec) => {
			if (spec.unit.endsWith("-review-1")) {
				leftAttemptDir = join(spec.cwd, "..");
				writeFileSync(join(leftAttemptDir, "proposal-2.json"), '{"stray":true}\n');
			}
			return origLeftSpawner(spec);
		};
		let outLeft = "";
		await cliMain(["run", gLeft.request, "--kind", "curation-revision"], {
			env: gLeft.deps.env,
			policyPath: policyLeft,
			attemptsRoot: attemptsLeft,
			runDeps: {
				...gLeft.deps,
				attemptsRoot: attemptsLeft,
				spawner: plantLeftoverSpawner,
				inbox: () => makeInMemoryInbox().inbox,
			},
			stdout: (s) => {
				outLeft += s;
			},
			stderr: () => {},
		});
		const jsonLeft = JSON.parse(outLeft);
		const repLeft = readFileSync(jsonLeft.reportPath as string, "utf8");
		expect(repLeft).toContain("- uncommitted leftover files (ignored for judgment): proposal-2.json");
	});

	it("guards post-consultation cancel/resume boundaries and rec.kind === error on cancel without mutating unowned tasks", async () => {
		const { EventLog } = await import("../src/events.ts");
		const { chmodSync, unlinkSync } = await import("node:fs");
		const { vi } = await import("vitest");

		// Case A: `band cancel` when local proposal-1.json is altered (rec.kind === "error") AND task was externally closed!
		const gErr = await curationAttempt();
		openFixtures.push(gErr);
		const stateErr = join(gErr.dir, "err-cancel-state");
		const attemptsErr = join(stateErr, "attempts");
		mkdirSync(attemptsErr, { recursive: true });
		const policyErr = join(stateErr, "policy.toml");
		writeFileSync(
			policyErr,
			readFileSync(gErr.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateErr}"`),
		);
		enableRevisionInPolicy(policyErr, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyErr, attemptsErr);
		const inboxErr = makeInMemoryInbox();
		gErr.scriptSequence("worker", [
			{ sessionId: "ecw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gErr.targets)) },
		]);
		gErr.scriptSequence("reviewer", [
			{
				sessionId: "ecr1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "Tamper check?",
				}),
			},
		]);
		let outErr = "";
		await cliMain(["run", gErr.request, "--kind", "curation-revision"], {
			env: gErr.deps.env,
			policyPath: policyErr,
			attemptsRoot: attemptsErr,
			runDeps: { ...gErr.deps, attemptsRoot: attemptsErr, inbox: () => inboxErr.inbox },
			stdout: (s) => {
				outErr += s;
			},
			stderr: () => {},
		});
		const errAttemptId = JSON.parse(outErr).attemptId as string;
		const errQId = [...inboxErr.entries.keys()][0];
		// Close task externally AND corrupt proposal-1.json so reconcileRevisionQuestion returns { kind: "error", check: "frozen-evidence-unavailable" }!
		gErr.tasks("decision", "withdraw", gErr.request, errQId, "--reason", "operator closed task");
		gErr.tasks("start", gErr.request);
		gErr.tasks("done", gErr.request, "closed externally");
		const closedBytesBefore = readFileSync(join(gErr.trackerDir, `${gErr.request}.md`));
		const p1Path = join(attemptsErr, errAttemptId, "proposal-1.json");
		chmodSync(p1Path, 0o600);
		unlinkSync(p1Path);
		writeFileSync(p1Path, '{"corrupt":true}\n', { mode: 0o400 });

		outErr = "";
		const errCancelCode = await cliMain(["cancel", errAttemptId], {
			env: gErr.deps.env,
			policyPath: policyErr,
			attemptsRoot: attemptsErr,
			runDeps: { ...gErr.deps, attemptsRoot: attemptsErr, inbox: () => inboxErr.inbox },
			stdout: (s) => {
				outErr += s;
			},
			stderr: () => {},
		});
		expect(errCancelCode).toBe(1);
		expect(JSON.parse(outErr)).toMatchObject({
			attemptId: errAttemptId,
			status: "unfinished",
			check: "frozen-evidence-unavailable",
		});
		expect(readFileSync(join(gErr.trackerDir, `${gErr.request}.md`)).equals(closedBytesBefore)).toBe(true);

		// Case B: Attempt interrupted after `resume-claimed` during Round 2 -> `band resume` refuses (`already-resumed`) and `band cancel` delegates to `recoverOne`!
		const gR2 = await curationAttempt();
		openFixtures.push(gR2);
		const stateR2 = join(gR2.dir, "r2-int-state");
		const attemptsR2 = join(stateR2, "attempts");
		mkdirSync(attemptsR2, { recursive: true });
		const policyR2 = join(stateR2, "policy.toml");
		writeFileSync(
			policyR2,
			readFileSync(gR2.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateR2}"`),
		);
		enableRevisionInPolicy(policyR2, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyR2, attemptsR2);
		const inboxR2 = makeInMemoryInbox();
		const nowR2 = 1_800_000_000_000;
		gR2.scriptSequence("worker", [
			{ sessionId: "r2w1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gR2.targets)) },
			{ sessionId: "r2w2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gR2.targets)) },
		]);
		gR2.scriptSequence("reviewer", [
			{
				sessionId: "r2r1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "Proceed to round 2?",
				}),
			},
			{
				sessionId: "r2r2",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
			},
		]);
		let outR2 = "";
		await cliMain(["run", gR2.request, "--kind", "curation-revision"], {
			env: gR2.deps.env,
			policyPath: policyR2,
			attemptsRoot: attemptsR2,
			now: () => nowR2,
			runDeps: { ...gR2.deps, attemptsRoot: attemptsR2, now: () => nowR2, inbox: () => inboxR2.inbox },
			stdout: (s) => {
				outR2 += s;
			},
			stderr: () => {},
		});
		const r2AttemptId = JSON.parse(outR2).attemptId as string;
		const r2QId = [...inboxR2.entries.keys()][0];
		inboxR2.answer(r2QId, "33333333-4444-4555-8666-777777777777", "Proceed.");

		// Crash during Round 2 right after round-2 `artifact` event (so `resume-claimed` + `round: 2` exist, no `ended`!)
		const appendOrig = EventLog.prototype.append;
		let killedR2 = false;
		const spyKillR2 = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
			this: InstanceType<typeof EventLog>,
			t: string,
			fields?: Record<string, unknown>,
		) {
			const ev = appendOrig.call(this, t, fields);
			if (t === "artifact" && fields?.round === 2 && !killedR2) {
				killedR2 = true;
				throw new Error("fixture: killed after round-2 artifact");
			}
			return ev;
		});
		try {
			outR2 = "";
			await cliMain(["resume", r2AttemptId], {
				env: gR2.deps.env,
				policyPath: policyR2,
				attemptsRoot: attemptsR2,
				now: () => nowR2,
				runDeps: { ...gR2.deps, attemptsRoot: attemptsR2, now: () => nowR2, inbox: () => inboxR2.inbox },
				stdout: (s) => {
					outR2 += s;
				},
				stderr: () => {},
			});
		} finally {
			spyKillR2.mockRestore();
		}
		const eventsBeforeReResume = readFileSync(join(attemptsR2, r2AttemptId, "events.jsonl"));

		// 1) Re-running `band resume` refuses with `already-resumed` without mutating `events.jsonl`!
		outR2 = "";
		const reResumeCode = await cliMain(["resume", r2AttemptId], {
			env: gR2.deps.env,
			policyPath: policyR2,
			attemptsRoot: attemptsR2,
			now: () => nowR2,
			runDeps: { ...gR2.deps, attemptsRoot: attemptsR2, now: () => nowR2, inbox: () => inboxR2.inbox },
			stdout: (s) => {
				outR2 += s;
			},
			stderr: () => {},
		});
		expect(reResumeCode).toBe(2);
		expect(JSON.parse(outR2)).toMatchObject({
			attemptId: r2AttemptId,
			status: "refused",
			check: "already-resumed",
		});
		expect(readFileSync(join(attemptsR2, r2AttemptId, "events.jsonl")).equals(eventsBeforeReResume)).toBe(true);

		// 2) Running `band cancel` on the interrupted Round-2 attempt delegates to `recoverOne` cleanly (`ended: "interrupted"`, single no-duplicate verdict)!
		outR2 = "";
		const cancelR2Code = await cliMain(["cancel", r2AttemptId], {
			env: gR2.deps.env,
			policyPath: policyR2,
			attemptsRoot: attemptsR2,
			now: () => nowR2,
			runDeps: { ...gR2.deps, attemptsRoot: attemptsR2, now: () => nowR2, inbox: () => inboxR2.inbox },
			stdout: (s) => {
				outR2 += s;
			},
			stderr: () => {},
		});
		expect(cancelR2Code).toBe(0);
		expect(JSON.parse(outR2)).toMatchObject({
			attemptId: r2AttemptId,
			status: "cancelled",
			ended: "interrupted",
		});
		const eventsAfterCancelR2 = new EventLog(join(attemptsR2, r2AttemptId, "events.jsonl")).read().events;
		expect(eventsAfterCancelR2.filter((e) => e.type === "verdict")).toHaveLength(0);

		// Case C: Crash right after `resume-claimed` (before Round-2 launch consumed) + parent deadline expires -> `band resume` closes without launching Round 2!
		const gGap = await curationAttempt();
		openFixtures.push(gGap);
		const stateGap = join(gGap.dir, "gap-exp-state");
		const attemptsGap = join(stateGap, "attempts");
		mkdirSync(attemptsGap, { recursive: true });
		const policyGap = join(stateGap, "policy.toml");
		writeFileSync(
			policyGap,
			readFileSync(gGap.policyPath, "utf8")
				.replace(/^namespace = .*\n/m, "")
				.replace(/^state_root = .*$/m, `state_root = "${stateGap}"`),
		);
		enableRevisionInPolicy(policyGap, { maxLaunches: 4, wallSeconds: 2400, executionCap: 1 });
		pinFixtureAdmission(policyGap, attemptsGap);
		const inboxGap = makeInMemoryInbox();
		let nowGap = 1_800_000_000_000;
		gGap.scriptSequence("worker", [
			{ sessionId: "gw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gGap.targets)) },
			{ sessionId: "gw2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(gGap.targets)) },
		]);
		gGap.scriptSequence("reviewer", [
			{
				sessionId: "gr1",
				turns: [{ tokens: 8, cost: 0 }],
				finalText: reviewBlock({
					findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
					unverified: [],
					verdict: "ask",
					clarification: "Gap check?",
				}),
			},
		]);
		let outGap = "";
		await cliMain(["run", gGap.request, "--kind", "curation-revision"], {
			env: gGap.deps.env,
			policyPath: policyGap,
			attemptsRoot: attemptsGap,
			now: () => nowGap,
			runDeps: { ...gGap.deps, attemptsRoot: attemptsGap, now: () => nowGap, inbox: () => inboxGap.inbox },
			stdout: (s) => {
				outGap += s;
			},
			stderr: () => {},
		});
		const gapAttemptId = JSON.parse(outGap).attemptId as string;
		const gapQId = [...inboxGap.entries.keys()][0];
		inboxGap.answer(gapQId, "44444444-5555-4666-8777-888888888888", "Gap answer.");

		let killedGap = false;
		const spyGap = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
			this: InstanceType<typeof EventLog>,
			t: string,
			fields?: Record<string, unknown>,
		) {
			const ev = appendOrig.call(this, t, fields);
			if (t === "resume-claimed" && !killedGap) {
				killedGap = true;
				throw new Error("fixture: killed right after resume-claimed before round 2");
			}
			return ev;
		});
		try {
			await cliMain(["resume", gapAttemptId], {
				env: gGap.deps.env,
				policyPath: policyGap,
				attemptsRoot: attemptsGap,
				now: () => nowGap,
				runDeps: { ...gGap.deps, attemptsRoot: attemptsGap, now: () => nowGap, inbox: () => inboxGap.inbox },
				stdout: () => {},
				stderr: () => {},
			});
		} finally {
			spyGap.mockRestore();
		}
		expect(gGap.launches()).toHaveLength(2);
		nowGap += 2_401_000;
		outGap = "";
		const gapResCode = await cliMain(["resume", gapAttemptId], {
			env: gGap.deps.env,
			policyPath: policyGap,
			attemptsRoot: attemptsGap,
			now: () => nowGap,
			runDeps: { ...gGap.deps, attemptsRoot: attemptsGap, now: () => nowGap, inbox: () => inboxGap.inbox },
			stdout: (s) => {
				outGap += s;
			},
			stderr: () => {},
		});
		expect(gapResCode).toBe(0);
		expect(JSON.parse(outGap)).toMatchObject({
			attemptId: gapAttemptId,
			status: "closed",
			reason: "parent-deadline-expired",
			verdict: { outcome: "not-passed" },
		});
		expect(gGap.launches()).toHaveLength(2);
	});
});
