import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureArtifact } from "../src/adapters/tasks/change.ts";
import { recoverTask } from "../src/adapters/tasks/recover.ts";
import { readRequest } from "../src/adapters/tasks/request.ts";
import {
	classifySourceNotes,
	parseResolutionNote,
	publishSourceDecision,
	readSourceDecisions,
} from "../src/adapters/tasks/resolution.ts";
import { projectSnapshot } from "../src/adapters/tasks/snapshot.ts";
import { createAttempt } from "../src/attempts.ts";
import { type ResolveMainDeps, resolveMain } from "../src/commands/resolve.ts";
import type { Decision, RegistrationProof } from "../src/decision.ts";
import { EventLog } from "../src/events.ts";
import type { Subject } from "../src/frozen-subject.ts";
import { kindDigest } from "../src/grant.ts";
import { tryLock } from "../src/lock.ts";
import { recoverOne } from "../src/recovery.ts";
import { canonicalJson } from "../src/request.ts";
import {
	activeDecisions,
	classifyRetryReasons,
	decisionDigest,
	observationDigest,
	projectResolution,
} from "../src/resolution.ts";
import { readResolution } from "../src/resolve.ts";
import { decideTask, reviewCapacity } from "../src/sweep.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";
import {
	ATTEMPT,
	NEXT_ATTEMPT,
	decisionFixture,
	integrationFixture,
	retryKind,
	retryPolicy,
} from "./helpers/resolution.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

