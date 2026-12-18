import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { readSourceDecisions } from "../../src/adapters/tasks/resolution.ts";
import { type ResolveMainDeps, resolveMain } from "../../src/commands/resolve.ts";
import { loadKind } from "../../src/config.ts";
import type { CodeSubject } from "../../src/frozen-subject.ts";
import { kindDigest } from "../../src/grant.ts";
import { activeDecisions } from "../../src/resolution.ts";
import type { Decision } from "../../src/resolution.ts";
import type { ResolutionReport } from "../../src/resolve.ts";
import { bandRun } from "../../src/run.ts";
import { plainSpawner } from "../../src/scopes.ts";
import { TasksCli, runCommand } from "../../src/tasks-cli.ts";
import { decisionFixture } from "./resolution.ts";
import { events, handback, hello, run, setReviewCap, setup } from "./run.ts";
import { TASKS_BIN, addTask, makeProject } from "./tasks-project.ts";

/** Only ordinary source calls use the tracing script. The fence fixture always executes native Tasks. */
export function traceWithNativeWriter(wrapper: string) {
	const original = TasksCli.prototype.qualifyClaimWriter;
	const spy = vi.spyOn(TasksCli.prototype, "qualifyClaimWriter").mockImplementation(function (this: TasksCli) {
		return original.call(
			this.bin === wrapper
				? new TasksCli({ bin: TASKS_BIN, env: this.env, cwd: this.cwd, timeoutMs: this.timeoutMs })
				: this,
		);
	});
	nativeWriterTraces.push(() => spy.mockRestore());
}
const nativeWriterTraces: Array<() => void> = [];
afterEach(() => {
	for (const restore of nativeWriterTraces.splice(0).reverse()) restore();
});

const scratch = new Set<string>();
afterEach(() => {
	for (const path of scratch) rmSync(path, { recursive: true, force: true });
	scratch.clear();
});

