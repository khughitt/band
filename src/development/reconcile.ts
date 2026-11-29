// Ending a delegated development attempt: one decision table over its own receipts and the issuer's answer.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { EventLog } from "../events.ts";
import {
	type DevelopmentAudit,
	type Ending,
	RECOVERY_OBSERVATIONS,
	type ReportFacts,
	type StartUse,
	type SupervisorObservation,
	appendDelegated,
	dispositionExit,
	fromPinnedGrant,
} from "./audit.ts";
import { type IssuerAnswer, type IssuerStart, askIssuer, closeRun } from "./issuer.ts";
import {
	type DevelopmentCandidate,
	type DevelopmentRequest,
	type ReceiptPin,
	type StoreIdentity,
	type TerminalEvidence,
	headerEvidence,
	samePin,
	terminalEvidence,
	verifyCandidate,
} from "./receipts.ts";
import { type DevelopmentResult, detailOf, developmentResult } from "./result.ts";

export type Evidence = {
	attempt: string;
	/** proved: verifies now, or the log holds autonomy-run. */
	header: "none" | "invalid" | "proved";
	/** The proved header's run. */
	runId: string | null;
	/** { kind: "absent" } unless the header is proved. */
	terminal: TerminalEvidence;
	/** The log holds delegation-start. */
	issuerProof: boolean;
	observed: SupervisorObservation | null;
	cancellation: "operator" | "supervision-timeout" | null;
	pin: { grantDigest: string; storage: StoreIdentity };
};

export type Outcome =
	| { kind: "end"; reason: Ending["reason"]; start: StartUse; detail: string | null }
	| { kind: "close"; runId: string }
	| { kind: "wait"; start: StartUse | "unknown"; detail: string };

const VERDICTS: readonly string[] = ["clean", "idle", "quarantined", "unwired"];
const settledRow = (start: IssuerStart) => VERDICTS.includes(start.outcome) || start.outcome === "not-allocated";

/** The reason an ending reports: a recorded cancellation or supervision timeout outranks any verdict. */
export function reported(reason: Ending["reason"], cancellation: Evidence["cancellation"]): Ending["reason"] {
	if (cancellation === "operator") return "cancelled";
	if (cancellation === "supervision-timeout") return "unverifiable";
	return reason;
}

function ending(e: Evidence, reason: Ending["reason"], start: StartUse, detail: string | null): Outcome {
	return { kind: "end", reason: reported(reason, e.cancellation), start, detail };
}

function agrees(observed: SupervisorObservation, pin: ReceiptPin): boolean {
	return (
		observed.failure === null && !observed.escalated && observed.supervisorExit === dispositionExit[pin.disposition]
	);
}

const describeStore = (store: StoreIdentity) => `${store.path} (device ${store.device}, inode ${store.inode})`;

/** Spec §5 step 3: what the attempt's own receipts settle without the issuer. Null means ask the issuer. */
export function decideLocal(e: Evidence): Outcome | null {
	if (e.header !== "proved") return null;
	const { terminal } = e;
	if (terminal.kind === "invalid") {
		const store = terminal.otherStore
			? `; its grant receipt names store ${describeStore(terminal.otherStore)}, not the pinned ${describeStore(e.pin.storage)}`
			: "";
		return ending(e, "unverifiable", "consumed", `the run's verdict does not verify: ${terminal.detail}${store}`);
	}
	if (terminal.kind === "absent" || e.observed === null) return null;
	if (!agrees(e.observed, terminal.pin))
		return ending(e, "unverifiable", "consumed", "Autonomy's observed exit contradicts its terminal disposition");
	return ending(e, "settled", "consumed", null);
}

function storesSeen(e: Evidence, answered: StoreIdentity | null): string {
	const parts = [`attempt ${e.attempt}`];
	if (e.runId) parts.push(`run ${e.runId}`);
	parts.push(`pinned store ${describeStore(e.pin.storage)}`);
	if (answered) parts.push(`answering store ${describeStore(answered)}`);
	return parts.join(", ");
}

