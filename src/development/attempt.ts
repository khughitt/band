import {
	constants,
	type BigIntStats,
	accessSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { type Attempt, createAttempt, runnerIdentity } from "../attempts.ts";
import { shQuote } from "../environment.ts";
import { EventLog, eventLine } from "../events.ts";
import { ulid } from "../ids.ts";
import { tryLock } from "../lock.ts";
import {
	type DevelopmentAudit,
	type PinCheck,
	REQUEST_EVENT_BYTES,
	type StartUse,
	actorFault,
	appendDelegated,
	cutBytes,
	readAudit,
	sameInode,
	sameLog,
} from "./audit.ts";
import {
	FACTS_BYTES,
	type IssuerAnswer,
	type IssuerReport,
	REPORT_BYTES,
	askIssuer,
	factsBytes,
	replyReserve,
} from "./issuer.ts";
import { launchDevelopment } from "./launch.ts";
import {
	type DevelopmentCandidate,
	type DevelopmentRequest,
	type ReceiptPin,
	inPrivateDirectory,
	isObjectId,
	isSha256,
	readDisposition,
	samePin,
	verifyCandidate,
} from "./receipts.ts";
import { reported, settleDelegated, supervisorGone } from "./reconcile.ts";
import { type DelegationResult, type DevelopmentResult, detailOf, developmentResult } from "./result.ts";

const exitFor = { clean: 0, quarantined: 3, unwired: 4, idle: 5 };

function physicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(path, { throwIfNoEntry: false })) throw error;
		return join(physicalPath(dirname(path)), basename(path));
	}
}

function contains(parent: string, path: string): boolean {
	const offset = relative(parent, path);
	return offset !== ".." && !offset.startsWith("../") && !isAbsolute(offset);
}

export function developmentEnvironment(attemptDir: string): Record<string, string> {
	return {
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		HOME: join(attemptDir, "home"),
		XDG_CONFIG_HOME: join(attemptDir, "config"),
		XDG_STATE_HOME: join(attemptDir, "state"),
		XDG_CACHE_HOME: join(attemptDir, "cache"),
	};
}

function recovery(attemptDir: string, request: DevelopmentRequest, runId: string | null): string {
	if (!runId)
		return `Inspect the retained Autonomy allocation in ${attemptDir} after confirming the supervisor is gone.`;
	const settings = Object.entries(developmentEnvironment(attemptDir)).map(([key, value]) => `${key}=${shQuote(value)}`);
	return `Once the supervisor is gone, recover with: (cd ${shQuote(attemptDir)} && env -i ${settings.join(" ")} ${shQuote(request.autonomy)} run close ${runId})`;
}

