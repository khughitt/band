import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { observeClaimEffect } from "../src/adapters/tasks/claim.ts";
import { recoverTask } from "../src/adapters/tasks/recover.ts";
import {
	type AdmissionStore,
	admissionValue,
	initAdmission,
	openAdmission,
	readAdmission,
	reserveAdmission,
	resumePublication,
	revisionUnitName,
	startPublication,
} from "../src/admission/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { type ModelPolicy, loadPolicy } from "../src/config.ts";
import type { InboxEntry, RevisionInbox } from "../src/conversation/inbox.ts";
import { QUESTION_LIFETIME_MS, type relayQuestion } from "../src/conversation/question.ts";
import { freezeInput, proposalDocument } from "../src/curation/index.ts";
import { sealFile } from "../src/document.ts";
import { bandEnv } from "../src/environment.ts";
import type { RevisionGrant } from "../src/grant.ts";
import { ulid } from "../src/ids.ts";
import { canonicalJson } from "../src/request.ts";
import { settleUnderItem } from "../src/reservation-recovery.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import { publishRevisionQuestion, reconcileRevisionQuestion } from "../src/revision/index.ts";
import { reviewEventDigest } from "../src/revision/projection/index.ts";
import { TASKS_BIN, type TestProject, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type StoredInbox = {
	message: ReturnType<typeof relayQuestion>;
	state: "pending" | "answered" | "consumed" | "withdrawn" | "expired";
	deferred: boolean;
	answer: {
		answerId: string;
		outcome: "answered" | "declined";
		values: unknown;
		artifactRevision?: string | null;
	} | null;
};

function makeFakeInbox() {
	const entries = new Map<string, StoredInbox>();
	const calls: { op: string; id: string }[] = [];
	let unavailable = false;
	let failNextAsk = false;
	let failNextWithdraw = false;

	const toView = (e: StoredInbox): InboxEntry => ({
		state: e.state,
		answer: e.answer,
	});

	const inbox: RevisionInbox = {
		async ask(message) {
			calls.push({ op: "ask", id: message.id });
			if (unavailable || failNextAsk) {
				failNextAsk = false;
				throw new Error("relay inbox unavailable");
			}
			const existing = entries.get(message.id);
			if (existing) {
				if (canonicalJson(existing.message) !== canonicalJson(message))
					throw new Error("ID_CONFLICT: question payload changed on retry");
				return toView(existing);
			}
			const created: StoredInbox = { message, state: "pending", deferred: false, answer: null };
			entries.set(message.id, created);
			return toView(created);
		},
		async show(id) {
			calls.push({ op: "show", id });
			if (unavailable) throw new Error("relay inbox unavailable");
			const e = entries.get(id);
			return e ? toView(e) : null;
		},
		async take(id) {
			calls.push({ op: "take", id });
			if (unavailable) throw new Error("relay inbox unavailable");
			const e = entries.get(id);
			if (!e) return null;
			if (e.state === "consumed") return toView(e);
			if (e.state !== "answered") throw new Error(`NOT_ANSWERED: state is ${e.state}`);
			e.state = "consumed";
			return toView(e);
		},
		async withdraw(id) {
			calls.push({ op: "withdraw", id });
			if (unavailable || failNextWithdraw) {
				failNextWithdraw = false;
				throw new Error("relay inbox unavailable");
			}
			const e = entries.get(id);
			if (!e) return null;
			if (e.state === "pending") e.state = "withdrawn";
			return toView(e);
		},
	};

	return {
		inbox,
		entries,
		calls,
		setUnavailable(v: boolean) {
			unavailable = v;
		},
		failAskOnce() {
			failNextAsk = true;
		},
		failWithdrawOnce() {
			failNextWithdraw = true;
		},
		defer(id: string) {
			const e = entries.get(id);
			if (!e || e.state !== "pending") throw new Error("missing pending entry");
			e.deferred = true;
		},
		answer(id: string, answerId: string, text: string, artifactRevision?: string | null) {
			const e = entries.get(id);
			if (!e) throw new Error("missing entry");
			e.state = "answered";
			e.answer = {
				answerId,
				outcome: "answered",
				values: { clarification: { type: "text", text } },
				...(artifactRevision === undefined
					? { artifactRevision: e.message.body.artifact?.revision ?? null }
					: { artifactRevision }),
			};
		},
		decline(id: string, answerId: string) {
			const e = entries.get(id);
			if (!e) throw new Error("missing entry");
			e.state = "answered";
			e.answer = {
				answerId,
				outcome: "declined",
				values: {},
				artifactRevision: e.message.body.artifact?.revision ?? null,
			};
		},
		withdrawByUser(id: string) {
			const e = entries.get(id);
			if (!e) throw new Error("missing entry");
			e.state = "withdrawn";
		},
		expire(id: string) {
			const e = entries.get(id);
			if (!e) throw new Error("missing entry");
			e.state = "expired";
		},
		prune(id: string) {
			entries.delete(id);
		},
	};
}

async function setupConsultationFixture() {
	const p: TestProject = await makeProject();
	const cfgPath = join(p.records, "tasks", ".config.toml");
	writeFileSync(cfgPath, `${readFileSync(cfgPath, "utf8")}\n[git]\ncommit = true\n`);
	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["-C", p.records, "add", "tasks"], { env: p.env });
	execFileSync("git", ["-C", p.records, "commit", "-qm", "enable auto commit"], { env: p.env });

	const targetId = await addTask(p, "Target task to curate", [
		"--process",
		"direct",
		"--size",
		"xs",
		"--complexity",
		"low",
		"--body",
		"Clarify whether this stays open.",
	]);
	const requestBody = `Curate target.\n\nDone: target reviewed.\n\n\`\`\`band-curation\n${JSON.stringify({ schema: 1, targets: [targetId], context: [] })}\n\`\`\`\n`;
	const requestId = await addTask(p, "Curation revision request", [
		"--process",
		"direct",
		"--size",
		"xs",
		"--complexity",
		"low",
		"--body",
		requestBody,
	]);

	const stateRoot = tmpDir("band-consult-state-");
	const attemptsRoot = join(stateRoot, "attempts");
	mkdirSync(attemptsRoot, { recursive: true });
	const policyPath = join(stateRoot, "policy.toml");
	const draftPolicy = `${readFileSync("policy.example.toml", "utf8").replace("review_cap = 1", "review_cap = 2")}\n[sources.tasks.dispatch.admission]\nstate_root = "${stateRoot}"\nexecution_cap = 1\ninteractive_reserve = 0\n`;
	writeFileSync(policyPath, draftPolicy);
	const draftCfg = loadPolicy(policyPath, { bootstrap: true }).tasks.admission;
	if (!draftCfg) throw new Error("missing admission draft");
	const ns = admissionValue(
		initAdmission(draftCfg, policyPath, attemptsRoot, {
			attempts: [],
			history: { record: "fixture", digest: "0".repeat(64) },
			reviewIds: [],
		}),
	);
	writeFileSync(policyPath, `${draftPolicy}namespace = "${ns}"\n`);
	const loadedPolicy = loadPolicy(policyPath);
	const pinnedCfg = loadedPolicy.tasks.admission;
	if (!pinnedCfg) throw new Error("missing pinned admission");
	const admission: AdmissionStore = admissionValue(openAdmission(pinnedCfg, policyPath, attemptsRoot));

	const attemptId = ulid();
	const sessionEnv = { ...p.env, ...bandEnv(p.env, { attemptId, runnerPid: process.pid }) };
	const tasks = p.tasks.withEnv(sessionEnv);
	const source = { kind: "tasks" as const, project: p.prefix, ref: requestId };
	const semanticRequestId = sha(`request:${requestId}:${requestBody}`);
	const nowMs = 1_800_000_000_000;
	const deadlineMs = nowMs + 600_000; // 10 minutes (< 7-day relay lifetime)

	const localModel = (id: string, provider: string, family: string): ModelPolicy => ({
		id,
		family,
		credential: { mode: "none" },
		subscription: false,
		provider: { id: provider, file: "/tmp/p.json", sha256: "b".repeat(64) },
		local: { file: "/tmp/q.json", sha256: "a".repeat(64) },
	});
	const revisionGrant: RevisionGrant = {
		maxRounds: 2,
		consult: "review-clarification",
		questionRoute: "operator-inbox",
		producer: {
			name: "curator",
			role: "Propose smallest change.",
			model: { ...localModel("ollama/qwen3:8b", "ollama", "qwen"), thinking: "off" },
			budget: { usd: 0, tokens: 20, wallSeconds: 60 },
		},
		reviewer: {
			name: "critic",
			role: "Check frozen evidence.",
			model: localModel("ollama/gemma3:12b", "ollama", "gemma"),
			budget: { usd: 0, tokens: 20, wallSeconds: 60 },
		},
		totals: {
			launches: 4,
			maxLaunches: 4,
			tokens: 80,
			tokenCeiling: 100,
			minWallSeconds: 240,
			wallSeconds: 600,
		},
	};
	const sourceBasis = { record: "fixture", digest: "0".repeat(64) };
	const policyDigest = loadedPolicy.digest;
	const kindDigest = "c".repeat(64);
	const grantDigest = "b".repeat(64);

	const a = createAttempt(
		attemptsRoot,
		{
			item: { source: "tasks", ref: requestId, version: { updated: "2026-11-26T00:00:00Z", blob: null } },
			project: p.prefix,
			root: p.root,
			kind: "curation-revision",
			policyDigest,
			admission: {
				namespace: ns,
				sourceBasis,
				kindDigest,
				grantDigest,
			},
			request: {
				id: semanticRequestId,
				kind: {
					name: "curation-revision",
					deliverable: "document",
					format: "curation-proposal/1",
					consult: "review-clarification",
					flow: { procedure: "document-revision/1", producer: "curator", reviewer: "critic", maxRounds: 2 },
				},
			},
		},
		attemptId,
	);

	const basisSnap = admissionValue(readAdmission(admission));
	const reserved = admissionValue(
		reserveAdmission(admission, basisSnap, {
			attempt: a.id,
			source,
			request: { id: semanticRequestId, reason: null },
			retry: null,
			sourceBasis,
			policyDigest,
			kindDigest,
			grantDigest,
			reviewIds: [],
			revision: { grant: revisionGrant, deadlineMs },
		}),
	);
	a.log.append("reserved", {
		reservation: reserved.ref,
	});

	// Acquire initial fenced claim under item lock
	const itemLock = tryItemLock(attemptsRoot, source);
	if (!itemLock) throw new Error("item lock busy");
	const recordPath = join(p.records, "tasks", `${requestId}.md`);
	const writer = await tasks.qualifyClaimWriter();
	const preClaim = await tasks.showNoFetch(requestId);
	const claimBasis = tasks.claimBasis(recordPath);
	const claimState = sha(canonicalJson({ task: preClaim.task, claim: preClaim.claim, park: preClaim.park }));
	const claimBinding = {
		ref: requestId,
		fence: 1,
		session: `band:${a.id}`,
		writer: writer.sha256,
		basis: claimBasis,
		stateDigest: claimState,
		reservation: reserved.ref,
	};
	a.log.append("claiming", claimBinding);
	const firstClaim = await tasks.fencedStart(requestId, itemLock, claimBasis, writer);
	writer.close();
	a.log.append("claim-publication", { ...claimBinding, result: firstClaim });
	if (firstClaim.outcome !== "committed") throw new Error("initial fenced start failed");
	a.log.append("claimed", { ref: requestId, session: `band:${a.id}` });

	// Seal frozen input + round-1 proposal + blocking round-1 review
	const frozen = await freezeInput({
		dir: a.dir,
		tasks,
		trackerDir: join(p.records, "tasks"),
		project: p.prefix,
		request: { ref: requestId, id: semanticRequestId },
		set: { targets: [targetId], context: [] },
		maxBytes: 48_000,
	});
	if (!frozen.ok) throw new Error(frozen.detail);
	const sealedInput = frozen.value;
	a.log.append("input", {
		path: "input.json",
		digest: sealedInput.digest,
		targets: [targetId],
		context: [],
		revisions: { [targetId]: sealedInput.input.records[0].revision },
	});
	const prop = {
		schema: 1 as const,
		summary: "Drop target.",
		records: [
			{
				id: targetId,
				verdict: "drop" as const,
				reason: "Looks obsolete.",
				evidence: [{ record: targetId, quote: "Clarify whether this stays open." }],
				operations: [{ op: "drop" as const, reason: "Obsolete" }],
			},
		],
	};
	a.log.append("validation", {
		round: 1,
		participant: "curator",
		ok: true,
		inputDigest: sealedInput.digest,
		problems: [],
		records: [{ id: targetId, verdict: "drop", operations: { set: 0, note: 0, depend: 0, create: 0, drop: 1 } }],
	});
	const doc = proposalDocument({ attempt: a.id, sealed: sealedInput, proposal: prop, revision: { round: 1 } });
	const docBytes = Buffer.from(`${canonicalJson(doc)}\n`);
	const docDigest = sealFile(a.dir, "proposal-1.json", docBytes);
	const sealedDoc = {
		digest: docDigest,
		subject: {
			kind: "document" as const,
			attempt: a.id,
			format: "curation-proposal/1" as const,
			inputDigest: sealedInput.digest,
			digest: docDigest,
		},
	};
	a.log.append("artifact", {
		round: 1,
		subject: sealedDoc.subject,
		path: "proposal-1.json",
		mdPath: "proposal-1.md",
		inputPath: "input.json",
	});
	const packet = {
		inputDigest: sealedInput.digest,
		digest: sealedDoc.digest,
		rubricDigest: "c".repeat(64),
		roleDigest: "d".repeat(64),
		packetDigest: "e".repeat(64),
	};
	const launch = { reservation: reserved.ref, unit: revisionUnitName(a.id, "reviewer", 1) };
	const finding = {
		severity: "P1" as const,
		file: "proposal-1.json",
		line: null,
		summary: "Drop exceeds evidence",
		fix: "Keep or ask operator",
	};
	const findingRef = `finding-${sha(canonicalJson({ subject: sealedDoc.subject, index: 0, finding }))}`;
	a.log.append("review-started", {
		round: 1,
		participant: "critic",
		launch,
		subject: sealedDoc.subject,
		packet,
		sessionId: "01a204fd-fb1c-7677-8bcc-055679ddb104",
	});
	const reviewEvent = a.log.append("review", {
		round: 1,
		participant: "critic",
		launch,
		ok: true,
		subject: sealedDoc.subject,
		packet,
		verdict: "request-changes",
		findings: [finding],
		unverified: [],
		findingRefs: [findingRef],
		unverifiedRefs: [],
		sessionId: "01a204fd-fb1c-7677-8bcc-055679ddb104",
	});

	const relay = makeFakeInbox();

	return {
		p,
		tasks,
		source,
		requestId,
		targetId,
		recordPath,
		semanticRequestId,
		stateRoot,
		attemptsRoot,
		policyPath,
		admission,
		reservation: reserved.ref,
		a,
		itemLock,
		sealedInput,
		sealedDoc,
		reviewEvent,
		relay,
		nowMs,
		deadlineMs,
		criticSessionId: "01a204fd-fb1c-7677-8bcc-055679ddb104",
	};
}