async function artifactFixture(severity: "P1" | "P2" = "P1") {
	const p = await integrationFixture();
	const id = await addTask(p, "artifact");
	p.git("add", "-A");
	p.git("commit", "-qm", "test: task");
	const base = p.git("rev-parse", "HEAD");
	const request = await readRequest(p.tasks, await p.tasks.showNoFetch(id), "code-xs");
	if (!request.ok) throw new Error("fixture request unavailable");
	const source = { kind: "tasks", project: p.prefix, ref: id };
	const attemptsRoot = tmpDir();
	const a = createAttempt(attemptsRoot, {
		item: { source: "tasks", ref: id },
		project: p.prefix,
		root: p.root,
		request: { id: request.id, idReason: null },
	});
	p.git("checkout", "-qb", "artifact");
	p.commit("code.txt", "changed\n");
	const ws = {
		path: p.root,
		name: "artifact",
		branch: "artifact",
		branchPoint: base,
		reviewBase: base,
		defaultBranch: "main",
	};
	const captured = await captureArtifact({ a, ws, source, startCommit: base, reviewBase: base, run: p.run });
	if (!captured.ok) throw new Error(JSON.stringify(captured));
	const subject = captured.value.subject;
	a.log.append("reported", { write: "note", ref: id, text: "fixture" });
	const finding = { severity, file: "code.txt", line: 1, summary: "broken", fix: "repair" };
	const unverified = { requirement: "works", evidence: "test needed" };
	const hash = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
	const findingId = `finding-${hash({ subject, index: 0, finding })}`;
	const unverifiedId = `unverified-${hash({ subject, index: 0, unverified })}`;
	a.log.append("review", {
		ok: true,
		subject,
		findings: [finding],
		unverified: [unverified],
		findingRefs: [findingId],
		unverifiedRefs: [unverifiedId],
		verdict: "not-passed",
	});
	a.log.append("ended", { reason: "completed" });
	a.lock.release();
	p.git("checkout", "-q", "main");
	const deps: ResolveMainDeps = {
		attemptsRoot,
		tasksBin: TASKS_BIN,
		callerCwd: p.root,
		env: p.env,
		run: p.run,
		action: "code-xs",
		reviewCap: 1,
	};
	const record = async (value: unknown) => {
		const path = join(attemptsRoot, "input.json");
		writeFileSync(path, JSON.stringify(value));
		return resolveMain(["record", path], deps);
	};
	return {
		...p,
		id,
		source,
		a,
		subject,
		deps,
		record,
		findingId,
		unverifiedId,
		request: { id: request.id, reason: null },
	};
}
import { addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";

function registrationInput(f: Awaited<ReturnType<typeof artifactFixture>>) {
	return {
		schema: 1,
		operation: "register-external-fix",
		id: "register-A",
		at: "2026-10-25T12:00:00Z",
		source: f.source,
		request: f.request,
		actor: { kind: "human", name: "operator" },
		recorder: { kind: "agent", harness: "fixture", model: null, session: null },
		authorityRef: "instruction:fixture",
		expectedDecisionIds: [],
		subject: f.subject,
		workspace: f.root,
		fixer: { kind: "human", name: "operator" },
		reviewBase: f.subject.reviewBase,
		fix: {
			predecessor: f.subject,
			fixer: { kind: "human", name: "operator" },
			findingIds: [f.findingId],
			unverifiedIds: [f.unverifiedId],
			instructions: "repair",
			cost: { tokens: null, catalogUsd: null, wallSeconds: null, humanMinutes: 5, provenance: "operator report" },
		},
	};
}
const cli = resolve("src/cli.ts");
describe("resolution operator CLI", () => {
	it("reuses immutable Git reads within one resolution observation", async () => {
		const f = await artifactFixture();
		const run = vi.fn(f.run);
		const inspect = () => readResolution(f.source, { ...f.deps, run });
		const reads = (...command: string[]) =>
			run.mock.calls.filter(
				([bin, args, cwd]) =>
					bin === "git" && cwd === f.root && args.slice(-command.length).join(" ") === command.join(" "),
			);
		const first = await inspect();
		expect(first.evidence[0].issues).toEqual([]);
		expect(first.observations).toMatchObject([{ state: "not-observed" }]);
		expect(reads("cat-file", "-t", f.subject.head)).toHaveLength(1);
		expect(reads("rev-parse", `${f.subject.head}^{tree}`)).toHaveLength(1);

		const ref = `refs/band/artifacts/${f.subject.attempt}/${f.subject.tree}/head-${f.subject.head}`;
		f.git("update-ref", ref, f.subject.startCommit);
		run.mockClear();
		const rebound = await inspect();
		expect(rebound.evidence[0].issues).toMatchObject([{ check: "frozen-evidence-unavailable" }]);
		expect(reads("rev-parse", "--verify", ref)).toHaveLength(1);
		expect(reads("cat-file", "-t", f.subject.head)).toHaveLength(1);
	});

	it("rereads an opposite-width hex ref within a resolution observation", async () => {
		const f = await artifactFixture();
		const alias = "f".repeat(f.subject.head.length === 40 ? 64 : 40);
		const ref = `refs/heads/${alias}`;
		f.git("update-ref", ref, f.subject.head);
		for (const digit of ["1", "2"])
			f.a.log.append("artifact", { subject: { ...f.subject, head: alias, manifestDigest: digit.repeat(64) } });

		const trees: string[] = [];
		const run: ResolveMainDeps["run"] = async (bin, args, cwd) => {
			const result = await f.run(bin, args, cwd);
			if (bin === "git" && cwd === f.root && args.at(-1) === `${alias}^{tree}`) {
				trees.push(result.out.trim());
				if (trees.length === 1) f.git("update-ref", ref, f.subject.startCommit);
			}
			return result;
		};
		await readResolution(f.source, { ...f.deps, run });
		expect(trees).toEqual([f.subject.tree, f.git("rev-parse", `${f.subject.startCommit}^{tree}`)]);
	});

	it("keeps raw private event payloads out of the portable operator report", async () => {
		const f = await artifactFixture();
		const privateText = `${f.root}/private-payload`;
		f.a.log.append("verdict", { outcome: privateText });
		f.a.log.append("checks", {
			subject: f.subject,
			exit: { code: 1, signal: privateText, timedOut: false, stopped: false },
		});
		f.a.log.append("ended", { reason: privateText });
		const log = join(f.a.dir, "events.jsonl");
		const events = f.a.log.read().events;
		const created = events.find((e) => e.type === "created");
		if (!created) throw new Error("created event missing");
		created.request = { id: privateText };
		writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
		await f.tasks.note(f.id, `band: attempt ${privateText} interrupted`);

		const inspected = await resolveMain(["inspect", f.id], f.deps);
		expect(JSON.stringify(inspected.output)).not.toContain(privateText);
		expect(readFileSync(join(f.a.dir, "events.jsonl"), "utf8")).toContain(privateText);
	});
	it("rejects invalid input without source or attempt writes and distinguishes missing evidence", async () => {
		const f = await artifactFixture();
		const before = await f.tasks.showNoFetch(f.id);
		const log = readFileSync(join(f.a.dir, "events.jsonl"));
		const path = join(f.deps.attemptsRoot, "bad.json");
		for (const bytes of [
			Buffer.from("{"),
			Buffer.from([0xff]),
			Buffer.alloc(1024 * 1024 + 1, 32),
			Buffer.from(JSON.stringify({ ...decisionFixture("defer"), extra: true })),
		]) {
			writeFileSync(path, bytes);
			expect((await resolveMain(["record", path], f.deps)).exitCode).toBe(2);
		}
		expect((await resolveMain(["record", join(f.deps.attemptsRoot, "missing")], f.deps)).exitCode).toBe(1);
		expect((await resolveMain(["record", "https://example.invalid/record"], f.deps)).exitCode).toBe(2);
		expect((await resolveMain(["inspect", "--bad"], f.deps)).exitCode).toBe(2);
		expect((await f.record({ ...decisionFixture("defer"), source: { ...f.source, kind: "science" } })).exitCode).toBe(
			2,
		);
		const missing = { ...decisionFixture("defer"), source: f.source, subject: f.subject, request: f.request };
		const manifest = f.a.log.read().events.find((e) => e.type === "artifact")?.manifestPath as string;
		renameSync(manifest, `${manifest}.hidden`);
		expect((await f.record(missing)).exitCode).toBe(1);
		expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
		expect(readFileSync(join(f.a.dir, "events.jsonl"))).toEqual(log);
	});

	it("refuses new publication from a torn historical log without appending to it", async () => {
		const f = await artifactFixture();
		const path = join(f.a.dir, "events.jsonl");
		writeFileSync(path, `${readFileSync(path, "utf8")}{`);
		const before = readFileSync(path);
		expect(
			(await f.record({ ...decisionFixture("defer"), source: f.source, subject: f.subject, request: f.request }))
				.exitCode,
		).toBe(1);
		expect(readFileSync(path)).toEqual(before);
		expect((await readSourceDecisions(f.tasks, f.source)).decisions).toEqual([]);
		const d = { ...decisionFixture("defer"), source: f.source, subject: f.subject, request: f.request };
		await f.tasks.note(
			f.id,
			`band: attempt ${f.a.id} — resolution ${JSON.stringify({ action: d.action, actorDisplay: "operator", id: d.id, decision: d })}`,
		);
		expect((await f.record(d)).exitCode).toBe(0);
		expect(readFileSync(path)).toEqual(before);
	});

	it("revokes a new-request grant using its original authorization binding", async () => {
		const f = await artifactFixture();
		const changed = await f.run(TASKS_BIN, ["edit", f.id, "--title", "new scoped request"], f.root);
		expect(changed.code).toBe(0);
		const request = await readRequest(f.tasks, await f.tasks.showNoFetch(f.id), "code-xs");
		if (!request.ok) throw new Error("request unavailable");
		const grant = {
			...decisionFixture("authorize-retry"),
			source: f.source,
			subject: f.subject,
			request: { id: request.id, reason: null },
			startCommit: f.subject.startCommit,
			reviewBase: f.subject.reviewBase,
		};
		const authorized = await f.record(grant);
		expect(authorized.exitCode).toBe(0);
		const revoke = {
			...decisionFixture("revoke-retry"),
			source: f.source,
			subject: f.subject,
			request: grant.request,
			grant: authorized.output,
		};
		expect((await f.record(revoke)).exitCode).toBe(0);
	});
	it.each(["dirty-predecessor", "wrong-base", "active-workspace", "locked-predecessor"])(
		"refuses external registration with %s before durable creation",
		async (mode) => {
			const f = await artifactFixture();
			f.git("checkout", "-q", "artifact");
			f.commit("code.txt", "fixed\n");
			const input = registrationInput(f);
			let release: (() => void) | undefined;
			if (mode === "dirty-predecessor") input.subject = { ...input.subject, dirtyDigest: "0".repeat(64) };
			if (mode === "wrong-base") input.reviewBase = f.subject.head;
			if (mode === "active-workspace") {
				const active = createAttempt(f.deps.attemptsRoot, {
					item: { source: "tasks", ref: f.id },
					project: f.source.project,
				});
				active.log.append("workspace", { path: f.root });
				active.lock.release();
			}
			if (mode === "locked-predecessor") {
				const lock = tryLock(join(f.a.dir, "lock"));
				if (!lock) throw new Error("fixture predecessor lock unavailable");
				release = () => lock.release();
			}
			const before = await f.tasks.showNoFetch(f.id);
			const dirs = readdirSync(f.deps.attemptsRoot).filter((n) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(n));
			try {
				expect((await f.record(input)).exitCode).toBe(2);
			} finally {
				release?.();
			}
			expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
			expect(readdirSync(f.deps.attemptsRoot).filter((n) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(n))).toEqual(dirs);
		},
	);

	it.each(
		["register-external-fix", "capture-artifact"].flatMap((operation) =>
			["input", "recorded"].map((aliasSide) => ({ operation, aliasSide })),
		),
	)(
		"refuses $operation through a $aliasSide workspace alias before observation effects",
		async ({ operation, aliasSide }) => {
			const f = await artifactFixture();
			f.git("checkout", "-q", "artifact");
			const other = await addTask(f, "other active workspace owner");
			f.commit("code.txt", "external fix\n");
			const alias = join(tmpDir(), "workspace-alias");
			symlinkSync(f.root, alias);
			const owner = createAttempt(f.deps.attemptsRoot, {
				item: { source: "tasks", ref: other },
				project: f.prefix,
				root: f.root,
			});
			owner.log.append("workspace", { path: aliasSide === "recorded" ? alias : f.root });
			owner.lock.release();
			const input: Record<string, unknown> = {
				...registrationInput(f),
				workspace: aliasSide === "input" ? alias : f.root,
			};
			if (operation === "capture-artifact") {
				Object.assign(input, { operation, attempt: f.a.id, startCommit: f.subject.startCommit });
				for (const key of ["subject", "fixer", "fix"]) delete input[key];
			}
			const before = await f.tasks.showNoFetch(f.id);
			expect(before.claim).toBeNull();
			const attempts = () => readdirSync(f.deps.attemptsRoot).filter((n) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(n));
			const beforeAttempts = attempts();
			const refs = () => f.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/band/artifacts");
			const beforeRefs = refs();
			const beforeLog = readFileSync(f.a.log.path);
			const beforeOwner = readFileSync(owner.log.path);
			expect(await f.record(input)).toMatchObject({
				exitCode: 2,
				output: { issues: [{ check: "workspace-ownership-uncertain", attempt: owner.id }] },
			});
			expect(attempts()).toEqual(beforeAttempts);
			expect(refs()).toBe(beforeRefs);
			expect(readFileSync(f.a.log.path)).toEqual(beforeLog);
			expect(readFileSync(owner.log.path)).toEqual(beforeOwner);
			expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
			owner.log.append("ended", { reason: "completed" });
			const completed = await f.record(input);
			expect(completed.exitCode).toBe(0);
			expect(await f.record(input)).toEqual(completed);
			const changedLocator = { ...input, workspace: aliasSide === "input" ? f.root : alias };
			expect((await f.record(changedLocator)).exitCode).toBe(2);
		},
	);
	it("refuses unresolved workspace ownership even when its attempt has ended", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		const other = await addTask(f, "uncertain workspace owner");
		f.commit("code.txt", "external fix\n");
		const owner = createAttempt(f.deps.attemptsRoot, {
			item: { source: "tasks", ref: other },
			project: f.prefix,
			root: f.root,
		});
		owner.log.append("workspace-intent", { path: join(tmpDir(), "unavailable-workspace") });
		owner.log.append("ended", { reason: "interrupted" });
		owner.lock.release();
		const before = await f.tasks.showNoFetch(f.id);
		const dirs = readdirSync(f.deps.attemptsRoot);
		expect(await f.record(registrationInput(f))).toMatchObject({
			exitCode: 2,
			output: { issues: [{ check: "workspace-ownership-uncertain", attempt: owner.id }] },
		});
		expect(readdirSync(f.deps.attemptsRoot).filter((n) => n !== "input.json")).toEqual(dirs);
		expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
	});

	it("rechecks source expectations after registration proof preparation", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "fixed\n");
		const d = { ...decisionFixture("defer"), source: f.source, subject: f.subject, request: f.request };
		const attach = TasksCli.prototype.attach;
		const spy = vi.spyOn(TasksCli.prototype, "attach").mockImplementation(async function (this: TasksCli, ...args) {
			const result = await attach.apply(this, args);
			await f.tasks.note(
				f.id,
				`band: attempt ${f.a.id} — resolution ${JSON.stringify({ action: d.action, actorDisplay: "operator", id: d.id, decision: d })}`,
			);
			return result;
		});
		try {
			expect((await f.record(registrationInput(f))).exitCode).toBe(2);
		} finally {
			spy.mockRestore();
		}
		expect((await f.tasks.showNoFetch(f.id)).task.notes.filter((n) => n.text.includes('"registration":'))).toEqual([]);
	});
	it("refuses a changed payload sharing an uncommitted local intent id", async () => {
		const f = await artifactFixture();
		const d = { ...decisionFixture("request-changes"), source: f.source, subject: f.subject, request: f.request };
		f.a.log.append("resolution-intent", {
			decision: d,
			digest: createHash("sha256").update(canonicalJson(d)).digest("hex"),
		});
		const before = await f.tasks.showNoFetch(f.id);
		expect((await f.record({ ...d, reason: "different payload" })).exitCode).toBe(2);
		expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
	});
	it("repairs an ended publication intent explicitly", async () => {
		const f = await artifactFixture();
		const d = { ...decisionFixture("request-changes"), source: f.source, subject: f.subject, request: f.request };
		f.a.log.append("resolution-intent", {
			decision: d,
			digest: createHash("sha256").update(canonicalJson(d)).digest("hex"),
		});
		expect((await resolveMain(["repair", f.id], f.deps)).exitCode).toBe(0);
		expect((await readSourceDecisions(f.tasks, f.source)).decisions).toEqual([d]);
	});
	it("refuses unfinished decision publication before staging intent and repair does not fabricate termination", async () => {
		const f = await artifactFixture();
		const path = join(f.a.dir, "events.jsonl");
		const lines = readFileSync(path, "utf8").trim().split("\n");
		writeFileSync(path, `${lines.filter((l) => JSON.parse(l).type !== "ended").join("\n")}\n`);
		const d = { ...decisionFixture("request-changes"), source: f.source, subject: f.subject, request: f.request };
		expect((await f.record(d)).exitCode).toBe(2);
		expect(f.a.log.read().events.some((e) => e.type === "resolution-intent")).toBe(false);
		f.a.log.append("resolution-intent", {
			decision: d,
			digest: createHash("sha256").update(canonicalJson(d)).digest("hex"),
		});
		const before = readFileSync(path);
		expect((await resolveMain(["repair", f.id], f.deps)).exitCode).toBe(2);
		expect(readFileSync(path)).toEqual(before);
		expect((await readSourceDecisions(f.tasks, f.source)).decisions).toEqual([]);
	});

	it("publishes changed-landing acceptance and mapping without clearing unresolved admission", async () => {
		const f = await artifactFixture();
		const put = async (d: Decision, refresh = true) => {
			if (refresh)
				d.expectedDecisionIds = activeDecisions((await readSourceDecisions(f.tasks, f.source)).decisions)
					.active.map((d) => d.id)
					.sort();
			return f.record(d);
		};
		const accepted = {
			...decisionFixture("accept"),
			id: "accept-original",
			source: f.source,
			request: f.request,
			subject: f.subject,
			dispositions: [f.findingId, f.unverifiedId].map((findingId) => ({
				findingId,
				outcome: "waived" as const,
				evidence: ["instruction:fixture"],
				reason: "source waiver",
			})),
		};
		expect((await put(accepted)).exitCode).toBe(0);
		f.commit("code.txt", "main conflict\n");
		const before = f.git("rev-parse", "HEAD");
		expect(() => f.git("merge", "--no-ff", "-m", "test: conflict", "artifact")).toThrow();
		f.write("code.txt", "resolved landing\n");
		f.git("add", "code.txt");
		f.git("commit", "-qm", "test: resolve changed output");
		const landingHead = f.git("rev-parse", "HEAD");
		const b = createAttempt(f.deps.attemptsRoot, {
			item: { source: "tasks", ref: f.id },
			project: f.prefix,
			root: f.root,
			request: { id: f.request.id },
			startCommit: before,
			reviewBase: before,
		});
		b.log.append("ended", { reason: "completed" });
		b.lock.release();
		const captured = await f.record({
			schema: 1,
			operation: "capture-artifact",
			id: "capture-landing",
			at: accepted.at,
			source: f.source,
			request: f.request,
			actor: accepted.actor,
			recorder: accepted.recorder,
			authorityRef: accepted.authorityRef,
			expectedDecisionIds: [accepted.id],
			attempt: b.id,
			workspace: f.root,
			startCommit: before,
			reviewBase: before,
		});
		expect(captured.exitCode, JSON.stringify(captured.output)).toBe(0);
		const landing = (captured.output as { subject: Subject }).subject;
		const finding = {
			severity: "P1",
			file: "code.txt",
			line: 1,
			summary: "verify conflict output",
			fix: "check landing",
		};
		const findingId = `finding-${createHash("sha256")
			.update(canonicalJson({ subject: landing, index: 0, finding }))
			.digest("hex")}`;
		b.log.append("checks", { subject: landing, exit: { code: 0, signal: null, timedOut: false, stopped: false } });
		b.log.append("review", {
			ok: true,
			verdict: "not-passed",
			subject: landing,
			findings: [finding],
			unverified: [],
			findingRefs: [findingId],
			unverifiedRefs: [],
		});
		const landingAcceptance = {
			...accepted,
			id: "accept-landing",
			subject: landing,
			dispositions: [
				{ findingId, outcome: "fixed" as const, evidence: ["check:landing"], reason: "verified landing output" },
			],
		};
		const map = {
			...decisionFixture("map-integration"),
			id: "map-landing",
			source: f.source,
			request: f.request,
			subject: f.subject,
			destination: { repository: f.prefix, ref: "refs/heads/main", commit: landingHead },
			before,
			after: landingHead,
			landingCommits: [landingHead],
			landingSubject: landing,
			landingAcceptanceId: landingAcceptance.id,
		};
		const unresolved = async () => {
			const input = await readResolution(f.source, f.deps);
			const r = projectResolution(input);
			expect(r.attempts.find((a) => a.id === f.a.id)).toMatchObject({
				integration: { state: "unknown" },
				countsReview: true,
			});
			const assessment = classifyRetryReasons({
				resolution: r,
				request: input.request,
				constraints: decisionFixture("authorize-retry").constraints,
				capacity: reviewCapacity({ resolutions: [r], storeIssues: [], cap: 2 }),
				currentAttemptId: null,
				policy: { ...retryPolicy, projects: [f.prefix] },
				kind: retryKind,
			});
			expect(assessment.common.length).toBeGreaterThan(0);
			return input;
		};
		await unresolved();
		expect((await put(map)).exitCode).not.toBe(0);
		expect((await put({ ...landingAcceptance, dispositions: [] })).exitCode).not.toBe(0);
		const acceptedLanding = await put(landingAcceptance);
		expect(acceptedLanding.exitCode, JSON.stringify(acceptedLanding.output)).toBe(0);
		const stillUnresolved = await unresolved();
		expect(stillUnresolved.evidence.find((e) => canonicalJson(e.subject) === canonicalJson(landing))).toMatchObject({
			reviewBound: true,
			checks: [{ code: 0 }],
		});
		for (const invalid of [
			{ ...map, before: landingHead },
			{ ...map, landingCommits: [] },
			{ ...map, subject: { ...f.subject, manifestDigest: "f".repeat(64) } },
			{ ...map, source: { ...f.source, ref: `${f.prefix}-ffffff` } },
		])
			expect((await put(invalid)).exitCode).not.toBe(0);
		expect((await put({ ...map, expectedDecisionIds: [] }, false)).exitCode).not.toBe(0);
		const manifest = b.log.read().events.findLast((e) => e.type === "artifact")?.manifestPath as string;
		renameSync(manifest, `${manifest}.missing`);
		try {
			expect((await put(map)).exitCode).not.toBe(0);
		} finally {
			renameSync(`${manifest}.missing`, manifest);
		}
		const object = join(f.root, ".git", "objects", f.subject.tree.slice(0, 2), f.subject.tree.slice(2));
		renameSync(object, `${object}.missing`);
		try {
			expect((await put(map)).exitCode).not.toBe(0);
		} finally {
			renameSync(`${object}.missing`, object);
		}
		const sourceFile = join(f.root, "tasks", `${f.id}.md`);
		const sourceBytes = readFileSync(sourceFile);
		try {
			await f.tasks.note(
				f.id,
				`band: attempt ${NEXT_ATTEMPT} — resolution ${JSON.stringify({ action: "accept", id: "unrelated-malformed", actorDisplay: "operator", decision: {} })}`,
			);
			expect((await put(map)).exitCode).not.toBe(0);
			await unresolved();
		} finally {
			writeFileSync(sourceFile, sourceBytes);
		}
		for (const decision of [
			{ ...decisionFixture("authorize-retry"), source: f.source, request: f.request, subject: f.subject },
			{
				...decisionFixture("continue-after-integration"),
				source: f.source,
				request: f.request,
				subject: f.subject,
				newRequestId: f.request.id,
				previousRequestId: `req-${"f".repeat(64)}`,
			},
		]) {
			const refused = await put(decision);
			expect(refused.exitCode).not.toBe(0);
			expect(JSON.stringify(refused.output)).toContain("integration-reconciliation-required");
		}
		const recorded = await put(map);
		expect(recorded.exitCode, JSON.stringify(recorded.output)).toBe(0);
		const reconciled = projectResolution(await readResolution(f.source, f.deps));
		expect(reconciled.attempts.find((a) => a.id === f.a.id)).toMatchObject({
			integration: { state: "confirmed-mapping" },
			countsReview: false,
		});
		expect(reconciled.decisions).toEqual(expect.arrayContaining([accepted, landingAcceptance, map]));
		const retract = {
			...decisionFixture("retract-reconciliation"),
			id: "retract-mapping",
			source: f.source,
			request: f.request,
			subject: f.subject,
			decisionId: map.id,
		};
		const rejectedLanding = {
			...decisionFixture("request-changes"),
			id: "landing-needs-change",
			replaces: landingAcceptance.id,
			source: f.source,
			request: f.request,
			subject: landing,
			dispositions: [],
		};
		expect((await put(rejectedLanding)).exitCode).toBe(0);
		await unresolved();
		expect((await put({ ...retract, subject: landing })).exitCode).not.toBe(0);
		expect((await put(retract)).exitCode).toBe(0);
		await unresolved();
		const reaccepted = { ...landingAcceptance, id: "reaccept-landing", replaces: rejectedLanding.id };
		expect((await put(reaccepted)).exitCode).toBe(0);
		const restoredMap = { ...map, id: "map-again", replaces: map.id, landingAcceptanceId: reaccepted.id };
		const restored = await put(restoredMap);
		expect(restored.exitCode, JSON.stringify(restored.output)).toBe(0);
		expect(
			projectResolution(await readResolution(f.source, f.deps)).attempts.find((a) => a.id === f.a.id)?.integration
				.state,
		).toBe("confirmed-mapping");
	}, 90_000);

	it("retains integrated revisions after recapture and requires exact new-request continuation", async () => {
		const f = await artifactFixture();
		const config = join(f.root, "tasks", ".config.toml");
		const text = readFileSync(config, "utf8");
		writeFileSync(
			config,
			text.includes("[git]") ? text.replace("commit = false", "commit = true") : `${text}\n[git]\ncommit = true\n`,
		);
		f.git("add", "tasks");
		f.git("commit", "-qm", "test: commit source records", "--allow-empty");
		const put = async (d: Decision) => {
			const source = await readSourceDecisions(f.tasks, f.source);
			d.expectedDecisionIds = activeDecisions(source.decisions)
				.active.map((d) => d.id)
				.sort();
			const result = await f.record(d);
			expect(result.exitCode, JSON.stringify(result.output)).toBe(0);
			f.git("add", "tasks");
			f.git("commit", "-qm", "test: source decision", "--allow-empty");
		};
		const accepted = {
			...decisionFixture("accept"),
			source: f.source,
			request: f.request,
			subject: f.subject,
			dispositions: [f.findingId, f.unverifiedId].map((findingId) => ({
				findingId,
				outcome: "waived" as const,
				evidence: ["instruction:fixture"],
				reason: "source waiver",
			})),
		};
		await put(accepted);
		f.git("merge", "--no-ff", "-m", "test: integrate original", "artifact");
		const workspace = join(tmpDir(), "candidate");
		f.git("worktree", "add", "--quiet", workspace, "artifact");
		writeFileSync(join(workspace, "code.txt"), "recaptured change\n");
		f.git("-C", workspace, "add", "code.txt");
		f.git("-C", workspace, "commit", "-qm", "test: recapture change");
		const capture = await f.record({
			schema: 1,
			operation: "capture-artifact",
			id: "recapture",
			at: accepted.at,
			source: f.source,
			request: f.request,
			actor: accepted.actor,
			recorder: accepted.recorder,
			authorityRef: accepted.authorityRef,
			expectedDecisionIds: [accepted.id],
			attempt: f.a.id,
			workspace,
			startCommit: f.subject.startCommit,
			reviewBase: f.subject.reviewBase,
		});
		expect(capture.exitCode, JSON.stringify(capture.output)).toBe(0);
		const current = (capture.output as { subject: typeof f.subject }).subject;
		await put({ ...decisionFixture("request-changes"), source: f.source, request: f.request, subject: current });
		const destination = { repository: f.prefix, ref: "refs/heads/main", commit: f.git("rev-parse", "HEAD") };
		await put({
			...decisionFixture("not-integrated"),
			source: f.source,
			request: f.request,
			subject: current,
			destination,
		});
		const originalGrant = {
			...decisionFixture("authorize-retry"),
			source: f.source,
			request: f.request,
			subject: current,
			startCommit: destination.commit,
			reviewBase: destination.commit,
		};
		originalGrant.constraints = {
			...originalGrant.constraints,
			kindDigest: kindDigest(retryKind),
			budget: retryKind.team.worker.budget,
			reviewBudget: retryKind.review.budget,
		};
		await put(originalGrant);
		const assess = async (grant: Extract<Decision, { action: "authorize-retry" }>) => {
			const input = await readResolution(f.source, f.deps);
			const resolution = projectResolution(input);
			return {
				input,
				resolution,
				assessment: classifyRetryReasons({
					resolution,
					request: input.request,
					constraints: grant.constraints,
					capacity: reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: 2 }),
					currentAttemptId: null,
					policy: { ...retryPolicy, projects: [f.prefix] },
					kind: retryKind,
				}),
			};
		};
		const old = await assess(originalGrant);
		expect(old.input.observations).toEqual(
			expect.arrayContaining([expect.objectContaining({ subject: f.subject, state: "observed-ancestry" })]),
		);
		expect(old.resolution.attempts[0]).toMatchObject({ subject: current, judgment: "request-changes" });
		expect(old.assessment.grants[0].issues.map((i) => i.check)).toContain("integration-observed");
		expect(old.resolution.decisions).toContainEqual(accepted);
		expect((await f.run(TASKS_BIN, ["edit", f.id, "--title", "Additional scoped work"], f.root)).code).toBe(0);
		f.git("add", "tasks");
		f.git("commit", "-qm", "test: scoped request", "--allow-empty");
		const changed = await readResolution(f.source, f.deps);
		const continuation = {
			...decisionFixture("continue-after-integration"),
			source: f.source,
			subject: f.subject,
			request: changed.request,
			previousRequestId: f.request.id as string,
			newRequestId: changed.request.id as string,
			history: old.input.observations
				.filter((o) => o.state === "observed-ancestry")
				.map((o) => ({ subject: o.subject as Subject, observationDigest: observationDigest(o) })),
		};
		await put(continuation);
		const newGrant = {
			...originalGrant,
			id: "new-request-grant",
			request: changed.request,
			continuationId: continuation.id,
		};
		await put(newGrant);
		const next = await assess(newGrant);
		expect(next.assessment.common).toEqual([]);
		expect(next.assessment.grants.find((g) => g.id === newGrant.id)?.issues).toEqual([]);
	});
	it("rebinds an ended artifact without changing the frozen report, score or original review", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "rebound\n");
		const report = join(f.a.dir, "attempt-report.md");
		writeFileSync(report, "original score and report\n");
		const before = f.a.log.read().events;
		const input = {
			schema: 1,
			operation: "capture-artifact",
			id: "capture-A",
			at: "2026-10-25T12:00:00Z",
			source: f.source,
			request: f.request,
			actor: { kind: "human", name: "operator" },
			recorder: { kind: "agent", harness: "fixture", model: null, session: null },
			authorityRef: "instruction:fixture",
			expectedDecisionIds: [],
			attempt: f.a.id,
			workspace: f.root,
			startCommit: f.subject.startCommit,
			reviewBase: f.subject.reviewBase,
		};
		const r = await f.record(input);
		expect(r.exitCode).toBe(0);
		expect(readFileSync(report, "utf8")).toBe("original score and report\n");
		expect(f.a.log.read().events.slice(0, before.length)).toEqual(before);
		const current = await readResolution(f.source, f.deps);
		const evidence = current.evidence.find(
			(e) => JSON.stringify(e.subject) === JSON.stringify((r.output as { subject: unknown }).subject),
		);
		expect(evidence?.reviewBound).toBe(false);
		expect((await f.record(input)).output).toEqual(r.output);
		expect(
			(await f.record({ ...input, id: "capture-wrong-base", startCommit: f.subject.head, reviewBase: f.subject.head }))
				.exitCode,
		).toBe(2);
	});
	it("rebinds older evidence with an explicit review base and keeps registered lineage on its exact subject", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "fixed\n");
		const registered = await f.record(registrationInput(f));
		expect(registered.exitCode).toBe(0);
		const result = registered.output as { attempt: string; subject: typeof f.subject };
		const original = {
			...decisionFixture("accept"),
			id: "accept-original",
			source: f.source,
			request: f.request,
			subject: result.subject,
		};
		expect((await f.record(original)).exitCode).toBe(0);
		const originalEvents = new EventLog(join(f.deps.attemptsRoot, result.attempt, "events.jsonl")).read().events;

		f.commit("code.txt", "later observation\n");
		const input = {
			...registrationInput(f),
			operation: "capture-artifact",
			id: "later-capture",
			expectedDecisionIds: ["accept-original"],
			attempt: result.attempt,
			startCommit: result.subject.startCommit,
			reviewBase: result.subject.reviewBase,
		} as Record<string, unknown>;
		for (const key of ["subject", "fixer", "fix"]) delete input[key];
		expect((await f.record(input)).exitCode).toBe(0);
		const state = await readResolution(f.source, f.deps);
		expect(state.issues.filter((i) => i.check === "fix-lineage-invalid")).toEqual([]);
		const current = state.evidence.find(
			(e) =>
				e.subject.attempt === result.attempt &&
				e.subject.kind === "git" &&
				e.subject.head === f.git("rev-parse", "HEAD"),
		);
		expect(current?.reviewBound).toBe(false);
		expect(state.decisions).toContainEqual(original);
		expect(projectResolution(state).attempts.find((a) => a.id === result.attempt)?.judgment).toBe("pending");
		expect(
			new EventLog(join(f.deps.attemptsRoot, result.attempt, "events.jsonl"))
				.read()
				.events.slice(0, originalEvents.length),
		).toEqual(originalEvents);
		expect(
			(
				await f.record({
					...decisionFixture("accept"),
					id: "accept-later",
					expectedDecisionIds: ["accept-original"],
					source: f.source,
					request: f.request,
					subject: current?.subject,
				})
			).exitCode,
		).toBe(0);
		// An old workspace log did not record reviewBase. The new observation supplies it explicitly.
		f.a.log.append("workspace", { path: f.root, branchPoint: f.subject.startCommit });
		const path = join(f.a.dir, "events.jsonl");
		const events = f.a.log.read().events.filter((e) => e.type !== "artifact");
		writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
		expect(
			(
				await f.record({
					...input,
					id: "older-capture",
					attempt: f.a.id,
					startCommit: f.subject.startCommit,
					expectedDecisionIds: ["accept-later", "accept-original"],
				})
			).exitCode,
		).toBe(0);
	});

	it("requires a portable registration proof before treating the fourth carrier as passive", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "fixed\n");
		const r = await f.record(registrationInput(f));
		expect(r.exitCode).toBe(0);
		const detail = await f.tasks.showNoFetch(f.id);
		const proofFile = detail.files.find((file) => file.name.startsWith("registration-"));
		if (!proofFile) throw new Error("proof missing");
		const bytes = readFileSync(proofFile.path, "utf8");
		expect(bytes).not.toContain(f.root);
		const ambiguous = structuredClone(detail);
		ambiguous.files.push(structuredClone(proofFile));
		expect((await classifySourceNotes(f.source, ambiguous, f.root)).some((c) => c.kind === "invalid")).toBe(true);
		const classes = await classifySourceNotes(f.source, detail, f.root);
		expect(classes.filter((c) => c.kind === "resolution")).toHaveLength(1);
		const sibling = createAttempt(f.deps.attemptsRoot, {
			item: { source: "tasks", ref: f.id },
			project: f.prefix,
			root: f.root,
		});
		try {
			sibling.log.append("claiming", { ref: f.id });
			const expired = structuredClone(detail);
			expired.task.status = "doing";
			expired.task.owner = "band";
			expired.claim = null;
			expired.park = null;
			const adapter = {
				showNoFetch: async () => expired,
				projectRecords: async () => f.root,
				note: async (_id: string, text: string) => {
					expired.task.notes.push({ at: new Date().toISOString(), by: "band", text });
				},
				park: async (_id: string, next: string, _waiting: string, reason: string) => {
					expired.park = { session: `band:${sibling.id}`, next_step: next, waiting_on: _waiting, reason };
					return { decisionId: null };
				},
			} as unknown as TasksCli;
			expect(
				await recoverTask({
					a: sibling,
					events: sibling.log.read().events,
					tasks: adapter,
					taskId: f.id,
				}),
			).toEqual({ case: 3, writes: ["note", "park"] });
		} finally {
			sibling.lock.release();
		}

		const orphan = structuredClone(detail);
		orphan.task.notes = orphan.task.notes.filter((n) => !n.text.includes('"registration":'));
		expect(
			(await classifySourceNotes(f.source, orphan, f.root)).filter((c) => c.kind === "resolution-attachment"),
		).toMatchObject([{ orphan: true }]);
		const state = await readResolution(f.source, f.deps);
		expect(state.issues.filter((i) => i.check === "fix-lineage-invalid")).toEqual([]);
		for (const mutate of [
			(p: RegistrationProof) => {
				p.intent.fix.fixer = { kind: "human", name: "forged" };
			},
			(p: RegistrationProof) => {
				p.intent.authorityRef = "instruction:forged";
			},
			(p: RegistrationProof) => {
				p.manifest.paths = ["forged.txt"];
			},
			(p: RegistrationProof) => {
				p.intent.source.ref = "tst-aaaaaa";
			},
			(p: RegistrationProof) => {
				p.subject.manifestDigest = "0".repeat(64);
			},
		]) {
			const proof = JSON.parse(bytes);
			mutate(proof);
			const changed = canonicalJson(proof);
			writeFileSync(proofFile.path, changed);
			const copy = structuredClone(detail);
			copy.files[0].bytes = Buffer.byteLength(changed);
			copy.task.notes = copy.task.notes.map((n) => ({
				...n,
				text: n.text.replace(`(${proofFile.bytes} bytes)`, `(${Buffer.byteLength(changed)} bytes)`),
			}));
			expect(
				(await classifySourceNotes(f.source, copy, f.root)).filter((c) => c.kind === "invalid").length,
			).toBeGreaterThan(0);
		}
		writeFileSync(proofFile.path, bytes);
	});
	it("returns exit 1 for capture I/O failure and replays the same created registration once", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "fixed\n");
		const input = registrationInput(f);
		const sourceBefore = await f.tasks.showNoFetch(f.id);
		const run = f.deps.run;
		let hit = false;
		f.deps.run = async (cmd, args, cwd) => {
			if (cmd === "git" && args.includes("update-ref")) {
				hit = true;
				return { code: 1, out: "", err: "injected retained-ref I/O failure" };
			}
			return run(cmd, args, cwd);
		};
		const failed = await f.record(input);
		f.deps.run = run;
		expect(hit).toBe(true);
		const ids = readdirSync(f.deps.attemptsRoot).filter((n) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(n) && n !== f.a.id);
		expect(ids).toHaveLength(1);
		const id = ids[0];
		const log = new EventLog(join(f.deps.attemptsRoot, id, "events.jsonl"));
		expect(log.read().events.map((e) => e.type)).toEqual(["created", "state"]);
		expect(await f.tasks.showNoFetch(f.id)).toEqual(sourceBefore);
		expect(failed).toMatchObject({ exitCode: 1, output: { issues: [{ check: "artifact-unavailable" }] } });
		const result = await f.record(input);
		expect(result).toMatchObject({ exitCode: 0, output: { attempt: id } });
		expect(await f.record(input)).toEqual(result);
		expect(
			readdirSync(f.deps.attemptsRoot).filter((n) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(n) && n !== f.a.id),
		).toEqual([id]);
		const events = log.read().events;
		for (const type of ["created", "artifact", "reported", "ended"])
			expect(events.filter((e) => e.type === type)).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "ended", reason: "external-registered" });
		expect((await f.tasks.showNoFetch(f.id)).task.notes.filter((n) => n.text.includes('"registration":'))).toHaveLength(
			1,
		);
	});
	it.each(["created", "artifact", "attachment", "note", "reported", "report", "ended"])(
		"replays registration crash after %s on the same attempt without duplicate source notes",
		async (boundary) => {
			const f = await artifactFixture();
			f.git("checkout", "-q", "artifact");
			f.commit("code.txt", "fixed\n");
			const input = registrationInput(f);
			let hit = false;
			const append = EventLog.prototype.append;
			const note = TasksCli.prototype.note;
			const attach = TasksCli.prototype.attach;
			const spies = [
				vi.spyOn(EventLog.prototype, "append").mockImplementation(function (this: EventLog, type, payload) {
					if (boundary === "report" && type === "ended" && !hit) {
						hit = true;
						throw new Error("crash before ending");
					}
					const result = append.call(this, type, payload);
					if (type === boundary && !hit) {
						hit = true;
						throw new Error("crash after durable event");
					}
					return result;
				}),
				vi.spyOn(TasksCli.prototype, "note").mockImplementation(async function (this: TasksCli, id, text) {
					const result = await note.call(this, id, text);
					if (boundary === "note" && text.includes('"registration":') && !hit) {
						hit = true;
						throw new Error("crash after source note");
					}
					return result;
				}),
				vi.spyOn(TasksCli.prototype, "attach").mockImplementation(async function (this: TasksCli, ...args) {
					const result = await attach.apply(this, args);
					if (boundary === "attachment" && !hit) {
						hit = true;
						throw new Error("crash after attachment");
					}
					return result;
				}),
			];
			try {
				expect((await f.record(input)).exitCode).not.toBe(0);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
			expect(hit).toBe(true);
			const ids = readdirSync(f.deps.attemptsRoot).filter(
				(n) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(n) && n !== f.a.id,
			);
			expect(ids).toHaveLength(1);
			const id = ids[0];
			const before = new EventLog(join(f.deps.attemptsRoot, id, "events.jsonl")).read().events;
			const notesBefore = (await f.tasks.showNoFetch(f.id)).task.notes;
			if (before.some((e) => e.type === "reported"))
				expect(notesBefore.some((n) => n.text.includes('"registration":'))).toBe(true);
			const recovery = await recoverOne(f.deps.attemptsRoot, id, {
				env: f.env,
				tasksBin: TASKS_BIN,
				stopUnits: async () => {
					throw new Error("must not stop external units");
				},
			});
			if (boundary !== "ended") expect(recovery).toMatchObject({ ended: null, operationId: input.id });
			else expect(recovery.skipped).toBe("already-ended");
			const result = await f.record(input);
			expect(result).toMatchObject({ exitCode: 0, output: { attempt: id } });
			expect(
				(await f.tasks.showNoFetch(f.id)).task.notes.filter((n) => n.text.includes('"registration":')),
			).toHaveLength(1);
			const events = new EventLog(join(f.deps.attemptsRoot, id, "events.jsonl")).read().events;
			expect(events.filter((e) => e.type === "reported")).toHaveLength(1);
			expect(events.at(-1)).toMatchObject({ type: "ended", reason: "external-registered" });
		},
	);
	it("registers an external fix as one retained observation with one verified note and no worker claim", async () => {
		const f = await artifactFixture();
		f.git("checkout", "-q", "artifact");
		f.commit("code.txt", "fixed\n");
		const input = registrationInput(f);
		const result = await f.record(input);
		expect(result.exitCode).toBe(0);
		const report = result.output as { attempt: string; subject: unknown };
		expect(report.attempt).not.toBe(f.a.id);
		const events = readFileSync(join(f.deps.attemptsRoot, report.attempt, "events.jsonl"), "utf8");
		expect(events).toContain('"reason":"external-registered"');
		for (const forbidden of ["claiming", "claimed", "runtime-ended", "verdict"])
			expect(events).not.toContain(`"type":"${forbidden}"`);
		const source = await f.tasks.showNoFetch(f.id);
		expect(source.claim).toBeNull();
		expect(source.park).toBeNull();
		expect(source.task.notes.filter((n) => n.text.includes('"registration":'))).toHaveLength(1);
		expect(source.task.notes.map((n) => n.text).join("\n")).not.toContain(f.root);
		expect((await f.record(input)).output).toEqual(report);
		expect((await f.tasks.showNoFetch(f.id)).task.notes).toEqual(source.task.notes);
		expect((await f.record({ ...input, workspace: join(f.root, "other") })).exitCode).toBe(2);
		expect(
			(
				await f.record({
					...decisionFixture("defer"),
					id: input.id,
					source: f.source,
					request: f.request,
					subject: report.subject,
				})
			).exitCode,
		).toBe(2);
	});
	it("verifies immutable execution prefixes only at a complete event boundary", async () => {
		const f = await artifactFixture();
		const bytes = readFileSync(f.a.log.path);
		const prefix = (count: number) =>
			`execution-log:${f.a.id}:${count}:${createHash("sha256").update(bytes.subarray(0, count)).digest("hex")}`;
		const partial = {
			...decisionFixture("evidence-unavailable"),
			id: "partial-prefix",
			source: f.source,
			request: f.request,
			subject: f.subject,
			missing: [prefix(bytes.length - 1)],
		};
		expect((await f.record(partial)).exitCode).toBe(0);
		expect((await readResolution(f.source, f.deps)).executionPrefixes).toEqual([]);
		const complete = {
			...partial,
			id: "complete-prefix",
			replaces: partial.id,
			expectedDecisionIds: [partial.id],
			missing: [prefix(bytes.length)],
		};
		expect((await f.record(complete)).exitCode).toBe(0);
		expect((await readResolution(f.source, f.deps)).executionPrefixes).toEqual([
			{ attempt: f.a.id, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") },
		]);
	});
	it("records an unknown no-restore boundary without fabricating an attempt or retry permission", async () => {
		const p = await makeProject();
		const id = await addTask(p, "lost evidence");
		const root = tmpDir();
		const decision = {
			...decisionFixture("evidence-unavailable"),
			source: { kind: "tasks", project: p.prefix, ref: id },
			subject: { kind: "unknown", attempt: "01K0000000000000000000000A" },
			request: { id: null, reason: "original request unavailable" },
		};
		const path = join(root, "input.json");
		writeFileSync(path, JSON.stringify(decision));
		const deps = {
			attemptsRoot: join(root, "attempts"),
			tasksBin: TASKS_BIN,
			callerCwd: p.root,
			env: p.env,
			run: runCommand(p.env),
			action: null,
			reviewCap: null,
		};
		expect((await resolveMain(["record", path], deps)).exitCode).toBe(0);
		expect(existsSync(deps.attemptsRoot)).toBe(false);
		const inspected = await resolveMain(["inspect", id], deps);
		expect(JSON.stringify(inspected.output)).toContain("evidence-unavailable");
		expect(JSON.stringify(inspected.output)).toContain('"retryGrants":[]');
	});
	it("publishes exact complete dispositions and replays before stale expectations or lost evidence", async () => {
		const f = await artifactFixture();
		const decision = {
			...decisionFixture("accept"),
			source: f.source,
			subject: f.subject,
			request: f.request,
			dispositions: [
				{ findingId: f.findingId, outcome: "fixed", evidence: ["check:repair"], reason: "tested" },
				{ findingId: f.unverifiedId, outcome: "waived", evidence: ["instruction:fixture"], reason: "source waived" },
			],
		};
		expect((await f.record(decision)).exitCode).toBe(0);
		expect((await readSourceDecisions(f.tasks, f.source)).decisions).toEqual([decision]);
		expect(
			(
				await f.record({
					...decisionFixture("defer"),
					id: "later-decision",
					source: f.source,
					subject: f.subject,
					request: f.request,
					replaces: decision.id,
					expectedDecisionIds: [decision.id],
				})
			).exitCode,
		).toBe(0);
		const manifest = f.a.log.read().events.find((e) => e.type === "artifact")?.manifestPath as string;
		renameSync(manifest, `${manifest}.hidden`);
		const notes = (await f.tasks.showNoFetch(f.id)).task.notes.length;
		expect((await f.record(decision)).exitCode).toBe(0);
		expect((await f.tasks.showNoFetch(f.id)).task.notes).toHaveLength(notes);
	});
	it.each(["missing", "deferred", "unknown", "duplicate", "waiver-unbound", "deferred-p2", "deferred-unverified"])(
		"refuses %s review dispositions before source writes",
		async (mode) => {
			const f = await artifactFixture(mode === "deferred-p2" ? "P2" : "P1");
			const d = {
				...decisionFixture("accept"),
				source: f.source,
				subject: f.subject,
				request: f.request,
				dispositions: [
					{ findingId: f.findingId, outcome: "fixed", evidence: ["check:repair"], reason: "tested" },
					{ findingId: f.unverifiedId, outcome: "waived", evidence: ["instruction:fixture"], reason: "source waived" },
				],
			};
			if (mode === "missing") d.dispositions.pop();
			if (mode === "deferred" || mode === "deferred-p2") d.dispositions[0].outcome = "deferred";
			if (mode === "deferred-unverified") d.dispositions[1].outcome = "deferred";
			if (mode === "unknown") d.dispositions[0].findingId = "finding-unknown";
			if (mode === "duplicate") d.dispositions.push(d.dispositions[0]);
			if (mode === "waiver-unbound") d.dispositions[1].evidence = ["instruction:other"];
			const before = await f.tasks.showNoFetch(f.id);
			expect((await f.record(d)).exitCode).toBe(2);
			expect(await f.tasks.showNoFetch(f.id)).toEqual(before);
		},
	);
	it("inspects and reconciles without policy, model credentials, providers or filesystem writes", async () => {
		const p = await makeProject();
		const { flags, sentinel } = externalPlan(p);
		const id = await addTask(p, "inspect only", flags);
		resetProvider(sentinel);
		const snapshot = () => readdirSync(p.root, { recursive: true }).map(String).sort();
		const before = snapshot();
		for (const command of ["inspect", "reconcile"]) {
			const r = spawnSync(process.execPath, [cli, "resolve", command, id], {
				cwd: p.root,
				env: p.env,
				encoding: "utf8",
			});
			expect(r.stderr).toBe("");
			expect(r.status).toBe(0);
			const report = JSON.parse(r.stdout);
			expect(report.source).toEqual({ identity: { kind: "tasks", project: p.prefix, ref: id }, status: "todo" });
			expect(report.review.cap).toBeNull();
			expect(report.currentRequest).toEqual({
				id: null,
				reason: "current request unbound; supply exact action and local inputs",
			});
			expect(report.resolution.noIntegration).toEqual([]);
			expect(report.resolution.attempts).toEqual([]);
			expect(r.stdout).not.toContain(p.root);
		}
		expect(snapshot()).toEqual(before);
		expect(existsSync(sentinel)).toBe(false);
	});
});

