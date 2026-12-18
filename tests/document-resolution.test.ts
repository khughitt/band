import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRequest } from "../src/adapters/tasks/request.ts";
import { noteCursor, readSourceDecisions } from "../src/adapters/tasks/resolution.ts";
import { revisionUnitName } from "../src/admission/index.ts";
import { createAttempt, isDocumentAttempt } from "../src/attempts.ts";
import { type ResolveMainDeps, resolveMain } from "../src/commands/resolve.ts";
import { type Kind, loadKind } from "../src/config.ts";
import { type Proposal, type SealedInput, freezeInput, proposalDocument } from "../src/curation/index.ts";
import type { Decision } from "../src/decision.ts";
import { readDocument, sealFile } from "../src/document.ts";
import type { Finding } from "../src/findings.ts";
import type { DocumentSubject, Subject } from "../src/frozen-subject.ts";
import { canonicalJson } from "../src/request.ts";
import { activeDecisions, terminalSubject } from "../src/resolution.ts";
import { type ResolutionReport, readResolution } from "../src/resolve.ts";
import {
	projectRounds,
	reviewEventDigest,
	revisionProposalJsonName,
	uncommittedProposalFiles,
} from "../src/revision/projection/index.ts";
import { type Run, runCommand } from "../src/tasks-cli.ts";
import { decisionFixture } from "./helpers/resolution.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const bases = new Set<string>();
afterEach(() => {
	for (const base of bases) rmSync(base, { recursive: true, force: true });
	bases.clear();
});

const sha = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const PROPOSAL: (target: string) => Proposal = (target) => ({
	schema: 1,
	summary: "Keep the record.",
	records: [
		{
			id: target,
			verdict: "keep",
			reason: "It is current.",
			evidence: [{ record: target, field: "status", value: "todo" }],
			operations: [],
		},
	],
});

type Mode = "real" | "failing" | "no-default-branch";
type Fixture = Awaited<ReturnType<typeof project>>;

/** A tracker project and an isolated attempt store; `failing` refuses every Git command band runs. */
async function project(mode: Mode = "real") {
	const p = await makeProject();
	const id = await addTask(p, "curate the backlog");
	const target = await addTask(p, "a record to curate");
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", p.root, ...args], { env: p.env, encoding: "utf8", stdio: "pipe" }).trim();
	if (mode === "no-default-branch") git("branch", "-m", "main", "trunk");
	const request = await readRequest(p.tasks, await p.tasks.showNoFetch(id), "curation-proposal");
	if (!request.ok) throw new Error("fixture request unavailable");
	const base = tmpDir("band-doc-");
	bases.add(base);
	const attemptsRoot = join(base, "attempts");
	const real = runCommand(p.env);
	const gitCalls: string[][] = [];
	const run: Run = async (bin, args, cwd) => {
		if (bin === "git") gitCalls.push(args);
		return bin === "git" && mode === "failing"
			? { code: 128, out: "", err: "fatal: refused by fixture" }
			: real(bin, args, cwd);
	};
	const deps: ResolveMainDeps = {
		attemptsRoot,
		tasksBin: TASKS_BIN,
		callerCwd: p.root,
		env: p.env,
		run,
		action: "curation-proposal",
		reviewCap: 4,
	};
	const source = { kind: "tasks", project: p.prefix, ref: id };
	const binding = { source, request: { id: request.id, reason: null } };
	let n = 0;
	const record = async (value: unknown) => {
		const path = join(base, `record-${++n}.json`);
		writeFileSync(path, JSON.stringify(value));
		return resolveMain(["record", path], deps);
	};
	const decide = async (action: Decision["action"], subject: unknown, extra: Record<string, unknown> = {}) =>
		record({
			...decisionFixture(action),
			id: `${action}-${n + 1}`,
			...binding,
			subject,
			expectedDecisionIds: activeDecisions((await readSourceDecisions(p.tasks, source)).decisions)
				.active.map((d) => d.id)
				.sort(),
			...extra,
		});
	const inspect = async () => {
		const result = await resolveMain(["inspect", id], deps);
		return { exitCode: result.exitCode, report: result.output as ResolutionReport };
	};
	return { p, id, target, git, request, attemptsRoot, base, deps, source, binding, record, decide, inspect, gitCalls };
}

const curation = () => loadKind("kinds/curation-proposal.toml");
const change = () => loadKind("kinds/code-xs.toml");

function begin(f: Fixture, kind: Kind, notes: Parameters<typeof noteCursor>[0]) {
	const a = createAttempt(f.attemptsRoot, {
		item: { source: "tasks", ref: f.id },
		project: f.p.prefix,
		root: f.p.root,
		kind: kind.name,
		request: { kind, overrides: {}, id: f.request.id },
		noteCursor: noteCursor(notes),
	});
	a.log.append("claimed", { session: `band:${a.id}` });
	return a;
}

