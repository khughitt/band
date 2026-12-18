import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type DocumentLeft,
	documentInterruptedStep,
	documentNextStep,
	interruptedPrefix,
	verdictNote,
} from "../src/adapters/tasks/notes.ts";
import { readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import {
	admissionValue,
	openAdmission,
	readAdmission,
	reserveAdmission,
	revisionUnitName,
} from "../src/admission/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { cliMain } from "../src/cli.ts";
import { resolveMain } from "../src/commands/resolve.ts";
import type { Kind, ModelPolicy } from "../src/config.ts";
import type { RevisionInbox } from "../src/conversation/inbox.ts";
import type { relayQuestion } from "../src/conversation/question.ts";
import { type Proposal, type Recheck, freezeInput, proposalDocument } from "../src/curation/index.ts";
import type { Decision } from "../src/decision.ts";
import { sealFile } from "../src/document.ts";
import { bandEnv } from "../src/environment.ts";
import { type BandEvent, EventLog } from "../src/events.ts";
import type { DocumentSubject } from "../src/frozen-subject.ts";
import type { RevisionGrant } from "../src/grant.ts";
import { type Recovered, recoverOne } from "../src/recovery.ts";
import { canonicalJson } from "../src/request.ts";
import { activeDecisions } from "../src/resolution.ts";
import type { ResolutionReport } from "../src/resolve.ts";
import {
	reviewEventDigest,
	revisionProposalJsonName,
	revisionProposalMdName,
} from "../src/revision/projection/index.ts";
import { type Running, plainSpawner } from "../src/scopes.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";
import { type CurationAttempt, curationAttempt } from "./helpers/curation.ts";
import { decisionFixture } from "./helpers/resolution.ts";
import { events } from "./helpers/run.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

// Spec §8: recovery settles an interrupted document attempt at every point a runner can stop.
const LONG = 90_000;
const open: CurationAttempt[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const g of open.splice(0)) await g.close();
});
async function curation(o: Parameters<typeof curationAttempt>[0] = {}) {
	const g = await curationAttempt(o);
	open.push(g);
	return g;
}

const finding = `\`\`\`band-review\n${JSON.stringify({ findings: [{ severity: "P2", file: "proposal", line: null, summary: "The evidence does not support keep.", fix: "Cite the record." }], unverified: [], verdict: "changes" })}\n\`\`\``;
const ENDED_BEFORE = "execution ended before a proposal was recorded: interrupted";

/** The runner stops at `type`: right after logging it, or with `before`, in place of logging it. */
function stopAt(type: string, before = false) {
	const append = EventLog.prototype.append;
	let stopped = false;
	return vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, t, fields) {
		if (t !== type || stopped) return append.call(this, t, fields);
		stopped = true;
		if (!before) append.call(this, t, fields);
		throw new Error(`fixture: the runner stopped at ${type}`);
	});
}

/** A run stopped after its claim: the attempt is left unfinished, its reservation held, for recovery. */
async function interrupted(g: CurationAttempt, at: () => { mockRestore(): void }) {
	const spy = at();
	try {
		const r = await g.attempt();
		expect(r.ended, r.detail).toBe("unfinished");
		return r.attemptId as string;
	} finally {
		spy.mockRestore();
	}
}

/** A run stopped before its claim: its log is cut after `type` and its settlement dropped, as if the runner died there. */
async function beforeClaim(g: CurationAttempt, type: string, extra: object[] = []) {
	const spy = stopAt(type);
	let id: string;
	try {
		const r = await g.attempt();
		expect(r.ended, r.detail).toBe("refused-at-start");
		id = r.attemptId as string;
	} finally {
		spy.mockRestore();
	}
	const path = join(g.deps.attemptsRoot, id, "events.jsonl");
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	const at = lines.findIndex((l) => JSON.parse(l).type === type);
	expect(at).toBeGreaterThan(0);
	const tail = extra.map((e) => JSON.stringify({ at: new Date().toISOString(), ...e }));
	writeFileSync(path, `${[...lines.slice(0, at + 1), ...tail].join("\n")}\n`);
	rmSync(join(g.deps.attemptsRoot, id, "attempt-report.md"), { force: true });
	const journal = join(g.dir, "admission", "journal.jsonl");
	const entries = readFileSync(journal, "utf8").trimEnd().split("\n");
	expect(JSON.parse(entries.at(-1) as string).event.type).toBe("settle");
	writeFileSync(journal, `${entries.slice(0, -1).join("\n")}\n`);
	return id;
}

const recover = (g: CurationAttempt, id: string, stopUnits = async () => [] as string[]) =>
	recoverOne(g.deps.attemptsRoot, id, { env: g.deps.env, tasksBin: TASKS_BIN, policyPath: g.policyPath, stopUnits });
const log = (g: CurationAttempt, id: string): BandEvent[] => events(g.deps, id);
const terminal = (g: CurationAttempt, id: string) =>
	log(g, id).find((e) => e.type === "terminal-subject")?.subject as { kind?: string; reason?: string } | undefined;
const artifactOf = (g: CurationAttempt, id: string) =>
	log(g, id).findLast((e) => e.type === "artifact")?.subject as DocumentSubject;
const source = (g: CurationAttempt) => g.p.tasks.showNoFetch(g.request);
const report = (g: CurationAttempt, id: string) =>
	readFileSync(join(g.deps.attemptsRoot, id, "attempt-report.md"), "utf8");