export async function runDevelopment(
	selected: DevelopmentRequest,
	stateRoot: string,
	signal: AbortSignal,
): Promise<DevelopmentResult> {
	if (signal.aborted) return developmentResult({ reason: "cancelled" });
	let root: string;
	let request: DevelopmentRequest;
	try {
		if (
			!isAbsolute(selected.autonomy) ||
			!isObjectId(selected.base) ||
			!Number.isFinite(selected.deadlineSeconds) ||
			selected.deadlineSeconds <= 0
		)
			throw new Error("select an absolute Autonomy executable, full base OID and positive deadline");
		root = physicalPath(resolve(stateRoot));
		const repository = realpathSync(selected.repository);
		const autonomy = realpathSync(selected.autonomy);
		if (!statSync(repository).isDirectory() || !statSync(autonomy).isFile())
			throw new Error("select a local repository directory and an Autonomy executable");
		accessSync(autonomy, constants.X_OK);
		if (contains(repository, root) || contains(root, repository) || contains(repository, autonomy))
			throw new Error("the source, attempt storage and Autonomy executable overlap");
		request = { ...selected, repository, autonomy };
		if (request.delegation) {
			const { id, grantDigest } = request.delegation;
			const fault = actorFault(request.actor ?? []);
			if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || !isSha256(grantDigest) || request.failAfterBundle || fault)
				throw new Error(fault ?? "a delegated run needs a delegation ID, a grant digest and no fixture failure");
		}
		mkdirSync(root, { recursive: true, mode: 0o700 });
		if (realpathSync(root) !== root) throw new Error("attempt root changed during creation");
		inPrivateDirectory(root, [], () => {});
	} catch (error) {
		return developmentResult({ reason: "refused", detail: detailOf(error) });
	}
	if (request.delegation) return runDelegated(request, root, signal);

	const id = ulid();
	let attempt: Attempt;
	try {
		attempt = createAttempt(root, { mode: "development", request }, id);
	} catch (error) {
		return developmentResult({
			attemptId: existsSync(join(root, id)) ? id : null,
			reason: "unverifiable",
			detail: detailOf(error),
		});
	}
	let runId: string | null = null;
	let pin: ReceiptPin | null = null;
	try {
		const env = developmentEnvironment(attempt.dir);
		for (const key of ["HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"])
			mkdirSync(env[key], { mode: 0o700 });
		const launch = await launchDevelopment(attempt.dir, request, env, signal, {
			onRun: (id) => {
				runId = id;
				attempt.log.append("autonomy-run", { runId: id });
			},
			onCancel: (cause) => attempt.log.append("cancellation-requested", { cause }),
		});
		const { supervisorExit } = launch;
		const end = (reason: "settled" | "cancelled" | "refused" | "unverifiable", detail: string | null) => {
			attempt.log.append("ended", { reason, supervisorExit, detail });
		};
		const partial = (detail: string) => {
			attempt.log.append("development-diagnostic", { detail: detail.slice(0, 1024) });
			return developmentResult({
				attemptId: id,
				runId,
				disposition: pin?.disposition ?? null,
				reason: signal.aborted ? "cancelled" : "unfinished",
				detail: `${detail} ${recovery(attempt.dir, request, runId)}`,
			});
		};

		if (launch.escalated) return partial(launch.failure ?? "supervisor exit was not proven");
		runId = launch.runId;
		if (runId === null && supervisorExit === 2 && !launch.failure) {
			const reason = signal.aborted ? "cancelled" : "refused";
			const detail = "Autonomy refused before allocating a run";
			end(reason, detail);
			return developmentResult({ attemptId: id, ended: true, reason, detail });
		}
		if (runId === null) return partial(launch.failure ?? "no verified Autonomy run was allocated");
		pin = readDisposition(attempt.dir, request, runId);
		if (!pin) return partial(launch.failure ?? "Autonomy left no terminal disposition");
		attempt.log.append("autonomy-disposition", pin);

		let error = launch.failure;
		if (supervisorExit !== exitFor[pin.disposition])
			error ??= "Autonomy process exit disagrees with its terminal disposition";
		let candidate: DevelopmentCandidate | null = null;
		if (!error && !launch.cancellation && !signal.aborted && pin.disposition === "clean") {
			try {
				candidate = await verifyCandidate(attempt.dir, request, pin, signal);
			} catch (caught) {
				error = detailOf(caught);
			}
		}
		await setImmediate();
		const disposition = pin.disposition;
		const common = { attemptId: id, runId, disposition, ended: true };
		if (launch.cancellation === "operator" || signal.aborted) {
			if (launch.cancellation === null) attempt.log.append("cancellation-requested", { cause: "operator" });
			const detail = launch.stopProblem ?? "Band cancelled the supervised attempt";
			end("cancelled", detail);
			return developmentResult({ ...common, reason: "cancelled", detail });
		}
		if (error || launch.cancellation === "supervision-timeout") {
			const detail = detailOf(error ?? "Band exceeded its supervision deadline");
			end("unverifiable", detail);
			return developmentResult({ ...common, reason: "unverifiable", detail });
		}
		const reason = disposition === "clean" ? null : disposition;
		end("settled", null);
		return developmentResult({ ...common, candidate, eligible: candidate !== null, reason });
	} catch (error) {
		const detail = detailOf(error);
		try {
			attempt.log.append("development-diagnostic", { detail });
		} catch (loggingError) {
			return developmentResult({
				attemptId: id,
				runId,
				reason: "unverifiable",
				detail: `${detail}; ${detailOf(loggingError)}`,
			});
		}
		return developmentResult({
			attemptId: id,
			runId,
			disposition: pin?.disposition ?? null,
			reason: signal.aborted ? "cancelled" : "unverifiable",
			detail: `${detail} ${recovery(attempt.dir, request, runId)}`,
		});
	} finally {
		attempt.lock.release();
	}
}