async function fixture() {
	const p = await integrationFixture();
	const ref = await addTask(p, "frozen evidence", [
		"--process",
		"direct",
		"--size",
		"xs",
		"--complexity",
		"low",
		"--tag",
		"band-code-xs",
	]);
	p.git("add", "-A");
	p.git("commit", "-qm", "test: task");
	const base = p.git("rev-parse", "HEAD");
	const source = { kind: "tasks", project: p.prefix, ref };
	const request = await readRequest(p.tasks, await p.tasks.showNoFetch(ref), "code-xs");
	if (!request.ok) throw new Error("fixture request unbound");
	const attemptsRoot = join(tmpDir(), "attempts");
	const a = createAttempt(
		attemptsRoot,
		{ item: { source: "tasks", ref }, project: p.prefix, kind: "code-xs", request: { id: request.id } },
		ATTEMPT,
	);
	const branch = `band/${ref}-fixture`;
	p.git("checkout", "-qb", branch);
	const head = p.commit("result.txt", "captured result\n");
	a.log.append("claiming");
	a.log.append("claimed");
	a.log.append("workspace", { branch, branchPoint: base, path: p.root });
	const captured = await captureArtifact({
		a,
		ws: { path: p.root, name: "fixture", branch, branchPoint: base, reviewBase: base, defaultBranch: "main" },
		source,
		startCommit: base,
		reviewBase: base,
		run: p.run,
	});
	if (!captured.ok) throw new Error(captured.issues.map((x) => x.detail).join(";"));
	const subject = captured.value.subject;
	const finding = { severity: "P1", file: "result.txt", line: 1, summary: "A defect", fix: "repair" };
	const unverified = { requirement: "proof", evidence: "missing" };
	const findingRef = `finding-${createHash("sha256")
		.update(canonicalJson({ subject, index: 0, finding }))
		.digest("hex")}`;
	const unverifiedRef = `unverified-${createHash("sha256")
		.update(canonicalJson({ subject, index: 0, unverified }))
		.digest("hex")}`;
	a.log.append("checks", {
		subject,
		logPath: "/private/check.log",
		exit: { code: 0, signal: null, timedOut: false, stopped: false },
	});
	a.log.append("review", {
		ok: true,
		subject,
		findings: [finding],
		findingRefs: [findingRef],
		unverified: [unverified],
		unverifiedRefs: [unverifiedRef],
		verdict: "changes",
	});
	a.log.append("ended", { reason: "completed" });
	a.lock.release();
	p.git("checkout", "-q", "main");
	const d = { attemptsRoot, tasksBin: TASKS_BIN, callerCwd: p.root, env: p.env, run: p.run, action: "code-xs" };
	const read = () => readResolution(source, d);
	return { ...p, a, source, subject, head, base, attemptsRoot, d, read, findingRef, unverifiedRef };
}