const journal = (g: CurationAttempt) =>
	readFileSync(join(g.dir, "admission", "journal.jsonl"), "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line).event);

/** Execution settled: the attempt's capacity is free whatever the review slot still holds. */
function executionSettled(r: Recovered) {
	expect(r.settlement, JSON.stringify(r)).toBeDefined();
	expect(r.settlement?.executionHeld).toBe(false);
}

/** band resolve over the fixture's attempt store, as an operator would run it. */
function resolver(g: CurationAttempt) {
	const deps = {
		attemptsRoot: g.deps.attemptsRoot,
		tasksBin: TASKS_BIN,
		callerCwd: g.p.root,
		env: g.p.env,
		run: runCommand(g.p.env),
		action: "curation-proposal",
		reviewCap: 10,
	};
	const sourceId = { kind: "tasks", project: g.p.prefix, ref: g.request };
	const base = tmpDir();
	let n = 0;
	return {
		inspect: async () => (await resolveMain(["inspect", g.request], deps)).output as ResolutionReport,
		decide: async (id: string, action: Decision["action"], subject: unknown, extra: Record<string, unknown> = {}) => {
			const created = log(g, id).find((e) => e.type === "created")?.request as { id: string };
			const path = join(base, `record-${++n}.json`);
			writeFileSync(
				path,
				JSON.stringify({
					...decisionFixture(action),
					id: `${action}-${n}`,
					source: sourceId,
					request: { id: created.id, reason: null },
					subject,
					expectedDecisionIds: activeDecisions((await readSourceDecisions(g.p.tasks, sourceId)).decisions)
						.active.map((d) => d.id)
						.sort(),
					...extra,
				}),
			);
			return resolveMain(["record", path], deps);
		},
	};
}

/** A recovered document attempt left in `left`: interrupted note, the proposal's park and the report agree. */
async function parkedAs(g: CurationAttempt, id: string, left: DocumentLeft) {
	const s = await source(g);
	expect(s.task.notes.filter((n) => n.text.startsWith(interruptedPrefix(id)))).toHaveLength(1);
	expect(s.park).toMatchObject({
		session: `band:${id}`,
		next_step: documentInterruptedStep(id, left),
		waiting_on: "user",
		reason: "session",
	});
	expect(s.claim).toBeNull();
	expect(report(g, id)).toContain(documentInterruptedStep(id, left));
	expect(report(g, id)).toContain("## Recovery");
}

describe("recovering an interrupted document attempt", () => {
	it(
		"settles an attempt stopped after its input and before its claim without touching the request",
		async () => {
			const g = await curation();
			const before = readFileSync(join(g.trackerDir, `${g.request}.md`));
			const id = await beforeClaim(g, "input");
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, ended: "interrupted" });
			expect(readFileSync(join(g.trackerDir, `${g.request}.md`)).equals(before)).toBe(true);
			expect(r.settlement).toMatchObject({ executionHeld: false, reviewHeld: false });
			expect(journal(g).at(-1)).toMatchObject({ type: "settle" });
			expect(terminal(g, id)).toMatchObject({ kind: "no-artifact", attempt: id, reason: ENDED_BEFORE });
		},
		LONG,
	);

	it(
		"ends an attempt stopped after its claim as no-artifact, with the note and park",
		async () => {
			const g = await curation();
			const id = await interrupted(g, () => stopAt("claimed"));
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
			await parkedAs(g, id, "nothing");
			expect(terminal(g, id)).toMatchObject({ kind: "no-artifact", attempt: id, reason: ENDED_BEFORE });
			executionSettled(r);
		},
		LONG,
	);

	it(
		"stops the worker's unit before it writes anything for an attempt stopped during the worker",
		async () => {
			const g = await curation();
			let worker: Running | undefined;
			g.deps.spawner = (spec) => {
				if (!spec.unit.includes("-worker-")) return plainSpawner(spec);
				worker = plainSpawner(spec);
				throw new Error("fixture: the runner was killed while the worker ran");
			};
			try {
				const r0 = await g.attempt();
				expect(r0.ended, r0.detail).toBe("unfinished");
				const id = r0.attemptId as string;
				expect(worker?.child.exitCode).toBeNull();
				// Recovery stops the units first, and settlement sweeps them again: the first call is the one that matters.
				let first: { notes: string[]; workerRunning: boolean } | undefined;
				const r = await recover(g, id, async () => {
					first ??= {
						notes: (await source(g)).task.notes.map((n) => n.text),
						workerRunning: worker?.child.exitCode === null && worker?.child.signalCode === null,
					};
					await worker?.stop();
					await worker?.done;
					return [];
				});
				expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
				expect(first?.workerRunning).toBe(true);
				expect(first?.notes.some((t) => t.startsWith(interruptedPrefix(id)))).toBe(false);
				expect(worker?.child.exitCode !== null || worker?.child.signalCode !== null).toBe(true);
				await parkedAs(g, id, "nothing");
				expect(terminal(g, id)).toMatchObject({ kind: "no-artifact", attempt: id, reason: ENDED_BEFORE });
				// The worker's scope never logged its end, so settlement keeps execution held, as it does for a change.
				expect(r.settlement?.executionHeld).toBe(true);
			} finally {
				if (worker && worker.child.exitCode === null && worker.child.signalCode === null) {
					await worker.stop();
					await worker.done.catch(() => {});
				}
			}
		},
		LONG,
	);

	it(
		"treats a sealed proposal.json without its artifact event as no proposal and leaves the file",
		async () => {
			const g = await curation();
			const id = await interrupted(g, () => stopAt("artifact", true));
			const file = join(g.deps.attemptsRoot, id, "proposal.json");
			const bytes = readFileSync(file);
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
			await parkedAs(g, id, "nothing");
			expect(terminal(g, id)).toMatchObject({ kind: "no-artifact", attempt: id, reason: ENDED_BEFORE });
			expect(existsSync(file) && readFileSync(file).equals(bytes)).toBe(true);
			executionSettled(r);
		},
		LONG,
	);

	it.each<{ what: string; at: string; reviewer?: Record<string, unknown>; left: DocumentLeft }>([
		{ what: "after its artifact", at: "artifact", left: "unreviewed" },
		{ what: "after its review started", at: "review-started", left: "review-unsettled" },
		{
			what: "after a failed review",
			at: "review",
			reviewer: { turns: [{ tokens: 5, cost: 0 }], finalText: "I could not decide." },
			left: "review-failed",
		},
	])(
		"keeps the document as the subject, unbound, for an attempt stopped $what",
		async ({ at, reviewer, left }) => {
			const g = await curation(reviewer ? { reviewer } : {});
			const id = await interrupted(g, () => stopAt(at));
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
			await parkedAs(g, id, left);
			expect(terminal(g, id)).toBeUndefined();
			const subject = artifactOf(g, id);
			const inspected = await resolver(g).inspect();
			expect(inspected.resolution.attempts.find((a) => a.id === id)?.subject).toEqual(subject);
			expect(inspected.resolution.evidence.find((e) => e.subject.attempt === id)).toMatchObject({
				subject,
				reviewBound: false,
				findingRefs: [],
				issues: [],
			});
			executionSettled(r);
		},
		LONG,
	);

	it(
		"binds a review recorded before the verdict, so acceptance follows its findings",
		async () => {
			const g = await curation({ reviewer: { turns: [{ tokens: 5, cost: 0 }], finalText: finding } });
			const id = await interrupted(g, () => stopAt("review"));
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
			await parkedAs(g, id, "reviewed");
			expect(terminal(g, id)).toBeUndefined();
			const subject = artifactOf(g, id);
			const resolve = resolver(g);
			const evidence = (await resolve.inspect()).resolution.evidence.find((e) => e.subject.attempt === id);
			expect(evidence).toMatchObject({ subject, reviewBound: true, issues: [] });
			expect(evidence?.findingRefs.map((f) => f.severity)).toEqual(["P2"]);
			const acknowledged = await resolve.decide(id, "acknowledge-no-artifact", subject);
			expect(acknowledged.exitCode).not.toBe(0);
			expect(await resolve.decide(id, "accept", subject)).toMatchObject({
				output: { issues: [{ check: "disposition-incomplete" }] },
			});
			const accepted = await resolve.decide(id, "accept", subject, {
				dispositions: [
					{ findingId: evidence?.findingRefs[0].id, outcome: "fixed", evidence: ["test:proof"], reason: "fixed" },
				],
			});
			expect(accepted.exitCode, JSON.stringify(accepted.output)).toBe(0);
		},
		LONG,
	);

	it(
		"writes the verdict note and the proposal's park, with the recorded recheck, for an attempt stopped after its verdict",
		async () => {
			const g = await curation();
			// A target changes while the worker runs, so the recorded recheck has something to name.
			g.deps.spawner = (spec) => {
				if (spec.unit.includes("-worker-")) g.tasks("note", g.targets[0], "still open");
				return plainSpawner(spec);
			};
			const id = await interrupted(g, () => stopAt("verdict"));
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 2, ended: "interrupted" });
			const l = log(g, id);
			const verdict = l.findLast((e) => e.type === "verdict") as BandEvent & { outcome: "passed" };
			const recheck = l.findLast((e) => e.type === "input-recheck")?.records as Recheck;
			expect(recheck).toEqual({ [g.targets[0]]: "changed", [g.targets[1]]: "unchanged" });
			const next = documentNextStep(id, verdict.outcome, artifactOf(g, id), recheck);
			expect(next).toContain(`changed since the freeze: ${g.targets[0]}`);
			const s = await source(g);
			const worker = g.worker?.f.model.id as string;
			const reviewer = g.reviewer?.f.model.id as string;
			expect(s.task.notes.filter((n) => n.text === verdictNote(id, verdict.outcome, worker, reviewer))).toHaveLength(1);
			expect(s.park).toMatchObject({ session: `band:${id}`, next_step: next, waiting_on: "user", reason: "review" });
			expect(terminal(g, id)).toBeUndefined();
			executionSettled(r);
		},
		LONG,
	);
});