async function freeze(f: Fixture, dir: string): Promise<SealedInput> {
	const sealed = await freezeInput({
		dir,
		tasks: f.p.tasks,
		trackerDir: join(f.p.records, "tasks"),
		project: f.p.prefix,
		request: { ref: f.id, id: f.request.id },
		set: { targets: [f.target], context: [] },
		maxBytes: 1_000_000,
	});
	if (!sealed.ok) throw new Error(sealed.detail);
	return sealed.value;
}

type Review =
	| "none"
	| "started"
	| { ok?: boolean; packet?: Record<string, unknown> | "absent"; findings?: Finding[]; subject?: Subject };

/** The attempt log Tasks 6–9 write: created, claimed, input, validation, artifact, review, verdict, ended. */
async function documentAttempt(
	f: Fixture,
	o: { envelope?: Record<string, unknown>; artifact?: boolean; review?: Review } = {},
) {
	const a = begin(f, curation(), (await f.p.tasks.showNoFetch(f.id)).task.notes);
	const sealed = await freeze(f, a.dir);
	a.log.append("input", {
		digest: sealed.digest,
		bytes: sealed.bytes.length,
		targets: sealed.input.targets,
		context: sealed.input.context,
		revisions: Object.fromEntries(sealed.input.records.map((r) => [r.id, r.revision])),
	});
	const document = { ...proposalDocument({ attempt: a.id, sealed, proposal: PROPOSAL(f.target) }), ...o.envelope };
	const digest = sealFile(a.dir, "proposal.json", Buffer.from(canonicalJson(document), "utf8"));
	a.log.append("validation", {
		ok: true,
		problems: [],
		inputDigest: sealed.digest,
		records: [{ id: f.target, verdict: "keep", operations: { set: 0, note: 0, depend: 0, create: 0, drop: 0 } }],
	});
	const subject: DocumentSubject = {
		kind: "document",
		attempt: a.id,
		format: "curation-proposal/1",
		inputDigest: sealed.digest,
		digest,
	};
	if (o.artifact !== false) a.log.append("artifact", { subject, path: "proposal.json", inputPath: "input.json" });
	const review = o.review ?? {};
	const exact = { inputDigest: sealed.digest, digest, rubricDigest: "c".repeat(64), packetDigest: "d".repeat(64) };
	let findingRefs: string[] = [];
	if (review !== "none") a.log.append("review-started", { model: "fixture/reviewer", subject, packet: exact });
	if (typeof review === "object") {
		const packet = review.packet === "absent" ? {} : { packet: { ...exact, ...review.packet } };
		const bound = review.subject ?? subject;
		const findings = review.findings ?? [];
		findingRefs = findings.map((finding, index) => `finding-${sha(canonicalJson({ subject: bound, index, finding }))}`);
		a.log.append(
			"review",
			review.ok === false
				? { ok: false, subject: bound, reason: "review coverage stale", ...packet }
				: {
						ok: true,
						subject: bound,
						findings,
						unverified: [],
						findingRefs,
						unverifiedRefs: [],
						verdict: findings.length ? "not-passed" : "passed",
						...packet,
					},
		);
	}
	a.log.append("verdict", { outcome: "passed" });
	a.log.append("ended", { reason: "completed" });
	a.lock.release();
	return { a, subject, sealed, findingRefs };
}

/** An attempt that ended before any artifact: its terminal log prefix is its subject. */
async function noArtifactAttempt(f: Fixture, kind = curation()) {
	const a = begin(f, kind, (await f.p.tasks.showNoFetch(f.id)).task.notes);
	a.log.append("ended", { reason: "interrupted" });
	const terminal = terminalSubject(a.id, readFileSync(a.log.path), "execution ended before a proposal was recorded");
	if (!terminal.ok) throw new Error("fixture terminal unavailable");
	a.log.append("terminal-subject", { subject: terminal.value });
	a.lock.release();
	return { a, subject: terminal.value };
}

const evidenceOf = (report: ResolutionReport, attempt: string) =>
	report.resolution.evidence.find((e) => e.subject.attempt === attempt);
const attemptOf = (report: ResolutionReport, attempt: string) =>
	report.resolution.attempts.find((a) => a.id === attempt);
const checks = (issues: { check: string }[]) => issues.map((i) => i.check);

