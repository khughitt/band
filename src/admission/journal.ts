import { createHash, randomBytes } from "node:crypto";
import {
	constants,
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { syncDirectoryEntries } from "../attempts.ts";
import { loadPolicy } from "../config.ts";
import { tryLock } from "../lock.ts";
import { canonicalJson } from "../request.ts";
import type { DecisionRef, RequestBinding, SourceId } from "../resolution.ts";
import {
	type ArtifactAction,
	type ArtifactDispatch,
	type ArtifactEvent,
	type ArtifactFence,
	applyArtifact,
	artifactExecutionHeld,
	artifactReviewHeld,
} from "./artifact-review.ts";
import type { AdmissionConfig } from "./policy.ts";
import {
	type RevisionDrainEvent,
	type RevisionJournalSpec,
	type RevisionLaunchEvent,
	type RevisionLaunchState,
	type RevisionReservation,
	type RevisionReserveInput,
	type RevisionSlotName,
	applyRevisionDrain,
	applyRevisionLaunch,
	buildRevisionSpec,
	hasUndrainedRevisionLaunch,
	initialRevision,
	projectRevision,
	validRevisionSpec,
} from "./revision.ts";

export type Checked<T> = { ok: true; value: T } | { ok: false; check: string; detail: string };
export type EvidenceRef = { record: string; digest: string };
export type ReservationRef = { namespace: string; attempt: string; sequence: number };
export type SettlementProof = { execution: EvidenceRef | null; review: EvidenceRef | null };
type Binding = {
	attempt: string;
	source: SourceId;
	request: RequestBinding;
	retry: DecisionRef | null;
	sourceBasis: EvidenceRef;
	policyDigest: string;
	kindDigest: string;
	grantDigest: string;
};
export type ReserveInput = Binding & {
	reviewIds: readonly string[];
	revision?: RevisionReserveInput;
};
export type Reservation = {
	ref: ReservationRef;
	binding: Binding;
	cancel: EvidenceRef | null;
	settled: SettlementProof;
	executionHeld: boolean;
	reviewHeld: boolean;
	revision: RevisionReservation | null;
};
type Opening = {
	history: EvidenceRef;
	reviewIds: readonly string[];
	attempts: readonly { id: string; count: number; digest: string }[];
};
function validOpening(o: Opening) {
	return (
		fields(o, "history reviewIds attempts") &&
		evidence(o.history) &&
		ids(o.reviewIds) &&
		Array.isArray(o.attempts) &&
		o.attempts.every(
			(a) =>
				fields(a, "id count digest") && string(a.id) && Number.isSafeInteger(a.count) && a.count > 0 && hash(a.digest),
		) &&
		ids(o.attempts.map((a) => a.id)) &&
		o.reviewIds.every((id) => o.attempts.some((a) => a.id === id))
	);
}
type Genesis = { type: "genesis"; identity: Identity; opening: Opening; policyDigest: string; limits: AdmissionConfig };
type Event =
	| Genesis
	| ArtifactEvent
	| { type: "reserve"; binding: Binding; review: 1; execution: 1; revision?: RevisionJournalSpec }
	| RevisionLaunchEvent
	| RevisionDrainEvent
	| { type: "cancel"; ref: ReservationRef; evidence: EvidenceRef }
	| { type: "settle"; ref: ReservationRef; proof: SettlementProof };
type Entry = { v: 1; seq: number; prev: string | null; event: Event };
type Identity = {
	stateRoot: string;
	attempts: string;
	policy: string;
	owner: number;
	rootId: string;
	attemptsId: string;
	lockId: string;
	journalId: string;
};
export type AdmissionStore = {
	config: AdmissionConfig;
	policy: string;
	attempts: string;
	lock: string;
	journal: string;
	namespace: string;
};
export type AdmissionSnapshot = {
	opening: Opening;
	namespace: string;
	sequence: number;
	last: string;
	end: number;
	stamp: string;
	policyStamp: string;
	policyDigest: string;
	identity: Identity;
	reservations: ReadonlyMap<string, Reservation>;
	artifacts: ReadonlyMap<string, ArtifactDispatch>;
	artifactFences: ReadonlyMap<string, ArtifactFence>;
};

class Refused extends Error {
	check: string;
	constructor(check: string, detail: string) {
		super(detail);
		this.check = check;
	}
}
function requireFact(fact: unknown, message: string, check = "admission-invalid"): asserts fact {
	if (!fact) throw new Refused(check, message);
}
function refuseRevision(message: string, check = "admission-invalid"): never {
	throw new Refused(check, message);
}
function checked<T>(fn: () => T): Checked<T> {
	try {
		return { ok: true, value: fn() };
	} catch (error) {
		return {
			ok: false,
			check: error instanceof Refused ? error.check : "admission-unavailable",
			detail: String(error),
		};
	}
}
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const string = (s: unknown) => typeof s === "string" && s.length > 0;
function fields(v: unknown, keys: string) {
	return v !== null && typeof v === "object" && Object.keys(v).sort().join(" ") === keys.split(" ").sort().join(" ");
}
function evidence(v: EvidenceRef) {
	return fields(v, "record digest") && string(v.record) && hash(v.digest);
}
function ids(v: readonly string[]) {
	return Array.isArray(v) && v.every(string);
}
function validBinding(b: Binding) {
	return (
		fields(b, "attempt source request retry sourceBasis policyDigest kindDigest grantDigest") &&
		string(b.attempt) &&
		fields(b.source, "kind project ref") &&
		Object.values(b.source).every(string) &&
		fields(b.request, "id reason") &&
		(b.request.id === null
			? string(b.request.reason) && b.retry === null
			: string(b.request.id) && b.request.reason === null) &&
		(b.retry === null ||
			(fields(b.retry, "attempt id digest") &&
				string(b.retry.attempt) &&
				string(b.retry.id) &&
				hash(b.retry.digest))) &&
		evidence(b.sourceBasis) &&
		[b.policyDigest, b.kindDigest, b.grantDigest].every(hash)
	);
}
function same(a: unknown, b: unknown) {
	return canonicalJson(a) === canonicalJson(b);
}
function owner() {
	requireFact(process.getuid, "admission requires a local Unix owner");
	return process.getuid();
}
function identityOf(path: string, dir = false) {
	const s = lstatSync(path, { bigint: true });
	requireFact(
		(dir ? s.isDirectory() : s.isFile()) && Number(s.uid) === owner() && (s.mode & 0o022n) === 0n,
		`unsafe file or directory: ${path}`,
	);
	return `${s.dev}:${s.ino}`;
}
function stamp(path: string) {
	const s = lstatSync(path, { bigint: true });
	return [s.dev, s.ino, s.size, s.ctimeNs].join(":");
}
function policyBasis(store: AdmissionStore) {
	const before = stamp(store.policy);
	const loaded = loadPolicy(store.policy, { bootstrap: true });
	const policyDigest = loaded.digest;
	requireFact(same(loaded.tasks.admission, store.config), "policy no longer supplies observed caps", "admission-stale");
	requireFact(before === stamp(store.policy), "policy changed during read", "admission-stale");
	return { policyDigest, policyStamp: before };
}
function storeFor(config: AdmissionConfig, policy: string, attempts: string, namespace: string): AdmissionStore {
	const root = config.stateRoot;
	requireFact(
		realpathSync(root) === root && attempts === join(root, "attempts") && realpathSync(attempts) === attempts,
		"wrong canonical attempt store",
	);
	const dir = join(root, "admission");
	return {
		config,
		attempts,
		policy: realpathSync(policy),
		namespace,
		lock: join(dir, "lock"),
		journal: join(dir, "journal.jsonl"),
	};
}
function identity(s: AdmissionStore): Identity {
	identityOf(join(s.config.stateRoot, "admission"), true);
	return {
		stateRoot: s.config.stateRoot,
		attempts: s.attempts,
		policy: s.policy,
		owner: owner(),
		rootId: identityOf(s.config.stateRoot, true),
		attemptsId: identityOf(s.attempts, true),
		lockId: identityOf(s.lock),
		journalId: identityOf(s.journal),
	};
}
function writeRecord(fd: number, bytes: Buffer, offset: number) {
	for (let i = 0; i < bytes.length; ) {
		const n = writeSync(fd, bytes, i, bytes.length - i, null);
		requireFact(n > 0, "short journal write");
		i += n;
	}
	fsyncSync(fd);
	const actual = Buffer.alloc(bytes.length);
	requireFact(
		readSync(fd, actual, 0, actual.length, offset) === actual.length && actual.equals(bytes),
		"journal acknowledgement uncertain",
	);
}
function encode(entry: Entry) {
	return Buffer.from(`${JSON.stringify({ ...entry, checksum: digest(JSON.stringify(entry)) })}\n`);
}
function lookup(map: ReadonlyMap<string, Reservation>, ref: ReservationRef) {
	const r = map.get(ref.attempt);
	requireFact(r && same(r.ref, ref), "reservation generation mismatch");
	return r;
}
function apply(map: Map<string, Reservation>, s: AdmissionStore, entry: Entry) {
	const e = entry.event;
	switch (e.type) {
		case "reserve": {
			const b = e.binding;
			const hasRevision = Object.hasOwn(e, "revision");
			requireFact(
				(hasRevision
					? fields(e, "type binding review execution revision")
					: fields(e, "type binding review execution")) &&
					e.review === 1 &&
					e.execution === 1 &&
					validBinding(b) &&
					(!hasRevision || validRevisionSpec(b.attempt, e.revision)) &&
					!map.has(b.attempt),
				"invalid or duplicate reservation",
			);
			map.set(b.attempt, {
				ref: { namespace: s.namespace, attempt: b.attempt, sequence: entry.seq },
				binding: b,
				cancel: null,
				executionHeld: true,
				reviewHeld: true,
				settled: { execution: null, review: null },
				revision: hasRevision && e.revision ? initialRevision(e.revision) : null,
			});
			break;
		}
		case "revision-launch": {
			const r = lookup(map, e.ref);
			requireFact(r.revision, "reservation is not a document revision");
			const revision = applyRevisionLaunch(
				r.revision,
				r.cancel !== null,
				r.executionHeld,
				r.reviewHeld,
				e,
				entry.seq,
				refuseRevision,
			);
			map.set(e.ref.attempt, { ...r, revision });
			break;
		}
		case "revision-drain": {
			const r = lookup(map, e.ref);
			requireFact(r.revision, "reservation is not a document revision");
			const revision = applyRevisionDrain(r.revision, r.cancel !== null, r.executionHeld, e, entry.seq, refuseRevision);
			map.set(e.ref.attempt, { ...r, revision });
			break;
		}
		case "cancel": {
			const r = lookup(map, e.ref);
			requireFact(
				fields(e, "type ref evidence") && evidence(e.evidence) && !r.cancel && (r.executionHeld || r.reviewHeld),
				"invalid cancellation",
			);
			map.set(e.ref.attempt, { ...r, cancel: e.evidence });
			break;
		}
		case "settle": {
			const r = lookup(map, e.ref);
			const p = e.proof;
			requireFact(
				fields(e, "type ref proof") &&
					fields(p, "review execution") &&
					(p.execution || p.review) &&
					(!p.execution || (evidence(p.execution) && r.executionHeld && !hasUndrainedRevisionLaunch(r.revision))) &&
					(!p.review || (evidence(p.review) && r.reviewHeld)),
				"invalid or duplicate settlement",
			);
			const nextExecutionHeld = r.executionHeld && !p.execution;
			map.set(e.ref.attempt, {
				...r,
				executionHeld: nextExecutionHeld,
				reviewHeld: r.reviewHeld && !p.review,
				settled: { execution: p.execution ?? r.settled.execution, review: p.review ?? r.settled.review },
				revision: r.revision ? projectRevision(r.revision, r.revision.launches, nextExecutionHeld) : null,
			});
			break;
		}
		default:
			throw Error("unexpected journal record type");
	}
}
function snapshot(s: AdmissionStore, allowTail = false) {
	const witness = stamp(s.journal);
	const id = identity(s);
	const bytes = readFileSync(s.journal);
	requireFact(witness === stamp(s.journal), "journal changed during read", "admission-stale");
	const end = bytes.lastIndexOf(10) + 1;
	requireFact(end > 0 && (allowTail || end === bytes.length), "incomplete journal; inspect for attended repair");
	const map = new Map<string, Reservation>();
	const artifacts = new Map<string, ArtifactDispatch>();
	const artifactFences = new Map<string, ArtifactFence>();
	let opening: Opening | undefined;
	let last: string | null = null;
	let seq = 0;
	for (const line of bytes
		.subarray(0, end - 1)
		.toString("utf8")
		.split("\n")) {
		const { checksum, ...record } = JSON.parse(line) as Entry & { checksum: string };
		requireFact(hash(checksum) && checksum === digest(JSON.stringify(record)), "journal record checksum mismatch");
		requireFact(
			fields(record, "v seq prev event") && record.v === 1 && record.seq === ++seq && record.prev === last,
			"journal chain mismatch",
		);
		if (seq === 1) {
			const g = record.event;
			requireFact(
				g.type === "genesis" &&
					fields(g, "type identity limits opening policyDigest") &&
					same(id, g.identity) &&
					g.limits.namespace === s.namespace &&
					validOpening(g.opening) &&
					hash(g.policyDigest),
				"namespace or opening witness mismatch",
			);
			opening = g.opening;
		} else if (record.event.type === "artifact-review") {
			applyArtifact(artifacts, artifactFences, record.event, s.namespace, record.seq);
		} else apply(map, s, record);
		last = checksum;
	}
	requireFact(witness === stamp(s.journal), "journal changed during read", "admission-stale");
	requireFact(last && opening, "missing genesis");
	const basis: AdmissionSnapshot = {
		opening,
		namespace: s.namespace,
		sequence: seq,
		last,
		end,
		stamp: witness,
		identity: id,
		reservations: map,
		artifacts,
		artifactFences,
		...policyBasis(s),
	};
	return { basis, tail: bytes.subarray(end) };
}
export function readAdmission(s: AdmissionStore) {
	return checked(() => snapshot(s).basis);
}
export function openAdmission(config: AdmissionConfig, policy: string, attempts: string) {
	return checked(() => {
		requireFact(config.namespace, "namespace missing");
		const s = storeFor(config, policy, attempts, config.namespace);
		// A torn final append is recoverable through the explicit repair operation.
		snapshot(s, true);
		return s;
	});
}
export function initAdmission(config: AdmissionConfig, policy: string, attempts: string, opening: Opening) {
	return checked(() => {
		requireFact(validOpening(opening), "unknown opening basis");
		const dir = join(config.stateRoot, "admission");
		if (existsSync(dir)) {
			const path = join(dir, "journal.jsonl");
			const first = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]).event as Genesis;
			const ns = first.limits.namespace;
			requireFact(ns && (!config.namespace || config.namespace === ns), "namespace mismatch");
			const s = storeFor(config, policy, attempts, ns);
			snapshot(s);
			requireFact(
				same(first.opening, opening) && same(first.limits, { ...config, namespace: ns }),
				"bootstrap basis changed",
			);
			return ns;
		}
		requireFact(!config.namespace, "pinned namespace missing; restore original state");
		const ns = randomBytes(16).toString("hex");
		const s = storeFor(config, policy, attempts, ns);
		mkdirSync(dir, { mode: 0o700 });
		const lfd = openSync(s.lock, "wx", 0o600);
		try {
			fsyncSync(lfd);
		} finally {
			closeSync(lfd);
		}
		const fd = openSync(s.journal, "wx+", 0o600);
		try {
			const event: Genesis = {
				type: "genesis",
				identity: identity(s),
				opening,
				policyDigest: policyBasis(s).policyDigest,
				limits: { ...config, namespace: ns },
			};
			writeRecord(fd, encode({ v: 1, seq: 1, prev: null, event }), 0);
			syncDirectoryEntries(dir);
		} finally {
			closeSync(fd);
		}
		return ns;
	});
}
function underLock<T>(s: AdmissionStore, b: AdmissionSnapshot, action: (fd: number) => T) {
	requireFact(s.namespace === b.namespace && same(identity(s), b.identity), "namespace binding mismatch");
	const lock = tryLock(s.lock, { existing: true });
	requireFact(lock, "admission writer busy; inspect or retry", "admission-busy");
	try {
		const fd = openSync(s.journal, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
		try {
			const f = fstatSync(fd, { bigint: true });
			requireFact(
				`${f.dev}:${f.ino}` === b.identity.journalId &&
					same(identity(s), b.identity) &&
					stamp(s.journal) === b.stamp &&
					stamp(s.policy) === b.policyStamp,
				"snapshot changed; retry with fresh observations",
				"admission-stale",
			);
			const suffix = Buffer.from(`"checksum":"${b.last}"}\n`);
			const actual = Buffer.alloc(suffix.length);
			requireFact(
				readSync(fd, actual, 0, actual.length, b.end - suffix.length) === actual.length && actual.equals(suffix),
				"journal witness mismatch",
			);
			return action(fd);
		} finally {
			closeSync(fd);
		}
	} finally {
		lock.release();
	}
}
function transition(s: AdmissionStore, b: AdmissionSnapshot, attempt: string, e: Event | null) {
	const map = new Map(b.reservations);
	const entry: Entry | null = e && { v: 1, seq: b.sequence + 1, prev: b.last, event: e };
	if (entry) apply(map, s, entry);
	const result = map.get(attempt);
	requireFact(result, "missing reservation");
	const bytes = entry && encode(entry);
	return underLock(s, b, (fd) => {
		if (bytes) writeRecord(fd, bytes, b.end);
		return result;
	});
}
export function reserveAdmission(s: AdmissionStore, b: AdmissionSnapshot, input: ReserveInput) {
	return checked(() => {
		const hasRevision = Object.hasOwn(input, "revision") && input.revision !== undefined;
		const { reviewIds, revision: revInput, ...binding } = input;
		requireFact(
			validBinding(binding) && ids(reviewIds) && binding.policyDigest === b.policyDigest,
			"reservation basis mismatch",
		);
		const revisionSpec = hasRevision
			? buildRevisionSpec(binding.attempt, revInput as RevisionReserveInput, refuseRevision)
			: undefined;
		const review = new Set(reviewIds);
		let execution = 0;
		for (const r of b.reservations.values()) {
			if (
				r.ref.attempt === input.attempt &&
				same(r.binding, binding) &&
				same(
					r.revision
						? {
								deadlineMs: r.revision.deadlineMs,
								allocations: r.revision.launches.map(({ consumed: _c, drained: _d, ...a }) => a),
							}
						: null,
					revisionSpec ? { deadlineMs: revisionSpec.deadlineMs, allocations: revisionSpec.allocations } : null,
				)
			)
				return transition(s, b, input.attempt, null);
			requireFact(
				!(r.executionHeld || r.reviewHeld) || !same(r.binding.source, binding.source),
				"item already reserved",
			);
			if (r.reviewHeld) review.add(r.ref.attempt);
			if (r.executionHeld) execution++;
		}
		for (const artifact of b.artifacts.values()) {
			if (artifactReviewHeld(artifact)) {
				requireFact(artifact.source !== binding.source.ref, "item already reserved for artifact review");
				review.add(artifact.attempt);
			}
			if (artifactExecutionHeld(artifact)) execution++;
		}
		requireFact(review.size < s.config.reviewCap, "review capacity exhausted", "admission-review-cap");
		requireFact(
			execution < s.config.executionCap - s.config.interactiveReserve,
			"execution capacity exhausted",
			"admission-execution-cap",
		);
		return transition(s, b, input.attempt, {
			type: "reserve",
			binding,
			review: 1,
			execution: 1,
			...(revisionSpec ? { revision: revisionSpec } : {}),
		});
	});
}

export type ConsumeRevisionLaunchInput<T> = {
	ref: ReservationRef;
	round: 1 | 2;
	slot?: RevisionSlotName;
	participant: string;
	promptDigest: string;
	unit: string;
	nowMs?: number;
	grantDigest?: string;
	recheckGrant?: () => boolean;
	signal?: AbortSignal;
	spawn: (committed: { reservation: Reservation; launch: RevisionLaunchState }) => T;
};

/**
 * Consume one predetermined revision launch slot under the admission lock and invoke the synchronous
 * native spawner inside the same bounded lock fence, awaiting child execution outside the lock.
 */
export function consumeRevisionLaunch<T>(
	s: AdmissionStore,
	b: AdmissionSnapshot,
	input: ConsumeRevisionLaunchInput<T>,
): Checked<{ reservation: Reservation; launch: RevisionLaunchState; spawned: T }> {
	return checked(() => {
		const current = lookup(b.reservations, input.ref);
		requireFact(current.revision, "reservation is not a document revision");
		requireFact(!current.cancel && !input.signal?.aborted, "reservation cancelled", "admission-cancelled");
		requireFact(current.executionHeld && current.reviewHeld, "reservation already settled", "admission-settled");
		requireFact(
			b.policyDigest === current.binding.policyDigest &&
				(input.grantDigest === undefined || input.grantDigest === current.binding.grantDigest) &&
				(input.recheckGrant === undefined || input.recheckGrant()),
			"grant or policy changed before launch",
			"admission-grant-stale",
		);
		const now = input.nowMs ?? Date.now();
		requireFact(
			Number.isSafeInteger(now) && now < current.revision.deadlineMs,
			"revision deadline elapsed",
			"admission-deadline",
		);
		requireFact(
			[...b.reservations.values()].filter((r) => r.executionHeld).length <=
				s.config.executionCap -
					s.config.interactiveReserve -
					[...b.artifacts.values()].filter(artifactExecutionHeld).length,
			"execution capacity over limit",
		);
		const target = current.revision.launches.find(
			(l) =>
				l.round === input.round &&
				l.participant === input.participant &&
				(input.slot === undefined || l.slot === input.slot),
		);
		requireFact(target && target.unit === input.unit, "conflicting revision launch identity");
		const event: RevisionLaunchEvent = {
			type: "revision-launch",
			ref: input.ref,
			index: target.index,
			round: target.round,
			slot: target.slot,
			participant: target.participant,
			unit: target.unit,
			promptDigest: input.promptDigest,
		};
		const map = new Map(b.reservations);
		const entry: Entry = { v: 1, seq: b.sequence + 1, prev: b.last, event };
		apply(map, s, entry);
		const reservation = map.get(input.ref.attempt);
		const launch = reservation?.revision?.launches[target.index];
		requireFact(reservation && launch, "missing updated revision launch");
		const bytes = encode(entry);
		return underLock(s, b, (fd) => {
			requireFact(!input.signal?.aborted, "reservation cancelled", "admission-cancelled");
			const checkNow = input.nowMs ?? Date.now();
			requireFact(checkNow < (current.revision?.deadlineMs ?? 0), "revision deadline elapsed", "admission-deadline");
			writeRecord(fd, bytes, b.end);
			const spawned = input.spawn({ reservation, launch });
			return { reservation, launch, spawned };
		});
	});
}

export type DrainRevisionLaunchInput = {
	ref: ReservationRef;
	round: 1 | 2;
	slot?: RevisionSlotName;
	participant: string;
	unit: string;
	evidence: EvidenceRef;
	launchKnown: boolean;
	exitKnown: boolean;
	usageKnown: boolean;
	tokens: number | null;
	usable: boolean;
};

export function drainRevisionLaunch(s: AdmissionStore, b: AdmissionSnapshot, input: DrainRevisionLaunchInput) {
	return checked(() => {
		const current = lookup(b.reservations, input.ref);
		requireFact(current.revision, "reservation is not a document revision");
		const target = current.revision.launches.find(
			(l) =>
				l.round === input.round &&
				l.participant === input.participant &&
				(input.slot === undefined || l.slot === input.slot),
		);
		requireFact(target && target.unit === input.unit, "conflicting revision drain identity");
		return transition(s, b, input.ref.attempt, {
			type: "revision-drain",
			ref: input.ref,
			index: target.index,
			round: target.round,
			slot: target.slot,
			participant: target.participant,
			unit: target.unit,
			evidence: input.evidence,
			launchKnown: input.launchKnown,
			exitKnown: input.exitKnown,
			usageKnown: input.usageKnown,
			tokens: input.tokens,
			usable: input.usable,
		});
	});
}

/** Choose and fsync a review transition under the same lock used by supervised admission. */
export function updateArtifactReview(
	s: AdmissionStore,
	key: string,
	decide: (row: ArtifactDispatch | undefined, fence: ArtifactFence | undefined) => ArtifactAction | null,
	afterCommit?: () => void,
) {
	return checked(() => {
		const { basis } = snapshot(s);
		return underLock(s, basis, (fd) => {
			const current = basis.artifacts.get(key);
			const fence = basis.artifactFences.get(key);
			const action = decide(current, fence);
			if (!action) return { row: current, fence, committed: false };
			if (action.type === "admitted") {
				const execution =
					[...basis.reservations.values()].filter((r) => r.executionHeld).length +
					[...basis.artifacts.values()].filter(artifactExecutionHeld).length;
				requireFact(ids(action.reviewIds), "review occupancy is unavailable");
				const reviews = new Set(action.reviewIds);
				for (const r of basis.reservations.values()) {
					if (r.reviewHeld) reviews.add(r.ref.attempt);
					requireFact(
						!(r.executionHeld || r.reviewHeld) || r.binding.source.ref !== action.binding.source,
						"item already reserved",
					);
				}
				for (const r of basis.artifacts.values()) {
					if (!artifactReviewHeld(r)) continue;
					requireFact(r.source !== action.binding.source, "item already reserved");
					reviews.add(r.attempt);
				}
				requireFact(reviews.size < s.config.reviewCap, "review capacity exhausted", "admission-review-cap");
				requireFact(
					execution < s.config.executionCap - s.config.interactiveReserve,
					"execution capacity exhausted",
					"admission-execution-cap",
				);
			}
			const event: ArtifactEvent = { type: "artifact-review", key, action };
			const entry: Entry = { v: 1, seq: basis.sequence + 1, prev: basis.last, event };
			const artifacts = new Map(basis.artifacts);
			const artifactFences = new Map(basis.artifactFences);
			applyArtifact(artifacts, artifactFences, event, s.namespace, entry.seq);
			writeRecord(fd, encode(entry), basis.end);
			if (action.type === "launch") afterCommit?.();
			return { row: artifacts.get(key), fence: artifactFences.get(key), committed: true };
		});
	});
}
export function cancelAdmission(s: AdmissionStore, b: AdmissionSnapshot, ref: ReservationRef, ev: EvidenceRef) {
	return checked(() => {
		const r = lookup(b.reservations, ref);
		return transition(
			s,
			b,
			ref.attempt,
			r.cancel || (!r.executionHeld && !r.reviewHeld) ? null : { type: "cancel", ref, evidence: ev },
		);
	});
}
export function settleAdmission(s: AdmissionStore, b: AdmissionSnapshot, ref: ReservationRef, proof: SettlementProof) {
	return checked(() => {
		const r = lookup(b.reservations, ref);
		for (const dim of ["review", "execution"] as const)
			if (proof[dim] && r.settled[dim])
				requireFact(same(proof[dim], r.settled[dim]), "conflicting settlement evidence");
		const delta = { execution: r.executionHeld ? proof.execution : null, review: r.reviewHeld ? proof.review : null };
		return transition(
			s,
			b,
			ref.attempt,
			delta.execution || delta.review ? { type: "settle", ref, proof: delta } : null,
		);
	});
}
export function repairAdmission(s: AdmissionStore) {
	return checked(() => {
		const { basis, tail } = snapshot(s, true);
		if (!tail.length) return true;
		const prefix = Buffer.from(`{"v":1,"seq":${basis.sequence + 1},"prev":"${basis.last}","event":`);
		const headerFragment = ["reserve", "cancel", "settle", "artifact-review", "revision-launch", "revision-drain"].some(
			(type) =>
				Buffer.concat([prefix, Buffer.from(`{"type":"${type}",`)])
					.subarray(0, tail.length)
					.equals(tail),
		);
		if (!headerFragment) {
			// A complete checksummed entry may lack only the final delimiter. Keep that transition.
			const { checksum, ...entry } = JSON.parse(tail.toString("utf8")) as Entry & { checksum: string };
			requireFact(
				tail.subarray(0, prefix.length).equals(prefix) &&
					checksum === digest(JSON.stringify(entry)) &&
					encode(entry).subarray(0, -1).equals(tail),
				"unverified journal tail",
			);
			if (entry.event.type === "artifact-review")
				applyArtifact(new Map(basis.artifacts), new Map(basis.artifactFences), entry.event, s.namespace, entry.seq);
			else apply(new Map(basis.reservations), s, entry);
		}
		const backup = join(s.config.stateRoot, "admission", `torn-${digest(tail)}`);
		return underLock(s, basis, (fd) => {
			if (!existsSync(backup)) writeFileSync(backup, tail, { flag: "wx", mode: 0o600, flush: true });
			requireFact(readFileSync(backup).equals(tail), "fragment backup differs");
			syncDirectoryEntries(join(s.config.stateRoot, "admission"));
			if (headerFragment) {
				ftruncateSync(fd, basis.end);
				fsyncSync(fd);
			} else writeRecord(fd, Buffer.from("\n"), basis.end + tail.length);
			return true;
		});
	});
}

/** Validate the scan and exact hold in one bounded writer section before a launch commitment. */
export function verifyAdmission(s: AdmissionStore, b: AdmissionSnapshot, ref: ReservationRef) {
	return checked(() => {
		const held = lookup(b.reservations, ref);
		requireFact(held.executionHeld && held.reviewHeld && !held.cancel, "reservation cancelled or settled");
		requireFact(
			[...b.reservations.values()].filter((r) => r.executionHeld).length <=
				s.config.executionCap -
					s.config.interactiveReserve -
					[...b.artifacts.values()].filter(artifactExecutionHeld).length,
			"execution capacity over limit",
		);
		return underLock(s, b, () => held);
	});
}
