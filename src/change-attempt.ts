/** A change attempt's own phases after its claim: the workspace, tree eligibility, setup and baseline, the worker brief
 * and its context, the worker, the checks, the review and the verdict (docs/attempts.md). The shared lifecycle, the
 * claim and terminal reporting stay in run.ts, which hands them in; this module never imports run.ts. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type TaskText, goalAndAcceptance, workerBrief } from "./adapters/tasks/brief.ts";
import { type Change, captureArtifact } from "./adapters/tasks/change.ts";
import { checkTree } from "./adapters/tasks/eligibility.ts";
import { cancelledNote, reviewNextStep, startNote, verdictNote, workspaceFailedNote } from "./adapters/tasks/notes.ts";
import { type AttemptBases, createWorkspace, setupAndBaseline, workspaceIntent } from "./adapters/tasks/workspace.ts";
import { type Attempt, setState } from "./attempts.ts";
import { runChecks } from "./checks.ts";
import type { Kind } from "./config.ts";
import type { FixDetails } from "./decision.ts";
import { bandEnv } from "./environment.ts";
import type { FactEntry } from "./facts.ts";
import type { CodeSubject } from "./frozen-subject.ts";
import type { Grant } from "./grant.ts";
import { shortId } from "./ids.ts";
import { type LoreSource, resolveLore, selectWorkerInstructions } from "./lore.ts";
import { messageOf } from "./reporting.ts";
import { canonicalJson } from "./request.ts";
import { reviewCaptured, reviewEvent, reviewPrompt, reviewStatus, routedReviewFields, runReview } from "./review.ts";
import type { lookupReviewerEffort } from "./reviewer-effort/index.ts";
import {
	type Checked,
	type PiEvent,
	REVIEW_TOOLS,
	type ReviewLaunchWindow,
	type SessionStop,
	type Verified,
} from "./runtime/index.ts";
import type { Exit, Spawner } from "./scopes.ts";
import { type Run, prefixOf, runCommand } from "./tasks-cli.ts";
import { digestFiles, watchedFiles } from "./userfiles.ts";
import { type Verdict, decideVerdict } from "./verdict.ts";
import { publishWorkerInstructions, workerContext } from "./worker-context.ts";
import { runWorker } from "./worker.ts";

/** How a change attempt ended; run.ts's terminal reporting produces it. */
export interface ChangeAttemptOutcome {
	attemptId: string | null;
	ended: string;
	verdict: Verdict | null;
	reportPath: string | null;
	detail?: string;
	exitCode: 0 | 1 | 2 | 3 | 4 | 5 | 7 | 130;
}

/** What the change path reads: the invocation, the runner's dependencies and the claimed attempt's context. */
export interface ChangeAttemptInput {
	taskId: string;
	signal: AbortSignal;
	env: NodeJS.ProcessEnv;
	spawner: Spawner;
	pi: string;
	piVersion: string;
	tasksBin: string;
	bandRoot: string;
	graceMs: number;
	profile: (root: string) => Promise<string | null>;
	globalInstructions: string | null;
	loreSource: LoreSource | undefined;
	readFact: (fact: string) => Promise<FactEntry | null>;
	observeWorkerEvent: ((event: PiEvent) => void) | undefined;
	root: string;
	/** A change's start and review bases; the path throws when they are missing. */
	bases: AttemptBases | null;
	kind: Pick<Kind, "name" | "context" | "review">;
	show: { task: TaskText };
	grant: Grant;
	fix: FixDetails | null;
	reviewMode: "passing" | "any-change";
	work: Record<string, string>;
	run: Run;
	workRun: Run;
	reviewVerified: Verified | null;
	/** Releases the item lock once workspace effects are recorded. */
	releaseItem: () => void;
	write: (w: { kind: "note"; text: string }) => Promise<void>;
	checkReviewClaim: () => Promise<void>;
	lookupEffort: (worktree: string) => ReturnType<typeof lookupReviewerEffort>;
	checkReviewAuthority: () => Checked<null>;
	verifyAtReview: (window: ReviewLaunchWindow) => Promise<Checked<Verified>>;
	/** run.ts's terminal reporting: writes the report, the note and the park, sweeps units and ends the attempt. */
	report: (
		ended: string,
		exitCode: ChangeAttemptOutcome["exitCode"],
		verdict: Verdict | null,
		note: string,
		park: { next: string; reason: "review" | "environment" | "session" },
	) => Promise<ChangeAttemptOutcome>;
}