/** The largest row a later report can give this attempt, for the pin check's room reserve. */
function largestRow(stateRoot: string, cacheRoot: string): NonNullable<IssuerReport["start"]> {
	const run = "0".repeat(32);
	return {
		run,
		allocated: false,
		outcome: "not-allocated",
		dispositionSha256: "0".repeat(64),
		leftover: [join(stateRoot, "runs", run), join(cacheRoot, "scratch", run)],
	};
}

/** Spec §4 step 3, in its order: unavailable or differing digest, an existing row, closure or exhaustion, room. */
function pinCheck(answer: IssuerAnswer, grantDigest: string, attemptDir: string): PinCheck {
	if ("unavailable" in answer) return { outcome: "refused", detail: answer.unavailable, report: null };
	const { report, replyBytes } = answer;
	const refused = (detail: string): PinCheck => ({ outcome: "refused", detail, report });
	if (report.grantDigest !== grantDigest) return refused("the grant's digest differs from the pinned digest");
	if (report.start !== null)
		return { outcome: "conflict", detail: "the issuer already shows a start under this attempt's ID", report };
	if (report.closed !== null) return refused(`the grant is closed (${report.closed})`);
	if (report.startsLeft === 0) return refused("the grant has no starts left");
	const stateRoot = join(attemptDir, "state", "verifiably-autonomy");
	const cacheRoot = join(attemptDir, "cache", "verifiably-autonomy");
	if (replyBytes + replyReserve(stateRoot, cacheRoot) > REPORT_BYTES)
		return refused("the issuer's reply leaves no room under its bound for this attempt's row");
	if (factsBytes({ ...report, closed: "containment", start: largestRow(stateRoot, cacheRoot) }) > FACTS_BYTES)
		return refused("the pinned facts leave no room in the log for this attempt's row");
	return { outcome: "pinned", detail: null, report };
}