describe("readResolution", () => {
	it("joins registered source and verifies retained manifests, objects and original bound review refs", async () => {
		const p = await fixture();
		const input = await p.read();
		expect(input.evidence[0]).toMatchObject({
			subject: p.subject,
			paths: ["result.txt"],
			reviewBound: true,
			findings: [{ id: p.findingRef }],
			unverified: [{ id: p.unverifiedRef }],
			checks: [{ code: 0 }],
			issues: [],
		});
		expect(JSON.stringify(input.evidence)).not.toContain("/private/check.log");
		expect(
			input.store.attempts[0].ok && input.store.attempts[0].events.some((e) => e.logPath === "/private/check.log"),
		).toBe(true);
		expect(projectResolution(input).attempts[0].integration.state).toBe("not-observed");
	});
	it.each(["missing-manifest", "manifest-bytes", "retained-ref", "missing-tree", "review-ref", "manifest-symlink"])(
		"reports %s without repairing or rewriting frozen evidence",
		async (change) => {
			const p = await fixture();
			const artifact = p.a.log.read().events.find((e) => e.type === "artifact");
			if (!artifact || typeof artifact.manifestPath !== "string") throw new Error("fixture artifact missing");
			if (change === "missing-manifest") rmSync(artifact.manifestPath);
			if (change === "manifest-bytes") writeFileSync(artifact.manifestPath, "{}\n");
			if (change === "manifest-symlink") {
				const copy = join(tmpDir(), "outside.json");
				writeFileSync(copy, readFileSync(artifact.manifestPath));
				rmSync(artifact.manifestPath);
				symlinkSync(copy, artifact.manifestPath);
			}
			if (change === "retained-ref") p.git("update-ref", (artifact.retainedRefs as string[])[0], p.base);
			if (change === "missing-tree") {
				for (const ref of artifact.retainedRefs as string[]) p.git("update-ref", "-d", ref);
				p.git("branch", "-D", `band/${p.source.ref}-fixture`);
				p.git("reflog", "expire", "--expire=now", "--all");
				p.git("gc", "--prune=now");
			}
			if (change === "review-ref")
				p.a.log.append("review", { ok: true, subject: p.subject, findings: [], unverified: [], verdict: "passed" });
			const before = readFileSync(p.a.log.path);
			const input = await p.read();
			expect(input.evidence[0].issues.length).toBeGreaterThan(0);
			expect(readFileSync(p.a.log.path)).toEqual(before);
		},
	);
	it("does not infer a current review from a changed frozen subject", async () => {
		const p = await fixture();
		p.git("checkout", "-q", `band/${p.source.ref}-fixture`);
		p.commit("result.txt", "different\n");
		const next = await captureArtifact({
			a: p.a,
			ws: {
				path: p.root,
				name: "fixture",
				branch: `band/${p.source.ref}-fixture`,
				branchPoint: p.base,
				reviewBase: p.base,
				defaultBranch: "main",
			},
			source: p.source,
			startCommit: p.base,
			reviewBase: p.base,
			run: p.run,
		});
		if (!next.ok) throw new Error("fixture capture failed");
		p.git("checkout", "-q", "main");
		const input = await p.read();
		expect(
			input.evidence.find((e) => e.subject.kind === "git" && e.subject.head === next.value.subject.head)?.reviewBound,
		).toBe(false);
		expect(
			input.evidence.find((e) => e.subject.kind === "git" && e.subject.head === p.subject.head)?.findings[0].id,
		).toBe(p.findingRef);
	});
	it("keeps source judgments readable when local history is absent", async () => {
		const p = await fixture();
		const decision = { ...decisionFixture("request-changes"), source: p.source, subject: p.subject };
		const published = await publishSourceDecision(p.tasks, decision, async () => ({ ok: true, value: null }));
		expect(published.ok).toBe(true);
		rmSync(p.a.dir, { recursive: true });
		const input = await p.read();
		const r = projectResolution(input);
		expect(r.decisions).toContainEqual(decision);
		expect(r.attempts[0].judgment).toBe("request-changes");
		expect(r.attempts[0].issues.map((x) => x.check)).toContain("attempt-evidence-unavailable");
	});
	it("discovers missing histories in execution and passive source notes without treating passive notes as claim proof", async () => {
		const p = await fixture();
		await p.tasks.note(p.source.ref, `band: attempt ${NEXT_ATTEMPT} started — older work`);
		const r = projectResolution(await p.read());
		expect(r.attempts.find((a) => a.id === NEXT_ATTEMPT)?.touched).toBe("unknown");
		expect(r.attempts.find((a) => a.id === NEXT_ATTEMPT)?.issues.map((x) => x.check)).toContain(
			"attempt-evidence-unavailable",
		);
	});
	it("finds a stray attempt branch even without a local log", async () => {
		const p = await fixture();
		p.git("branch", `band/${p.source.ref}-stray`, p.base);
		expect((await p.read()).issues.map((x) => x.check)).toContain("stray-attempt-branch");
	});
	it("restored exact evidence resolves the owned manifest without rewriting its old host locator", async () => {
		const p = await fixture();
		const events = p.a.log.read().events;
		for (const e of events)
			if (e.type === "artifact" && typeof e.manifestPath === "string")
				e.manifestPath = `/other-host/evidence/${e.manifestPath.split("/").at(-1)}`;
		writeFileSync(p.a.log.path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const before = readFileSync(p.a.log.path);
		const input = await p.read();
		expect(input.evidence[0].issues).toEqual([]);
		expect(readFileSync(p.a.log.path)).toEqual(before);
	});
	it("assembles exact source negative proof across tracker-only publication commits", async () => {
		const p = await fixture();
		const negative = {
			...decisionFixture("not-integrated"),
			source: p.source,
			subject: p.subject,
			destination: { repository: p.source.project, ref: "refs/heads/main", commit: p.base },
		};
		expect((await publishSourceDecision(p.tasks, negative, async () => ({ ok: true, value: null }))).ok).toBe(true);
		p.git("add", "tasks");
		p.git("commit", "-qm", "test: source judgment");
		const input = await p.read();
		expect(input.noIntegration).toEqual([
			{ reference: { attempt: ATTEMPT, id: negative.id, digest: decisionDigest(negative) }, issues: [] },
		]);
	});
	it("keeps an ordinary fix edge on its ended execution subject after recapture", async () => {
		const f = await artifactFixture();
		const fix = { ...registrationInput(f).fix, fixer: { kind: "human" as const, name: "operator" } };
		const grant = {
			...decisionFixture("authorize-retry"),
			id: "ordinary-fix",
			source: f.source,
			request: f.request,
			subject: f.subject,
			mode: "fix" as const,
			fix,
			startCommit: f.subject.head,
			reviewBase: f.subject.reviewBase,
		};
		const reference = { attempt: f.a.id, id: grant.id, digest: decisionDigest(grant) };
		f.a.log.append("retry-authorized", { decision: grant, digest: reference.digest });
		f.a.log.append("retry-published", { reference });
		await f.tasks.note(
			f.id,
			`band: attempt ${f.a.id} — resolution ${JSON.stringify({ action: grant.action, actorDisplay: "operator", id: grant.id, retry: reference })}`,
		);
		const b = createAttempt(f.deps.attemptsRoot, {
			item: { source: "tasks", ref: f.id },
			project: f.prefix,
			root: f.root,
			request: { id: f.request.id },
			retry: { predecessor: f.a.id, grant: reference },
			fix,
			fixes: { attempt: f.a.id, revision: f.subject.head },
		});
		f.a.log.append("retry-consumed", { grant: reference, replacement: b.id });
		const workspace = join(tmpDir(), "fix-workspace");
		f.git("worktree", "add", "-q", workspace, "artifact");
		const change = (text: string) => {
			writeFileSync(join(workspace, "code.txt"), text);
			f.git("-C", workspace, "add", "code.txt");
			f.git("-C", workspace, "commit", "-qm", "test: fix output");
		};
		change("fixed output\n");
		const capture = () =>
			captureArtifact({
				a: b,
				ws: {
					path: workspace,
					name: "artifact",
					branch: "artifact",
					branchPoint: f.subject.head,
					reviewBase: f.subject.reviewBase,
					defaultBranch: "main",
				},
				source: f.source,
				startCommit: f.subject.head,
				reviewBase: f.subject.reviewBase,
				run: f.run,
			});
		const captured = await capture();
		if (!captured.ok) throw new Error("original capture failed");
		b.log.append("ended", { reason: "completed" });
		b.lock.release();
		const accepted = {
			...decisionFixture("accept"),
			id: "accept-original-fix",
			source: f.source,
			request: f.request,
			subject: captured.value.subject,
		};
		expect((await f.record(accepted)).exitCode).toBe(0);
		f.git("merge", "--no-ff", "-m", "test: land original fix", captured.value.subject.head);
		change("later unaccepted output\n");
		const later = await capture();
		if (!later.ok) throw new Error("later capture failed");
		const input = await readResolution(f.source, f.deps);
		expect(input.issues.filter((i) => i.check === "fix-lineage-invalid")).toEqual([]);
		expect(input.observations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ subject: f.subject, state: "included-via-fix", creditedAttempt: b.id }),
				expect.objectContaining({ subject: captured.value.subject, state: "observed-ancestry" }),
				expect.objectContaining({ subject: later.value.subject, state: "not-observed" }),
			]),
		);
		expect(projectResolution(input).attempts.find((a) => a.id === b.id)).toMatchObject({
			subject: later.value.subject,
			judgment: "pending",
		});
		expect(input.decisions).toContainEqual(accepted);
	});
	it("does not derive fix lineage from an unconsumed grant or inconsistent created bases", async () => {
		const p = await fixture();
		const predecessor = { ...p.subject, attempt: NEXT_ATTEMPT };
		const fix = {
			predecessor,
			fixer: { kind: "human" as const, name: "operator" },
			findingIds: [],
			unverifiedIds: [],
			instructions: "repair",
			cost: null,
		};
		const grant = {
			...decisionFixture("authorize-retry"),
			source: p.source,
			subject: predecessor,
			mode: "fix" as const,
			startCommit: p.head,
			reviewBase: p.base,
			fix,
		};
		const reference = { attempt: NEXT_ATTEMPT, id: grant.id, digest: decisionDigest(grant) };
		const old = createAttempt(
			p.attemptsRoot,
			{ item: { source: "tasks", ref: p.source.ref }, project: p.prefix },
			NEXT_ATTEMPT,
		);
		old.log.append("artifact", { subject: predecessor });
		old.log.append("claimed");
		old.log.append("ended", { reason: "completed" });
		old.log.append("retry-authorized", { decision: grant, digest: reference.digest });
		old.log.append("retry-published", { reference });
		old.lock.release();
		await p.tasks.note(
			p.source.ref,
			`band: attempt ${NEXT_ATTEMPT} — resolution ${JSON.stringify({ action: grant.action, actorDisplay: "operator", id: grant.id, retry: reference })}`,
		);
		const events = p.a.log.read().events;
		const created = events.find((e) => e.type === "created");
		if (!created) throw new Error("fixture creation missing");
		created.fix = fix;
		created.retry = { predecessor: NEXT_ATTEMPT, grant: reference };
		created.fixes = { attempt: NEXT_ATTEMPT, revision: p.head };
		writeFileSync(p.a.log.path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
		expect((await p.read()).issues.map((x) => x.check)).toContain("fix-lineage-invalid");
	});
	it("refuses decisions read from a different source snapshot even if outer reads agree", async () => {
		const p = await fixture();
		const original = TasksCli.prototype.showNoFetch;
		let shows = 0;
		const decision = { ...decisionFixture("accept"), source: p.source, subject: p.subject };
		const spy = vi.spyOn(TasksCli.prototype, "showNoFetch").mockImplementation(async function (
			this: TasksCli,
			id: string,
		) {
			const detail = await original.call(this, id);
			shows++;
			if (shows === 2)
				detail.task.notes.push({
					at: "2026-10-25T12:00:00Z",
					by: "operator",
					text: `band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action: decision.action, actorDisplay: "operator", id: decision.id, decision })}`,
				});
			return detail;
		});
		try {
			expect((await p.read()).issues.map((x) => x.check)).toContain("source-changed");
		} finally {
			spy.mockRestore();
		}
	});
	it("unreadable corrective acceptance keeps capacity unknown for an unrelated item", async () => {
		const p = await fixture();
		const rejection = { ...decisionFixture("request-changes"), source: p.source, subject: p.subject };
		const acceptance = {
			...decisionFixture("accept"),
			source: p.source,
			subject: p.subject,
			replaces: rejection.id,
			expectedDecisionIds: [rejection.id],
			reason: "Corrected judgment. ".repeat(30),
		};
		const allow = async () => ({ ok: true as const, value: null });
		expect((await publishSourceDecision(p.tasks, rejection, allow)).ok).toBe(true);
		const rejected = projectResolution(await p.read());
		expect(rejected.noIntegration).toEqual([]);
		expect(reviewCapacity({ resolutions: [rejected], storeIssues: [], cap: 1 })).toMatchObject({
			outstanding: 0,
			lower_bound: false,
			headroom: 1,
		});
		expect((await publishSourceDecision(p.tasks, acceptance, allow)).ok).toBe(true);
		const detail = await p.tasks.showNoFetch(p.source.ref);
		const carrier = detail.task.notes
			.map((n) => parseResolutionNote(n.text))
			.find((n) => n?.ok && n.value.id === acceptance.id);
		if (!carrier?.ok || !carrier.value.attachment) throw new Error("fixture correction attachment unavailable");
		rmSync(join(p.root, carrier.value.attachment.path));
		const resolution = projectResolution(await p.read());
		expect(resolution.attempts[0].judgment).toBe("request-changes");
		expect(resolution.issues.map((x) => x.check)).toContain("resolution-invalid");
		const review = reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: 1 });
		expect(review).toMatchObject({ outstanding: 0, lower_bound: true, headroom: null });
		const other = await addTask(p, "unrelated", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--tag",
			"band-code-xs",
		]);
		const snapshot = await projectSnapshot({
			prefix: p.prefix,
			root: p.root,
			kinds: [retryKind],
			policy: retryPolicy,
			tasks: p.tasks,
			run: p.run,
			trialsDir: null,
			now: new Date(),
			attemptsRoot: p.attemptsRoot,
		});
		const opted = snapshot.optedIn.find((o) => o.id === other);
		if (!opted) throw new Error("fixture unrelated task unavailable");
		const result = decideTask(snapshot, opted, review);
		expect(result.decision).toBe("unknown");
		expect(result.reasons.map((r) => r.check)).toContain("review-capacity-unknown");
	});
	it("action-independent reads deliberately leave the request unbound", async () => {
		const p = await fixture();
		const input = await readResolution(p.source, { ...p.d, action: null });
		expect(input.request).toEqual({ id: null, reason: "request action was not supplied" });
	});
});