describe("readDocument", () => {
	const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
	const ATTEMPT = "01K0000000000000000000000A";
	function sealed(envelope: Record<string, unknown> = {}) {
		const dir = tmpDir("band-document-");
		bases.add(dir);
		const input = Buffer.from('{"format":"curation-input/1"}', "utf8");
		const inputDigest = sealFile(dir, "input.json", input);
		const body = {
			schema: 1,
			format: "curation-proposal/1",
			attempt: ATTEMPT,
			project: "tst",
			request: { ref: "tst-abcdef", id: null },
			inputDigest,
			summary: "x",
			records: [],
			...envelope,
		};
		const bytes = Buffer.from(canonicalJson(body), "utf8");
		const digest = sealFile(dir, "proposal.json", bytes);
		const subject: DocumentSubject = {
			kind: "document",
			attempt: ATTEMPT,
			format: "curation-proposal/1",
			inputDigest,
			digest,
		};
		return { dir, input, bytes, subject };
	}
	it("returns both sealed files when they match the subject and source", () => {
		const s = sealed();
		expect(readDocument(s.dir, s.subject, source)).toEqual({ input: s.input, document: s.bytes });
	});
	it.each([
		["another attempt", { attempt: "01K0000000000000000000000B" }],
		["another format", { format: "other-proposal/1" }],
		["another project", { project: "oth" }],
		["another request ref", { request: { ref: "tst-fedcba", id: null } }],
		["another input digest", { inputDigest: "0".repeat(64) }],
		["another schema", { schema: 2 }],
	])("refuses an envelope naming %s", (_, envelope) => {
		const s = sealed(envelope);
		expect(() => readDocument(s.dir, s.subject, source)).toThrow();
	});
	it("refuses changed bytes, a symlink and a document that is not JSON", () => {
		for (const name of ["proposal.json", "input.json"]) {
			const changed = sealed();
			rmSync(join(changed.dir, name));
			writeFileSync(join(changed.dir, name), "{}");
			expect(() => readDocument(changed.dir, changed.subject, source)).toThrow();
			const linked = sealed();
			renameSync(join(linked.dir, name), join(linked.dir, `${name}.real`));
			symlinkSync(join(linked.dir, `${name}.real`), join(linked.dir, name));
			expect(() => readDocument(linked.dir, linked.subject, source)).toThrow();
		}
		const text = sealed();
		rmSync(join(text.dir, "proposal.json"));
		writeFileSync(join(text.dir, "proposal.json"), "not json");
		const subject = { ...text.subject, digest: sha("not json") };
		expect(() => readDocument(text.dir, subject, source)).toThrow();
	});
});

describe("isDocumentAttempt", () => {
	it("reads the deliverable the created request's kind names", () => {
		const created = (deliverable: unknown) => [
			{ type: "created", at: "2026-11-25T00:00:00Z", request: { kind: { deliverable } } },
		];
		expect(isDocumentAttempt(created("document"))).toBe(true);
		expect(isDocumentAttempt(created("change"))).toBe(false);
		expect(isDocumentAttempt([{ type: "created", at: "2026-11-25T00:00:00Z", request: { id: null } }])).toBe(false);
		expect(isDocumentAttempt([])).toBe(false);
	});
});