/** Spec §4: one delegated attempt, at most one Autonomy start, settled inline once its supervisor is reaped. */
async function runDelegated(
	selected: DevelopmentRequest,
	root: string,
	signal: AbortSignal,
): Promise<DevelopmentResult> {
	const delegation = selected.delegation;
	const actor = selected.actor;
	if (!delegation?.id || !actor) throw new Error("a delegated run needs its delegation and actor");
	const delegationId = delegation.id;
	const { grantDigest } = delegation;
	const summary = (start: StartUse | "unknown") => ({ id: delegationId, grantDigest, start });
	const id = ulid();
	const request = {
		autonomy: selected.autonomy,
		repository: selected.repository,
		base: selected.base,
		deadlineSeconds: selected.deadlineSeconds,
		failAfterBundle: false,
		delegation: { id: delegationId, grantDigest, attempt: id },
		actor: [...actor],
	};
	const created = { mode: "development", request };
	if (
		eventLine({ type: "created", at: new Date().toISOString(), ...created, runner: runnerIdentity() }).length >
		REQUEST_EVENT_BYTES
	)
		return developmentResult({
			reason: "invalid-input",
			detail: "the delegated request exceeds its logged byte budget",
		});
	let attempt: Attempt;
	try {
		attempt = createAttempt(root, created, id);
	} catch (error) {
		return developmentResult({
			attemptId: existsSync(join(root, id)) ? id : null,
			reason: "unverifiable",
			detail: detailOf(error),
			delegation: summary("unused"),
		});
	}
	const { log } = attempt;
	let start: StartUse | "unknown" = "unused";
	try {
		const env = developmentEnvironment(attempt.dir);
		for (const key of ["HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"])
			mkdirSync(env[key], { mode: 0o700 });
		const answer = await askIssuer(request.autonomy, delegationId, id, env, attempt.dir, signal);
		// An answer cut short by the operator is not the issuer's refusal, so it records no pin.
		const pin = signal.aborted && "unavailable" in answer ? null : pinCheck(answer, grantDigest, attempt.dir);
		if (pin) appendDelegated(log, "delegation-pin", { ...pin });
		const neverLaunched = (reason: "refused" | "unverifiable" | "cancelled", use: StartUse, detail: string | null) => {
			appendDelegated(log, "ended", { reason, supervisorExit: null, detail, start: use, report: null });
			return developmentResult({ attemptId: id, ended: true, reason, detail, delegation: summary(use) });
		};
		const cancelled = () => {
			appendDelegated(log, "cancellation-requested", { cause: "operator" });
			return neverLaunched(
				"cancelled",
				pin?.outcome === "conflict" ? "conflict" : "unused",
				"Band was cancelled before the launch",
			);
		};
		if (signal.aborted) return cancelled();
		if (pin?.outcome === "conflict") return neverLaunched("unverifiable", "conflict", pin.detail);
		if (!pin?.report || pin.outcome !== "pinned") return neverLaunched("refused", "unused", pin?.detail ?? null);
		const pinned: DevelopmentRequest = {
			...request,
			delegation: { ...request.delegation, storage: pin.report.storage },
		};
		if (signal.aborted) return cancelled();
		start = "unknown";
		const launch = await launchDevelopment(attempt.dir, pinned, env, signal, {
			onLaunching: () => appendDelegated(log, "launching", {}),
			onSupervisor: (identity) => appendDelegated(log, "autonomy-supervisor", { ...identity }),
			onRun: (runId) => {
				appendDelegated(log, "autonomy-run", { runId });
				start = "consumed";
			},
			onCancel: (cause) => appendDelegated(log, "cancellation-requested", { cause }),
		});
		appendDelegated(log, "supervisor-observed", {
			supervisorExit: launch.supervisorExit,
			escalated: launch.escalated,
			failure: launch.failure === null ? null : cutBytes(launch.failure, 1024),
		});
		const { audit } = readAudit(attempt.dir);
		return await settleDelegated({ attemptId: id, dir: attempt.dir, log, request: audit.request, audit, env, signal });
	} catch (error) {
		return developmentResult({
			attemptId: id,
			reason: signal.aborted ? "cancelled" : "unverifiable",
			detail: detailOf(error),
			delegation: summary(start),
		});
	} finally {
		attempt.lock.release();
	}
}

export const isDevelopmentAttemptId = (value: string): boolean => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);

export function developmentAttemptsRoot(env: NodeJS.ProcessEnv): string {
	const state = env.XDG_STATE_HOME;
	const home = env.HOME;
	return join(
		state && isAbsolute(state) ? state : join(home && isAbsolute(home) ? home : homedir(), ".local", "state"),
		"band",
		"development-attempts",
	);
}

export function attemptDirectory(stateRoot: string, attemptId: string) {
	if (!isDevelopmentAttemptId(attemptId)) throw new Error("invalid development attempt ID");
	const root = realpathSync(stateRoot);
	return { root, dir: join(root, attemptId) };
}

function appendDecline(
	directoryFd: number,
	dir: string,
	stat: BigIntStats,
	runId: string | null,
	candidateSha256: string,
): void {
	const path = join(`/proc/self/fd/${directoryFd}`, "events.jsonl");
	const logFd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const checkPath = () => {
			if (
				!sameInode(fstatSync(directoryFd, { bigint: true }), lstatSync(dir, { bigint: true })) ||
				!sameInode(fstatSync(logFd, { bigint: true }), lstatSync(path, { bigint: true }))
			)
				throw new Error("development log custody changed during judgment");
		};
		if (!sameLog(stat, fstatSync(logFd, { bigint: true }))) throw new Error("development log changed after audit");
		checkPath();
		// The proc locator keeps EventLog on the audited inode even if its directory entry is renamed.
		new EventLog(`/proc/self/fd/${logFd}`).append("development-declined", { runId, candidateSha256 });
		checkPath();
	} finally {
		closeSync(logFd);
	}
}

function pinnedDisposition(audit: DevelopmentAudit, dir: string): ReceiptPin {
	if (!audit.pin) throw new Error("attempt has no verified terminal pin");
	const observed = readDisposition(dir, audit.request, audit.pin.runId);
	if (!observed || !samePin(observed, audit.pin))
		throw new Error("protected terminal disposition does not match the recorded pin");
	return observed;
}

