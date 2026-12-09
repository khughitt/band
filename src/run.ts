import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goalAndAcceptance, workerBrief } from "./adapters/tasks/brief.ts";
import { type Change, captureArtifact } from "./adapters/tasks/change.ts";
import { openDestination } from "./adapters/tasks/destination.ts";
import { checkEligibility, checkTree, projectChecks } from "./adapters/tasks/eligibility.ts";
import {
	type QualifiedWriter,
	claimBasis,
	claimStateDigest,
	claimTask,
	recoverTask,
	verifyTaskClaim,
} from "./adapters/tasks/index.ts";
import {
	cancelledNote,
	documentNextStep,
	documentStartNote,
	reviewNextStep,
	startNote,
	verdictNote,
	workspaceFailedNote,
	writeToTask,
} from "./adapters/tasks/notes.ts";
import { noteCursor } from "./adapters/tasks/resolution.ts";
import { readRequest } from "./adapters/tasks/snapshot.ts";
import {
	type AttemptBases,
	createWorkspace,
	resolveAttemptBases,
	setupAndBaseline,
	workspaceIntent,
} from "./adapters/tasks/workspace.ts";
import {
	type AdmissionStore,
	type ReservationRef,
	admissionValue,
	cancelAdmission,
	evidenceDigest,
	missingAdmissionHistory,
	openAdmission,
	readAdmission,
	reserveAdmission,
	verifyAdmission,
} from "./admission/index.ts";
import { type Attempt, createAttempt, openLocked, setState } from "./attempts.ts";
import { captureCommand, observedControl } from "./capture.ts";
import { runChecks } from "./checks.ts";
import { type Kind, type Policy, isRevisionKind, loadKind, loadPolicy } from "./config.ts";
import { type RevisionInbox, relayInbox } from "./conversation/index.ts";
import {
	type SealedInput,
	documentAttempt,
	prepareDocument,
	recheckInput,
	revisionDocumentAttempt,
} from "./curation/index.ts";
import { bandEnv, insideScope, which, workEnv, writeTasksShim } from "./environment.ts";
import type { FactEntry } from "./facts.ts";
import type { CodeSubject, Issue } from "./frozen-subject.ts";
import { type Grant, type Overrides, computeGrant, computeRetryGrant, kindDigest } from "./grant.ts";
import { shortId } from "./ids.ts";
import type { LockHandle } from "./lock.ts";
import { type LoreSource, type SelectionPin, resolveLore, selectWorkerInstructions } from "./lore.ts";
import { preflight } from "./preflight.ts";
import { type LaunchReport, type Launcher, heldDetail, reportOf } from "./quiet-host.ts";
import { type Recovered, recoverItem, settleRecordedReservation, userFileChanges } from "./recovery.ts";
import { renderReport } from "./report.ts";
import { canonicalJson } from "./request.ts";
import { consumeRetry, tryItemLock } from "./resolution-store.ts";
import {
	type Decision,
	type DecisionRef,
	type FixDetails,
	type Resolution,
	type ResolutionInput,
	type SourceId,
	checkClaimedAdmission,
	checkRetry,
	classifyRetryReasons,
	projectResolution,
	terminalSubject,
} from "./resolution.ts";
import { type ResolveDeps, publicationCapability, readResolution, readResolutions } from "./resolve.ts";
import { reviewCaptured, reviewEvent, reviewPrompt, reviewStatus, routedReviewFields, runReview } from "./review.ts";
import { lookupReviewerEffort } from "./reviewer-effort/index.ts";
import { publishRevisionQuestion } from "./revision/index.ts";
import { projectRounds } from "./revision/projection/index.ts";
import {
	type PiEvent,
	REVIEW_TOOLS,
	type SessionStop,
	type Verified,
	type VerifyDeps,
	productionReviewVerification,
	verifyReviewRoute,
	withinMs,
} from "./runtime/index.ts";
import { type Exit, type Running, type Spawner, startInScope } from "./scopes.ts";
import { reviewCapacity } from "./sweep.ts";
import { type Run, type TaskDetail, type TaskShow, TasksCli, prefixOf, readyFilter, runCommand } from "./tasks-cli.ts";
import { digestFiles, watchedFiles } from "./userfiles.ts";
import { type Verdict, decideVerdict } from "./verdict.ts";
import { publishWorkerInstructions, workerContext } from "./worker-context.ts";
import { runWorker } from "./worker.ts";

export interface RunDeps {
	env: NodeJS.ProcessEnv;
	spawner: Spawner;
	pi: string;
	tasksBin: string;
	reviewEffort: string;
	readFact: (fact: string) => Promise<FactEntry | null>;
	attemptsRoot: string;
	graceMs: number;
	profile: (root: string) => Promise<string | null>;
	globalInstructions: string | null;
	loreSource?: LoreSource;
	comparison?: { taskId: string; arm: "full" | "selected"; pin: SelectionPin };
	observeWorkerEvent?: (event: PiEvent) => void;
	trialsDir: string | null;
	bandRoot: string;
	reviewVerification?: VerifyDeps;
	now?: () => number;
	relayBin?: string;
	inbox?: (attemptDir: string, route: string) => RevisionInbox;
	/** Stops an attempt's units and verifies none is left (stopAttemptUnits); throws when it cannot. */
	stopUnits: (attemptId: string, env: Record<string, string>) => Promise<string[]>;
	/** Relay launch admission for the whole invocation (docs/attempts.md#quiet-host-holds). */
	launch: Launcher;
}
export interface RunOptions {
	taskId: string;
	kind?: string;
	retry?: string;
	policyPath: string;
	overrides: Overrides;
	signal: AbortSignal;
}
export interface RunOutcome {
	attemptId: string | null;
	ended: string;
	verdict: Verdict | null;
	reportPath: string | null;
	detail?: string;
	exitCode: 0 | 1 | 2 | 3 | 4 | 5 | 7 | 130;
	recovered: Recovered[];
	/** The invocation's quiet-host launch, when Relay admitted it or could not tell. */
	launch?: LaunchReport;
}
type Outcome = Omit<RunOutcome, "recovered" | "launch">;