describe("a document subject through resolution", () => {
	it.each(["real", "failing", "no-default-branch"] as const)(
		"projects a reviewed document as not applicable to integration (%s Git)",
		async (mode) => {
			const f = await project(mode);
			const { a, subject, findingRefs } = await documentAttempt(f, {
				review: { findings: [{ severity: "P3", file: "proposal", line: null, summary: "wording", fix: "reword" }] },
			});
			const { exitCode, report } = await f.inspect();
			expect(report.resolution.attempts[0]).toMatchObject({
				subject,
				integration: { state: "not-applicable" },
				countsReview: true,
				issues: [],
			});
			expect(checks(report.resolution.issues)).not.toContain("integration-unavailable");
			expect(evidenceOf(report, a.id)).toMatchObject({
				reviewBound: true,
				findingRefs: findingRefs.map((id) => ({ id, severity: "P3" })),
				issues: [],
			});
			expect(exitCode, JSON.stringify(report.resolution.issues)).toBe(0);
			expect(f.gitCalls).toEqual([]);
		},
	);

	it("keeps today's Git path when a change attempt shares the history", async () => {
		const f = await project("failing");
		const { a } = await documentAttempt(f);
		await noArtifactAttempt(f, change());
		const { report } = await f.inspect();
		expect(checks(report.resolution.issues)).toContain("integration-unavailable");
		expect(attemptOf(report, a.id)?.integration.state).toBe("not-applicable");
		expect(f.gitCalls.length).toBeGreaterThan(0);
	});

	it("holds an accepted document's review slot until the request closes", async () => {
		const f = await project("failing");
		const { a, subject } = await documentAttempt(f);
		const accepted = await f.decide("accept", subject);
		expect(accepted.exitCode, JSON.stringify(accepted.output)).toBe(0);
		expect(attemptOf((await f.inspect()).report, a.id)).toMatchObject({ judgment: "accepted", countsReview: true });
		execFileSync(TASKS_BIN, ["edit", f.id, "--status", "done"], { cwd: f.p.root, env: f.p.env, stdio: "pipe" });
		expect(attemptOf((await f.inspect()).report, a.id)).toMatchObject({ judgment: "accepted", countsReview: false });
		expect(f.gitCalls).toEqual([]);
	});

	it.each([
		["request-changes", "request-changes", false],
		["defer", "pending", true],
	] as const)("publishes %s on a document without Git", async (action, judgment, countsReview) => {
		const f = await project("failing");
		const { a, subject } = await documentAttempt(f);
		const result = await f.decide(action, subject);
		expect(result.exitCode, JSON.stringify(result.output)).toBe(0);
		expect(attemptOf((await f.inspect()).report, a.id)).toMatchObject({ judgment, countsReview });
		expect(f.gitCalls).toEqual([]);
	});

	it("refuses acceptance while a P2 finding has no disposition", async () => {
		const f = await project();
		const finding: Finding = { severity: "P2", file: "proposal", line: null, summary: "unsupported", fix: "cite" };
		const { subject, findingRefs } = await documentAttempt(f, { review: { findings: [finding] } });
		expect((await f.decide("accept", subject)).output).toMatchObject({
			issues: [{ check: "disposition-incomplete" }],
		});
		const disposed = await f.decide("accept", subject, {
			dispositions: [{ findingId: findingRefs[0], outcome: "fixed", evidence: ["test:proof"], reason: "fixed" }],
		});
		expect(disposed.exitCode, JSON.stringify(disposed.output)).toBe(0);
	});

	it("acknowledges a document kind's no-artifact ending and refuses accepting it", async () => {
		const f = await project("failing");
		const { a, subject } = await noArtifactAttempt(f);
		expect((await f.decide("accept", subject)).output).toMatchObject({ issues: [{ check: "decision-invalid" }] });
		const acknowledged = await f.decide("acknowledge-no-artifact", subject);
		expect(acknowledged.exitCode, JSON.stringify(acknowledged.output)).toBe(0);
		expect(attemptOf((await f.inspect()).report, a.id)).toMatchObject({
			judgment: "acknowledged",
			countsReview: false,
			integration: { state: "not-applicable" },
		});
		expect(f.gitCalls).toEqual([]);
	});

	it("refuses frozen evidence whose files changed, are symlinks or whose envelope differs", async () => {
		const f = await project();
		const replace = (dir: string, name: string) => {
			rmSync(join(dir, name));
			writeFileSync(join(dir, name), "{}");
		};
		const link = (dir: string, name: string) => {
			renameSync(join(dir, name), join(f.base, `${dir.slice(-26)}-${name}`));
			symlinkSync(join(f.base, `${dir.slice(-26)}-${name}`), join(dir, name));
		};
		const broken: string[] = [];
		for (const mutate of [
			(dir: string) => replace(dir, "proposal.json"),
			(dir: string) => replace(dir, "input.json"),
			(dir: string) => link(dir, "proposal.json"),
			(dir: string) => link(dir, "input.json"),
		]) {
			const { a } = await documentAttempt(f, { review: "none" });
			mutate(a.dir);
			broken.push(a.id);
		}
		for (const envelope of [
			{ attempt: "01K0000000000000000000000B" },
			{ format: "other-proposal/1" },
			{ project: "oth" },
			{ request: { ref: `${f.p.prefix}-fedcba`, id: null } },
			{ inputDigest: "0".repeat(64) },
		])
			broken.push((await documentAttempt(f, { envelope, review: "none" })).a.id);
		const intact = await documentAttempt(f, { review: "none" });
		const { report } = await f.inspect();
		for (const id of broken)
			expect(checks(evidenceOf(report, id)?.issues ?? []), id).toEqual(["frozen-evidence-unavailable"]);
		expect(evidenceOf(report, intact.a.id)?.issues).toEqual([]);
	});

	it("binds no recorded review to a document whose sealed files are corrupted", async () => {
		const f = await project();
		const { a } = await documentAttempt(f, {
			review: { findings: [{ severity: "P1", file: "proposal", line: null, summary: "unsupported", fix: "cite" }] },
		});
		rmSync(join(a.dir, "proposal.json"));
		writeFileSync(join(a.dir, "proposal.json"), "{}");
		const { report } = await f.inspect();
		expect(evidenceOf(report, a.id)).toMatchObject({
			reviewBound: false,
			findingRefs: [],
			issues: [{ check: "frozen-evidence-unavailable" }],
		});
		expect(checks(evidenceOf(report, a.id)?.issues ?? [])).toEqual(["frozen-evidence-unavailable"]);
	});

	it("binds a review only to the exact subject and packet", async () => {
		const f = await project();
		const exact = await documentAttempt(f);
		const invalid: string[] = [];
		for (const packet of [
			{ digest: "0".repeat(64) },
			{ inputDigest: "0".repeat(64) },
			"absent" as const,
			{ rubricDigest: "C".repeat(64) },
			{ packetDigest: "d".repeat(63) },
			{ extra: "e".repeat(64) },
		])
			invalid.push((await documentAttempt(f, { review: { packet } })).a.id);
		const started = await documentAttempt(f, { review: "started" });
		const stale = await documentAttempt(f, {
			review: { ok: false, findings: [{ severity: "P1", file: "proposal", line: null, summary: "x", fix: "y" }] },
		});
		const { report } = await f.inspect();
		expect(evidenceOf(report, exact.a.id)).toMatchObject({ reviewBound: true, issues: [] });
		for (const id of invalid)
			expect(evidenceOf(report, id), id).toMatchObject({
				reviewBound: false,
				findingRefs: [],
				issues: [{ check: "review-evidence-invalid" }],
			});
		for (const id of [started.a.id, stale.a.id])
			expect(evidenceOf(report, id)).toMatchObject({ reviewBound: false, findingRefs: [], issues: [] });
	});

	it("does not take sealed files without an artifact event as a document", async () => {
		const f = await project();
		const { a } = await documentAttempt(f, { artifact: false, review: "none" });
		expect(existsSync(join(a.dir, "proposal.json"))).toBe(true);
		const { report } = await f.inspect();
		expect(attemptOf(report, a.id)?.subject).toBeNull();
		expect(checks(attemptOf(report, a.id)?.issues ?? [])).toContain("subject-unavailable");
		expect(report.resolution.evidence).toEqual([]);
	});

	it("refuses a retry grant on a document kind's attempt, with or without a document", async () => {
		const f = await project();
		const document = await documentAttempt(f);
		const ending = await noArtifactAttempt(f);
		for (const subject of [document.subject, ending.subject])
			expect((await f.decide("authorize-retry", subject)).output).toMatchObject({
				issues: [{ check: "retry-unsupported" }],
			});
	});

	it("refuses capture and external registration on a document kind's attempt without any write", async () => {
		const f = await project();
		const document = await documentAttempt(f);
		const ending = await noArtifactAttempt(f);
		const head = f.git("rev-parse", "HEAD");
		const objects = () =>
			[
				f.git("for-each-ref"),
				f.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)"),
				readFileSync(join(f.p.records, "tasks", `${f.id}.md`)).toString("base64"),
				readdirSync(f.attemptsRoot).join(","),
				...readdirSync(f.attemptsRoot).map((id) => readFileSync(join(f.attemptsRoot, id, "events.jsonl"), "base64")),
			].join("\n");
		const before = objects();
		const common = {
			schema: 1,
			at: "2026-11-25T12:00:00Z",
			...f.binding,
			actor: { kind: "human", name: "operator" },
			recorder: { kind: "agent", harness: "fixture", model: null, session: null },
			authorityRef: "instruction:fixture",
			expectedDecisionIds: [],
			workspace: f.p.root,
		};
		const git = (attempt: string) => ({
			kind: "git",
			attempt,
			repository: f.p.prefix,
			startCommit: head,
			reviewBase: head,
			head,
			tree: f.git("rev-parse", "HEAD^{tree}"),
			patchDigest: "a".repeat(64),
			dirtyDigest: null,
			manifestDigest: "a".repeat(64),
		});
		const fixer = { kind: "human", name: "operator" };
		for (const attempt of [document.a.id, ending.a.id]) {
			const capture = await f.record({
				...common,
				operation: "capture-artifact",
				id: `capture-${attempt}`,
				attempt,
				startCommit: head,
				reviewBase: head,
			});
			expect(capture.output).toMatchObject({ issues: [{ check: "observation-unsupported", attempt }] });
			const subject = git(attempt);
			const registration = await f.record({
				...common,
				operation: "register-external-fix",
				id: `register-${attempt}`,
				subject,
				fixer,
				reviewBase: head,
				fix: {
					predecessor: subject,
					fixer,
					findingIds: [],
					unverifiedIds: [],
					instructions: "Repair it",
					cost: null,
				},
			});
			expect(registration.output).toMatchObject({ issues: [{ check: "observation-unsupported", attempt }] });
		}
		expect(objects()).toBe(before);
	});

	it.each([
		["its own digest", true],
		["another digest", false],
	] as const)("retracts a document's evidence loss named by %s once it is restored", async (_, own) => {
		const f = await project("failing");
		const { a, subject } = await documentAttempt(f);
		renameSync(join(a.dir, "proposal.json"), join(f.base, "saved-proposal.json"));
		const loss = await f.decide("evidence-unavailable", subject, {
			id: "lost-document",
			missing: [`document:${own ? subject.digest : "0".repeat(64)}`],
			affectedOperations: ["resolution"],
		});
		expect(loss.exitCode, JSON.stringify(loss.output)).toBe(0);
		expect(checks(attemptOf((await f.inspect()).report, a.id)?.issues ?? [])).toContain("evidence-unavailable");
		renameSync(join(f.base, "saved-proposal.json"), join(a.dir, "proposal.json"));
		const restored = await f.decide("retract-reconciliation", subject, { decisionId: "lost-document" });
		if (own) {
			expect(restored.exitCode, JSON.stringify(restored.output)).toBe(0);
			expect(attemptOf((await f.inspect()).report, a.id)?.issues).toEqual([]);
		} else expect(restored.output).toMatchObject({ issues: [{ check: "restoration-unverified" }] });
		expect(f.gitCalls).toEqual([]);
		expect((await readResolution(f.source, f.deps)).issues).toEqual([]);
	});
});

