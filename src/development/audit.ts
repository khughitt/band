// The development attempt log's vocabulary: replay and validation of supervised and delegated attempts.
import { type BigIntStats, lstatSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { RunnerIdentity } from "../attempts.ts";
import { type BandEvent, EventLog, eventLine } from "../events.ts";
import type { IssuerReport } from "./issuer.ts";
import {
	type DevelopmentRequest,
	type ReceiptPin,
	type StoreIdentity,
	isObjectId,
	isRunId,
	isSha256,
	readOwnedBytes,
} from "./receipts.ts";

export const RECOVERY_OBSERVATIONS = 32;
/** The created event line of a delegated attempt. */
export const REQUEST_EVENT_BYTES = 256 * 1024;
/** Every other delegated event line. */
export const EVIDENCE_EVENT_BYTES = 64 * 1024;
const DETAIL_BYTES = 1024;
const LOG_BYTES = 8 * 1024 * 1024;

export type StartUse = "unused" | "consumed" | "conflict";
/** Exactly these fields of a report are logged, never the grant body. */
export type ReportFacts = IssuerReport;
export type PinCheck = {
	outcome: "pinned" | "refused" | "conflict";
	detail: string | null;
	report: ReportFacts | null;
};
export type SupervisorObservation = { supervisorExit: number | null; escalated: boolean; failure: string | null };
export type EndingReason = "settled" | "refused" | "not-allocated" | "cancelled" | "unverifiable";
export type Ending = {
	reason: EndingReason;
	supervisorExit: number | null;
	detail: string | null;
	start: StartUse | null;
	report: ReportFacts | null;
};
export type DevelopmentAudit = {
	request: DevelopmentRequest;
	actor: string[] | null;
	/** Host and boot of the runner that created the attempt. */
	creator: RunnerIdentity;
	cancellation: "operator" | "supervision-timeout" | null;
	pinCheck: PinCheck | null;
	launching: boolean;
	supervisor: RunnerIdentity | null;
	observed: SupervisorObservation | null;
	/** From delegation-start: the issuer once showed this attempt's row. */
	issuerProof: ReportFacts | null;
	reports: number;
	lastReport: ReportFacts | "unavailable" | null;
	runId: string | null;
	pin: ReceiptPin | null;
	ending: Ending | null;
	declined: boolean;
};

/** The supervisor exit that agrees with each terminal disposition. */
export const dispositionExit = { clean: 0, quarantined: 3, unwired: 4, idle: 5 } as const;

const ISSUER_OUTCOMES: readonly unknown[] = [
	"clean",
	"idle",
	"quarantined",
	"unwired",
	"not-allocated",
	"running",
	"unfinished",
];
const CLOSURES: readonly unknown[] = [null, "expired", "revoked", "containment"];
const DELEGATED_EVENTS = new Set([
	"delegation-pin",
	"launching",
	"autonomy-supervisor",
	"supervisor-observed",
	"delegation-start",
	"delegation-report",
]);

type JsonRecord = Record<string, unknown>;

function invalidEvent(event: string): never {
	throw new Error(`invalid development attempt event: ${event}`);
}

function canonicalAbsolute(value: unknown): value is string {
	return typeof value === "string" && isAbsolute(value) && normalize(value) === value && !value.includes("\0");
}

function plain(value: unknown, fields: readonly string[], event: string): JsonRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalidEvent(event);
	const keys = Object.keys(value);
	if (keys.length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))) invalidEvent(event);
	return value as JsonRecord;
}