/** Item admission precedes all attempt locks; execution releases it once workspace effects are recorded. */
export async function bandRun(o: RunOptions, d: RunDeps): Promise<RunOutcome> {
	let item: LockHandle | null = null;
	let recovered: Recovered[] = [];
	let report: LaunchReport | undefined;
	try {
		const source = { kind: "tasks", project: prefixOf(o.taskId), ref: o.taskId };
		item = tryItemLock(d.attemptsRoot, source);
		if (!item) return { ...refused(`item-locked: ${o.taskId}`), recovered };
		recovered = await recoverItem(
			d.attemptsRoot,
			source,
			{
				policyPath: o.policyPath,
				env: d.env,
				tasksBin: d.tasksBin,
				now: d.now,
				inbox: d.inbox,
				stopUnits: d.stopUnits,
				publication: publicationCapability({
					attemptsRoot: d.attemptsRoot,
					tasksBin: d.tasksBin,
					callerCwd: d.bandRoot,
					env: bandEnv(d.env),
					run: runCommand(bandEnv(d.env)),
					action: o.kind ?? null,
					retryConfig: { bandRoot: d.bandRoot, policyPath: o.policyPath },
				}),
			},
			item,
		);
		const failed = recovered.filter((r) => r.error !== undefined);
		if (failed.length)
			return {
				attemptId: null,
				ended: "unfinished",
				verdict: null,
				reportPath: null,
				exitCode: 1,
				recovered,
				detail: `startup recovery failed: ${failed.map((r) => `${r.id}: ${r.error}`).join("; ")}`,
			};
		const launch = await d.launch.enter(`band run ${o.taskId}${o.kind ? ` --kind ${o.kind}` : ""}`);
		if (launch.state === "held")
			return {
				attemptId: null,
				ended: "held",
				verdict: null,
				reportPath: null,
				detail: heldDetail(launch),
				exitCode: 7,
				recovered,
			};
		if (launch.state === "refused") return { ...refused(`quiet-host: ${launch.code}`), recovered };
		if (launch.state === "cancelled") return { ...cancelledAtStart, recovered };
		let admitted: { store: AdmissionStore; ref: ReservationRef } | undefined;
		let result: Outcome;
		try {
			result = await attempt(o, d, source, item, (store, ref) => {
				admitted = { store, ref };
			});
		} finally {
			report = reportOf(launch, await d.launch.leave(launch.id));
		}
		item.release();
		if (admitted && result.ended !== "unfinished" && result.ended !== "waiting") {
			try {
				const committed = admitted as { store: AdmissionStore; ref: ReservationRef };
				const r = await settleRecordedReservation(committed.store, committed.ref, d);
				if (r.executionHeld || r.reviewHeld)
					throw Error(
						`held execution=${r.executionHeld} review=${r.reviewHeld}; inspect admission evidence and recover`,
					);
			} catch (error) {
				result.detail = [result.detail, `admission settlement: ${messageOf(error)}`].filter(Boolean).join("; ");
			}
		}
		return { ...result, recovered, launch: report };
	} catch (error) {
		return { ...refused(`admission: ${messageOf(error)}`), recovered, ...(report ? { launch: report } : {}) };
	} finally {
		item?.release();
	}
}

const refused = (detail: string): Outcome => ({
	attemptId: null,
	ended: "refused-at-start",
	verdict: null,
	reportPath: null,
	detail,
	exitCode: 2,
});

const cancelledAtStart: Outcome = {
	attemptId: null,
	ended: "cancelled",
	verdict: null,
	reportPath: null,
	detail: "quiet-host: cancelled during launch admission",
	exitCode: 130,
};

const messageOf = (error: unknown): string =>
	error instanceof AggregateError
		? `${error.message}: ${error.errors.map(messageOf).join("; ")}`
		: String((error as Error)?.message ?? error);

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