/** Whether the evidence describes the tree and the reviewer may read it (docs/attempts.md#checks-and-review). */
export function reviewable(i: {
	mode: "passing" | "any-change";
	workerStop: SessionStop;
	checks: Exit;
	aborted: boolean;
	changeError: boolean;
	treeChanged: boolean;
}): boolean {
	const x = i.checks;
	if (i.aborted || i.changeError || i.treeChanged) return false;
	if (x.error || x.stopError || x.leftover) return false;
	if (i.mode === "any-change") return !x.stopped || x.timedOut;
	return i.workerStop === "settled" && x.code === 0 && !x.signal && !x.timedOut && !x.stopped;
}

/** Runs a claimed change attempt from its workspace to its verdict and reports how it ended. */
export async function runChangeAttempt(a: Attempt, c: ChangeAttemptInput): Promise<ChangeAttemptOutcome> {
	if (!c.bases) throw new Error("a change attempt reached its claim without its bases");
	const bases = c.bases;
	a.log.append("workspace-intent", workspaceIntent(c.root, c.taskId, a.id, bases));
	const wsr = await createWorkspace(c.root, c.taskId, a.id, c.run, bases);
	a.log.append(
		"workspace-result",
		wsr.ok
			? { ok: true, workspace: wsr.ws }
			: { ok: false, detail: wsr.detail, submitted: wsr.submitted, inventory: wsr.inventory },
	);
	c.releaseItem();
	if (!wsr.ok) {
		a.log.append("baseline", { ok: false, step: wsr.step, detail: wsr.detail });
		return c.report("workspace-failed", 3, null, workspaceFailedNote(a.id, wsr.step, wsr.detail), {
			next: `fix the workspace for band attempt ${a.id}: ${wsr.detail.replace(/\s+/g, " ")}`,
			reason: "environment",
		});
	}
	const ws = wsr.ws;
	a.log.append("workspace", { ...ws });
	// Setup and gates run this tree, which a base or moved tip can make differ from the checkout eligibility read.
	let tree: Awaited<ReturnType<typeof checkTree>>;
	try {
		tree = await checkTree(ws.path, c.workRun);
	} catch (error) {
		tree = { check: "tree-check-failed", detail: messageOf(error) };
	}
	if (tree) {
		a.log.append("baseline", { ok: false, step: "tree-eligibility", check: tree.check, detail: tree.detail });
		return c.report(
			c.signal.aborted ? "cancelled" : "workspace-failed",
			c.signal.aborted ? 130 : 3,
			null,
			c.signal.aborted
				? cancelledNote(a.id, "tree-eligibility")
				: workspaceFailedNote(a.id, "tree-eligibility", `${tree.check}: ${tree.detail}`),
			{
				next: `fix the tree for band attempt ${a.id}: ${tree.check}; worktree .worktrees/${ws.name} kept`,
				reason: c.signal.aborted ? "session" : "environment",
			},
		);
	}
	let sb: Awaited<ReturnType<typeof setupAndBaseline>>;
	try {
		sb = await setupAndBaseline(a, ws, c.spawner, c.work, c.grant.checksWallSeconds * 1000, c.workRun, c.signal);
	} catch (error) {
		const detail = messageOf(error);
		a.log.append("baseline", { ok: false, step: "setup discovery", detail });
		return c.report(
			c.signal.aborted ? "cancelled" : "workspace-failed",
			c.signal.aborted ? 130 : 3,
			null,
			c.signal.aborted ? cancelledNote(a.id, "setup discovery") : workspaceFailedNote(a.id, "setup discovery", detail),
			{
				next: `fix setup discovery for band attempt ${a.id}: ${detail.replace(/\s+/g, " ")}; worktree .worktrees/${ws.name} kept`,
				reason: c.signal.aborted ? "session" : "environment",
			},
		);
	}
	a.log.append("baseline", sb.ok ? { ok: true } : { ok: false, step: sb.step, logPath: sb.logPath, exit: sb.exit });
	if (c.signal.aborted)
		return c.report("cancelled", 130, null, cancelledNote(a.id, sb.ok ? "baseline" : sb.step), {
			next: `decide on cancelled band attempt ${a.id}: worktree .worktrees/${ws.name} kept`,
			reason: "session",
		});
	if (!sb.ok)
		return c.report("workspace-failed", 3, null, workspaceFailedNote(a.id, sb.step, `see ${sb.logPath}`), {
			next: `fix ${sb.step} for band attempt ${a.id}; worktree .worktrees/${ws.name} kept`,
			reason: "environment",
		});

	await c.write({
		kind: "note",
		text: startNote(a.id, c.kind.name, c.grant.worker.id, shortId(a.id)),
	});

	const contextFailed = (phase: "worker profile" | "global context selection", error: unknown) => {
		const detail = messageOf(error);
		a.log.append("worker-context-failed", { phase, detail });
		return c.report("workspace-failed", 3, null, workspaceFailedNote(a.id, phase, detail), {
			next: `repair ${phase} for band attempt ${a.id}`,
			reason: c.signal.aborted ? "session" : "environment",
		});
	};
	let profile: string | null = null;
	if (c.kind.context.includes("profile")) {
		try {
			profile = await c.profile(c.root);
		} catch (error) {
			return contextFailed("worker profile", error);
		}
	}
	const { goal, acceptance } = goalAndAcceptance(c.show.task);
	const brief = workerBrief({
		taskId: c.taskId,
		goal,
		acceptance,
		gate: "just gate",
		worktree: ws.path,
		branch: ws.branch,
		profile,
		fix: c.fix,
	});
	const contextFiles: import("./agent-dir.ts").ContextFile[] = [];
	if (c.kind.context.includes("global")) {
		try {
			if (!c.globalInstructions) throw new Error("no global instructions source");
			const env = bandEnv(c.env);
			const declaration = await workerContext({
				root: ws.path,
				project: prefixOf(c.taskId),
				model: c.grant.worker.id,
				pi: c.pi,
				piVersion: c.piVersion,
				tools: c.grant.tools,
				tasksBin: c.tasksBin,
				run: runCommand(env, c.signal),
				readFact: c.readFact,
			});
			const selection = await selectWorkerInstructions({
				source: c.loreSource ?? (await resolveLore(c.tasksBin, env, c.signal)),
				context: declaration,
				globalPath: c.globalInstructions,
				dir: a.dir,
				env,
				signal: c.signal,
			});
			const { file, ...publication } = publishWorkerInstructions(a.dir, selection, declaration);
			a.log.append("worker-context", publication);
			contextFiles.push(file);
		} catch (error) {
			return contextFailed("global context selection", error);
		}
	}
	const watched = watchedFiles(c.env);
	const git = (args: string[]) => c.run("git", ["-C", ws.path, ...args], ws.path).then((r) => r.out);
	const {
		session: sr,
		localAfter,
		configChanges: workerConfigChanges,
	} = await runWorker({
		attempt: a,
		spawner: c.spawner,
		pi: c.pi,
		piVersion: c.piVersion,
		graceMs: c.graceMs,
		signal: c.signal,
		grant: c.grant,
		cwd: ws.path,
		brief,
		env: c.work,
		extraArgs: [],
		contextFiles,
		userFiles: watched,
		observeEvent: c.observeWorkerEvent,
		endedFields: async () => ({
			commits: await git(["log", "--format=%H %s", `${ws.branchPoint}..HEAD`]),
			status: await git(["status", "--porcelain"]),
		}),
	});

	const logChange = (label: string, ch: Change) =>
		a.log.append(label, {
			hasChange: ch.hasChange,
			diffStat: ch.diffStat,
			paths: ch.paths,
			head: ch.head,
			tree: ch.tree,
			uncommittedDigest: ch.uncommittedDigest,
			touchesTasks: ch.touchesTasks,
			digest: ch.digest,
		});
	const startCommit = ws.branchPoint;
	const reviewBase = ws.reviewBase;
	const capture = async () => {
		const result = await captureArtifact({
			a,
			ws,
			source: { kind: "tasks", project: prefixOf(c.taskId), ref: c.taskId },
			startCommit,
			reviewBase,
			run: c.run,
		});
		if (!result.ok) a.log.append("artifact-unavailable", { issues: result.issues });
		return result;
	};
	const snapshot = await capture();
	if (!snapshot.ok) a.log.append("change", { ok: false, detail: snapshot.issues.map((i) => i.detail).join("; ") });
	else logChange("change", snapshot.value.change);
	let change: Change | null = snapshot.ok ? snapshot.value.change : null;
	let changeError = snapshot.ok ? undefined : snapshot.issues.map((i) => i.detail).join("; ");
	let treeChangedByChecks: string[] | undefined;
	let treeChangedByReview = false;
	let subject: CodeSubject | null = snapshot.ok ? snapshot.value.subject : null;
	let checks: Awaited<ReturnType<typeof runChecks>> | null = null;
	let review: Awaited<ReturnType<typeof runReview>> | null = null;
	// A worker whose leftovers could not be ended must not have checks run beside them.
	if (change?.hasChange && sr.stop !== "cancelled" && !c.signal.aborted && !sr.exit.leftover && !sr.exit.stopError) {
		setState(a, "verifying");
		checks = await runChecks(a, c.spawner, ws.path, c.work, c.grant.checksWallSeconds * 1000, c.signal);
		a.log.append("checks", {
			exit: checks.exit,
			logPath: checks.logPath,
			subject,
			head: change.head,
			uncommittedDigest: change.uncommittedDigest,
		});
		// The verdict and the review must describe the tree the checks left: take the snapshot again.
		const after = await capture();
		if (!after.ok) changeError = after.issues.map((i) => i.detail).join("; ");
		else {
			logChange("change-after-checks", after.value.change);
			const stale = canonicalJson(after.value.subject) !== canonicalJson(subject);
			a.log.append("checks-coverage", { stale, checked: subject, current: after.value.subject });
			if (stale) {
				const before = new Set(change.paths);
				treeChangedByChecks = after.value.change.paths.filter((p) => !before.has(p));
				if (treeChangedByChecks.length === 0)
					treeChangedByChecks = [
						after.value.change.head !== change.head ? "(HEAD changed)" : "(content of already changed paths)",
					];
			}
			change = after.value.change;
			subject = after.value.subject;
		}
		if (
			reviewable({
				mode: c.reviewMode,
				workerStop: sr.stop,
				checks: checks.exit,
				aborted: c.signal.aborted,
				changeError: changeError !== undefined,
				treeChanged: treeChangedByChecks !== undefined,
			})
		) {
			setState(a, "reviewing");
			const reviewChange = change;
			const reviewChecks = checks;
			const rubricPath = join(c.bandRoot, c.kind.review.rubric);
			const promptData = (agentsMd: string | null, rubric: string) => ({
				subject: subject ?? undefined,
				agentsMd,
				goal,
				acceptance,
				diff: reviewChange.diff,
				diffShape: reviewChange.diffShape,
				checkLog: readFileSync(reviewChecks.logPath, "utf8"),
				rubric,
				status: reviewStatus({
					workerStop: sr.stop,
					checks: reviewChecks.exit,
					uncommitted: reviewChange.uncommittedDigest !== null,
				}),
			});
			if (c.grant.reviewRoute) {
				if (!subject || !c.reviewVerified)
					throw new Error("routed review requires a verified configuration and frozen code subject");
				review = await reviewCaptured({
					attempt: a,
					grant: c.grant,
					verified: c.reviewVerified,
					subject,
					repo: ws.path,
					rubricBytes: readFileSync(rubricPath),
					prompt: (rubric) => promptData(null, rubric),
					checkClaim: c.checkReviewClaim,
					lookupEffort: () => c.lookupEffort(ws.path),
					verify: c.verifyAtReview,
					checkAuthority: c.checkReviewAuthority,
					spawner: (spec) => {
						const env = { ...spec.env };
						for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])
							if (c.env[key] !== undefined) env[key] = c.env[key] as string;
						return c.spawner({ ...spec, env });
					},
					signal: c.signal,
				});
			} else {
				review = await runReview(a, c.spawner, {
					pi: c.pi,
					piVersion: c.piVersion,
					grant: c.grant,
					wsPath: ws.path,
					env: c.work,
					prompt: () => {
						const agentsPath = join(ws.path, "AGENTS.md");
						const rubricBytes = readFileSync(rubricPath);
						return {
							text: reviewPrompt(
								promptData(
									existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : null,
									new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rubricBytes),
								),
							),
							rubric: {
								path: c.kind.review.rubric,
								sha256: createHash("sha256").update(rubricBytes).digest("hex"),
							},
						};
					},
					checkClaim: c.checkReviewClaim,
					tools: REVIEW_TOOLS,
					lookupEffort: () => c.lookupEffort(ws.path),
					graceMs: c.graceMs,
					signal: c.signal,
				});
			}
			const routeEvidence = review.routed ? routedReviewFields(review.routed) : {};
			a.log.append("review", { ...reviewEvent(review, subject), ...routeEvidence });
			const afterReview = await capture();
			if (!afterReview.ok) changeError = afterReview.issues.map((i) => i.detail).join("; ");
			else {
				logChange("change-after-review", afterReview.value.change);
				treeChangedByReview = canonicalJson(afterReview.value.subject) !== canonicalJson(subject);
				a.log.append("review-coverage", {
					stale: treeChangedByReview,
					reviewed: subject,
					current: afterReview.value.subject,
				});
				change = afterReview.value.change;
			}
		}
	}
	a.log.append("user-files", { phase: "after", digests: digestFiles(watched) });
	const cancelled = c.signal.aborted || sr.stop === "cancelled";
	const verdict = decideVerdict({
		change,
		workerStop: sr.stop,
		checks,
		review,
		reviewerModel: c.grant.reviewer.id,
		cancelled,
		changeError,
		treeChangedByChecks,
		treeChangedByReview,
		leftovers: [sr.exit.leftover, checks?.exit.leftover, review?.session?.exit.leftover].filter((l): l is string =>
			Boolean(l),
		),
		providerConfigChanges: [
			...workerConfigChanges.map((change) => `worker ${change}`),
			...(review?.providerConfig?.changes ?? []).map((change) => `reviewer ${change}`),
		],
		localPostcheckFailures: [
			["worker", localAfter],
			["reviewer", review?.local.after ?? null],
		].flatMap(([role, check]) =>
			check && typeof check === "object" && !check.ok ? [`${role} ${check.check}: ${check.detail}`] : [],
		),
	});
	a.log.append("verdict", { ...verdict });

	const ended = cancelled
		? "cancelled"
		: sr.stop === "errored"
			? "runtime-failed"
			: sr.stop === "settled"
				? "completed"
				: "limit";
	return c.report(
		ended,
		ended === "cancelled" ? 130 : 0,
		verdict,
		verdictNote(a.id, verdict.outcome, c.grant.worker.id, c.grant.reviewer.id),
		{
			next: reviewNextStep(a.id, ws.branch, ws.name, verdict.outcome),
			reason: "review",
		},
	);
}