describe("revision consultation: question publication, answer settlement and resumed fenced claim", () => {
	it("publishes idempotently (question -> linked user park -> relay ask), keeps 7-day relay lifetime, and stays waiting on pending/deferred", async () => {
		const f = await setupConsultationFixture();
		try {
			// First try: simulate transient relay failure -> records uncertainty, park already landed
			f.relay.failAskOnce();
			const uncertain = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Should the target be shelved instead of dropped?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs,
			});
			expect(uncertain.kind).toBe("error");
			expect(uncertain.kind === "error" && uncertain.check).toBe("relay-publish-uncertain");

			// Retry repairs only the missing relay ask with identical UUID and payload!
			const published = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Should the target be shelved instead of dropped?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs + 1_000,
			});
			expect(published.kind).toBe("waiting");
			if (published.kind !== "waiting") throw new Error("expected waiting");
			expect(published.asked.expiresAt).toBe(f.nowMs + QUESTION_LIFETIME_MS);
			expect(published.asked.expiresAt).toBeGreaterThan(f.deadlineMs);
			expect(published.asked.items[0].prompt).toContain(f.sealedDoc.digest.slice(0, 12));

			const show = await f.tasks.showNoFetch(f.requestId);
			expect(show.claim).toBeNull();
			expect(show.park).toMatchObject({
				session: `band:${f.a.id}`,
				waiting_on: "user",
				reason: "decision",
				decision_id: published.questionId,
			});
			expect(show.decisions?.[0]).toMatchObject({
				id: published.questionId,
				state: "open",
			});
			expect(show.decisions?.[0]?.data?.text).toContain(f.sealedDoc.digest.slice(0, 12));

			// Deferred answer in relay remains waiting with no active child
			f.relay.defer(published.questionId);
			const reconciled = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.nowMs + 5_000,
			});
			expect(reconciled).toEqual({ kind: "waiting", questionId: published.questionId });
		} finally {
			f.a.lock.release();
			f.itemLock.release();
			rmSync(f.stateRoot, { recursive: true, force: true });
		}
	});

	it("accepts answer just before parent cutoff, persists settlement before take, resolves tracker decision, verifies agent-park handoff, and reacquires fenced claim once", async () => {
		const f = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Keep open or shelve?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");

			const answerId = "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa";
			f.relay.answer(pub.questionId, answerId, "Keep it open with a clarified title.");

			// Answer accepted 1ms BEFORE parent deadline!
			const resumed = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.deadlineMs - 1,
			});
			expect(resumed.kind).toBe("resumed");
			if (resumed.kind !== "resumed") throw new Error("expected resumed");
			expect(resumed.answer.answerId).toBe(answerId);
			expect(resumed.answerText).toContain("Keep it open with a clarified title.");

			// Verify event order: question-answered BEFORE relay-take-intent, and distinct resume-claiming / resume-claim-publication
			const events = f.a.log.read().events;
			const idx = (t: string) => events.findIndex((e) => e.type === t);
			expect(idx("question-answered")).toBeGreaterThan(0);
			expect(idx("question-answered")).toBeLessThan(idx("relay-take-intent"));
			expect(idx("decision-reply-intent")).toBeLessThan(idx("resume-claiming"));
			expect(idx("resume-claiming")).toBeLessThan(idx("resume-claim-publication"));
			expect(events.filter((e) => e.type === "claiming")).toHaveLength(1);
			expect(events.filter((e) => e.type === "claim-publication")).toHaveLength(1);
			expect(events.filter((e) => e.type === "resume-claiming")).toHaveLength(1);
			expect(events.filter((e) => e.type === "resume-claim-publication")).toHaveLength(1);

			// First claim proof still verifies on its own, AND second resume claim proof verifies!
			expect(startPublication(events, f.a.id, f.requestId, undefined, f.reservation)?.outcome).toBe("committed");
			expect(resumePublication(events, f.a.id, f.requestId, undefined, f.reservation)?.outcome).toBe("committed");

			// Task now has live claim owned by band:<attempt>, no park, and resolved decision!
			const after = await f.tasks.showNoFetch(f.requestId);
			expect(after.park).toBeNull();
			expect(after.claim).toMatchObject({ session: `band:${f.a.id}`, live: true, owner: "band" });
			expect(after.decisions?.[0]).toMatchObject({
				id: pub.questionId,
				state: "resolved",
				resolution: { data: { outcome: "reply" } },
			});
			expect(
				observeClaimEffect({
					events,
					taskId: f.requestId,
					attempt: f.a.id,
					reservation: f.reservation,
					itemLock: f.itemLock,
					expectedLock: f.itemLock.path,
					current: after,
					basis: f.tasks.claimBasis(f.recordPath),
				}).state,
			).toBe("owned");
		} finally {
			f.a.lock.release();
			f.itemLock.release();
			rmSync(f.stateRoot, { recursive: true, force: true });
		}
	});

	it("recovers cleanly when driver died immediately after Tasks committed the answer (verifies resolved decision + cleared-link agent park, acquires claim once)", async () => {
		const f = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Keep open or shelve?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");
			const answerId = "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa";
			f.relay.answer(pub.questionId, answerId, "Keep open.");

			// Inject crash immediately after Tasks answerDecision commits (before decision-replied or resume-claiming logs!)
			const origAnswer = f.tasks.answerDecision.bind(f.tasks);
			let crashedOnce = false;
			f.tasks.answerDecision = async (...args) => {
				await origAnswer(...args);
				if (!crashedOnce) {
					crashedOnce = true;
					throw new Error("driver died right after Tasks committed decision answer");
				}
			};

			await expect(
				reconcileRevisionQuestion({
					attempt: f.a,
					itemLock: f.itemLock,
					tasks: f.tasks,
					inbox: f.relay.inbox,
					admission: f.admission,
					reservation: f.reservation,
					attemptDir: f.a.dir,
					project: f.p.prefix,
					revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
					readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
					nowMs: f.nowMs + 10_000,
				}),
			).rejects.toThrow("driver died right after Tasks committed decision answer");

			// Confirm intermediate state in Tasks: agent park with cleared decision_id and no claim!
			const mid = await f.tasks.showNoFetch(f.requestId);
			expect(mid.claim).toBeNull();
			expect(mid.park).toMatchObject({
				session: `band:${f.a.id}`,
				waiting_on: "agent",
				reason: "decision",
			});
			expect(mid.park?.decision_id).toBeUndefined();

			// Restart resume: recognizes the exact resolved decision + intermediate agent park and acquires the claim once!
			const resumed = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.nowMs + 11_000,
			});
			expect(resumed.kind).toBe("resumed");
			expect(f.a.log.read().events.filter((e) => e.type === "resume-claiming")).toHaveLength(1);
			expect(f.a.log.read().events.filter((e) => e.type === "resume-claim-publication")).toHaveLength(1);
		} finally {
			f.a.lock.release();
			f.itemLock.release();
			rmSync(f.stateRoot, { recursive: true, force: true });
		}
	});

	it("holds capacity and refuses replay when resume-claim publication is unknown or torn across crash gaps", async () => {
		const f = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Keep open?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");
			f.relay.answer(pub.questionId, "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa", "Yes");

			// Force fencedStart to return unknown outcome after committing in Tasks
			const realFenced = f.tasks.fencedStart.bind(f.tasks);
			f.tasks.fencedStart = async (...args) => {
				const r = await realFenced(...args);
				expect(r.outcome).toBe("committed");
				return { outcome: "unknown" };
			};

			const first = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.nowMs + 5_000,
			});
			expect(first).toMatchObject({ kind: "error", check: "resume-claim-publication-unknown" });

			// Retrying resume MUST NOT replay fencedStart over unknown publication!
			f.tasks.fencedStart = realFenced;
			const second = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.nowMs + 6_000,
			});
			expect(second).toMatchObject({ kind: "error", check: "resume-claim-publication-unknown" });
			expect(f.a.log.read().events.filter((e) => e.type === "resume-claiming")).toHaveLength(1);

			// Recovery and settlement must treat unknown resume publication as case 4 and hold review capacity!
			const rec = await recoverTask({
				a: f.a,
				events: f.a.log.read().events,
				reservation: f.reservation,
				tasks: f.tasks,
				taskId: f.requestId,
			});
			expect(rec.case).toBe(4);
			f.a.log.append("ended", { reason: "interrupted" });
			f.a.lock.release();
			const settled = await settleUnderItem(
				f.admission,
				f.reservation,
				{ env: f.p.env, tasksBin: TASKS_BIN, stopUnits: async () => [] },
				f.itemLock,
			);
			expect(settled.reviewHeld).toBe(true);
		} finally {
			f.a.lock.release();
			f.itemLock.release();
			rmSync(f.stateRoot, { recursive: true, force: true });
		}
	});

	it("closes progression at exact parent deadline even with a valid relay answer, withdraws relay + tracker decision, and distinguishes missing entry vs unavailable inbox", async () => {
		const f = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f.a,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				project: f.p.prefix,
				request: { ref: f.requestId, id: f.semanticRequestId },
				subject: f.sealedDoc.subject,
				reviewEvent: f.reviewEvent,
				participant: "critic",
				criticSessionId: f.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Keep open?",
				deadlineMs: f.deadlineMs,
				nowMs: f.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");

			// Unavailable inbox stays unknown (error), NOT closed!
			f.relay.setUnavailable(true);
			const unavail = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.nowMs + 5_000,
			});
			expect(unavail).toMatchObject({ kind: "error", check: "relay-unavailable" });
			f.relay.setUnavailable(false);

			// Valid answer arrives in relay, then we reconcile AT exact parent deadline (nowMs === deadlineMs):
			// Must close the question, withdraw/reconcile, and reject the late answer!
			f.relay.answer(pub.questionId, "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa", "Too late answer");
			f.relay.failWithdrawOnce(); // first withdraw fails -> records uncertain cleanup!
			const closedUncertain = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.deadlineMs,
			});
			expect(closedUncertain).toMatchObject({
				kind: "closed",
				reason: "parent-deadline-expired",
				cleanupComplete: false,
			});
			expect(f.a.log.read().events.some((e) => e.type === "question-answered")).toBe(false);
			expect(f.a.log.read().events.some((e) => e.type === "resume-claiming")).toBe(false);

			// Retry reconciles only the pending external cleanup!
			const closedClean = await reconcileRevisionQuestion({
				attempt: f.a,
				itemLock: f.itemLock,
				tasks: f.tasks,
				inbox: f.relay.inbox,
				admission: f.admission,
				reservation: f.reservation,
				attemptDir: f.a.dir,
				project: f.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f.semanticRequestId }),
				nowMs: f.deadlineMs + 1_000,
			});
			expect(closedClean).toMatchObject({
				kind: "closed",
				reason: "parent-deadline-expired",
				cleanupComplete: true,
			});
			const show = await f.tasks.showNoFetch(f.requestId);
			expect(show.decisions?.[0]).toMatchObject({
				id: pub.questionId,
				state: "resolved",
				resolution: { data: { outcome: "withdraw" } },
			});
		} finally {
			f.a.lock.release();
			f.itemLock.release();
			rmSync(f.stateRoot, { recursive: true, force: true });
		}
	});

	it("closes on decline, withdrawal, and missing entry after confirmed publication, and refuses foreign owner, altered request, competing reply, or edited proposal", async () => {
		// 1. Missing entry after confirmed publication -> closed as relay-entry-missing
		const f1 = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f1.a,
				tasks: f1.tasks,
				inbox: f1.relay.inbox,
				project: f1.p.prefix,
				request: { ref: f1.requestId, id: f1.semanticRequestId },
				subject: f1.sealedDoc.subject,
				reviewEvent: f1.reviewEvent,
				participant: "critic",
				criticSessionId: f1.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Clarify?",
				deadlineMs: f1.deadlineMs,
				nowMs: f1.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");
			f1.relay.prune(pub.questionId);
			const missing = await reconcileRevisionQuestion({
				attempt: f1.a,
				itemLock: f1.itemLock,
				tasks: f1.tasks,
				inbox: f1.relay.inbox,
				admission: f1.admission,
				reservation: f1.reservation,
				attemptDir: f1.a.dir,
				project: f1.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f1.semanticRequestId }),
				nowMs: f1.nowMs + 1_000,
			});
			expect(missing).toMatchObject({ kind: "closed", reason: "relay-entry-missing", cleanupComplete: true });
		} finally {
			f1.a.lock.release();
			f1.itemLock.release();
			rmSync(f1.stateRoot, { recursive: true, force: true });
		}

		// 2. Decline in relay -> closed as declined and reconciles tracker decision
		const f2 = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f2.a,
				tasks: f2.tasks,
				inbox: f2.relay.inbox,
				project: f2.p.prefix,
				request: { ref: f2.requestId, id: f2.semanticRequestId },
				subject: f2.sealedDoc.subject,
				reviewEvent: f2.reviewEvent,
				participant: "critic",
				criticSessionId: f2.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Clarify?",
				deadlineMs: f2.deadlineMs,
				nowMs: f2.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");
			f2.relay.decline(pub.questionId, "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa");
			const declined = await reconcileRevisionQuestion({
				attempt: f2.a,
				itemLock: f2.itemLock,
				tasks: f2.tasks,
				inbox: f2.relay.inbox,
				admission: f2.admission,
				reservation: f2.reservation,
				attemptDir: f2.a.dir,
				project: f2.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f2.semanticRequestId }),
				nowMs: f2.nowMs + 1_000,
			});
			expect(declined).toMatchObject({ kind: "closed", reason: "declined", cleanupComplete: true });
			expect((await f2.tasks.showNoFetch(f2.requestId)).decisions?.[0]).toMatchObject({
				id: pub.questionId,
				state: "resolved",
			});
		} finally {
			f2.a.lock.release();
			f2.itemLock.release();
			rmSync(f2.stateRoot, { recursive: true, force: true });
		}

		// 3. Altered semantic request, competing decision reply, foreign owner, and edited proposal-1.json
		const f3 = await setupConsultationFixture();
		try {
			const pub = await publishRevisionQuestion({
				attempt: f3.a,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				project: f3.p.prefix,
				request: { ref: f3.requestId, id: f3.semanticRequestId },
				subject: f3.sealedDoc.subject,
				reviewEvent: f3.reviewEvent,
				participant: "critic",
				criticSessionId: f3.criticSessionId,
				questionRoute: "operator-inbox",
				prompt: "Clarify?",
				deadlineMs: f3.deadlineMs,
				nowMs: f3.nowMs,
			});
			if (pub.kind !== "waiting") throw new Error("expected waiting");
			f3.relay.answer(pub.questionId, "5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa", "Keep open");

			// Altered semantic request refused
			const alteredReq = await reconcileRevisionQuestion({
				attempt: f3.a,
				itemLock: f3.itemLock,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				admission: f3.admission,
				reservation: f3.reservation,
				attemptDir: f3.a.dir,
				project: f3.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: "f".repeat(64) }),
				nowMs: f3.nowMs + 1_000,
			});
			expect(alteredReq).toMatchObject({ kind: "error", check: "request-changed" });

			// Competing manual decision answer on Tasks refused (never inferred from bare agent park!)
			await f3.tasks.answerDecision(f3.requestId, pub.questionId, "manual-competing-reply", {
				by: "someone",
				source: "manual",
			});
			const competing = await reconcileRevisionQuestion({
				attempt: f3.a,
				itemLock: f3.itemLock,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				admission: f3.admission,
				reservation: f3.reservation,
				attemptDir: f3.a.dir,
				project: f3.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f3.semanticRequestId }),
				nowMs: f3.nowMs + 2_000,
			});
			expect(competing).toMatchObject({ kind: "error", check: "competing-decision-reply" });

			// Foreign claim owner is never overwritten even at parent deadline expiry!
			const foreignTasks = f3.p.tasks.withEnv({
				...f3.p.env,
				TASKS_SESSION: "person:other",
				TASKS_OWNER: "other",
			});
			await foreignTasks.start(f3.requestId);
			const foreign = await reconcileRevisionQuestion({
				attempt: f3.a,
				itemLock: f3.itemLock,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				admission: f3.admission,
				reservation: f3.reservation,
				attemptDir: f3.a.dir,
				project: f3.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f3.semanticRequestId }),
				nowMs: f3.deadlineMs + 1_000,
			});
			expect(foreign).toMatchObject({ kind: "closed", conflict: "foreign-owner" });
			expect((await f3.tasks.showNoFetch(f3.requestId)).claim?.session).toBe("person:other");

			// When external actor closes the task (so both claim === null and park === null), closeAndReconcile ALSO reports conflict: "foreign-owner"!
			const { execFileSync } = await import("node:child_process");
			execFileSync(TASKS_BIN, ["done", f3.requestId, "closed by person"], {
				cwd: f3.p.root,
				env: { ...f3.p.env, TASKS_SESSION: "person:other", TASKS_OWNER: "other" },
			});
			const unowned = await reconcileRevisionQuestion({
				attempt: f3.a,
				itemLock: f3.itemLock,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				admission: f3.admission,
				reservation: f3.reservation,
				attemptDir: f3.a.dir,
				project: f3.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f3.semanticRequestId }),
				nowMs: f3.deadlineMs + 1_500,
			});
			expect(unowned).toMatchObject({ kind: "closed", conflict: "foreign-owner" });

			// Edited local proposal-1.json fails frozen-evidence-unavailable
			rmSync(join(f3.a.dir, "proposal-1.json"));
			writeFileSync(join(f3.a.dir, "proposal-1.json"), "{}\n");
			const edited = await reconcileRevisionQuestion({
				attempt: f3.a,
				itemLock: f3.itemLock,
				tasks: f3.tasks,
				inbox: f3.relay.inbox,
				admission: f3.admission,
				reservation: f3.reservation,
				attemptDir: f3.a.dir,
				project: f3.p.prefix,
				revalidateGrant: () => ({ ok: true, questionRoute: "operator-inbox" }),
				readSemanticRequest: async () => ({ ok: true, id: f3.semanticRequestId }),
				nowMs: f3.deadlineMs + 2_000,
			});
			expect(edited).toMatchObject({ kind: "error", check: "frozen-evidence-unavailable" });
		} finally {
			f3.a.lock.release();
			f3.itemLock.release();
			rmSync(f3.stateRoot, { recursive: true, force: true });
		}
	});
});