async function attempt(
	o: RunOptions,
	initial: RunDeps,
	source: SourceId,
	itemLock: LockHandle,
	onReserve: (store: AdmissionStore, ref: ReservationRef) => void,
): Promise<Outcome> {
	let prefix: string;
	let root: string;
	let show: TaskDetail;
	let kind: Kind;
	let policy: Policy;
	let a: Attempt;
	let predecessor: Attempt | null = null;
	let retry: Extract<Decision, { action: "authorize-retry" }> | null = null;
	let retryRef: DecisionRef | null = null;
	let records: string;
	let originalBasis: ReturnType<typeof claimBasis>;
	let writer: QualifiedWriter | undefined;
	let store: AdmissionStore;
	let reservation: ReservationRef | undefined;
	let effective: ReturnType<typeof computeGrant>;
	let requestBinding: ResolutionInput["request"];
	const controlEnv = bandEnv(initial.env);
	const controlRun = runCommand(controlEnv, o.signal);
	const resolutionDeps: ResolveDeps = {
		attemptsRoot: initial.attemptsRoot,
		tasksBin: initial.tasksBin,
		callerCwd: initial.bandRoot,
		env: controlEnv,
		run: controlRun,
		action: null,
	};
	const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
	const issueText = (issues: Issue[]) => issues.map((i) => `${i.check}: ${i.detail}`).join("; ");
	const snapshot = async (verifyClaim?: Parameters<typeof readResolution>[2]) => {
		const basis = admissionValue(readAdmission(store));
		const input = await readResolution(source, resolutionDeps, verifyClaim);
		const resolution = projectResolution(input);
		const history = input.store;
		const resolutions = await readResolutions(history, resolutionDeps, [resolution]);
		const storeIssues: Issue[] = history.attempts.flatMap((a) =>
			a.ok ? [] : [{ check: "read-error", detail: a.error, attempt: a.id }],
		);
		if (history.storeError) storeIssues.push({ check: "read-error", detail: history.storeError, attempt: null });
		for (const id of missingAdmissionHistory(basis, history))
			storeIssues.push({ check: "admission-history", detail: "reservation lacks its bound history", attempt: id });
		const held = [...basis.reservations.values()]
			.filter((r) => r.reviewHeld && (verifyClaim || r.ref.attempt !== reservation?.attempt))
			.map((r) => r.ref.attempt);
		return {
			basis,
			input,
			resolution,
			capacity: reviewCapacity({ resolutions, storeIssues, cap: policy.tasks.reviewCap, held }),
		};
	};
	try {
		prefix = prefixOf(o.taskId);
		const registry = new TasksCli({ bin: initial.tasksBin, cwd: initial.bandRoot, env: controlEnv });
		root = await registry.projectRoot(prefix);
		const projectTasks = new TasksCli({ bin: initial.tasksBin, cwd: root, env: controlEnv });
		show = await projectTasks.showNoFetch(o.taskId);
		policy = loadPolicy(o.policyPath);
		// A document kind refuses options that name Git bases, checks or a captured tree, before an attempt exists.
		// A kind that does not load is left to the checks below (retry constraints, then the kind load).
		let requested: Kind | null = null;
		if (o.kind !== undefined) {
			try {
				requested = loadKind(join(initial.bandRoot, "kinds", `${o.kind}.toml`));
			} catch {
				requested = null;
			}
			if (requested?.deliverable === "document") {
				const used = [
					o.retry !== undefined && "--retry",
					o.overrides.base !== undefined && "--base",
					o.overrides.review !== undefined && "--review",
					o.overrides.reviewRoute !== undefined && "--review-route",
				].filter((x): x is string => Boolean(x));
				if (used.length) return refused(`option-unsupported: ${requested.name} takes no ${used.join(", ")}`);
			}
		}
		if (o.retry !== undefined) {
			const initialResolution = projectResolution(await readResolution(source, resolutionDeps));
			const selected = initialResolution.retryGrants.find((g) => g.grant.id === o.retry);
			if (selected?.consumedBy) {
				const replacement = initialResolution.attempts.find((a) => a.id === selected.consumedBy);
				return {
					...refused(
						`retry-consumed: grant ${o.retry} already consumed by ${selected.consumedBy}; replacement ended=${replacement?.ended ?? "unfinished or unavailable"}${replacement?.issues.length ? `; ${issueText(replacement.issues)}` : ""}`,
					),
					attemptId: selected.consumedBy,
					ended: "retry-consumed",
				};
			}
			if (selected?.grant.action === "authorize-retry") {
				retry = selected.grant;
				retryRef = selected.reference;
			}
		}
		const kindName = retry?.constraints.kind ?? o.kind ?? "code-xs";
		kind = requested && kindName === o.kind ? requested : loadKind(join(initial.bandRoot, "kinds", `${kindName}.toml`));
		resolutionDeps.action = kind.name;
		const request = await readRequest(projectTasks, show, kind.name);
		if (!request.ok && request.check === "request-input-unreadable")
			return refused(`request-input-unreadable: ${request.detail}`);
		records = await projectTasks.projectRecords(prefix);
		originalBasis = claimBasis(join(records, "tasks", `${o.taskId}.md`));
		const blob = await controlRun("git", ["-C", records, "hash-object", join("tasks", `${o.taskId}.md`)], records);
		if (blob.code !== 0 || !blob.out.trim()) return refused(`task-version: ${blob.err || "empty task blob"}`);
		requestBinding = request.ok ? { id: request.id, reason: null } : { id: null, reason: request.check };
		effective = retry
			? computeRetryGrant(kind, retry.constraints, policy.tasks, prefix)
			: computeGrant(kind, o.overrides, policy.tasks, prefix);
		a = createAttempt(initial.attemptsRoot, {
			admission: {
				namespace: policy.tasks.admission?.namespace ?? null,
				sourceBasis: originalBasis,
				kindDigest: kindDigest(kind),
				grantDigest: effective.ok ? evidenceDigest(effective.grant) : null,
			},
			item: { source: "tasks", ref: o.taskId, version: { updated: show.task.updated, blob: blob.out.trim() } },
			project: prefix,
			root,
			kind: kind.name,
			request: {
				kind,
				overrides: o.overrides,
				id: request.ok ? request.id : null,
				...(request.ok ? {} : { idReason: request.check }),
			},
			policyDigest: policy.digest,
			noteCursor: noteCursor(show.task.notes),
			...(retry && retryRef
				? {
						retry: { predecessor: retry.subject.attempt, grant: retryRef },
						fix: retry.fix,
						...(retry.mode === "fix" && retry.subject.kind === "git"
							? { fixes: { attempt: retry.subject.attempt, revision: retry.subject.head } }
							: {}),
						startCommit: retry.startCommit,
						reviewBase: retry.reviewBase,
					}
				: {}),
		});
	} catch (error) {
		return refused(`preparation: ${messageOf(error)}`);
	}
	const onAbort = () => {
		if (!reservation) return;
		try {
			const event = a.log.append("cancel-requested", { reservation });
			admissionValue(
				cancelAdmission(store, admissionValue(readAdmission(store)), reservation, {
					record: `attempt:${a.id}:cancel-requested`,
					digest: evidenceDigest(event),
				}),
			);
		} catch (error) {
			try {
				a.log.append("cancel-unconfirmed", { detail: messageOf(error) });
			} catch {
				/* Recovery retains the original hold. */
			}
		}
	};
	const owned: Running[] = [];
	const d: RunDeps = {
		...initial,
		spawner: (spec) => {
			o.signal.throwIfAborted();
			const running = initial.spawner(spec);
			owned.push(running);
			void running.done.catch(() => {});
			return running;
		},
	};
	const reportPath = join(a.dir, "attempt-report.md");
	let claimStarted = false;
	let checkingClaim = false;
	let writeFailed = false;
	const done = async (
		ended: string,
		exitCode: Outcome["exitCode"],
		verdict: Verdict | null = null,
		detail?: string,
	): Promise<Outcome> => {
		// Reporting sweeps after its source writes; refusal has no reporting phase.
		if (reservation && !claimStarted) {
			try {
				await d.stopUnits(a.id, bandEnv(d.env));
			} catch (error) {
				const failureDetail = [detail, `scope cleanup failed: ${messageOf(error)}`].filter(Boolean).join("; ");
				try {
					a.log.append("cleanup-failed", { detail: failureDetail });
				} catch (logError) {
					return { ...refused(`${failureDetail}; ${messageOf(logError)}`), attemptId: a.id };
				}
				return {
					attemptId: a.id,
					ended: "refused-at-start",
					verdict,
					reportPath: null,
					detail: failureDetail,
					exitCode: 2,
				};
			}
		}
		try {
			a.log.append("ended", { reason: ended, ...(detail ? { detail } : {}) });
			if (!a.log.read().events.some((e) => ["workspace-intent", "workspace", "artifact"].includes(e.type))) {
				const terminal = terminalSubject(
					a.id,
					readFileSync(a.log.path),
					`execution ended before ${kind.deliverable === "document" ? "a proposal was recorded" : "workspace creation"}: ${ended}`,
				);
				if (!terminal.ok) throw new Error(terminal.issues.map((i) => i.detail).join("; "));
				a.log.append("terminal-subject", { subject: terminal.value });
			}
		} catch (logError) {
			if (claimStarted) throw logError;
			return { ...refused(`${detail ?? ended}; ${messageOf(logError)}`), attemptId: a.id };
		}
		return {
			attemptId: a.id,
			ended,
			verdict,
			reportPath: existsSync(reportPath) ? reportPath : null,
			detail,
			exitCode,
		};
	};
	try {
		if (o.signal.aborted) return await done("cancelled", 130);
		const tasksRO = new TasksCli({ bin: d.tasksBin, cwd: root, env: bandEnv(d.env) });
		const gitDir = async (cwd: string) => {
			const result = await controlRun(
				"git",
				["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-common-dir"],
				cwd,
			);
			if (result.code !== 0 || !result.out.trim()) throw Error("cannot identify code and Tasks records repositories");
			return realpathSync(result.out.trim());
		};
		const colocated = records === root || (await gitDir(records)) === (await gitDir(root));
		const checkCheckout = async () => {
			if (!colocated) return;
			const status = await controlRun(
				"git",
				[
					"--no-optional-locks",
					"-c",
					"core.fsmonitor=false",
					"status",
					"--porcelain=v1",
					"-z",
					"--untracked-files=all",
					"--ignore-submodules=none",
				],
				root,
			);
			if (status.code !== 0) throw Error("cannot verify code checkout cleanliness");
			if (status.out.length)
				throw Error(
					"co-located records require a clean checkout; commit or set aside local changes, or use separate records",
				);
		};
		await checkCheckout();
		const shimDir = join(a.dir, "shim");
		writeTasksShim(shimDir, d.tasksBin);
		const ghDir = join(a.dir, "gh-empty");
		mkdirSync(ghDir, { recursive: true });
		const work = workEnv({
			base: d.env,
			shimDir,
			ghConfigDir: ghDir,
			passthrough: policy.tasks.projectEnv[prefix] ?? {},
		});
		if (retry) {
			const conflicts: string[] = [];
			if (o.kind !== undefined && o.kind !== retry.constraints.kind) conflicts.push("kind");
			if (o.overrides.reviewRoute !== undefined && o.overrides.reviewRoute !== retry.constraints.reviewRoute?.name)
				conflicts.push("review-route");
			if (o.overrides.model !== undefined && o.overrides.model !== retry.constraints.workerModel)
				conflicts.push("model");
			if (o.overrides.base !== undefined && o.overrides.base !== retry.startCommit) conflicts.push("base");
			if (o.overrides.review !== undefined && o.overrides.review !== retry.constraints.reviewMode)
				conflicts.push("review");
			for (const dim of ["usd", "tokens", "wallSeconds"] as const)
				if (o.overrides.budget?.[dim] !== undefined && o.overrides.budget[dim] !== retry.constraints.budget[dim])
					conflicts.push(`budget.${dim}`);
			if (conflicts.length)
				return await done("refused-at-start", 2, null, `retry-constraints-changed: explicit ${conflicts.join(", ")}`);
		}
		if (!policy.tasks.admission)
			throw Error("admission configuration missing; configure and initialize supervised admission");
		store = admissionValue(openAdmission(policy.tasks.admission, o.policyPath, d.attemptsRoot));
		const admission = await snapshot();
		if (!same(admission.input.request, requestBinding) || !same(admission.input.task, show))
			return await done("refused-at-start", 2, null, "source-changed: creation snapshot changed");
		const assess = (s: Awaited<ReturnType<typeof snapshot>>) =>
			checkRetry(
				classifyRetryReasons({
					resolution: s.resolution,
					request: s.input.request,
					constraints: retry?.constraints ?? null,
					capacity: s.capacity,
					currentAttemptId: a.id,
					policy: policy.tasks,
					kind,
				}),
				s.resolution,
				o.retry,
			);
		const selected = assess(admission);
		a.log.append(
			"retry-admission",
			selected.ok ? { ok: true, grant: retryRef } : { ok: false, issues: selected.issues },
		);
		if (!selected.ok) return await done("refused-at-start", 2, null, issueText(selected.issues));
		if (retryRef) {
			predecessor = openLocked(d.attemptsRoot, retryRef.attempt);
			if (!predecessor) return await done("refused-at-start", 2, null, `attempt-locked: ${retryRef.attempt}`);
		}
		// A document has no destination branch: nothing is integrated, so nothing is guarded.
		const destination =
			kind.deliverable === "change"
				? await openDestination({
						root,
						records,
						run: controlRun,
						env: bandEnv(initial.env),
						signal: o.signal,
						subject: retry?.subject.kind === "git" ? retry.subject : null,
						log: a.log,
					})
				: null;
		let revisionDeadlineMs: number | undefined;
		if (effective.ok && isRevisionKind(kind) && effective.grant.procedure === "document-revision/1") {
			try {
				await tasksRO.assertDecisionSupport();
			} catch (error) {
				return await done("refused-at-start", 2, null, `decision-support-unavailable: ${messageOf(error)}`);
			}
			if (kind.consult === "review-clarification" && !d.inbox) {
				let rBin: string | null = d.relayBin ?? null;
				if (!rBin) {
					try {
						rBin = which("relay", d.env.PATH ?? "");
					} catch {
						rBin = null;
					}
				}
				if (!rBin)
					return await done("refused-at-start", 2, null, "question-route-unavailable: relay executable not found");
				let probe: Awaited<ReturnType<typeof captureCommand>>;
				try {
					probe = await captureCommand(rBin, ["inbox", "--help"], bandEnv(d.env), 5_000);
				} catch (error) {
					return await done(
						"refused-at-start",
						2,
						null,
						`question-route-unavailable: relay inbox unavailable (${messageOf(error)})`,
					);
				}
				if (probe.code !== 0)
					return await done(
						"refused-at-start",
						2,
						null,
						`question-route-unavailable: relay inbox unavailable (${(probe.err || probe.out).trim() || `exit ${probe.code}`})`,
					);
			}
			revisionDeadlineMs = (d.now ?? Date.now)() + effective.grant.revision.totals.wallSeconds * 1000;
		}
		if (effective.ok) {
			if (
				(await tasksRO.openHaltIds(prefix)).length ||
				!(await tasksRO.readyIds(prefix, readyFilter(kind))).includes(o.taskId)
			)
				return await done("refused-at-start", 2, null, `not-ready: ${o.taskId} has no current supervised readiness`);
			o.signal.throwIfAborted();
			if (!same(originalBasis, claimBasis(originalBasis.record))) throw Error("source-changed before reserve");
			const r = admissionValue(
				reserveAdmission(store, admission.basis, {
					attempt: a.id,
					source,
					request: requestBinding,
					retry: retryRef,
					sourceBasis: originalBasis,
					policyDigest: policy.digest,
					kindDigest: kindDigest(kind),
					grantDigest: evidenceDigest(effective.grant),
					reviewIds: admission.capacity.attempts,
					...(revisionDeadlineMs !== undefined && effective.grant.procedure === "document-revision/1"
						? { revision: { grant: effective.grant.revision, deadlineMs: revisionDeadlineMs } }
						: {}),
				}),
			);
			reservation = r.ref;
			onReserve(store, reservation);
			a.log.append("reserved", {
				reservation,
				...(revisionDeadlineMs !== undefined && effective.grant.procedure === "document-revision/1"
					? {
							procedure: "document-revision/1",
							deadlineMs: revisionDeadlineMs,
							questionRoute: effective.grant.revision.questionRoute,
							grant: effective.grant,
						}
					: {}),
			});
			o.signal.addEventListener("abort", onAbort, { once: true });
		}
		o.signal.throwIfAborted();
		if (reservation) a.log.append("preflight-intent", { reservation });
		const verification = d.reviewVerification ?? productionReviewVerification;
		const reviewVerification = {
			...verification,
			capture: observedControl(a.log, "route-probe", verification.capture),
		};
		const pf = await preflight({
			attempt: a,
			kind,
			globalInstructions: d.globalInstructions,
			grant: effective,
			policy,
			spawner: d.spawner,
			pi: d.pi,
			workEnv: work,
			readFact: d.readFact,
			requestedReviewRoute: o.overrides.reviewRoute ?? retry?.constraints.reviewRoute?.name,
			reviewVerification,
			signal: o.signal,
		});
		if (o.signal.aborted) return await done("cancelled", 130);
		if (!pf.ok) return await done("refused-at-start", 2, null, `${pf.check}: ${pf.detail}`);
		const recheckReview = async (window?: import("./runtime/index.ts").ReviewLaunchWindow) =>
			pf.grant.reviewRoute
				? verifyReviewRoute(pf.grant, pf.grant.reviewRoute, reviewVerification, o.signal, window)
				: null;
		// Just queries execute project code, so discovery is supervised like the recipes it discovers.
		const workRun: Run = async (cmd, args, cwd) => {
			if (cmd !== "just") return runCommand(work, o.signal)(cmd, args, cwd);
			const r = startInScope(a, d.spawner, "probe", {
				argv: insideScope([cmd, ...args]),
				env: work,
				cwd,
				output: "pipe",
				timeoutMs: pf.grant.checksWallSeconds * 1000,
				signal: o.signal,
			});
			let out = "";
			let err = "";
			r.child.stdout?.setEncoding("utf8");
			r.child.stderr?.setEncoding("utf8");
			r.child.stdout?.on("data", (data) => {
				out += data;
			});
			r.child.stderr?.on("data", (data) => {
				err += data;
			});
			const closed = new Promise<void>((resolve) => r.child.once("close", () => resolve()));
			const exit = await r.done;
			const drained = await withinMs(closed, d.graceMs);
			const adverse =
				exit.code !== 0 ||
				exit.signal ||
				exit.timedOut ||
				exit.stopped ||
				exit.error ||
				exit.stopError ||
				exit.leftover ||
				drained === null;
			return {
				code: adverse ? null : 0,
				out,
				err: adverse
					? `${err}\n${cmd} ${args.join(" ")}: ${JSON.stringify(exit)}${drained === null ? "; pipe drain timed out" : ""}`
					: err,
			};
		};
		const el = await checkEligibility({
			taskId: o.taskId,
			project: prefix,
			root,
			policy: policy.tasks,
			defaultBranch: destination?.branch ?? null,
			base: retry ? null : (o.overrides.base ?? null),
			tasks: tasksRO,
			run: workRun,
			trialsDir: d.trialsDir,
			now: new Date(),
			filter: readyFilter(kind),
		});
		a.log.append(
			"eligibility",
			el.ok ? { ok: true, path: el.path, base: el.base } : { ok: false, check: el.check, detail: el.detail },
		);
		if (o.signal.aborted) return await done("cancelled", 130);
		if (!el.ok) return await done("refused-at-start", 2, null, `${el.check}: ${el.detail}`);
		let bases: AttemptBases | null = null;
		let sealed: SealedInput | null = null;
		if (kind.deliverable === "change") {
			const resolved = await resolveAttemptBases(root, retry, retry ? (o.overrides.base ?? null) : el.base, controlRun);
			if (!resolved.ok)
				return await done(
					"refused-at-start",
					2,
					null,
					resolved.issues.map((i) => `${i.check}: ${i.detail}`).join("; "),
				);
			bases = resolved.value;
		} else {
			const prepared = await prepareDocument({
				attempt: a,
				kind,
				grant: pf.grant,
				piVersion: pf.piVersion,
				tasks: tasksRO,
				trackerDir: join(records, "tasks"),
				project: prefix,
				task: show.task,
				requestId: requestBinding.id,
				rubric: readFileSync(join(d.bandRoot, kind.review.rubric), "utf8"),
			});
			if (o.signal.aborted) return await done("cancelled", 130);
			if (!prepared.ok) return await done("refused-at-start", 2, null, `${prepared.check}: ${prepared.detail}`);
			sealed = prepared.value;
		}
		const consumedDestination = destination ? await destination.fresh(destination.before) : null;
		const final = await snapshot();
		const finalSelection = assess(final);
		if (!finalSelection.ok) return await done("refused-at-start", 2, null, issueText(finalSelection.issues));
		if (!same(finalSelection.value, retry) || !same(final.input.request, requestBinding))
			return await done("refused-at-start", 2, null, "source-changed: retry or request changed before consumption");
		if (!(await tasksRO.readyIds(prefix, readyFilter(kind))).includes(o.taskId))
			return await done("refused-at-start", 2, null, `not-ready: ${o.taskId} is not currently ready`);
		if (
			loadPolicy(o.policyPath).digest !== policy.digest ||
			!same(loadKind(join(d.bandRoot, "kinds", `${kind.name}.toml`)), kind)
		)
			return await done("refused-at-start", 2, null, "policy-changed: admission configuration changed");
		const beforeClaimReview = await recheckReview();
		if (beforeClaimReview && !beforeClaimReview.ok)
			return await done("refused-at-start", 2, null, `${beforeClaimReview.check}: ${beforeClaimReview.detail}`);
		const halts = await tasksRO.openHaltIds(prefix);
		if (halts.length) return await done("refused-at-start", 2, null, "not-ready: open halt task");
		if (!final.input.task) return await done("refused-at-start", 2, null, "source-unavailable");
		show = final.input.task;
		if (
			!same(await tasksRO.showNoFetch(o.taskId), final.input.task) ||
			(destination !== null && (await destination.current()) !== consumedDestination)
		)
			return await done("refused-at-start", 2, null, "source-changed: source or destination moved before consumption");
		if (!same(originalBasis, claimBasis(originalBasis.record)))
			return await done("refused-at-start", 2, null, "source-changed: claim preimage changed");
		writer = await tasksRO.qualifyClaimWriter();
		await checkCheckout();
		writer.assertCurrent();
		o.signal.throwIfAborted();
		if (!reservation) throw Error("admission reservation missing");
		admissionValue(verifyAdmission(store, final.basis, reservation));
		if (retryRef && predecessor) {
			const consumed = consumeRetry(predecessor, retryRef, a, reservation);
			if (!consumed.ok) return await done("refused-at-start", 2, null, issueText(consumed.issues));
		}
		const tasks = tasksRO.withEnv(bandEnv(d.env, { attemptId: a.id, runnerPid: process.pid }));
		// Claim verification can throw after start landed: recovery must reconcile it.
		claimStarted = true;
		const claim = await claimTask(a, tasks, o.taskId, {
			itemLock,
			writer,
			basis: originalBasis,
			stateDigest: claimStateDigest(show),
			reservation,
		});
		if (!claim.ok) {
			claimStarted = false;
			return await done("refused-at-start", 2, null, `claim: ${claim.detail}`);
		}
		const checkClaim = async (
			write: "note" | "park",
			read = () => tasks.showNoFetch(o.taskId),
		): Promise<TaskDetail> => {
			try {
				return await verifyTaskClaim({ read, attemptId: a.id, taskId: o.taskId, log: a.log, write });
			} catch (error) {
				writeFailed = true;
				throw error;
			}
		};
		checkingClaim = true;
		const after = await snapshot((read) => checkClaim("note", read));
		if (writeFailed)
			throw new Error(
				String(a.log.read().events.find((e) => e.type === "write-failed")?.error ?? "source claim verification failed"),
			);
		const current = after.input.task;
		const stableTask = (t: TaskDetail["task"]) => {
			const { status, owner, updated, notes, started, ...rest } = t as TaskDetail["task"] & { started?: string };
			return rest;
		};
		if (
			!current ||
			current.task.status !== "doing" ||
			current.task.owner !== "band" ||
			!same(stableTask(current.task), stableTask(final.input.task.task)) ||
			!same(current.depends_on, final.input.task.depends_on) ||
			!same(current.deferred, final.input.task.deferred) ||
			!same(after.input.request, requestBinding) ||
			(await tasksRO.openHaltIds(prefix)).length ||
			(await projectChecks({
				project: prefix,
				root,
				policy: policy.tasks,
				trialsDir: d.trialsDir,
				now: new Date(),
				tasks: tasksRO,
			}))
		)
			throw new Error("postclaim-source-changed: own claim or current eligibility changed");
		if (
			loadPolicy(o.policyPath).digest !== policy.digest ||
			!same(loadKind(join(d.bandRoot, "kinds", `${kind.name}.toml`)), kind)
		)
			throw new Error("policy-changed: admission configuration changed after claim");
		const afterClaimReview = await recheckReview();
		if (afterClaimReview && !afterClaimReview.ok)
			throw new Error(`${afterClaimReview.check}: ${afterClaimReview.detail}`);
		const postclaim = checkClaimedAdmission({
			before: final.resolution,
			after: after.resolution,
			attemptId: a.id,
			grant: retryRef,
			request: after.input.request,
			capacity: after.capacity,
			policy: policy.tasks,
			kind,
		});
		if (!postclaim.ok) throw new Error(issueText(postclaim.issues));
		if (destination && consumedDestination !== null) await destination.fresh(consumedDestination);
		o.signal.throwIfAborted();
		admissionValue(verifyAdmission(store, after.basis, reservation));
		checkingClaim = false;
		predecessor?.lock.release();
		predecessor = null;

		return await afterClaim(a, o, d, {
			root,
			resolution: after.resolution,
			sourceStatus: current.task.status,
			bases,
			sealed,
			source,
			trackerDir: join(records, "tasks"),
			admission: store,
			reservation,
			tasks,
			requestId: requestBinding.id,
			recheckGrant: () => {
				try {
					const p = loadPolicy(o.policyPath);
					const k = loadKind(join(d.bandRoot, "kinds", `${kind.name}.toml`));
					return p.digest === policy.digest && same(k, kind);
				} catch {
					return false;
				}
			},
			releaseItem: () => itemLock.release(),
			fix: retry?.fix ?? null,
			reviewMode: retry?.constraints.reviewMode ?? o.overrides.review ?? "passing",
			checkReviewClaim: async () => {
				await checkClaim("note");
			},
			lookupEffort: (worktree) =>
				lookupReviewerEffort({
					a,
					root,
					worktree,
					env: tasks.env,
					helper: d.reviewEffort,
					capture: observedControl(a.log, "review-effort", captureCommand),
					tasksBin: tasks.bin,
					taskId: o.taskId,
					model: pf.grant.reviewer.id,
					harness: pf.grant.reviewRoute?.entry.harness ?? "pi",
					signal: o.signal,
				}),
			write: async (w) => {
				try {
					await checkClaim(w.kind);
					await writeToTask(a, tasks, o.taskId, w);
				} catch (error) {
					writeFailed = true;
					throw error;
				}
			},
			work,
			run: controlRun,
			workRun,
			grant: pf.grant,
			reviewVerified: afterClaimReview?.value ?? null,
			checkReviewAuthority: () => {
				try {
					if (
						loadPolicy(o.policyPath).digest !== policy.digest ||
						!same(loadKind(join(d.bandRoot, "kinds", `${kind.name}.toml`)), kind)
					)
						return { ok: false, check: "policy-changed", detail: "review configuration changed before launch" };
				} catch {
					return { ok: false, check: "policy-changed", detail: "review configuration is unavailable" };
				}
				return { ok: true, value: null };
			},
			verifyAtReview: async (window) =>
				(await recheckReview(window)) ?? {
					ok: false,
					check: "review-route-not-granted",
					detail: "missing review route",
				},
			kind,
			show,
			reportPath,
			piVersion: pf.piVersion,
			done,
		});
	} catch (error) {
		const failures: unknown[] = [error];
		for (const running of owned) {
			if (running.child.exitCode === null && running.child.signalCode === null) {
				try {
					await running.stop();
				} catch (stopError) {
					failures.push(stopError);
				}
			}
			try {
				await running.done;
			} catch (cleanupError) {
				if (!failures.includes(cleanupError)) failures.push(cleanupError);
			}
		}
		try {
			if (reservation && claimStarted) await d.stopUnits(a.id, bandEnv(d.env));
		} catch (sweepError) {
			failures.push(sweepError);
		}
		let detail = failures.map(messageOf).join("; ");
		// Durable logging can be the original failure; it must not prevent cleanup or lock release.
		try {
			a.log.append("error", { message: detail });
		} catch (logError) {
			detail += `; ${messageOf(logError)}`;
		}
		if (!claimStarted) return await done("refused-at-start", 2, null, `preflight/eligibility: ${detail}`);
		if (checkingClaim && failures.length === 1 && !writeFailed) {
			try {
				const tasks = new TasksCli({
					bin: d.tasksBin,
					cwd: root,
					env: bandEnv(d.env, { attemptId: a.id, runnerPid: process.pid }),
				});
				const result = await recoverTask({ a, events: a.log.read().events, reservation, tasks, taskId: o.taskId });
				a.log.append("admission-recovered", { case: result.case, writes: result.writes });
				writeFileSync(
					reportPath,
					renderReport(a.log.read().events, {
						userFileChanges: [],
						ended: "interrupted",
						attemptId: a.id,
						attemptDir: a.dir,
					}),
				);
				return await done("interrupted", 2, null, detail);
			} catch (recoveryError) {
				detail += `; admission recovery failed: ${messageOf(recoveryError)}`;
			}
		}
		try {
			const events = a.log.read().events;
			writeFailed ||= events.some((e) => e.type === "write-failed");
			writeFileSync(
				reportPath,
				renderReport(events, {
					userFileChanges: userFileChanges(events),
					ended: writeFailed
						? "unfinished (a write to the task failed; recovery finishes it)"
						: "unfinished (unexpected error; recovery finishes it)",
					attemptId: a.id,
					attemptDir: a.dir,
				}),
			);
		} catch (reportError) {
			detail += `; report failed: ${messageOf(reportError)}`;
		}
		return {
			attemptId: a.id,
			ended: "unfinished",
			verdict: null,
			reportPath: existsSync(reportPath) ? reportPath : null,
			detail,
			exitCode: writeFailed ? 4 : 1,
		};
	} finally {
		o.signal.removeEventListener("abort", onAbort);
		writer?.close();
		predecessor?.lock.release();
		a.lock.release();
	}
}