function revisionKindFixture(): Kind {
	return {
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
				budget: { usd: 1, tokens: 100, wallSeconds: 30 },
			},
			critic: {
				role: { instructions: "Check each proposed operation." },
				model: { models: [] },
				budget: { usd: 1, tokens: 100, wallSeconds: 30 },
			},
		},
		context: [],
		tools: [],
		review: { rubric: "rubrics/curation-review.md" },
		input: { maxTargets: 4, maxRecords: 8, maxBytes: 48_000 },
		required: ["model", "tools", "budget.usd", "budget.tokens", "budget.wallSeconds"],
	};
}

describe("document-revision/1 round sealing, projection and resolution", () => {
	const BLOCKING: Finding = {
		severity: "P2",
		file: "proposal",
		line: null,
		summary: "Evidence supports narrower change.",
		fix: "Keep only supported quote.",
	};
	const MINOR: Finding = {
		severity: "P3",
		file: "proposal",
		line: null,
		summary: "Minor wording polish.",
		fix: "Optional.",
	};

	async function setupRevisionAttempt(f: Fixture) {
		const kind = revisionKindFixture();
		const a = begin(f, kind, (await f.p.tasks.showNoFetch(f.id)).task.notes);
		const reservation = { namespace: "a".repeat(32), attempt: a.id, sequence: 2 };
		a.log.append("reserved", { reservation });
		const sealed = await freeze(f, a.dir);
		a.log.append("input", {
			digest: sealed.digest,
			bytes: sealed.bytes.length,
			targets: sealed.input.targets,
			context: sealed.input.context,
			revisions: Object.fromEntries(sealed.input.records.map((r) => [r.id, r.revision])),
		});
		const sealRound = (
			round: 1 | 2,
			proposal: Proposal,
			opts: {
				commitArtifact?: boolean;
				previous?: { digest: string; reviewDigest: string };
				pathOverride?: string;
			} = {},
		) => {
			const doc = proposalDocument({
				attempt: a.id,
				sealed,
				proposal,
				revision:
					round === 1
						? { round: 1 }
						: {
								round: 2,
								previousDigest: opts.previous?.digest ?? "",
								previousReviewDigest: opts.previous?.reviewDigest ?? "",
							},
			} as Parameters<typeof proposalDocument>[0]);
			const fileName = revisionProposalJsonName(round);
			const digest = sealFile(a.dir, fileName, Buffer.from(`${canonicalJson(doc)}\n`, "utf8"));
			a.log.append("validation", {
				round,
				participant: "curator",
				ok: true,
				problems: [],
				inputDigest: sealed.digest,
				records: [{ id: f.target, verdict: "keep", operations: { set: 0, note: 0, depend: 0, create: 0, drop: 0 } }],
			});
			const subject: DocumentSubject = {
				kind: "document",
				attempt: a.id,
				format: "curation-proposal/1",
				inputDigest: sealed.digest,
				digest,
			};
			if (opts.commitArtifact !== false) {
				a.log.append("artifact", {
					round,
					subject,
					path: opts.pathOverride ?? fileName,
					inputPath: "input.json",
					...(round === 2
						? {
								previousDigest: opts.previous?.digest ?? null,
								previousReviewDigest: opts.previous?.reviewDigest ?? null,
							}
						: {}),
				});
			}
			return { subject, digest, fileName };
		};
		const reviewRound = (
			round: 1 | 2,
			subject: DocumentSubject,
			findings: Finding[],
			opts: {
				ok?: boolean;
				startedOnly?: boolean;
				packetOverride?: Record<string, unknown>;
				subjectOverride?: DocumentSubject;
			} = {},
		) => {
			const bound = opts.subjectOverride ?? subject;
			const packet = {
				inputDigest: sealed.digest,
				digest: subject.digest,
				rubricDigest: "c".repeat(64),
				roleDigest: "e".repeat(64),
				packetDigest: sha(`packet-${round}-${subject.digest}`),
				...opts.packetOverride,
			};
			const launch = { reservation, unit: revisionUnitName(a.id, "reviewer", round) };
			a.log.append("review-started", {
				round,
				participant: "critic",
				launch,
				model: "gemma/gemma3:12b",
				subject,
				packet,
			});
			if (opts.startedOnly) return { reviewEvent: null, findingRefs: [] as string[], packet };
			const findingRefs = findings.map(
				(finding, index) => `finding-${sha(canonicalJson({ subject: bound, index, finding }))}`,
			);
			const reviewEvent = a.log.append(
				"review",
				opts.ok === false
					? {
							round,
							participant: "critic",
							launch,
							ok: false,
							subject: bound,
							packet,
							reason: "reviewer timed out",
						}
					: {
							round,
							participant: "critic",
							launch,
							ok: true,
							subject: bound,
							packet,
							findings,
							unverified: [],
							findingRefs,
							unverifiedRefs: [],
							verdict: findings.some((x) => x.severity === "P1" || x.severity === "P2") ? "changes" : "accepted",
						},
			);
			return { reviewEvent, findingRefs, packet };
		};
		return { a, sealed, sealRound, reviewRound };
	}

	it("handles all five durable-evidence table cases consistently across projectRounds and resolve inspect/record", async () => {
		// Case 1: File on disk, no artifact event -> no seal to judge; identify leftover
		const f1 = await project("failing");
		const s1 = await setupRevisionAttempt(f1);
		s1.sealRound(1, PROPOSAL(f1.target), { commitArtifact: false });
		s1.a.log.append("ended", { reason: "interrupted" });
		const term = terminalSubject(
			s1.a.id,
			readFileSync(s1.a.log.path),
			"execution ended before a proposal was recorded",
		);
		if (!term.ok) throw new Error("terminal subject failed");
		s1.a.log.append("terminal-subject", { subject: term.value });
		s1.a.lock.release();
		const p1 = projectRounds(s1.a.log.read().events, s1.a.id);
		expect(p1).toMatchObject({ ok: true, selectedSubject: null, unreviewed: [] });
		expect(uncommittedProposalFiles(s1.a.dir, s1.a.log.read().events)).toEqual(["proposal-1.json"]);
		const i1 = await f1.inspect();
		expect(i1.exitCode).toBe(0);
		expect(attemptOf(i1.report, s1.a.id)?.subject).toEqual(term.value);
		expect((await f1.decide("acknowledge-no-artifact", term.value)).exitCode).toBe(0);

		// Case 2: Seal in round 1, no bound review -> latest available subject explicitly unreviewed
		const f2 = await project("failing");
		const s2 = await setupRevisionAttempt(f2);
		const r2_1 = s2.sealRound(1, PROPOSAL(f2.target));
		s2.reviewRound(1, r2_1.subject, [], { startedOnly: true });
		s2.a.log.append("ended", { reason: "interrupted" });
		s2.a.lock.release();
		const p2 = projectRounds(s2.a.log.read().events, s2.a.id);
		expect(p2).toMatchObject({
			ok: true,
			selectedSubject: r2_1.subject,
			lastReviewed: null,
			unreviewed: [{ round: 1, subject: r2_1.subject, reviewStarted: true, reviewState: "review-unsettled" }],
		});
		const i2 = await f2.inspect();
		expect(attemptOf(i2.report, s2.a.id)).toMatchObject({
			subject: r2_1.subject,
			unreviewed: [expect.objectContaining({ round: 1, subject: r2_1.subject })],
		});
		expect(evidenceOf(i2.report, s2.a.id)).toMatchObject({ subject: r2_1.subject, reviewBound: false, issues: [] });

		// Case 3: Bound rejection in round 1, round 2 interrupted before sealing -> reviewed round 1 + later interruption
		const f3 = await project("failing");
		const s3 = await setupRevisionAttempt(f3);
		const r3_1 = s3.sealRound(1, PROPOSAL(f3.target));
		const rev3_1 = s3.reviewRound(1, r3_1.subject, [BLOCKING]);
		s3.a.log.append("validation", {
			round: 2,
			participant: "curator",
			ok: false,
			problems: [{ record: null, path: "$", detail: "no band-proposal block" }],
			inputDigest: s3.sealed.digest,
		});
		s3.a.log.append("ended", { reason: "completed" });
		s3.a.lock.release();
		const p3 = projectRounds(s3.a.log.read().events, s3.a.id);
		expect(p3).toMatchObject({
			ok: true,
			selectedSubject: r3_1.subject,
			unreviewed: [],
			laterInterruption: { round: 2, detail: expect.stringContaining("validation") },
		});
		const i3 = await f3.inspect();
		expect(attemptOf(i3.report, s3.a.id)?.subject).toEqual(r3_1.subject);
		expect((await f3.decide("accept", r3_1.subject)).output).toMatchObject({
			issues: [{ check: "disposition-incomplete" }],
		});
		expect(
			(
				await f3.decide("accept", r3_1.subject, {
					dispositions: [{ findingId: rev3_1.findingRefs[0], outcome: "fixed", evidence: ["proof:1"], reason: "ok" }],
				})
			).exitCode,
		).toBe(0);

		// Case 4: Bound rejection in round 1, round 2 sealed without bound review -> reviewed round 1 + unreviewed draft 2
		const f4 = await project("failing");
		const s4 = await setupRevisionAttempt(f4);
		const r4_1 = s4.sealRound(1, PROPOSAL(f4.target));
		const rev4_1 = s4.reviewRound(1, r4_1.subject, [BLOCKING]);
		if (!rev4_1.reviewEvent) throw new Error("missing round 1 review event");
		const r4_2 = s4.sealRound(2, PROPOSAL(f4.target), {
			previous: { digest: r4_1.digest, reviewDigest: reviewEventDigest(rev4_1.reviewEvent) },
		});
		s4.reviewRound(2, r4_2.subject, [], { ok: false });
		s4.a.log.append("ended", { reason: "interrupted" });
		s4.a.lock.release();
		// Even with identical PROPOSAL(target) payload, sealed envelopes and digests differ!
		expect(r4_2.digest).not.toBe(r4_1.digest);
		const p4 = projectRounds(s4.a.log.read().events, s4.a.id);
		expect(p4).toMatchObject({
			ok: true,
			selectedSubject: r4_1.subject,
			unreviewed: [{ round: 2, subject: r4_2.subject, reviewState: "review-failed" }],
		});
		const i4 = await f4.inspect();
		expect(attemptOf(i4.report, s4.a.id)).toMatchObject({
			subject: r4_1.subject,
			unreviewed: [expect.objectContaining({ round: 2, subject: r4_2.subject })],
		});
		// Decisions against unreviewed draft 2 are refused because round 1 is the displayed/selected subject!
		expect((await f4.decide("accept", r4_2.subject)).exitCode).toBe(2);

		// Case 5: Both pairs complete -> round 2 selected with its own bound findings; altered committed proof is an error
		const f5 = await project("failing");
		const s5 = await setupRevisionAttempt(f5);
		const r5_1 = s5.sealRound(1, PROPOSAL(f5.target));
		const rev5_1 = s5.reviewRound(1, r5_1.subject, [BLOCKING]);
		if (!rev5_1.reviewEvent) throw new Error("missing round 1 review event");
		const r5_2 = s5.sealRound(2, PROPOSAL(f5.target), {
			previous: { digest: r5_1.digest, reviewDigest: reviewEventDigest(rev5_1.reviewEvent) },
		});
		const rev5_2 = s5.reviewRound(2, r5_2.subject, [MINOR]);
		s5.a.log.append("verdict", { outcome: "passed", reasons: [], judges: [] });
		s5.a.log.append("ended", { reason: "completed" });
		s5.a.lock.release();
		const i5 = await f5.inspect();
		expect(i5.exitCode).toBe(0);
		expect(attemptOf(i5.report, s5.a.id)).toMatchObject({ subject: r5_2.subject, unreviewed: [] });
		const ev5_2 = i5.report.resolution.evidence.find(
			(e) => e.subject.kind === "document" && e.subject.digest === r5_2.digest,
		);
		expect(ev5_2).toMatchObject({
			reviewBound: true,
			findingRefs: [{ id: rev5_2.findingRefs[0], severity: "P3" }],
		});
		// Round 1 is superseded by reviewed round 2 and cannot be accepted as the terminal subject
		expect((await f5.decide("accept", r5_1.subject)).exitCode).toBe(2);
		// Altering round 1's committed file even when round 2 is selected fails evidence validation!
		rmSync(join(s5.a.dir, "proposal-1.json"));
		writeFileSync(join(s5.a.dir, "proposal-1.json"), "{}\n");
		const corrupted = await f5.inspect();
		expect(corrupted.exitCode).toBe(1);
		expect(checks(corrupted.report.resolution.issues)).toContain("frozen-evidence-unavailable");
	});

	it("preserves historical single-pass fixed proposal.json reader even without a flow table on created.request.kind", async () => {
		const f = await project("failing");
		const { a, subject } = await documentAttempt(f);
		// Strip flow from created.request.kind to simulate a pre-migration historical single-pass log
		const logPath = join(a.dir, "events.jsonl");
		const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
		const first = JSON.parse(lines[0]);
		const { flow: _f, ...legacyKind } = first.request.kind;
		first.request.kind = legacyKind;
		lines[0] = JSON.stringify(first);
		writeFileSync(logPath, `${lines.join("\n")}\n`);

		const { exitCode, report } = await f.inspect();
		expect(exitCode).toBe(0);
		expect(attemptOf(report, a.id)?.subject).toEqual(subject);
	});

	it("rejects switched digest or round, invalid basename, torn review, duplicate event, and round-1 review reused for round 2", async () => {
		const f = await project("failing");

		// Invalid basename on revision artifact
		const b1 = await setupRevisionAttempt(f);
		b1.sealRound(1, PROPOSAL(f.target), { pathOverride: "proposal.json" });
		b1.a.log.append("ended", { reason: "interrupted" });
		b1.a.lock.release();
		expect(projectRounds(b1.a.log.read().events, b1.a.id).ok).toBe(false);

		// Duplicate artifact in round 1
		const b2 = await setupRevisionAttempt(f);
		const s2 = b2.sealRound(1, PROPOSAL(f.target));
		b2.a.log.append("artifact", { round: 1, subject: s2.subject, path: "proposal-1.json", inputPath: "input.json" });
		b2.a.log.append("ended", { reason: "interrupted" });
		b2.a.lock.release();
		expect(projectRounds(b2.a.log.read().events, b2.a.id).ok).toBe(false);

		// Round-1 review packet/digest reused on round 2 (identical draft payloads) + torn tail
		const b3 = await setupRevisionAttempt(f);
		const r1 = b3.sealRound(1, PROPOSAL(f.target));
		const rev1 = b3.reviewRound(1, r1.subject, [BLOCKING]);
		if (!rev1.reviewEvent) throw new Error("missing review 1");
		const r2 = b3.sealRound(2, PROPOSAL(f.target), {
			previous: { digest: r1.digest, reviewDigest: reviewEventDigest(rev1.reviewEvent) },
		});
		// Try to bind round-1 digest in round-2 review packet -> rejected, never falls back to round 1!
		b3.reviewRound(2, r2.subject, [], { packetOverride: { digest: r1.digest } });
		b3.a.log.append("ended", { reason: "completed" });
		b3.a.lock.release();
		expect(projectRounds(b3.a.log.read().events, b3.a.id)).toMatchObject({
			ok: false,
			check: "review-evidence-invalid",
		});
		expect(projectRounds(b2.a.log.read().events.slice(0, -2), b2.a.id, { tornTail: true })).toMatchObject({
			ok: false,
			check: "attempt-evidence-torn",
		});
	});
});