it("reports accepted open work awaiting integration as a complete read with its capacity still reserved", async () => {
	const f = await artifactFixture();
	const log = f.a.log.read().events;
	const created = log.find((e) => e.type === "created");
	if (!created) throw new Error("fixture created missing");
	const notes = (await f.tasks.showNoFetch(f.id)).task.notes;
	created.noteCursor = { count: notes.length, digest: createHash("sha256").update(canonicalJson(notes)).digest("hex") };
	writeFileSync(join(f.a.dir, "events.jsonl"), `${log.map((e) => JSON.stringify(e)).join("\n")}\n`);
	const accepted = {
		...decisionFixture("accept"),
		source: f.source,
		subject: f.subject,
		request: f.request,
		dispositions: [
			{ findingId: f.findingId, outcome: "fixed", evidence: ["test:fixture-proof"], reason: "fixed" },
			{ findingId: f.unverifiedId, outcome: "fixed", evidence: ["test:fixture-proof"], reason: "answered" },
		],
	};
	expect((await f.record(accepted)).exitCode).toBe(0);
	for (const command of ["inspect", "reconcile"]) {
		const result = await resolveMain([command, f.id], f.deps);
		expect(result.exitCode, JSON.stringify(result.output)).toBe(0);
		expect(result.output).toMatchObject({
			source: { status: "todo" },
			review: { outstanding: 1, lower_bound: false },
			resolution: { issues: [{ check: "accepted-awaiting-integration", attempt: f.a.id }] },
		});
	}
});