interface Ctx {
	root: string;
	resolution: Resolution;
	sourceStatus: string;
	/** A change's start and review bases; null for a document kind. */
	bases: AttemptBases | null;
	/** A document kind's frozen input, sealed before the claim; null for a change kind. */
	sealed: SealedInput | null;
	source: SourceId;
	trackerDir: string;
	admission: AdmissionStore;
	reservation: ReservationRef;
	tasks: TasksCli;
	requestId: string | null;
	recheckGrant: () => boolean;
	releaseItem: () => void;
	fix: FixDetails | null;
	reviewMode: "passing" | "any-change";
	write: (w: Parameters<typeof writeToTask>[3]) => Promise<void>;
	checkReviewClaim: () => Promise<void>;
	lookupEffort: (worktree: string) => ReturnType<typeof lookupReviewerEffort>;
	work: Record<string, string>;
	run: Run;
	workRun: Run;
	grant: Grant;
	reviewVerified: Verified | null;
	checkReviewAuthority: () => import("./runtime/index.ts").Checked<null>;
	verifyAtReview: (
		window: import("./runtime/index.ts").ReviewLaunchWindow,
	) => Promise<import("./runtime/index.ts").Checked<Verified>>;
	kind: Kind;
	show: TaskShow;
	reportPath: string;
	piVersion: string;
	done: (ended: string, exitCode: Outcome["exitCode"], verdict?: Verdict | null, detail?: string) => Promise<Outcome>;
}