const integer = (value: unknown, least: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= least;

/** The bytes of one string as UTF-8, cut to at most `limit` bytes on a character boundary. */
export function cutBytes(text: string, limit: number): string {
	if (Buffer.byteLength(text) <= limit) return text;
	let used = 0;
	let end = 0;
	for (const character of text) {
		const size = Buffer.byteLength(character);
		if (used + size > limit) break;
		used += size;
		end += character.length;
	}
	return text.slice(0, end);
}

/** Why an actor argv cannot be recorded and passed on, or null when it can. */
export function actorFault(argv: readonly string[]): string | null {
	if (argv.length < 1 || argv.length > 64) return "the granted command needs 1 to 64 arguments";
	if (argv.some((part) => typeof part !== "string" || part.includes("\0")))
		return "the granted command cannot contain a NUL byte";
	if (argv.reduce((total, part) => total + Buffer.byteLength(part), 0) > 32_768)
		return "the granted command exceeds 32,768 bytes";
	return null;
}

function recordedRequest(value: unknown): { request: DevelopmentRequest; actor: string[] | null } {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalidEvent("created request");
	const { autonomy, repository, base, deadlineSeconds, failAfterBundle } = value as JsonRecord;
	if (
		!canonicalAbsolute(autonomy) ||
		!canonicalAbsolute(repository) ||
		!isObjectId(base) ||
		typeof deadlineSeconds !== "number" ||
		!Number.isFinite(deadlineSeconds) ||
		deadlineSeconds <= 0 ||
		typeof failAfterBundle !== "boolean"
	)
		invalidEvent("created request");
	const request: DevelopmentRequest = { autonomy, repository, base, deadlineSeconds, failAfterBundle };
	const keys = Object.keys(value);
	if (keys.length === 5) return { request, actor: null };
	const record = plain(
		value,
		["autonomy", "repository", "base", "deadlineSeconds", "failAfterBundle", "delegation", "actor"],
		"created request",
	);
	const delegation = plain(record.delegation, ["id", "grantDigest", "attempt"], "created request");
	const { id, grantDigest, attempt } = delegation;
	if (
		failAfterBundle ||
		typeof id !== "string" ||
		!/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
		!isSha256(grantDigest) ||
		typeof attempt !== "string" ||
		!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(attempt) ||
		!Array.isArray(record.actor) ||
		actorFault(record.actor as string[]) !== null
	)
		invalidEvent("created request");
	return { request: { ...request, delegation: { id, grantDigest, attempt } }, actor: [...(record.actor as string[])] };
}

function recordedPin(event: BandEvent, runId: string | null): ReceiptPin {
	const { disposition, dispositionSha256, grantSha256, candidateSha256 } = event;
	if (
		runId === null ||
		event.runId !== runId ||
		!isSha256(dispositionSha256) ||
		(disposition !== "clean" && disposition !== "idle" && disposition !== "quarantined" && disposition !== "unwired") ||
		(grantSha256 !== null && !isSha256(grantSha256)) ||
		(candidateSha256 !== null && !isSha256(candidateSha256)) ||
		(disposition === "clean" ? grantSha256 === null || candidateSha256 === null : candidateSha256 !== null) ||
		(disposition === "idle" && grantSha256 === null)
	)
		invalidEvent(event.type);
	return { runId, disposition, dispositionSha256, grantSha256, candidateSha256 };
}

function recordedRunner(value: unknown, event: string): RunnerIdentity {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalidEvent(event);
	const { pid, startTicks, bootId, host } = value as JsonRecord;
	if (
		typeof pid !== "number" ||
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		typeof startTicks !== "string" ||
		!/^\d+$/.test(startTicks) ||
		typeof bootId !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(bootId) ||
		typeof host !== "string" ||
		host.trim().length === 0
	)
		invalidEvent(event);
	return { pid, startTicks, bootId, host };
}

function recordedStore(value: unknown, event: string): StoreIdentity {
	const { path, device, inode } = plain(value, ["path", "device", "inode"], event);
	if (!canonicalAbsolute(path) || !integer(device, 0) || !integer(inode, 1)) invalidEvent(event);
	return { path, device, inode };
}

function recordedFacts(value: unknown, event: string): ReportFacts {
	const facts = plain(value, ["sha256", "grantDigest", "storage", "closed", "startsLeft", "start"], event);
	const { sha256, grantDigest, closed, startsLeft } = facts;
	if (!isSha256(sha256) || !isSha256(grantDigest) || !CLOSURES.includes(closed) || !integer(startsLeft, 0))
		invalidEvent(event);
	const storage = recordedStore(facts.storage, event);
	let start: ReportFacts["start"] = null;
	if (facts.start !== null) {
		const row = plain(facts.start, ["run", "allocated", "outcome", "dispositionSha256", "leftover"], event);
		const { run, allocated, outcome, dispositionSha256, leftover } = row;
		if (
			!isRunId(run) ||
			typeof allocated !== "boolean" ||
			!ISSUER_OUTCOMES.includes(outcome) ||
			(dispositionSha256 !== null && !isSha256(dispositionSha256)) ||
			!Array.isArray(leftover) ||
			leftover.length > 2 ||
			!leftover.every(canonicalAbsolute)
		)
			invalidEvent(event);
		start = {
			run,
			allocated,
			outcome: outcome as NonNullable<ReportFacts["start"]>["outcome"],
			dispositionSha256: dispositionSha256 as string | null,
			leftover: [...(leftover as string[])],
		};
	}
	return {
		sha256,
		grantDigest,
		storage,
		closed: closed as ReportFacts["closed"],
		startsLeft,
		start,
	};
}

const sameStore = (left: StoreIdentity, right: StoreIdentity) =>
	left.path === right.path && left.device === right.device && left.inode === right.inode;

/** Whether a report came from the pinned grant: its digest and its store both equal the pins. */
export function fromPinnedGrant(report: ReportFacts, grantDigest: string, storage: StoreIdentity): boolean {
	return report.grantDigest === grantDigest && sameStore(report.storage, storage);
}

const nullableString = (value: unknown) => value === null || typeof value === "string";

/** Replay a development attempt's events, enforcing what each event needs before it. Throws on any breach. */
export function replayAudit(events: BandEvent[]): DevelopmentAudit {
	const [created, state, ...rest] = events;
	if (
		created?.type !== "created" ||
		created.mode !== "development" ||
		state?.type !== "state" ||
		state.state !== "preparing"
	)
		invalidEvent("initial attempt");
	const creator = recordedRunner(created.runner, "created runner");
	const { request, actor } = recordedRequest(created.request);
	const delegated = request.delegation != null;
	const audit: DevelopmentAudit = {
		request,
		actor,
		creator,
		cancellation: null,
		pinCheck: null,
		launching: false,
		supervisor: null,
		observed: null,
		issuerProof: null,
		reports: 0,
		lastReport: null,
		runId: null,
		pin: null,
		ending: null,
		declined: false,
	};
	const pinned = () => {
		const report = audit.pinCheck?.outcome === "pinned" ? audit.pinCheck.report : null;
		if (!report || !request.delegation) return null;
		return { grantDigest: request.delegation.grantDigest, storage: report.storage };
	};
	for (const event of rest) {
		if (audit.ending && event.type !== "development-declined") invalidEvent(event.type);
		if (!delegated && DELEGATED_EVENTS.has(event.type)) invalidEvent(event.type);
		const afterLaunch = () => {
			if (!audit.launching) invalidEvent(event.type);
		};
		switch (event.type) {
			case "delegation-pin": {
				if (audit.pinCheck) invalidEvent(event.type);
				const { outcome, detail } = event;
				if ((outcome !== "pinned" && outcome !== "refused" && outcome !== "conflict") || !nullableString(detail))
					invalidEvent(event.type);
				const report = event.report === null ? null : recordedFacts(event.report, event.type);
				const digest = request.delegation?.grantDigest;
				if (outcome === "pinned" && (report === null || report.start !== null || report.grantDigest !== digest))
					invalidEvent(event.type);
				if (outcome === "conflict" && report?.start == null) invalidEvent(event.type);
				audit.pinCheck = { outcome, detail: detail as string | null, report };
				if (outcome === "pinned" && report && request.delegation)
					audit.request = { ...request, delegation: { ...request.delegation, storage: report.storage } };
				break;
			}
			case "launching":
				if (audit.launching || audit.pinCheck?.outcome !== "pinned") invalidEvent(event.type);
				if (Object.keys(event).length !== 2) invalidEvent(event.type);
				audit.launching = true;
				break;
			case "autonomy-supervisor":
				afterLaunch();
				if (audit.supervisor) invalidEvent(event.type);
				audit.supervisor = recordedRunner(
					{ pid: event.pid, startTicks: event.startTicks, bootId: event.bootId, host: event.host },
					event.type,
				);
				break;
			case "supervisor-observed": {
				// A supervisor that could not be spawned has no identity, so the observation needs only the marker.
				afterLaunch();
				if (audit.observed) invalidEvent(event.type);
				const { supervisorExit, escalated, failure } = event;
				if (
					(supervisorExit !== null && !integer(supervisorExit, 0)) ||
					typeof escalated !== "boolean" ||
					!nullableString(failure)
				)
					invalidEvent(event.type);
				audit.observed = {
					supervisorExit: supervisorExit as number | null,
					escalated,
					failure: failure as string | null,
				};
				break;
			}
			case "delegation-start": {
				afterLaunch();
				const report = recordedFacts(event.report, event.type);
				const pins = pinned();
				if (
					audit.issuerProof ||
					audit.runId ||
					!pins ||
					report.start === null ||
					!fromPinnedGrant(report, pins.grantDigest, pins.storage)
				)
					invalidEvent(event.type);
				audit.issuerProof = report;
				break;
			}
			case "delegation-report": {
				afterLaunch();
				if (audit.reports >= RECOVERY_OBSERVATIONS) invalidEvent(event.type);
				const report = event.report === null ? null : recordedFacts(event.report, event.type);
				const { unavailable } = event;
				if ((report === null) === (unavailable === null) || !nullableString(unavailable)) invalidEvent(event.type);
				audit.reports += 1;
				audit.lastReport = report ?? "unavailable";
				break;
			}
			case "autonomy-run":
				if (delegated) afterLaunch();
				if (audit.runId || !isRunId(event.runId)) invalidEvent(event.type);
				audit.runId = event.runId;
				break;
			case "cancellation-requested":
				if (audit.cancellation || (event.cause !== "operator" && event.cause !== "supervision-timeout"))
					invalidEvent(event.type);
				audit.cancellation = event.cause;
				break;
			case "autonomy-disposition":
				if (delegated) afterLaunch();
				if (audit.pin) invalidEvent(event.type);
				audit.pin = recordedPin(event, audit.runId);
				break;
			case "development-diagnostic":
				if (delegated || typeof event.detail !== "string") invalidEvent(event.type);
				break;
			case "ended":
				audit.ending = delegated ? delegatedEnding(event, audit) : supervisedEnding(event, audit);
				break;
			case "development-declined":
				if (
					audit.declined ||
					audit.ending?.reason !== "settled" ||
					audit.pin?.disposition !== "clean" ||
					event.runId !== audit.pin.runId ||
					event.candidateSha256 !== audit.pin.candidateSha256
				)
					invalidEvent(event.type);
				audit.declined = true;
				break;
			default:
				invalidEvent(event.type);
		}
	}
	return audit;
}

function supervisedEnding(event: BandEvent, audit: DevelopmentAudit): Ending {
	const { reason, supervisorExit, detail } = event;
	if (
		(reason !== "settled" && reason !== "refused" && reason !== "cancelled" && reason !== "unverifiable") ||
		(supervisorExit !== null && typeof supervisorExit !== "number") ||
		(detail !== null && typeof detail !== "string") ||
		"start" in event ||
		"report" in event
	)
		invalidEvent(event.type);
	if (
		reason === "settled" &&
		(audit.cancellation || !audit.pin || supervisorExit !== dispositionExit[audit.pin.disposition])
	)
		invalidEvent(event.type);
	if (reason === "refused" && (audit.runId !== null || supervisorExit !== 2)) invalidEvent(event.type);
	if (audit.runId !== null && !audit.pin) invalidEvent(event.type);
	return { reason, supervisorExit, detail, start: null, report: null };
}

function delegatedEnding(event: BandEvent, audit: DevelopmentAudit): Ending {
	const { reason, supervisorExit, detail, start } = event;
	if (
		(reason !== "settled" &&
			reason !== "refused" &&
			reason !== "not-allocated" &&
			reason !== "cancelled" &&
			reason !== "unverifiable") ||
		(supervisorExit !== null && !integer(supervisorExit, 0)) ||
		!nullableString(detail) ||
		(start !== "unused" && start !== "consumed" && start !== "conflict") ||
		!("report" in event)
	)
		invalidEvent(event.type);
	const report = event.report === null ? null : recordedFacts(event.report, event.type);
	const proved = audit.runId !== null || audit.issuerProof !== null;
	if (start === "unused" && proved) invalidEvent(event.type);
	if ((start === "conflict") !== (audit.pinCheck?.outcome === "conflict")) invalidEvent(event.type);
	if (reason === "refused" && (start !== "unused" || audit.runId !== null)) invalidEvent(event.type);
	if (reason === "not-allocated" && (start !== "consumed" || audit.pin !== null)) invalidEvent(event.type);
	if (
		audit.runId !== null &&
		!audit.pin &&
		reason !== "not-allocated" &&
		reason !== "unverifiable" &&
		reason !== "cancelled"
	)
		invalidEvent(event.type);
	if (reason === "settled") {
		const pin = audit.pin;
		if (!pin || audit.cancellation || start !== "consumed") invalidEvent(event.type);
		const agreeing = supervisorExit === dispositionExit[pin.disposition];
		const row = report?.start;
		const confirmed =
			supervisorExit === null &&
			row != null &&
			row.run === pin.runId &&
			row.outcome === pin.disposition &&
			row.dispositionSha256 === pin.dispositionSha256;
		if (!agreeing && !confirmed) invalidEvent(event.type);
	}
	return { reason, supervisorExit: supervisorExit as number | null, detail: detail as string | null, start, report };
}

export function sameInode(left: BigIntStats, right: BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

export function sameLog(left: BigIntStats, right: BigIntStats): boolean {
	return (
		sameInode(left, right) &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.ctimeNs === right.ctimeNs &&
		left.mtimeNs === right.mtimeNs
	);
}

export function readAudit(directory: string): { audit: DevelopmentAudit; stat: BigIntStats } {
	const path = join(directory, "events.jsonl");
	const stat = lstatSync(path, { bigint: true });
	const bytes = readOwnedBytes(path, LOG_BYTES);
	if (!sameLog(stat, lstatSync(path, { bigint: true }))) throw new Error("development log changed during audit");
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const { events, tornTail } = new EventLog(path).parse(text);
	if (tornTail) throw new Error("development attempt has a torn log");
	return { audit: replayAudit(events), stat };
}

/** Append one delegated event: a detail is cut to 1,024 bytes, and a line over its budget is refused unwritten. */
export function appendDelegated(log: EventLog, type: string, fields: Record<string, unknown>): void {
	const bounded =
		typeof fields.detail === "string" ? { ...fields, detail: cutBytes(fields.detail, DETAIL_BYTES) } : fields;
	const line = eventLine({ type, at: new Date().toISOString(), ...bounded });
	if (line.length > EVIDENCE_EVENT_BYTES)
		throw new Error(`development event ${type} exceeds its ${EVIDENCE_EVENT_BYTES}-byte budget`);
	log.append(type, bounded);
}