/** Spec §5 step 4: read the issuer's answer against the receipts. Total over receipts, answer and run. */
export function decide(e: Evidence, answer: IssuerAnswer, closeTried: boolean): Outcome {
	const local = decideLocal(e);
	if (local) return local;
	const proved = e.header === "proved";
	const known: StartUse | "unknown" = proved || e.issuerProof ? "consumed" : "unknown";
	if ("unavailable" in answer)
		return {
			kind: "wait",
			start: known,
			detail: `the issuer's report is unavailable (${answer.unavailable}); ${storesSeen(e, null)}`,
		};
	const { report } = answer;
	if (!fromPinnedGrant(report, e.pin.grantDigest, e.pin.storage))
		return {
			kind: "wait",
			start: known,
			detail: `the report is not from the pinned grant and proves nothing about it; ${storesSeen(e, report.storage)}`,
		};
	const row = report.start;
	const verdict = e.terminal.kind === "verified" ? e.terminal.pin : null;

	if (!proved) {
		// No proved run header: an invalid one never upgrades to a disposition, refused or not-allocated.
		const honest = (reason: Ending["reason"]) => (e.header === "invalid" ? "unverifiable" : reason);
		if (row === null) {
			if (e.issuerProof)
				return ending(
					e,
					"unverifiable",
					"consumed",
					"the issuer no longer shows the row it once showed for this attempt",
				);
			const sawRefusal = e.observed?.supervisorExit === 2 && !e.observed.escalated && e.observed.failure === null;
			return sawRefusal
				? ending(e, honest("refused"), "unused", "Autonomy refused before using a start")
				: ending(e, "unverifiable", "unused", "the attempt stopped before a start was used");
		}
		if (row.outcome === "not-allocated")
			return ending(
				e,
				honest("not-allocated"),
				"consumed",
				`Autonomy used a start and allocated no run; leftovers: ${leftovers(row)}`,
			);
		if (row.outcome === "running" || row.outcome === "unfinished")
			return { kind: "wait", start: "consumed", detail: `the issuer shows run ${row.run} ${row.outcome}` };
		return ending(
			e,
			"unverifiable",
			"consumed",
			`the issuer settled run ${row.run} ${row.outcome}, and its receipts are missing here`,
		);
	}

	if (row === null) {
		const detail = `store conflict: the pinned store does not account for a start the receipts prove; ${storesSeen(e, report.storage)}`;
		return verdict
			? ending(e, "unverifiable", "consumed", detail)
			: { kind: "wait", start: "consumed", detail: `${detail}. The operator decides how to close it.` };
	}
	if (row.run !== e.runId) {
		const detail = `the issuer's row names run ${row.run}, not run ${e.runId}`;
		return settledRow(row)
			? ending(e, "unverifiable", "consumed", detail)
			: { kind: "wait", start: "consumed", detail };
	}
	if (row.outcome === "running")
		return { kind: "wait", start: "consumed", detail: `another run holds the grant; run ${row.run} is unsettled` };
	if (!verdict) {
		if (row.outcome === "not-allocated")
			return ending(
				e,
				"not-allocated",
				"consumed",
				`the supervisor stopped before marking the start; leftovers: ${leftovers(row)}`,
			);
		if (row.outcome === "unfinished")
			return closeTried
				? { kind: "wait", start: "consumed", detail: `run ${row.run} has no verdict after one close` }
				: { kind: "close", runId: row.run };
		return ending(
			e,
			"unverifiable",
			"consumed",
			`the issuer settled run ${row.run} ${row.outcome}, and its verdict is missing here`,
		);
	}
	if (row.outcome === "unfinished")
		return { kind: "wait", start: "consumed", detail: `the issuer has not yet settled run ${row.run}` };
	if (row.outcome === verdict.disposition && row.dispositionSha256 === verdict.dispositionSha256)
		return ending(e, "settled", "consumed", null);
	return ending(
		e,
		"unverifiable",
		"consumed",
		`the issuer's row (${row.outcome}) disagrees with the receipts (${verdict.disposition})`,
	);
}

const leftovers = (row: IssuerStart) => (row.leftover.length ? row.leftover.join(", ") : "none");

export type Settling = {
	attemptId: string;
	dir: string;
	log: EventLog;
	/** The replayed request: its delegation carries the pinned store. */
	request: DevelopmentRequest;
	audit: DevelopmentAudit;
	/** The attempt's private environment, for every Autonomy call. */
	env: Record<string, string>;
	signal?: AbortSignal;
};

const sameFacts = (left: ReportFacts | "unavailable" | null, right: ReportFacts | "unavailable") =>
	JSON.stringify(left) === JSON.stringify(right);

/**
 * One settling pass over a delegated attempt whose supervisor cannot act: its receipts first, then the issuer,
 * at most one close. Every append goes through appendDelegated; proof that a start was consumed is logged at once.
 */