describe("an interrupted document attempt whose effect is not known", () => {
	it.each(["before", "after"] as const)(
		"certifies nothing and holds execution while a control is unsettled, %s the claim",
		async (when) => {
			const g = await curation();
			const control = { type: "control-intent", operation: "route-probe", id: "probe-1" };
			let id: string;
			if (when === "before") id = await beforeClaim(g, "input", [control]);
			else {
				id = await interrupted(g, () => stopAt("claimed"));
				new EventLog(join(g.deps.attemptsRoot, id, "events.jsonl")).append(control.type, {
					operation: control.operation,
					id: control.id,
				});
			}
			const shown = await source(g);
			const r = await recover(g, id);
			// Before the claim nothing is written; after it, the own claim is reconciled with the note and park as for a change.
			expect(r).toMatchObject({ id, case: when === "before" ? 4 : 2, ended: "interrupted" });
			if (when === "before") expect(await source(g)).toEqual(shown);
			else await parkedAs(g, id, "nothing");
			expect(terminal(g, id)).toBeUndefined();
			expect(r.settlement?.executionHeld).toBe(true);
		},
		LONG,
	);

	it.each(["no claim-publication", "publication unknown"] as const)(
		"leaves an attempt stopped after claiming with %s as case 4",
		async (variant) => {
			const g = await curation();
			const start = TasksCli.prototype.fencedStart;
			const id = await interrupted(g, () =>
				vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementationOnce(async function (this: TasksCli, ...args) {
					await start.apply(this, args);
					if (variant === "no claim-publication") throw new Error("fixture: the runner stopped during the claim");
					return { outcome: "unknown" };
				}),
			);
			const l = log(g, id);
			expect(l.some((e) => e.type === "claim-publication")).toBe(variant === "publication unknown");
			const shown = await source(g);
			const r = await recover(g, id);
			expect(r).toMatchObject({ id, case: 4, ended: "interrupted" });
			expect(await source(g)).toEqual(shown);
			expect(terminal(g, id)).toBeUndefined();
			expect(r.settlement?.executionHeld || r.settlement?.reviewHeld).toBe(true);
			expect(r.issues).toEqual([expect.objectContaining({ check: "admission-held", attempt: id })]);
		},
		LONG,
	);

	it.each(["another session's", "lost"] as const)(
		"leaves an attempt stopped after its claim as case 4 when the claim is now %s",
		async (variant) => {
			const g = await curation();
			const id = await interrupted(g, () => stopAt("claimed"));
			const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
				env: bandEnv(g.p.env),
				stdio: "ignore",
			});
			const closed = new Promise<void>((resolve) => holder.once("close", () => resolve()));
			try {
				await new Promise<void>((resolve, reject) => {
					holder.once("spawn", resolve);
					holder.once("error", reject);
				});
				const person = { ...g.p.env, TASKS_SESSION: "person:1", TASKS_OWNER: "me" };
				execFileSync(TASKS_BIN, ["start", g.request, "--force", "--reason", "taking the request over"], {
					cwd: g.p.root,
					env: { ...person, TASKS_SESSION_PID: String(holder.pid) },
					stdio: "pipe",
				});
				if (variant === "lost") {
					holder.kill("SIGKILL");
					await closed;
					execFileSync(TASKS_BIN, ["release", g.request, "the person's session ended"], {
						cwd: g.p.root,
						env: { ...g.p.env, TASKS_SESSION: "third:1", TASKS_SESSION_PID: String(process.pid) },
						stdio: "pipe",
					});
					expect((await source(g)).claim).toBeNull();
				} else expect((await source(g)).claim?.session).toBe("person:1");
				const shown = await source(g);
				const r = await recover(g, id);
				expect(r).toMatchObject({ id, case: 4, ended: "interrupted" });
				expect(await source(g)).toEqual(shown);
				expect(terminal(g, id)).toBeUndefined();
				expect(r.settlement?.executionHeld || r.settlement?.reviewHeld).toBe(true);
				expect(r.issues).toEqual([expect.objectContaining({ check: "admission-held", attempt: id })]);
			} finally {
				if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
				await closed;
			}
		},
		LONG,
	);
});