/** Real source/Git/decision boundaries; only pi and scope launching are fixtures. */
export async function workflow(mode: "fresh" | "fix" = "fresh", comparison = false) {
	const p = await makeProject();
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: p.root, env: p.env, encoding: "utf8", stdio: "pipe" }).trim();
	const config = join(p.root, "tasks", ".config.toml");
	const configText = readFileSync(config, "utf8");
	writeFileSync(
		config,
		configText.includes("[git]")
			? configText.replace("commit = false", "commit = true")
			: `${configText}\n[git]\ncommit = true\n`,
	);
	const id = await addTask(p, "Add inherited.txt and repair.txt");
	git("add", "tasks");
	git("commit", "-qm", "test: source fixture", "--allow-empty");
	const { deps, dir, policyPath } = setup(p, {
		...hello,
		edits: [{ path: "inherited.txt", content: "inherited defect\n" }],
	});
	scratch.add(dir);
	// Keep every subprocess on this fixture's explicit environment, including credential and Git configuration.
	deps.env = {
		PATH: p.env.PATH,
		HOME: p.env.HOME,
		USER: p.env.USER,
		XDG_CONFIG_HOME: p.env.XDG_CONFIG_HOME,
		XDG_STATE_HOME: p.env.XDG_STATE_HOME,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		FAKE_PI_SCRIPTS: deps.env.FAKE_PI_SCRIPTS,
	};
	const sessionCommands: { role: string; read: () => string[] }[] = [];
	deps.spawner = (spec) => {
		const running = plainSpawner(spec);
		if (running.child.stdin && /-(worker|review)-/.test(spec.unit)) {
			const writes = vi.spyOn(running.child.stdin, "write");
			sessionCommands.push({
				role: spec.unit.includes("-worker-") ? "worker" : "review",
				read: () => writes.mock.calls.map(([chunk]) => String(chunk)),
			});
		}
		return running;
	};
	const crewIssuedCommands: { bin: string; args: string[] }[] = [];
	const commandDir = join(dir, "command-bin");
	mkdirSync(commandDir);
	const realGit = execFileSync("which", ["git"], { env: p.env, encoding: "utf8" }).trim();
	const trace = join(dir, "commands.nul");
	writeFileSync(trace, "");
	for (const [name, target] of [
		["git", realGit],
		["tasks", TASKS_BIN],
	]) {
		const path = join(commandDir, name);
		writeFileSync(
			path,
			`#!/bin/sh\nprintf '%s\\0' '${name}' "$@" >> '${trace}'\nprintf '\\n' >> '${trace}'\nexec '${target}' "$@"\n`,
			{ mode: 0o755 },
		);
	}
	deps.env.PATH = `${commandDir}:${p.env.PATH}`;
	deps.tasksBin = join(commandDir, "tasks");
	traceWithNativeWriter(deps.tasksBin);
	const operatorEnv = {
		PATH: p.env.PATH,
		HOME: p.env.HOME,
		USER: p.env.USER,
		XDG_CONFIG_HOME: p.env.XDG_CONFIG_HOME,
		XDG_STATE_HOME: p.env.XDG_STATE_HOME,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		TASKS_SESSION: "person:resolution",
		TASKS_SESSION_PID: String(process.pid),
		TASKS_OWNER: "operator",
	};
	const resolveDeps: ResolveMainDeps = {
		attemptsRoot: deps.attemptsRoot,
		tasksBin: deps.tasksBin,
		callerCwd: p.root,
		env: operatorEnv,
		run: runCommand({ ...operatorEnv, PATH: deps.env.PATH }),
		action: "code-xs",
		reviewCap: 1,
	};
	const first = await run(id, policyPath, deps);
	expect(first, first.detail).toMatchObject({ ended: "completed" });
	const A = { id: first.attemptId as string, reportPath: first.reportPath as string };
	const originalAReport = readFileSync(A.reportPath);
	const originalAExecution = events(deps, A.id).filter((e) =>
		["verdict", "review", "checks", "runtime-ended"].includes(e.type),
	);
	const source = { kind: "tasks", project: p.prefix, ref: id };
	const records: { file: string; decision: Decision; argv: string[] }[] = [];
	const checkpoints: unknown[] = [];
	const inspect = async (stage = "inspection"): Promise<ResolutionReport> => {
		const r = await resolveMain(["inspect", id], resolveDeps);
		const report = r.output as ResolutionReport;
		expect(r.exitCode, JSON.stringify(report.resolution?.issues)).toBe(0);
		checkpoints.push({
			stage,
			source: report.source,
			review: report.review,
			attempts: report.resolution.attempts.map((a) => ({
				id: a.id,
				agentVerdict: a.agentVerdict,
				judgment: a.judgment,
				integration: a.integration.state,
				supersededBy: a.supersededBy,
				countsReview: a.countsReview,
			})),
			retry: report.resolution.retryGrants,
		});
		return report;
	};
	const subject = (attempt: string): CodeSubject =>
		events(deps, attempt).findLast((e) => e.type === "artifact")?.subject as CodeSubject;
	const decision = async <T extends Decision["action"]>(
		action: T,
		attempt: string,
		extra: Record<string, unknown> = {},
	) => {
		const created = events(deps, attempt).find((e) => e.type === "created");
		const request = created?.request as { id?: unknown } | undefined;
		if (typeof request?.id !== "string") throw new Error("fixture needs its actual bound created request");
		const sourceRead = await readSourceDecisions(p.tasks, source);
		if (sourceRead.issues.length) throw new Error(JSON.stringify(sourceRead.issues));
		const value = {
			...decisionFixture(action),
			source,
			subject: subject(attempt),
			request: { id: request.id, reason: null },
			...(action === "not-integrated" ? { sourceState: sourceRead.detail.task.status } : {}),
			id: `${action}-${attempt}`,
			expectedDecisionIds: activeDecisions(sourceRead.decisions)
				.active.map((d) => d.id)
				.sort(),
			...extra,
		};
		const path = join(dir, `${value.id}.json`);
		writeFileSync(path, JSON.stringify(value));
		const result = await resolveMain(["record", path, "--action", "code-xs"], resolveDeps);
		expect(result.exitCode, JSON.stringify({ action, output: result.output })).toBe(0);
		records.push({
			file: `${value.id}.json`,
			decision: value as Decision,
			argv: ["band", "resolve", "record", `<input-directory>/${value.id}.json`, "--action", "code-xs"],
		});
		return value as Decision & { action: T };
	};
	expect((await inspect("A-parked")).review.outstanding).toBe(1);
	expect((await p.tasks.showNoFetch(id)).park?.next_step).toContain("band resolve inspect");
	if (!comparison) {
		await decision("request-changes", A.id);
		expect((await inspect("A-rejected")).review.outstanding).toBe(0);
	}
	const reconciled = await resolveMain(["reconcile", id], resolveDeps);
	expect(reconciled.exitCode).toBe(0);
	const destination = { repository: p.prefix, ref: "refs/heads/main", commit: git("rev-parse", "main") };
	await decision("not-integrated", A.id, { destination });
	const kind = loadKind(join(deps.bandRoot, "kinds", "code-xs.toml"));
	const oldSubject = subject(A.id);
	const grant = await decision("authorize-retry", A.id, {
		id: "retry-A",
		mode,
		startCommit: mode === "fix" ? oldSubject.head : destination.commit,
		reviewBase: mode === "fix" ? oldSubject.reviewBase : destination.commit,
		comparisonSubjects: comparison ? [oldSubject] : [],
		constraints: {
			kind: kind.name,
			kindDigest: kindDigest(kind),
			workerModel: "openrouter/fake-worker",
			reviewerModel: "openrouter/fake-reviewer",
			tools: ["read", "bash"],
			budget: { usd: 1, tokens: 1234, wallSeconds: 40 },
			reviewBudget: { usd: 1, tokens: 567, wallSeconds: 30 },
			checksWallSeconds: 20,
			reviewMode: "any-change",
		},
		fix:
			mode === "fix"
				? {
						predecessor: oldSubject,
						fixer: { kind: "human", name: "operator" },
						findingIds: [],
						unverifiedIds: [],
						instructions: "Repair while reviewing the whole inherited deliverable",
						cost: { tokens: null, catalogUsd: null, wallSeconds: null, humanMinutes: 3, provenance: "operator report" },
					}
				: null,
	});
	handback(p, id);
	writeFileSync(
		join(dir, "worker.json"),
		JSON.stringify({ ...hello, edits: [{ path: "repair.txt", content: "repair\n" }] }),
	);
	const cap = (n: number) => {
		setReviewCap(policyPath, n);
		resolveDeps.reviewCap = n;
	};
	const retry = () =>
		bandRun({ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal }, deps);
	const assertUnused = () => expect(events(deps, A.id).filter((e) => e.type === "retry-consumed")).toEqual([]);
	const finish = async (B: Awaited<ReturnType<typeof retry>>) => {
		expect(B, B.detail).toMatchObject({ ended: "completed" });
		const BId = B.attemptId as string;
		const afterB = await inspect("B-pending-judgment");
		expect(afterB.review.outstanding).toBe(comparison ? 2 : 1);
		expect(afterB.resolution.attempts.find((a) => a.id === BId)).toMatchObject({
			judgment: "pending",
			agentVerdict: B.verdict?.outcome,
		});
		expect(events(deps, BId).find((e) => e.type === "created")?.retry).toMatchObject({ grant: { id: grant.id } });
		await decision("accept", BId);
		await decision("supersede", A.id, { replacement: subject(BId) });
		const afterAcceptance = await inspect("B-accepted-A-superseded");
		expect(afterAcceptance.review.outstanding).toBe(1);
		expect(afterAcceptance.resolution.attempts.find((a) => a.id === BId)?.judgment).toBe("accepted");
		const ws = events(deps, BId).find((e) => e.type === "workspace");
		git("merge", "--no-ff", "-m", "test: authorized fixture integration", String(ws?.branch));
		const afterIntegration = await inspect("operator-integrated-source-open");
		expect(afterIntegration.review.outstanding).toBe(0);
		expect(afterIntegration.source.status).not.toBe("done");
		expect(afterIntegration.resolution.attempts.find((a) => a.id === BId)?.integration.state).toBe("observed-ancestry");
		if (mode === "fix") {
			expect(afterIntegration.resolution.attempts.find((a) => a.id === A.id)?.integration).toMatchObject({
				state: "included-via-fix",
				creditedAttempt: BId,
			});
			const report = readFileSync(B.reportPath as string, "utf8");
			expect(report).toContain("inherited.txt");
			expect(report).toContain("repair.txt");
			const prompt = (role: string) =>
				sessionCommands
					.filter((s) => s.role === role)
					.at(-1)
					?.read()
					.map((s) => JSON.parse(s))
					.find((c) => c.type === "prompt")?.message;
			expect(prompt("worker")).toContain("whole inherited deliverable");
			expect(prompt("review")).toContain("inherited.txt");
			expect(prompt("review")).toContain("repair.txt");
			expect(prompt("review")).toContain(oldSubject.reviewBase);
		}
		execFileSync(TASKS_BIN, ["start", id], { cwd: p.root, env: operatorEnv });
		execFileSync(TASKS_BIN, ["done", id, "Accepted B and verified fixture integration"], {
			cwd: p.root,
			env: operatorEnv,
		});
		expect((await inspect("source-owner-closed")).source.status).toBe("done");
		const consumedGrantIds = events(deps, A.id)
			.filter((e) => e.type === "retry-consumed")
			.map((e) => (e.grant as { id: string }).id);
		expect(consumedGrantIds).toEqual([grant.id]);
		expect(readFileSync(A.reportPath)).toEqual(originalAReport);
		expect(events(deps, A.id).filter((e) => ["verdict", "review", "checks", "runtime-ended"].includes(e.type))).toEqual(
			originalAExecution,
		);
		expect(afterIntegration.resolution.attempts.find((a) => a.id === A.id)?.judgment).toBe(
			comparison ? "pending" : "request-changes",
		);
		for (const row of readFileSync(trace, "utf8").trimEnd().split("\n")) {
			const [bin, ...args] = row.split("\0");
			args.pop();
			crewIssuedCommands.push({ bin, args });
		}
		expect(
			crewIssuedCommands.some((c) => c.bin === "git" && c.args.includes("worktree") && c.args.includes("add")),
		).toBe(true);
		expect(
			events(deps, A.id).some(
				(event) =>
					event.type === "claim-publication" && (event.result as { outcome?: string })?.outcome === "committed",
			),
		).toBe(true);
		expect(
			crewIssuedCommands.some(({ bin, args }) =>
				bin === "git"
					? args.some((a) => ["merge", "push"].includes(a)) ||
						(args.includes("branch") && args.some((a) => ["-D", "-d"].includes(a))) ||
						(args.includes("worktree") && args.includes("remove"))
					: args.some((a) => ["done", "drop", "delete"].includes(a)),
			),
		).toBe(false);
		expect(
			(await p.tasks.showNoFetch(id)).task.notes
				.filter((n) => n.text.startsWith("band:"))
				.some((n) => n.text.includes(dir)),
		).toBe(false);
		return {
			schema: 1,
			source,
			mode,
			records,
			checkpoints,
			operatorActions: [
				{ argv: ["tasks", "start", id] },
				{ argv: ["tasks", "edit", id, "--status", "todo"] },
				{ argv: ["band", "run", id, "--retry", grant.id] },
				{ argv: ["git", "merge", "--no-ff", "-m", "test: authorized fixture integration", String(ws?.branch)] },
				{ argv: ["tasks", "start", id] },
				{ argv: ["tasks", "done", id, "Accepted B and verified fixture integration"] },
			],
			executionEvidence: {
				originalAReportUnchanged: true,
				originalAExecutionUnchanged: true,
				consumedGrantIds,
				crewIssuedNoMergePushCloseOrDelete: true,
			},
			portability:
				"Only record-file locators are replaced by <input-directory>; payloads and immutable ids are the exact exercised values. Run uses the real bandRun entrypoint; The isolated run-cli regression exercises run --retry forwarding/refusal without model launch; runtime inheritance is covered by Task8 tests. Git merge/tasks done are fixture operator actions, never band-issued.",
		};
	};
	const occupy = async () => {
		const other = await addTask(p, "Unrelated pending review");
		const result = await run(other, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "completed" });
		return {
			id: result.attemptId as string,
			release: async () => {
				const attempt = result.attemptId as string;
				const created = events(deps, attempt).find((e) => e.type === "created");
				const value = {
					...decisionFixture("request-changes"),
					source: { ...source, ref: other },
					subject: subject(attempt),
					request: { id: (created?.request as { id: string }).id, reason: null },
				};
				const path = join(dir, "reject-unrelated.json");
				writeFileSync(path, JSON.stringify(value));
				const recorded = await resolveMain(["record", path], resolveDeps);
				expect(recorded.exitCode, JSON.stringify(recorded.output)).toBe(0);
			},
		};
	};
	return {
		p,
		id,
		deps,
		dir,
		policyPath,
		resolveDeps,
		A,
		originalAReport,
		grant,
		inspect,
		decision,
		cap,
		retry,
		assertUnused,
		finish,
		subject,
		occupy,
	};
}