/** A delegated attempt's accounting as the log states it: its ending's, else consumed once proved, else unknown. */
function delegationOf(audit: DevelopmentAudit): DelegationResult | null {
	const delegation = audit.request.delegation;
	if (!delegation?.id) return null;
	const proved = audit.runId !== null || audit.issuerProof !== null;
	const start = audit.ending?.start ?? (proved ? "consumed" : "unknown");
	return { id: delegation.id, grantDigest: delegation.grantDigest, start };
}

async function inspectAudit(dir: string, attemptId: string, audit: DevelopmentAudit): Promise<DevelopmentResult> {
	const { ending, runId } = audit;
	const delegation = delegationOf(audit);
	const common: Partial<DevelopmentResult> = {
		attemptId,
		runId,
		ended: ending !== null,
		judgment: audit.declined ? "declined" : null,
		delegation,
	};
	if (!ending)
		return developmentResult({
			...common,
			reason: "unfinished",
			detail: delegation
				? `Settle it with: band development reconcile ${attemptId}`
				: recovery(dir, audit.request, runId),
		});
	// A supervised log never ends a run without its pin; a delegated one can (not-allocated, unverifiable).
	if (runId === null || audit.pin === null)
		return developmentResult({
			...common,
			reason: ending.reason === "settled" ? "unverifiable" : ending.reason,
			detail: ending.detail,
		});
	let disposition: ReceiptPin["disposition"] | null = null;
	try {
		const pin = pinnedDisposition(audit, dir);
		disposition = pin.disposition;
		if (ending.reason === "cancelled" || ending.reason === "unverifiable")
			return developmentResult({ ...common, disposition, reason: ending.reason, detail: ending.detail });
		if (disposition !== "clean") return developmentResult({ ...common, disposition, reason: disposition });
		const candidate = await verifyCandidate(dir, audit.request, pin);
		return developmentResult({
			...common,
			disposition,
			candidate: audit.declined ? null : candidate,
			eligible: !audit.declined,
			reason: audit.declined ? "declined" : null,
		});
	} catch (error) {
		return developmentResult({ ...common, disposition, reason: "unverifiable", detail: detailOf(error) });
	}
}

export async function inspectDevelopment(stateRoot: string, attemptId: string): Promise<DevelopmentResult> {
	try {
		const { root, dir } = attemptDirectory(stateRoot, attemptId);
		const { audit } = inPrivateDirectory(root, [attemptId], readAudit);
		return await inspectAudit(dir, attemptId, audit);
	} catch (error) {
		return developmentResult({ attemptId, reason: "unverifiable", detail: detailOf(error) });
	}
}

/**
 * Spec §5: bring an unfinished delegated attempt to a truthful ending. It never launches a run, never reuses the
 * attempt ID and runs only `delegation report` and, once, `run close`.
 */