describe("recovering an interrupted document-revision/1 attempt across all five evidence cases", () => {
	const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
	const revKind = (): Kind => ({
		name: "curation-revision",
		source: "tasks",
		deliverable: "document",
		format: "curation-proposal/1",
		process: "direct",
		size: "xs",
		consult: "review-clarification",
		flow: { procedure: "document-revision/1", producer: "curator", reviewer: "critic", maxRounds: 2 },
		team: {
			curator: {
				role: { instructions: "Propose the smallest supported change." },
				model: { provider: "ollama", model: "qwen3:8b", thinking: "off" },
				budget: { usd: 1, tokens: 10, wallSeconds: 5 },
			},
			critic: {
				role: { instructions: "Check each proposed operation." },
				model: { models: [] },
				budget: { usd: 1, tokens: 15, wallSeconds: 7 },
			},
		},
		context: [],
		tools: [],
		review: { rubric: "rubrics/curation-review.md" },
		input: { maxTargets: 4, maxRecords: 8, maxBytes: 48_000 },
		required: ["model", "tools", "budget.usd", "budget.tokens", "budget.wallSeconds"],
	});
	const localModel = (id: string, family: string): ModelPolicy => ({
		id,
		family,
		credential: { mode: "none" },
		subscription: false,
		provider: { id: id.slice(0, id.indexOf("/")), file: "/p.json", sha256: "0".repeat(64) },
		local: { file: "/q.json", sha256: "1".repeat(64) },
	});
	const revGrant = (): RevisionGrant => ({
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
		totals: { launches: 4, maxLaunches: 4, tokens: 50, tokenCeiling: 50, minWallSeconds: 24, wallSeconds: 24 },
	});

	async function claimedRevisionFixture(g: CurationAttempt) {
		const { loadPolicy } = await import("../src/config.ts");
		const { readRequest } = await import("../src/adapters/tasks/request.ts");
		const { claimStateDigest } = await import("../src/adapters/tasks/index.ts");
		const { noteCursor } = await import("../src/adapters/tasks/resolution.ts");
		const { evidenceDigest } = await import("../src/admission/index.ts");
		const { tryItemLock } = await import("../src/resolution-store.ts");

		const policy = loadPolicy(g.policyPath);
		if (!policy.tasks.admission) throw new Error("missing admission");
		const store = admissionValue(openAdmission(policy.tasks.admission, g.policyPath, g.deps.attemptsRoot));
		const shown = await g.p.tasks.showNoFetch(g.request);
		const req = await readRequest(g.p.tasks, shown, "curation-proposal");
		if (!req.ok) throw new Error("request unreadable");
		const recordPath = join(g.trackerDir, `${g.request}.md`);
		const sourceBasis = g.p.tasks.claimBasis(recordPath);
		const kind = revKind();
		const kindDigest = sha256(canonicalJson(kind));
		const grantDigest = sha256(canonicalJson(revGrant()));
		const sourceObj = { kind: "tasks", project: g.p.prefix, ref: g.request };
		const a = createAttempt(g.deps.attemptsRoot, {
			project: g.p.prefix,
			root: g.p.root,
			kind: kind.name,
			item: { source: "tasks", ref: g.request },
			request: { kind, overrides: {}, id: req.id },
			policyDigest: policy.digest,
			noteCursor: noteCursor(shown.task.notes),
			admission: { namespace: store.namespace, sourceBasis, kindDigest, grantDigest },
		});
		const reserved = admissionValue(
			reserveAdmission(store, admissionValue(readAdmission(store)), {
				attempt: a.id,
				source: sourceObj,
				sourceBasis,
				request: { id: req.id, reason: null },
				retry: null,
				policyDigest: policy.digest,
				kindDigest,
				grantDigest,
				reviewIds: [],
				revision: { grant: revGrant(), deadlineMs: 999_999 },
			}),
		);
		a.log.append("reserved", { reservation: reserved.ref });
		// Claim the request via fencedStart so recoverTask sees a real Case 2 owned claim!
		const item = tryItemLock(g.deps.attemptsRoot, sourceObj);
		if (!item) throw new Error("item lock busy");
		try {
			const cli = new TasksCli({
				bin: TASKS_BIN,
				cwd: g.p.root,
				env: {
					...bandEnv(g.deps.env),
					TASKS_SESSION: `band:${a.id}`,
					TASKS_OWNER: "band",
					TASKS_SESSION_PID: String(process.pid),
				},
			});
			const writer = await cli.qualifyClaimWriter();
			try {
				const basis = cli.claimBasis(recordPath);
				const stateDigest = claimStateDigest(await cli.showNoFetch(g.request));
				a.log.append("claiming", {
					ref: g.request,
					session: `band:${a.id}`,
					fence: 1,
					reservation: reserved.ref,
					basis,
					stateDigest,
					writer: writer.sha256,
				});
				const result = await cli.fencedStart(g.request, item, basis, writer);
				a.log.append("claim-publication", {
					ref: g.request,
					session: `band:${a.id}`,
					fence: 1,
					reservation: reserved.ref,
					basis,
					stateDigest,
					writer: writer.sha256,
					result,
				});
				a.log.append("claimed", { ref: g.request, session: `band:${a.id}` });
			} finally {
				writer.close();
			}
		} finally {
			item.release();
		}
		const sealedRes = await freezeInput({
			dir: a.dir,
			tasks: g.p.tasks,
			trackerDir: g.trackerDir,
			project: g.p.prefix,
			request: { ref: g.request, id: req.id },
			set: { targets: g.targets, context: [] },
			maxBytes: 48_000,
		});
		if (!sealedRes.ok) throw new Error(sealedRes.detail);
		const sealed = sealedRes.value;
		a.log.append("input", {
			digest: sealed.digest,
			bytes: sealed.bytes.length,
			targets: sealed.input.targets,
			context: sealed.input.context,
			revisions: Object.fromEntries(sealed.input.records.map((r) => [r.id, r.revision])),
		});
		const proposalPayload: Proposal = {
			schema: 1,
			summary: "Keep frozen records.",
			records: g.targets.map((id) => ({
				id,
				verdict: "keep" as const,
				reason: "Still open.",
				evidence: [{ record: id, field: "status", value: "todo" }],
				operations: [],
			})),
		};
		const sealRound = (round: 1 | 2, commitArtifact = true, previous?: { digest: string; reviewDigest: string }) => {
			const doc = proposalDocument({
				attempt: a.id,
				sealed,
				proposal: proposalPayload,
				revision:
					round === 1
						? { round: 1 }
						: {
								round: 2,
								previousDigest: previous?.digest ?? "",
								previousReviewDigest: previous?.reviewDigest ?? "",
							},
			} as Parameters<typeof proposalDocument>[0]);
			const jsonName = revisionProposalJsonName(round);
			const mdName = revisionProposalMdName(round);
			const digest = sealFile(a.dir, jsonName, Buffer.from(`${canonicalJson(doc)}\n`, "utf8"));
			writeFileSync(join(a.dir, mdName), `# Proposal round ${round}\n`);
			a.log.append("validation", {
				round,
				participant: "curator",
				ok: true,
				problems: [],
				inputDigest: sealed.digest,
				records: g.targets.map((id) => ({
					id,
					verdict: "keep",
					operations: { set: 0, note: 0, depend: 0, create: 0, drop: 0 },
				})),
			});
			const subject: DocumentSubject = {
				kind: "document",
				attempt: a.id,
				format: "curation-proposal/1",
				inputDigest: sealed.digest,
				digest,
			};
			if (commitArtifact) {
				a.log.append("artifact", {
					round,
					subject,
					path: jsonName,
					inputPath: "input.json",
					...(round === 2
						? { previousDigest: previous?.digest ?? null, previousReviewDigest: previous?.reviewDigest ?? null }
						: {}),
				});
			}
			return { subject, digest };
		};
		const addRejectingReview = (round: 1 | 2, subject: DocumentSubject) => {
			const packet = {
				inputDigest: sealed.digest,
				digest: subject.digest,
				rubricDigest: "c".repeat(64),
				roleDigest: "e".repeat(64),
				packetDigest: sha256(`pkt-${round}-${subject.digest}`),
			};
			const launch = { reservation: reserved.ref, unit: revisionUnitName(a.id, "reviewer", round) };
			a.log.append("review-started", {
				round,
				participant: "critic",
				launch,
				model: "gemma/gemma3:12b",
				subject,
				packet,
			});
			const item = {
				severity: "P2" as const,
				file: "proposal",
				line: null,
				summary: "Needs narrower claim.",
				fix: "Narrow it.",
			};
			const findingRefs = [`finding-${sha256(canonicalJson({ subject, index: 0, finding: item }))}`];
			const ev = a.log.append("review", {
				round,
				participant: "critic",
				launch,
				ok: true,
				subject,
				packet,
				findings: [item],
				unverified: [],
				findingRefs,
				unverifiedRefs: [],
				verdict: "changes",
			});
			void evidenceDigest;
			return { ev, findingRefs };
		};
		return { a, sealed, reserved, sealRound, addRejectingReview };
	}

	it(
		"recovers revision attempts across leftover file, unreviewed round 1, interrupted round 2, and unreviewed round 2 without promoting round 1 to passed",
		async () => {
			// 1) Leftover proposal-1.json without artifact event -> no-artifact + leftover reported
			const g1 = await curation();
			const c1 = await claimedRevisionFixture(g1);
			c1.sealRound(1, false);
			c1.a.lock.release();
			const rec1 = await recover(g1, c1.a.id);
			expect(rec1).toMatchObject({ id: c1.a.id, case: 2, ended: "interrupted" });
			expect(terminal(g1, c1.a.id)).toMatchObject({ kind: "no-artifact", attempt: c1.a.id });
			expect(report(g1, c1.a.id)).toContain("proposal-1.json");

			// 2) Round 1 rejected, round 2 sealed without bound review -> selects round 1, surfaces unreviewed round 2 in report, park and inspect
			const g4 = await curation();
			const c4 = await claimedRevisionFixture(g4);
			const r1 = c4.sealRound(1, true);
			const rev1 = c4.addRejectingReview(1, r1.subject);
			const r2 = c4.sealRound(2, true, { digest: r1.digest, reviewDigest: reviewEventDigest(rev1.ev) });
			c4.a.lock.release();
			const rec4 = await recover(g4, c4.a.id);
			expect(rec4).toMatchObject({ id: c4.a.id, case: 2, ended: "interrupted" });
			const s4 = await source(g4);
			expect(s4.park?.next_step).toContain("proposal-1.md");
			expect(s4.park?.next_step).toContain("proposal-2.md");
			expect(report(g4, c4.a.id)).toContain("proposal-1.json");
			expect(report(g4, c4.a.id)).toContain("proposal-2.json");
			const inspected = await resolver(g4).inspect();
			const att = inspected.resolution.attempts.find((x) => x.id === c4.a.id);
			expect(att?.subject).toEqual(r1.subject);
			expect(att?.agentVerdict).toBeNull();
			expect(att).toMatchObject({
				unreviewed: [expect.objectContaining({ round: 2, subject: r2.subject })],
			});
			// Accepting round 1 still requires disposing round 1's P2 finding!
			expect(await resolver(g4).decide(c4.a.id, "accept", r1.subject)).toMatchObject({
				output: { issues: [{ check: "disposition-incomplete" }] },
			});
		},
		LONG,
	);

	it(
		"recovers and resumes across consultation cut points (park, relay ask, answer take, tracker reply -> agent park, fenced reacquisition, and round-2 reviewer crash on a copied store)",
		async () => {
			const { keepAll, reply } = await import("./helpers/curation.ts");
			const { pinFixtureAdmission } = await import("./helpers/run.ts");
			const reviewBlock = (payload: Record<string, unknown>) =>
				`Checked.\n\n\`\`\`band-review\n${JSON.stringify(payload)}\n\`\`\``;

			// Helper to prepare a CLI-ready curation-revision fixture
			const makeRevEnv = async () => {
				const g = await curation();
				const stateRoot = join(g.dir, "rev-rec-state");
				const attemptsRoot = join(stateRoot, "attempts");
				mkdirSync(attemptsRoot, { recursive: true });
				const policyPath = join(stateRoot, "policy.toml");
				const basePolicy = readFileSync(g.policyPath, "utf8")
					.replace(/^namespace = .*\n/m, "")
					.replace(/^state_root = .*$/m, `state_root = "${stateRoot}"`)
					.replace(
						'document_kinds = ["curation-proposal"]',
						'document_kinds = ["curation-proposal", "curation-revision"]',
					);
				writeFileSync(
					policyPath,
					`${basePolicy}\n[sources.tasks.revision.curation-revision]\nmax_launches = 4\ntokens = 2000000\nwall_seconds = 2400\nquestion_route = "operator-inbox"\n`,
				);
				pinFixtureAdmission(policyPath, attemptsRoot);

				const entries = new Map<
					string,
					{
						message: ReturnType<typeof relayQuestion>;
						state: string;
						answer: {
							answerId: string;
							outcome: string;
							values: unknown;
							artifactRevision?: string | null;
						} | null;
					}
				>();
				const inbox: RevisionInbox = {
					async ask(msg) {
						const e = entries.get(msg.id) ?? { message: msg, state: "pending", answer: null };
						entries.set(msg.id, e);
						return { state: e.state, answer: e.answer };
					},
					async show(id) {
						const e = entries.get(id);
						return e ? { state: e.state, answer: e.answer } : null;
					},
					async take(id) {
						const e = entries.get(id);
						if (!e) return null;
						if (e.state === "answered") e.state = "consumed";
						return { state: e.state, answer: e.answer };
					},
					async withdraw(id) {
						const e = entries.get(id);
						if (!e) return null;
						if (e.state === "pending") e.state = "withdrawn";
						return { state: e.state, answer: e.answer };
					},
				};
				let nowMs = 1_800_000_000_000;
				const runCmd = async (argv: string[]) => {
					let out = "";
					const code = await cliMain(argv, {
						env: g.deps.env,
						policyPath,
						attemptsRoot,
						now: () => nowMs,
						runDeps: { ...g.deps, attemptsRoot, now: () => nowMs, inbox: () => inbox },
						stdout: (s) => {
							out += s;
						},
						stderr: () => {},
					});
					return { code, json: out.trim() ? JSON.parse(out) : null };
				};
				return {
					g,
					stateRoot,
					attemptsRoot,
					policyPath,
					entries,
					inbox,
					runCmd,
					advanceMs: (d: number) => {
						nowMs += d;
					},
				};
			};

			// Cut point A (Cross-module case 3): Tracker committed the answer (agent park, cleared decision_id), then driver died before `decision-replied`!
			const envA = await makeRevEnv();
			const targetsBeforeA = envA.g.targets.map((id) => readFileSync(join(envA.g.trackerDir, `${id}.md`)));
			envA.g.scriptSequence("worker", [
				{ sessionId: "aw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(envA.g.targets)) },
				{ sessionId: "aw2", turns: [{ tokens: 12, cost: 0 }], finalText: reply(keepAll(envA.g.targets)) },
			]);
			envA.g.scriptSequence("reviewer", [
				{
					sessionId: "ar1",
					turns: [{ tokens: 9, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
						unverified: [],
						verdict: "ask",
						clarification: "Confirm keep?",
					}),
				},
				{
					sessionId: "ar2",
					turns: [{ tokens: 9, cost: 0 }],
					finalText: reviewBlock({ findings: [], unverified: [], verdict: "clean" }),
				},
			]);

			const waitA = await envA.runCmd(["run", envA.g.request, "--kind", "curation-revision"]);
			expect(waitA.json.ended).toBe("waiting");
			const idA = waitA.json.attemptId as string;
			const qIdA = [...envA.entries.keys()][0];
			const qEntryA = envA.entries.get(qIdA);
			if (!qEntryA) throw new Error("missing question entry");
			qEntryA.state = "answered";
			qEntryA.answer = {
				answerId: "22222222-3333-4444-8555-666666666666",
				outcome: "answered",
				values: { clarification: { type: "text", text: "Confirmed keep." } },
				artifactRevision: qEntryA.message.body.artifact?.revision ?? null,
			};

			// Crash right BEFORE `decision-replied` event (after Tasks committed `decision answer`, leaving task in agent park with cleared decision_id!)
			const spyReply = stopAt("decision-replied", true);
			try {
				await envA.runCmd(["resume", idA]).catch(() => {});
			} finally {
				spyReply.mockRestore();
			}
			const midTask = await envA.g.p.tasks.showNoFetch(envA.g.request);
			expect(midTask.claim).toBeNull();
			expect(midTask.park).toMatchObject({ session: `band:${idA}`, waiting_on: "agent" });
			expect(midTask.park?.decision_id).toBeUndefined();
			expect(envA.g.launches()).toHaveLength(2);

			// Next `band resume` verifies resolved decision + agent park, acquires fenced claim ONCE, and completes round 2!
			const doneA = await envA.runCmd(["resume", idA]);
			expect(doneA.code, JSON.stringify(doneA.json)).toBe(0);
			expect(doneA.json).toMatchObject({ ended: "completed", verdict: { outcome: "passed" } });
			expect(envA.g.launches()).toHaveLength(4);
			const eventsA = new EventLog(join(envA.attemptsRoot, idA, "events.jsonl")).read().events;
			expect(eventsA.filter((e) => e.type === "resume-claiming")).toHaveLength(1);
			expect(eventsA.filter((e) => e.type === "resume-claimed")).toHaveLength(1);
			envA.g.targets.forEach((id, idx) => {
				expect(readFileSync(join(envA.g.trackerDir, `${id}.md`)).equals(targetsBeforeA[idx])).toBe(true);
			});

			// Cut point B (Cross-module case 5 + backup/restore copy recovery): Round 2 is sealed, target changed after freeze, and round-2 reviewer dies mid-flight!
			const envB = await makeRevEnv();
			envB.g.scriptSequence("worker", [
				{ sessionId: "bw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(envB.g.targets)) },
				{ sessionId: "bw2", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(envB.g.targets)) },
			]);
			envB.g.scriptSequence("reviewer", [
				{
					sessionId: "br1",
					turns: [{ tokens: 8, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P1", file: "proposal-1.json", line: null, summary: "Reject", fix: "Revise" }],
						unverified: [],
						verdict: "reject",
					}),
				},
				{ sessionId: "br2", turns: [{ tokens: 5, cost: 0 }], exitAfterTurns: 1 },
			]);
			// Interrupt right after round-2 `review-started` (simulating driver + reviewer death!)
			const appendOrig = EventLog.prototype.append;
			let r2StartedKilled = false;
			const spyR2 = vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, t, fields) {
				const ev = appendOrig.call(this, t, fields);
				if (t === "review-started" && fields?.round === 2 && !r2StartedKilled) {
					r2StartedKilled = true;
					envB.g.tasks("note", envB.g.targets[0], "external note after freeze");
					throw new Error("fixture: killed during round-2 critic");
				}
				return ev;
			});
			let idB = "";
			try {
				const crashedB = await envB.runCmd(["run", envB.g.request, "--kind", "curation-revision"]);
				expect(crashedB.json.ended).toBe("unfinished");
				idB = crashedB.json.attemptId as string;
			} finally {
				spyR2.mockRestore();
			}

			// Snapshot Band stateRoot, tracker records/root, and Tasks XDG_STATE_HOME BEFORE recovery so we reproduce recovery from copies!
			const { rmSync } = await import("node:fs");
			const backupStateB = tmpDir("band-state-copy-");
			const backupRootB = tmpDir("band-root-copy-");
			const backupRecordsB = envB.g.p.records !== envB.g.p.root ? tmpDir("band-records-copy-") : null;
			const xdgStateB = envB.g.p.env.XDG_STATE_HOME;
			const backupXdgStateB = tmpDir("band-xdg-state-copy-");
			cpSync(envB.stateRoot, backupStateB, { recursive: true });
			cpSync(envB.g.p.root, backupRootB, { recursive: true });
			if (backupRecordsB) cpSync(envB.g.p.records, backupRecordsB, { recursive: true });
			cpSync(xdgStateB, backupXdgStateB, { recursive: true });

			const recB = await recoverOne(envB.attemptsRoot, idB, {
				env: envB.g.deps.env,
				tasksBin: TASKS_BIN,
				policyPath: envB.policyPath,
				stopUnits: async () => [],
			});
			expect(recB).toMatchObject({
				id: idB,
				case: 2,
				ended: "interrupted",
				issues: [expect.objectContaining({ check: "admission-held" })],
			});
			const repB = readFileSync(join(envB.attemptsRoot, idB, "attempt-report.md"), "utf8");
			expect(repB).toContain(`record ${envB.g.targets[0]}: verdict keep;`);
			expect(repB).toContain("recheck changed");
			expect(repB).toContain("recheck unchanged");
			const inspB = await envB.runCmd(["resolve", "inspect", envB.g.request, "--action", "curation-revision"]);
			const attB = inspB.json.resolution.attempts.find((x: { id: string }) => x.id === idB);
			expect(attB.selectedRound).toBe(1);
			expect(attB.agentVerdict).toBeNull();
			expect(attB.unreviewed).toMatchObject([{ round: 2, reviewState: "review-unsettled" }]);

			// Restore the pre-recovery copies (preserving pinned store/journal inodes) and reproduce identical recovery!
			writeFileSync(
				join(envB.stateRoot, "admission", "journal.jsonl"),
				readFileSync(join(backupStateB, "admission", "journal.jsonl")),
			);
			rmSync(join(envB.attemptsRoot, idB), { recursive: true, force: true });
			cpSync(join(backupStateB, "attempts", idB), join(envB.attemptsRoot, idB), { recursive: true });
			rmSync(envB.g.p.root, { recursive: true, force: true });
			if (backupRecordsB) rmSync(envB.g.p.records, { recursive: true, force: true });
			rmSync(xdgStateB, { recursive: true, force: true });
			cpSync(backupRootB, envB.g.p.root, { recursive: true });
			if (backupRecordsB) cpSync(backupRecordsB, envB.g.p.records, { recursive: true });
			cpSync(backupXdgStateB, xdgStateB, { recursive: true });
			const recBCopy = await recoverOne(envB.attemptsRoot, idB, {
				env: envB.g.deps.env,
				tasksBin: TASKS_BIN,
				policyPath: envB.policyPath,
				stopUnits: async () => [],
			});
			expect(recBCopy, JSON.stringify(recBCopy)).toMatchObject({
				id: idB,
				case: 2,
				ended: "interrupted",
				issues: [expect.objectContaining({ check: "admission-held" })],
			});

			// Cut point C: Interrupted after `relay-ask-intent` when inbox withdraw fails -> reports `cleanup-uncertain` while keeping targets byte-identical!
			const envC = await makeRevEnv();
			const targetsBeforeC = envC.g.targets.map((id) => readFileSync(join(envC.g.trackerDir, `${id}.md`)));
			envC.g.scriptSequence("worker", [
				{ sessionId: "cw1", turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(envC.g.targets)) },
			]);
			envC.g.scriptSequence("reviewer", [
				{
					sessionId: "cr1",
					turns: [{ tokens: 8, cost: 0 }],
					finalText: reviewBlock({
						findings: [{ severity: "P2", file: "proposal-1.json", line: null, summary: "Ask", fix: "Ask" }],
						unverified: [],
						verdict: "ask",
						clarification: "Confirm?",
					}),
				},
			]);
			const spyRelayAsk = stopAt("relay-asked", true);
			let idC = "";
			try {
				const crashedC = await envC.runCmd(["run", envC.g.request, "--kind", "curation-revision"]);
				idC = crashedC.json.attemptId as string;
			} finally {
				spyRelayAsk.mockRestore();
			}
			const recC = await recoverOne(envC.attemptsRoot, idC, {
				env: envC.g.deps.env,
				tasksBin: TASKS_BIN,
				policyPath: envC.policyPath,
				inbox: () => ({
					...envC.inbox,
					async withdraw() {
						throw new Error("relay socket unreachable");
					},
				}),
				stopUnits: async () => [],
			});
			expect(recC).toMatchObject({
				id: idC,
				case: 2,
				ended: "interrupted",
				issues: expect.arrayContaining([expect.objectContaining({ check: "cleanup-uncertain" })]),
			});
			expect(readFileSync(join(envC.attemptsRoot, idC, "attempt-report.md"), "utf8")).toContain(
				"unresolved external cleanup: relay-withdraw",
			);
			envC.g.targets.forEach((id, idx) => {
				expect(readFileSync(join(envC.g.trackerDir, `${id}.md`)).equals(targetsBeforeC[idx])).toBe(true);
			});
		},
		LONG,
	);
});