export async function settleDelegated(s: Settling): Promise<DevelopmentResult> {
	const { attemptId, dir, log, request, audit, env } = s;
	const delegation = request.delegation;
	if (!delegation?.id || !delegation.storage) throw new Error("only a pinned delegated attempt can be settled");
	const pins = { grantDigest: delegation.grantDigest, storage: delegation.storage };
	const summary = (start: StartUse | "unknown") => ({
		id: delegation.id as string,
		grantDigest: delegation.grantDigest,
		start,
	});
	let runId = audit.runId;
	let issuerProof = audit.issuerProof !== null;
	let cancellation = audit.cancellation;
	let closeTried = false;
	for (;;) {
		if (s.signal?.aborted && cancellation === null) {
			appendDelegated(log, "cancellation-requested", { cause: "operator" });
			cancellation = "operator";
		}
		const seen = headerEvidence(dir, request);
		if (seen.kind === "verified" && runId === null) {
			appendDelegated(log, "autonomy-run", { runId: seen.runId });
			runId = seen.runId;
		}
		let terminal: TerminalEvidence = { kind: "absent" };
		if (runId !== null) {
			terminal =
				seen.kind === "verified" && seen.runId !== runId
					? {
							kind: "invalid",
							detail: `the run header names run ${seen.runId}, not the recorded run ${runId}`,
							otherStore: null,
						}
					: terminalEvidence(dir, request, runId);
			if (terminal.kind === "verified" && audit.pin && !samePin(audit.pin, terminal.pin))
				terminal = { kind: "invalid", detail: "the verdict differs from the one Band recorded", otherStore: null };
		}
		const e: Evidence = {
			attempt: attemptId,
			header: runId !== null ? "proved" : seen.kind === "verified" ? "proved" : seen.kind,
			runId,
			terminal,
			issuerProof,
			observed: audit.observed,
			cancellation,
			pin: pins,
		};
		let outcome = decideLocal(e);
		let answer: IssuerAnswer | null = null;
		if (outcome === null) {
			answer = await askIssuer(request.autonomy, delegation.id, attemptId, env, dir);
			if ("report" in answer) {
				const { report } = answer;
				if (report.start && runId === null && !issuerProof && fromPinnedGrant(report, pins.grantDigest, pins.storage)) {
					appendDelegated(log, "delegation-start", { report });
					issuerProof = true;
					e.issuerProof = true;
				}
			}
			outcome = decide(e, answer, closeTried);
		}
		if (outcome.kind === "close") {
			await closeRun(request.autonomy, outcome.runId, env, dir);
			closeTried = true;
			continue;
		}
		const verdict = terminal.kind === "verified" ? terminal.pin : null;
		if (outcome.kind === "wait") {
			const observation = answer === null ? null : "report" in answer ? answer.report : "unavailable";
			if (observation !== null && audit.reports < RECOVERY_OBSERVATIONS && !sameFacts(audit.lastReport, observation))
				appendDelegated(log, "delegation-report", {
					report: observation === "unavailable" ? null : observation,
					unavailable: answer && "unavailable" in answer ? answer.unavailable : null,
				});
			return developmentResult({
				attemptId,
				runId,
				disposition: verdict?.disposition ?? null,
				reason: s.signal?.aborted ? "cancelled" : "unfinished",
				detail: outcome.detail,
				delegation: summary(outcome.start),
			});
		}
		if (verdict && !audit.pin) appendDelegated(log, "autonomy-disposition", { ...verdict });
		let { reason, detail } = outcome;
		let candidate: DevelopmentCandidate | null = null;
		if (reason === "settled" && verdict?.disposition === "clean") {
			try {
				candidate = await verifyCandidate(dir, request, verdict);
			} catch (error) {
				reason = "unverifiable";
				detail = detailOf(error);
			}
		}
		const used = answer !== null && "report" in answer ? answer.report : null;
		appendDelegated(log, "ended", {
			reason,
			supervisorExit: audit.observed?.supervisorExit ?? null,
			detail,
			start: outcome.start,
			report: used,
		});
		const disposition = verdict?.disposition ?? null;
		return developmentResult({
			attemptId,
			ended: true,
			runId,
			disposition,
			eligible: candidate !== null,
			candidate,
			reason: reason === "settled" ? (disposition === "clean" ? null : disposition) : reason,
			detail: reason === "settled" ? null : detail,
			delegation: summary(outcome.start),
		});
	}
}

const currentBoot = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

/** Whether the recorded supervisor is no longer that live process, so no start can still happen. */
function exited(pid: number, startTicks: string): boolean {
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return true;
		throw error;
	}
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	// A zombie or dead process has exited whether or not it was reaped.
	return fields[0] === "Z" || fields[0] === "X" || fields[19] !== startTicks;
}

/**
 * Spec §5 step 2, judged only on the host that created the attempt: another machine cannot tell whether the
 * original one rebooted or still runs the supervisor. Band's recorded observation, a changed boot, or a recorded
 * supervisor that is no longer that live process proves no supervisor can still act.
 */
export function supervisorGone(audit: DevelopmentAudit): boolean {
	if (audit.creator.host !== hostname()) return false;
	// Band records its observation only after it has reaped the supervisor, or failed to spawn one.
	if (audit.observed !== null) return true;
	if (currentBoot() !== audit.creator.bootId) return true;
	const { supervisor } = audit;
	if (supervisor === null) return false;
	return exited(supervisor.pid, supervisor.startTicks);
}