export async function reconcileDevelopment(stateRoot: string, attemptId: string): Promise<DevelopmentResult> {
	try {
		const { root, dir } = attemptDirectory(stateRoot, attemptId);
		inPrivateDirectory(root, [attemptId], () => {});
		const lockPath = join(dir, "lock");
		const lockStat = lstatSync(lockPath);
		if (!lockStat.isFile() || lockStat.uid !== process.getuid?.() || lockStat.nlink !== 1)
			throw new Error("development attempt lock is not an owned regular file");
		const lock = tryLock(lockPath, { existing: true });
		if (!lock)
			return developmentResult({
				attemptId,
				reason: "unfinished",
				detail: "the attempt's runner still holds its lock",
			});
		try {
			const { audit } = readAudit(dir);
			const delegation = delegationOf(audit);
			if (!delegation)
				return developmentResult({
					attemptId,
					reason: "refused",
					detail: audit.ending
						? "reconcile settles delegated attempts only; use inspect for an ended supervised attempt"
						: `reconcile settles delegated attempts only; ${recovery(dir, audit.request, audit.runId)}`,
				});
			if (audit.ending) return await inspectAudit(dir, attemptId, audit);
			// The log must describe this directory's attempt: the issuer is asked about the directory's ID.
			if (audit.request.delegation?.attempt !== attemptId)
				return developmentResult({
					attemptId,
					reason: "unverifiable",
					detail: "the attempt's log names another attempt ID than its directory",
					delegation,
				});
			// Only the creating host can tell that its runner did not go on to launch.
			if (audit.creator.host !== hostname())
				return developmentResult({
					attemptId,
					reason: "unfinished",
					detail: `the attempt was created on ${audit.creator.host}; reconcile it there`,
					delegation,
				});
			const log = new EventLog(join(dir, "events.jsonl"));
			if (!audit.launching) {
				const check = audit.pinCheck;
				const start = check?.outcome === "conflict" ? "conflict" : "unused";
				const decided =
					check?.outcome === "refused"
						? { reason: "refused" as const, detail: check.detail }
						: check?.outcome === "conflict"
							? { reason: "unverifiable" as const, detail: check.detail }
							: { reason: "unverifiable" as const, detail: "the attempt stopped before launch" };
				const reason = reported(decided.reason, audit.cancellation) as "refused" | "unverifiable" | "cancelled";
				appendDelegated(log, "ended", { reason, supervisorExit: null, detail: decided.detail, start, report: null });
				return developmentResult({
					attemptId,
					ended: true,
					reason,
					detail: decided.detail,
					delegation: { ...delegation, start },
				});
			}
			if (!supervisorGone(audit))
				return developmentResult({
					attemptId,
					runId: audit.runId,
					reason: "unfinished",
					detail: "Band cannot prove from this host that the attempt's supervisor is gone",
					delegation,
				});
			return await settleDelegated({
				attemptId,
				dir,
				log,
				request: audit.request,
				audit,
				env: developmentEnvironment(dir),
			});
		} finally {
			lock.release();
		}
	} catch (error) {
		return developmentResult({ attemptId, reason: "unverifiable", detail: detailOf(error) });
	}
}

export async function declineDevelopment(
	stateRoot: string,
	attemptId: string,
	candidateSha256: string,
): Promise<DevelopmentResult> {
	try {
		const { root, dir } = attemptDirectory(stateRoot, attemptId);
		const directoryFd = inPrivateDirectory(root, [attemptId], (directory) =>
			openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY),
		);
		try {
			const directory = `/proc/self/fd/${directoryFd}`;
			const lockPath = join(directory, "lock");
			const lockStat = lstatSync(lockPath);
			if (!lockStat.isFile() || lockStat.uid !== process.getuid?.() || lockStat.nlink !== 1)
				throw new Error("development attempt lock is not an owned regular file");
			const lock = tryLock(lockPath);
			if (!lock) return developmentResult({ attemptId, reason: "refused", detail: "development attempt is locked" });
			try {
				const { audit, stat } = readAudit(directory);
				if (audit.declined) {
					const sameDigest = audit.pin?.candidateSha256 === candidateSha256;
					let disposition: ReceiptPin["disposition"] | null;
					try {
						disposition = pinnedDisposition(audit, dir).disposition;
					} catch {
						disposition = null;
					}
					return developmentResult({
						attemptId,
						runId: audit.runId,
						ended: true,
						disposition,
						judgment: "declined",
						reason: sameDigest ? "declined" : "refused",
						detail: sameDigest ? null : "candidate receipt digest mismatch",
					});
				}
				const current = await inspectAudit(dir, attemptId, audit);
				if (!current.eligible || !current.candidate) return current;
				if (current.candidate.sha256 !== candidateSha256)
					return {
						...current,
						eligible: false,
						candidate: null,
						reason: "refused",
						detail: "candidate receipt digest mismatch",
					};
				appendDecline(directoryFd, dir, stat, audit.runId, candidateSha256);
				return { ...current, eligible: false, candidate: null, judgment: "declined", reason: "declined" };
			} finally {
				lock.release();
			}
		} finally {
			closeSync(directoryFd);
		}
	} catch (error) {
		return developmentResult({ attemptId, reason: "unverifiable", detail: detailOf(error) });
	}
}