async function afterClaim(a: Attempt, o: RunOptions, d: RunDeps, c: Ctx): Promise<Outcome> {
	const report = async (
		ended: string,
		exitCode: Outcome["exitCode"],
		verdict: Verdict | null,
		note: string,
		park: { next: string; reason: "review" | "environment" | "session" },
	): Promise<Outcome> => {
		setState(a, "reporting");
		const events = a.log.read().events;
		writeFileSync(
			c.reportPath,
			renderReport(events, {
				userFileChanges: userFileChanges(events),
				ended: "unfinished (reporting pending; recovery finishes it)",
				resolution: c.resolution,
				sourceStatus: c.sourceStatus,
				attemptId: a.id,
				attemptDir: a.dir,
			}),
		);
		let writeError: unknown;
		const failures: unknown[] = [];
		try {
			await c.write({ kind: "note", text: note });
			await c.write({ kind: "park", ...park });
		} catch (error) {
			writeError = error;
			failures.push(error);
		}
		// Every exit sweeps, including source-write failure: recovery owns the unresolved record, not live children.
		try {
			await d.stopUnits(a.id, bandEnv(d.env));
		} catch (error) {
			failures.push(error);
			try {
				a.log.append("cleanup-failed", { detail: messageOf(error) });
			} catch (logError) {
				failures.push(logError);
			}
		}
		if (failures.length) {
			try {
				a.log.append("error", { message: failures.map(messageOf).join("; ") });
			} catch (logError) {
				failures.push(logError);
			}

			try {
				const now = a.log.read().events;
				writeFileSync(
					c.reportPath,
					renderReport(now, {
						userFileChanges: userFileChanges(now),
						ended: writeError
							? "unfinished (a write to the task failed; recovery finishes it)"
							: "unfinished (scope cleanup failed; recovery finishes it)",
						resolution: c.resolution,
						sourceStatus: c.sourceStatus,
						attemptId: a.id,
						attemptDir: a.dir,
					}),
				);
			} catch (reportError) {
				failures.push(reportError);
			}
			return {
				attemptId: a.id,
				ended: "unfinished",
				verdict,
				reportPath: c.reportPath,
				detail: failures.map(messageOf).join("; "),
				exitCode: writeError ? 4 : 5,
			};
		}
		const final = a.log.read().events;
		writeFileSync(
			c.reportPath,
			renderReport(final, {
				userFileChanges: userFileChanges(final),
				ended,
				resolution: c.resolution,
				sourceStatus: c.sourceStatus,
				attemptId: a.id,
				attemptDir: a.dir,
			}),
		);

		return c.done(ended, exitCode, verdict);
	};

	o.signal.throwIfAborted();
	if (c.kind.deliverable === "document") {
		if (!c.sealed) throw new Error("a document attempt reached its claim without a frozen input");
		// No workspace follows: the item lock guards nothing the worker writes.
		c.releaseItem();
		await c.write({
			kind: "note",
			text: documentStartNote(a.id, c.kind.name, c.grant.worker.id, c.sealed.digest),
		});
		if (isRevisionKind(c.kind) && c.grant.procedure === "document-revision/1") {
			const revOut = await revisionDocumentAttempt({
				attempt: a,
				kind: c.kind,
				grant: c.grant,
				admission: c.admission,
				reservation: c.reservation,
				recheckGrant: c.recheckGrant,
				piVersion: c.piVersion,
				pi: d.pi,
				sealed: c.sealed,
				task: c.show.task,
				source: c.source,
				trackerDir: c.trackerDir,
				rubricPath: join(d.bandRoot, c.kind.review.rubric),
				spawner: d.spawner,
				env: c.work,
				userFiles: watchedFiles(d.env),
				graceMs: d.graceMs,
				checkClaim: c.checkReviewClaim,
				signal: o.signal,
				now: d.now,
			});
			if (revOut.kind === "terminal") {
				return report(
					revOut.ended,
					revOut.exitCode,
					revOut.verdict,
					verdictNote(a.id, revOut.verdict.outcome, c.grant.worker.id, c.grant.reviewer.id),
					{ next: revOut.next, reason: "review" },
				);
			}
			if (!c.requestId) throw new Error("revision consultation requires a bound request ID");
			await d.stopUnits(a.id, bandEnv(d.env));
			const inbox = d.inbox
				? d.inbox(a.dir, revOut.questionRoute)
				: relayInbox(d.relayBin ?? which("relay", d.env.PATH ?? ""), bandEnv(d.env), a.dir);
			const pub = await publishRevisionQuestion({
				attempt: a,
				tasks: c.tasks,
				inbox,
				project: c.source.project,
				request: { ref: o.taskId, id: c.requestId },
				subject: revOut.subject,
				reviewEvent: revOut.reviewEvent,
				participant: revOut.participant,
				criticSessionId: revOut.criticSessionId,
				questionRoute: revOut.questionRoute,
				prompt: revOut.clarificationPrompt,
				deadlineMs: revOut.deadlineMs,
				nowMs: (d.now ?? Date.now)(),
			});
			if (pub.kind === "waiting") {
				const waitingEvents = a.log.read().events;
				writeFileSync(
					c.reportPath,
					renderReport(waitingEvents, {
						userFileChanges: userFileChanges(waitingEvents),
						ended: "waiting",
						resolution: c.resolution,
						sourceStatus: c.sourceStatus,
						attemptId: a.id,
						attemptDir: a.dir,
					}),
				);
				return {
					attemptId: a.id,
					ended: "waiting",
					verdict: null,
					reportPath: c.reportPath,
					exitCode: 0,
				};
			}
			if (pub.check === "deadline-expired" && !a.log.read().events.some((e) => e.type === "question")) {
				const recheck = recheckInput(c.sealed.input, c.trackerDir);
				a.log.append("input-recheck", { records: recheck });
				a.log.append("user-files", { phase: "after", digests: digestFiles(watchedFiles(d.env)) });
				const verdict: Verdict = {
					outcome: "not-passed",
					reasons: ["revision deadline elapsed"],
					judges: ["proposal checks (observed, band)", `review (inferred, ${c.grant.reviewer.id})`],
				};
				a.log.append("verdict", { ...verdict });
				const proj = projectRounds(a.log.read().events, a.id);
				const next = documentNextStep(
					a.id,
					verdict.outcome,
					proj.ok ? proj.selectedSubject : revOut.subject,
					recheck,
					proj.ok
						? {
								proposalPath: proj.selected?.artifact?.mdPath,
								selectedRound: proj.selected?.round ?? null,
								unreviewed: proj.unreviewed,
								laterInterruption: proj.laterInterruption,
							}
						: {},
				);
				return report("limit", 0, verdict, verdictNote(a.id, verdict.outcome, c.grant.worker.id, c.grant.reviewer.id), {
					next,
					reason: "review",
				});
			}
			const unfinishedEvents = a.log.read().events;
			writeFileSync(
				c.reportPath,
				renderReport(unfinishedEvents, {
					userFileChanges: userFileChanges(unfinishedEvents),
					ended: "unfinished (clarification publication incomplete; resume or recover reconciles it)",
					resolution: c.resolution,
					sourceStatus: c.sourceStatus,
					attemptId: a.id,
					attemptDir: a.dir,
				}),
			);
			return {
				attemptId: a.id,
				ended: "unfinished",
				verdict: null,
				reportPath: c.reportPath,
				detail: `${pub.check}: ${pub.detail}`,
				exitCode: 1,
			};
		}
		const r = await documentAttempt({
			attempt: a,
			kind: c.kind,
			grant: c.grant,
			piVersion: c.piVersion,
			pi: d.pi,
			sealed: c.sealed,
			task: c.show.task,
			source: c.source,
			trackerDir: c.trackerDir,
			rubricPath: join(d.bandRoot, c.kind.review.rubric),
			spawner: d.spawner,
			env: c.work,
			userFiles: watchedFiles(d.env),
			graceMs: d.graceMs,
			checkClaim: c.checkReviewClaim,
			signal: o.signal,
		});
		return report(
			r.ended,
			r.exitCode,
			r.verdict,
			verdictNote(a.id, r.verdict.outcome, c.grant.worker.id, c.grant.reviewer.id),
			{ next: r.next, reason: "review" },
		);
	}
	if (!c.bases) throw new Error("a change attempt reached its claim without its bases");
	const bases = c.bases;
	a.log.append("workspace-intent", workspaceIntent(c.root, o.taskId, a.id, bases));
	const wsr = await createWorkspace(c.root, o.taskId, a.id, c.run, bases);
	a.log.append(
		"workspace-result",
		wsr.ok
			? { ok: true, workspace: wsr.ws }
			: { ok: false, detail: wsr.detail, submitted: wsr.submitted, inventory: wsr.inventory },
	);
	c.releaseItem();
	if (!wsr.ok) {
		a.log.append("baseline", { ok: false, step: wsr.step, detail: wsr.detail });
		return report("workspace-failed", 3, null, workspaceFailedNote(a.id, wsr.step, wsr.detail), {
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
		return report(
			o.signal.aborted ? "cancelled" : "workspace-failed",
			o.signal.aborted ? 130 : 3,
			null,
			o.signal.aborted
				? cancelledNote(a.id, "tree-eligibility")
				: workspaceFailedNote(a.id, "tree-eligibility", `${tree.check}: ${tree.detail}`),
			{
				next: `fix the tree for band attempt ${a.id}: ${tree.check}; worktree .worktrees/${ws.name} kept`,
				reason: o.signal.aborted ? "session" : "environment",
			},
		);
	}
	let sb: Awaited<ReturnType<typeof setupAndBaseline>>;
	try {
		sb = await setupAndBaseline(a, ws, d.spawner, c.work, c.grant.checksWallSeconds * 1000, c.workRun, o.signal);
	} catch (error) {
		const detail = messageOf(error);
		a.log.append("baseline", { ok: false, step: "setup discovery", detail });
		return report(
			o.signal.aborted ? "cancelled" : "workspace-failed",
			o.signal.aborted ? 130 : 3,
			null,
			o.signal.aborted ? cancelledNote(a.id, "setup discovery") : workspaceFailedNote(a.id, "setup discovery", detail),
			{
				next: `fix setup discovery for band attempt ${a.id}: ${detail.replace(/\s+/g, " ")}; worktree .worktrees/${ws.name} kept`,
				reason: o.signal.aborted ? "session" : "environment",
			},
		);
	}
	a.log.append("baseline", sb.ok ? { ok: true } : { ok: false, step: sb.step, logPath: sb.logPath, exit: sb.exit });
	if (o.signal.aborted)
		return report("cancelled", 130, null, cancelledNote(a.id, sb.ok ? "baseline" : sb.step), {
			next: `decide on cancelled band attempt ${a.id}: worktree .worktrees/${ws.name} kept`,
			reason: "session",
		});
	if (!sb.ok)
		return report("workspace-failed", 3, null, workspaceFailedNote(a.id, sb.step, `see ${sb.logPath}`), {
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
		return report("workspace-failed", 3, null, workspaceFailedNote(a.id, phase, detail), {
			next: `repair ${phase} for band attempt ${a.id}`,
			reason: o.signal.aborted ? "session" : "environment",
		});
	};
	let profile: string | null = null;
	if (c.kind.context.includes("profile")) {
		try {
			profile = await d.profile(c.root);
		} catch (error) {
			return contextFailed("worker profile", error);
		}
	}
	const { goal, acceptance } = goalAndAcceptance(c.show.task);
	const brief = workerBrief({
		taskId: o.taskId,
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
			if (!d.globalInstructions) throw new Error("no global instructions source");
			if (d.comparison && d.comparison.taskId !== o.taskId) throw new Error("comparison slot is for a different task");
			const env = bandEnv(d.env);
			const declaration = await workerContext({
				root: ws.path,
				project: prefixOf(o.taskId),
				model: c.grant.worker.id,
				pi: d.pi,
				piVersion: c.piVersion,
				tools: c.grant.tools,
				tasksBin: d.tasksBin,
				run: runCommand(env, o.signal),
				readFact: d.readFact,
			});
			const selection = await selectWorkerInstructions({
				source: d.loreSource ?? (await resolveLore(d.tasksBin, env, o.signal)),
				context: declaration,
				globalPath: d.globalInstructions,
				dir: a.dir,
				env,
				signal: o.signal,
				comparison: d.comparison,
			});
			const { file, ...publication } = publishWorkerInstructions(a.dir, selection, declaration);
			a.log.append("worker-context", publication);
			contextFiles.push(file);
		} catch (error) {
			return contextFailed("global context selection", error);
		}
	}
	const watched = watchedFiles(d.env);
	const git = (args: string[]) => c.run("git", ["-C", ws.path, ...args], ws.path).then((r) => r.out);
	const {
		session: sr,
		localAfter,
		configChanges: workerConfigChanges,
	} = await runWorker({
		attempt: a,
		spawner: d.spawner,
		pi: d.pi,
		piVersion: c.piVersion,
		graceMs: d.graceMs,
		signal: o.signal,
		grant: c.grant,
		cwd: ws.path,
		brief,
		env: c.work,
		extraArgs: [],
		contextFiles,
		userFiles: watched,
		observeEvent: d.observeWorkerEvent,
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
			source: { kind: "tasks", project: prefixOf(o.taskId), ref: o.taskId },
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
	if (change?.hasChange && sr.stop !== "cancelled" && !o.signal.aborted && !sr.exit.leftover && !sr.exit.stopError) {
		setState(a, "verifying");
		checks = await runChecks(a, d.spawner, ws.path, c.work, c.grant.checksWallSeconds * 1000, o.signal);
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
				aborted: o.signal.aborted,
				changeError: changeError !== undefined,
				treeChanged: treeChangedByChecks !== undefined,
			})
		) {
			setState(a, "reviewing");
			const reviewChange = change;
			const reviewChecks = checks;
			const rubricPath = join(d.bandRoot, c.kind.review.rubric);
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
							if (d.env[key] !== undefined) env[key] = d.env[key] as string;
						return d.spawner({ ...spec, env });
					},
					signal: o.signal,
				});
			} else {
				review = await runReview(a, d.spawner, {
					pi: d.pi,
					piVersion: c.piVersion,
					grant: c.grant,
					wsPath: ws.path,
					env: c.work,
					prompt: () => {
						const agentsPath = join(ws.path, "AGENTS.md");
						return reviewPrompt(
							promptData(
								existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : null,
								readFileSync(rubricPath, "utf8"),
							),
						);
					},
					checkClaim: c.checkReviewClaim,
					tools: REVIEW_TOOLS,
					lookupEffort: () => c.lookupEffort(ws.path),
					graceMs: d.graceMs,
					signal: o.signal,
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
	const cancelled = o.signal.aborted || sr.stop === "cancelled";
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
	return report(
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
