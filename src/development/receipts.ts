import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { DEVELOPMENT_REF, reconstructCandidate } from "./receiver.ts";

export type StoreIdentity = { path: string; device: number; inode: number };

export type DevelopmentDelegation = {
	id?: string;
	attempt: string;
	grantDigest: string;
	/** The issuer's store pinned at the pin check; when set, grant.json must name it. */
	storage?: StoreIdentity;
};

export type DevelopmentRequest = {
	autonomy: string;
	repository: string;
	base: string;
	deadlineSeconds: number;
	failAfterBundle: boolean;
	delegation?: DevelopmentDelegation | null;
	/** The granted command, passed to Autonomy verbatim; delegated attempts only. */
	actor?: string[] | null;
};

export type ReceiptPin = {
	runId: string;
	disposition: "clean" | "idle" | "quarantined" | "unwired";
	grantSha256: string | null;
	dispositionSha256: string;
	candidateSha256: string | null;
};

export type DevelopmentCandidate = { tip: string; sha256: string };

/** The verdict: disposition.json and the grant.json it links, judged on their own. */
export type TerminalEvidence =
	| { kind: "absent" }
	| { kind: "verified"; pin: ReceiptPin }
	| { kind: "invalid"; detail: string; otherStore: StoreIdentity | null };

/** The run header, judged on its own: the proof that a start was consumed. */
export type HeaderEvidence =
	| { kind: "none" }
	| { kind: "verified"; runId: string }
	| { kind: "invalid"; detail: string };
type JsonRecord = Record<string, unknown>;
type RunDelegation = { id: string; grantDigest: string; attempt: string };

const RUNS = ["state", "verifiably-autonomy", "runs"] as const;
const METADATA_BYTES = 8 * 1024 * 1024;
const BASE_BYTES = 64 * 1024 * 1024;
const CANDIDATE_BYTES = 32 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const isSha256 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const isObjectId = (value: unknown): value is string =>
	typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
export const isRunId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const isBootId = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const isDelegationId = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const isUnitName = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9:_.@\\-]{1,247}\.service$/.test(value);

function require(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function optional<T>(read: () => T): T | null {
	try {
		return read();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const descriptorPath = (fd: number): string => `/proc/self/fd/${fd}`;

export function inPrivateDirectory<T>(path: string, parts: readonly string[], read: (directory: string) => T): T {
	const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(descriptor);
		require(stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, "development directory is not private");
		const directory = descriptorPath(descriptor);
		if (parts.length === 0) return read(directory);
		return inPrivateDirectory(join(directory, parts[0]), parts.slice(1), read);
	} finally {
		closeSync(descriptor);
	}
}

export function readOwnedBytes(path: string, limit: number): Buffer {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd, { bigint: true });
		const name = path.slice(path.lastIndexOf("/") + 1);
		require(before.isFile() &&
			before.nlink === 1n &&
			before.uid === BigInt(process.getuid?.() ?? -1), `${name} must be an owned regular single-link file`);
		require(before.size > 0n && before.size <= BigInt(limit), `${name} is outside its byte bound`);
		const bytes = Buffer.allocUnsafe(Number(before.size));
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			require(count > 0, `${name} ended during read`);
			offset += count;
		}
		require(readSync(fd, Buffer.alloc(1), 0, 1, null) === 0, `${name} grew during read`);
		const after = fstatSync(fd, { bigint: true });
		const current = lstatSync(path, { bigint: true });
		require([after, current].every(
			(stat) =>
				stat.dev === before.dev &&
				stat.ino === before.ino &&
				stat.size === before.size &&
				stat.ctimeNs === before.ctimeNs &&
				stat.mtimeNs === before.mtimeNs &&
				stat.nlink === before.nlink,
		), `${name} changed during read`);
		return bytes;
	} finally {
		closeSync(fd);
	}
}

function object(value: unknown, name: string): JsonRecord {
	require(value !== null && typeof value === "object" && !Array.isArray(value), `${name} is not an object`);
	return value as JsonRecord;
}

function exactKeys(record: JsonRecord, expected: readonly string[], name: string): void {
	const actual = Object.keys(record);
	require(actual.length === expected.length &&
		expected.every((key) => Object.hasOwn(record, key)), `${name} has missing or unexpected fields`);
}

export function strictRecord(bytes: Buffer, name: string): JsonRecord {
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const record = object(JSON.parse(text), name);
	// The native parser checks syntax. Walk only structural tokens to detect repeated decoded keys.
	const keys: Set<string>[] = [];
	for (const [token, quoted, separator] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")(\s*:)?|[{}]/g)) {
		if (token === "{") keys.push(new Set());
		else if (token === "}") keys.pop();
		else if (separator) {
			const key: string = JSON.parse(quoted);
			const fields = keys.at(-1);
			require(fields && !fields.has(key), `${name} has a duplicate field ${key}`);
			fields.add(key);
		}
	}
	return record;
}

function recordAt(directory: string, name: string) {
	const bytes = readOwnedBytes(join(directory, name), METADATA_BYTES);
	return { record: strictRecord(bytes, name), sha256: digest(bytes) };
}

function identity(record: JsonRecord, runId: string, name: string): void {
	require(record.version === 2 && record.run === runId && record.mode === "development", `${name} identity mismatch`);
}

function timestamp(value: unknown): boolean {
	return (
		typeof value === "string" &&
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(value) &&
		Number.isFinite(Date.parse(value))
	);
}

export function canonicalPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		isAbsolute(value) &&
		normalize(value) === value &&
		(value === "/" || !value.endsWith("/")) &&
		!value.includes("\0")
	);
}

function canonicalBranchRef(value: unknown): value is string {
	if (typeof value !== "string" || !value.startsWith("refs/heads/")) return false;
	const branch = value.slice("refs/heads/".length);
	if (!branch || value.endsWith(".") || value.includes("..") || value.includes("@{")) return false;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || " ~^:?*[\\".includes(value[i])) return false;
	}
	return branch.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

function storeIdentity(value: unknown): value is StoreIdentity {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const { path, device, inode } = value as JsonRecord;
	return Object.keys(value).length === 3 && canonicalPath(path) && nonnegativeInteger(device) && positiveInteger(inode);
}

export const sameStore = (left: StoreIdentity, right: StoreIdentity) =>
	left.path === right.path && left.device === right.device && left.inode === right.inode;

function expectedDelegation(request: DevelopmentRequest): DevelopmentDelegation | null {
	const expected = request.delegation ?? null;
	if (expected === null) return null;
	require(isDelegationId(expected.attempt) &&
		isSha256(expected.grantDigest) &&
		(expected.id === undefined || isDelegationId(expected.id)) &&
		(expected.storage === undefined || storeIdentity(expected.storage)), "invalid expected development delegation");
	return expected;
}

function runHeader(
	directory: string,
	attemptDir: string,
	request: DevelopmentRequest,
	runId: string,
): { sha256: string; delegation: RunDelegation | null } {
	const expected = expectedDelegation(request);
	const { record, sha256 } = recordAt(directory, "run.json");
	identity(record, runId, "run.json");
	require(timestamp(record.created_at) &&
		isBootId(record.boot_id) &&
		Object.hasOwn(record, "delegation") &&
		record.repository === request.repository &&
		isObjectId(record.base) &&
		record.base === request.base &&
		record.ref === DEVELOPMENT_REF &&
		record.deadline_seconds === request.deadlineSeconds &&
		request.deadlineSeconds > 0 &&
		Number.isFinite(request.deadlineSeconds) &&
		record.scratch ===
			join(
				attemptDir,
				"cache",
				"verifiably-autonomy",
				"scratch",
				runId,
			), "run.json does not match the selected repository, base, deadline, boot or scratch");
	if (expected === null) {
		require(record.delegation === null, "run.json carries unexpected delegation evidence for a supervised run");
		return { sha256, delegation: null };
	}
	require(record.delegation !== null, "run.json lacks required delegation evidence");
	const delegation = object(record.delegation, "run.json delegation");
	exactKeys(delegation, ["id", "grant_digest", "attempt"], "run.json delegation");
	require(isDelegationId(delegation.id) &&
		(expected.id === undefined || delegation.id === expected.id) &&
		isSha256(delegation.grant_digest) &&
		delegation.grant_digest === expected.grantDigest &&
		isDelegationId(delegation.attempt) &&
		delegation.attempt ===
			expected.attempt, "run.json delegation does not match the expected attempt and grant digest");
	return {
		sha256,
		delegation: { id: delegation.id, grantDigest: delegation.grant_digest, attempt: delegation.attempt },
	};
}

export function discoverRun(attemptDir: string, request: DevelopmentRequest, allocating: boolean): string | null {
	expectedDelegation(request);
	const entries = optional(() => inPrivateDirectory(attemptDir, RUNS, (runs) => readdirSync(runs)));
	if (!entries?.length) return null;
	const [runId] = entries;
	require(entries.length === 1 && isRunId(runId), "ambiguous or invalid private Autonomy allocation");
	return inPrivateDirectory(attemptDir, [...RUNS, runId], (directory) => {
		const read = () => runHeader(directory, attemptDir, request, runId);
		return (allocating ? optional(read) : read()) === null ? null : runId;
	});
}

function inRun<T>(attemptDir: string, runId: string, read: (directory: string) => T): T {
	require(isRunId(runId), "invalid Autonomy run ID");
	return inPrivateDirectory(attemptDir, RUNS, (runs) => {
		const entries = readdirSync(runs);
		require(entries.length === 1 && entries[0] === runId, "ambiguous or invalid private Autonomy allocation");
		return inPrivateDirectory(join(runs, runId), [], read);
	});
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function paths(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string" && isAbsolute(entry));
}

function checkGrantDelegation(
	value: unknown,
	runDelegation: RunDelegation,
	pinned: StoreIdentity | undefined,
	actorStorageBytes: number,
	actorStorageInodes: number,
): void {
	const delegation = object(value, "grant delegation");
	exactKeys(
		delegation,
		["id", "grant_digest", "storage", "attempt", "start", "repository", "actor", "ref", "caller", "bounds"],
		"grant delegation",
	);
	const storage = object(delegation.storage, "grant delegation storage");
	exactKeys(storage, ["path", "device", "inode"], "grant delegation storage");
	const caller = object(delegation.caller, "grant delegation caller");
	exactKeys(caller, ["unit", "cgroup", "invocation_id"], "grant delegation caller");
	const bounds = object(delegation.bounds, "grant delegation bounds");
	exactKeys(bounds, ["memory_bytes", "swap_bytes", "tasks"], "grant delegation bounds");
	const memoryFloor = actorStorageBytes + 2048 * actorStorageInodes + 64 * 1024 * 1024;
	require(delegation.id === runDelegation.id &&
		delegation.grant_digest === runDelegation.grantDigest &&
		delegation.attempt === runDelegation.attempt &&
		canonicalPath(storage.path) &&
		nonnegativeInteger(storage.device) &&
		positiveInteger(storage.inode) &&
		positiveInteger(delegation.start) &&
		isDelegationId(delegation.repository) &&
		isDelegationId(delegation.actor) &&
		canonicalBranchRef(delegation.ref) &&
		isUnitName(caller.unit) &&
		canonicalPath(caller.cgroup) &&
		caller.cgroup !== "/" &&
		typeof caller.invocation_id === "string" &&
		caller.invocation_id.length > 0 &&
		!/[\s\0]/.test(caller.invocation_id) &&
		positiveInteger(bounds.memory_bytes) &&
		bounds.memory_bytes >= memoryFloor &&
		bounds.swap_bytes === 0 &&
		positiveInteger(bounds.tasks) &&
		bounds.tasks >= 16, "grant.json has invalid delegation identity or bounds");
	const store = storage as StoreIdentity;
	require(pinned === undefined ||
		sameStore(
			store,
			pinned,
		), `grant.json names store ${store.path} (device ${store.device}, inode ${store.inode}), not the pinned store`);
}

function checkGrant(
	directory: string,
	attemptDir: string,
	request: DevelopmentRequest,
	runId: string,
	runSha256: string,
	runDelegation: RunDelegation | null,
	expected: string,
) {
	const { record, sha256 } = recordAt(directory, "grant.json");
	require(sha256 === expected, "grant.json digest mismatch");
	identity(record, runId, "grant.json");
	require(timestamp(record.issued_at) &&
		record.run_sha256 === runSha256 &&
		Object.hasOwn(record, "delegation") &&
		record.operation === "prepare-git-candidate" &&
		record.route === null &&
		record.allowance === null &&
		isSha256(record.base_sha256), "grant.json does not bind a model-free development run");
	const scope = object(record.scope, "grant scope");
	const stdio = object(record.stdio, "grant stdio");
	const limits = object(record.limits, "grant limits");
	require(paths(scope.read_only) &&
		paths(scope.denied) &&
		scope.denied.includes(request.repository) &&
		scope.denied.includes(join(attemptDir, "state", "verifiably-autonomy")) &&
		scope.denied.includes("/sys/fs/cgroup") &&
		isSha256(scope.walk_sha256), "grant.json has an invalid scope");
	require([stdio.stdin, stdio.stdout, stdio.stderr].every(
		(value) => value === "null" || value === "socket" || value === "pipe",
	), "grant.json has invalid stdio");
	const {
		base_bytes: baseBytes,
		candidate_bytes: candidateBytes,
		actor_fsize_bytes: actorBytes,
		actor_storage_bytes: actorStorageBytes,
		actor_storage_inodes: actorStorageInodes,
	} = limits;
	require(positiveInteger(baseBytes) &&
		positiveInteger(candidateBytes) &&
		positiveInteger(actorBytes) &&
		positiveInteger(actorStorageBytes) &&
		positiveInteger(actorStorageInodes) &&
		candidateBytes <= actorBytes &&
		baseBytes + candidateBytes <= actorStorageBytes &&
		positiveInteger(limits.receiver_memory_bytes) &&
		positiveInteger(limits.receiver_storage_bytes) &&
		positive(limits.prepare_seconds) &&
		positive(limits.receiver_seconds) &&
		limits.deadline_seconds === request.deadlineSeconds, "grant.json has invalid limits");
	if (runDelegation === null) {
		require(record.approval === "supervised-invocation" &&
			record.delegation === null, "grant.json does not bind a supervised model-free run");
	} else {
		require(record.approval === "delegation", "grant.json does not bind a delegated model-free run");
		const pinned = expectedDelegation(request)?.storage;
		checkGrantDelegation(record.delegation, runDelegation, pinned, actorStorageBytes, actorStorageInodes);
	}
	return { baseSha256: record.base_sha256, walkSha256: scope.walk_sha256, baseBytes, candidateBytes };
}

function terminal(directory: string, attemptDir: string, request: DevelopmentRequest, runId: string) {
	const { sha256: runSha256, delegation: runDelegation } = runHeader(directory, attemptDir, request, runId);
	const file = optional(() => recordAt(directory, "disposition.json"));
	if (!file) return null;
	const { record, sha256 } = file;
	identity(record, runId, "disposition.json");
	const {
		disposition,
		grant_sha256: grantSha256,
		candidate_sha256: candidateSha256,
		containment_proven: containmentProven,
	} = record;
	require("no_candidate_sha256" in record, "disposition.json must record no_candidate_sha256");
	const noCandidateSha256 = record.no_candidate_sha256;
	require(typeof containmentProven === "boolean", "disposition.json must record boolean containment_proven");
	const findings = record.findings;
	require((disposition === "clean" ||
		disposition === "idle" ||
		disposition === "quarantined" ||
		disposition === "unwired") &&
		timestamp(record.closed_at) &&
		Array.isArray(findings) &&
		findings.every((finding: unknown) => {
			const entry = object(finding, "disposition finding");
			return typeof entry.code === "string" && typeof entry.ref === "string" && typeof entry.message === "string";
		}), "invalid terminal disposition");
	require(grantSha256 === null || isSha256(grantSha256), "invalid terminal grant digest");
	require(disposition === "clean"
		? containmentProven &&
				isSha256(candidateSha256) &&
				grantSha256 !== null &&
				findings.length === 0 &&
				noCandidateSha256 === null
		: disposition === "idle"
			? containmentProven &&
				candidateSha256 === null &&
				grantSha256 !== null &&
				findings.length === 0 &&
				isSha256(noCandidateSha256)
			: candidateSha256 === null &&
				noCandidateSha256 === null, "invalid candidate or containment linkage for terminal disposition");
	const grant =
		grantSha256 === null
			? null
			: checkGrant(directory, attemptDir, request, runId, runSha256, runDelegation, grantSha256);
	const pin: ReceiptPin = {
		runId,
		disposition,
		grantSha256,
		dispositionSha256: sha256,
		candidateSha256: candidateSha256 as string | null,
	};
	return { pin, grant };
}

export function readDisposition(attemptDir: string, request: DevelopmentRequest, runId: string): ReceiptPin | null {
	return inRun(attemptDir, runId, (directory) => terminal(directory, attemptDir, request, runId)?.pin ?? null);
}

const detailOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1024);

/** Classify the run header; never throws for missing or damaged evidence. */
export function headerEvidence(attemptDir: string, request: DevelopmentRequest): HeaderEvidence {
	try {
		const runId = discoverRun(attemptDir, request, false);
		return runId === null ? { kind: "none" } : { kind: "verified", runId };
	} catch (error) {
		return { kind: "invalid", detail: detailOf(error) };
	}
}

/** The store a readable grant.json names, when it differs from the pin. */
function namedOtherStore(attemptDir: string, request: DevelopmentRequest, runId: string): StoreIdentity | null {
	const pinned = request.delegation?.storage;
	if (!pinned) return null;
	try {
		return inRun(attemptDir, runId, (directory) => {
			const { record } = recordAt(directory, "grant.json");
			const delegation = record.delegation;
			if (delegation === null || typeof delegation !== "object" || Array.isArray(delegation)) return null;
			const storage = (delegation as JsonRecord).storage;
			return storeIdentity(storage) && !sameStore(storage, pinned) ? storage : null;
		});
	} catch {
		return null;
	}
}

/**
 * Classify the verdict of one run; never throws for missing or damaged evidence. The chain hangs from the
 * header, so a header that is gone or no longer verifies makes a present disposition.json invalid.
 */
export function terminalEvidence(attemptDir: string, request: DevelopmentRequest, runId: string): TerminalEvidence {
	let present: boolean;
	try {
		const entries = optional(() => inPrivateDirectory(attemptDir, RUNS, (runs) => readdirSync(runs))) ?? [];
		present =
			entries.length > 0 && inRun(attemptDir, runId, (directory) => existsSync(join(directory, "disposition.json")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
		return { kind: "invalid", detail: detailOf(error), otherStore: null };
	}
	if (!present) return { kind: "absent" };
	try {
		const pin = readDisposition(attemptDir, request, runId);
		if (pin === null)
			return { kind: "invalid", detail: "disposition.json disappeared during its read", otherStore: null };
		return { kind: "verified", pin };
	} catch (error) {
		return { kind: "invalid", detail: detailOf(error), otherStore: namedOtherStore(attemptDir, request, runId) };
	}
}

export function samePin(left: ReceiptPin, right: ReceiptPin): boolean {
	return (
		left.runId === right.runId &&
		left.disposition === right.disposition &&
		left.dispositionSha256 === right.dispositionSha256 &&
		left.grantSha256 === right.grantSha256 &&
		left.candidateSha256 === right.candidateSha256
	);
}

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function verifyWalk(bytes: Buffer, scratch: string) {
	const walk = strictRecord(bytes, "walk.json");
	require(Array.isArray(walk.trees) &&
		nonnegative(walk.denied_inodes) &&
		Number.isSafeInteger(walk.denied_inodes) &&
		nonnegative(walk.seconds), "walk.json does not have the producer walk schema");
	const trees = walk.trees.map((entry: unknown) => {
		const tree = object(entry, "walk tree");
		const { root, rules, entries, skipped, seconds } = tree;
		require(typeof root === "string" &&
			isAbsolute(root) &&
			Array.isArray(rules) &&
			rules.every((rule: unknown) => typeof rule === "string") &&
			nonnegative(entries) &&
			Number.isSafeInteger(entries) &&
			paths(skipped) &&
			nonnegative(seconds), "walk.json has an invalid tree report");
		return { root, rules, entries, skipped };
	});
	const prepared = trees.filter((tree) => tree.root === scratch);
	require(prepared.length === 1 &&
		prepared[0].entries > 0 &&
		!prepared[0].skipped.includes(scratch) &&
		["submount", "hardlink", "alias"].every((rule) =>
			prepared[0].rules.includes(rule),
		), "walk.json does not prove traversal and the required checks for the prepared scratch tree");
}

export async function verifyCandidate(
	attemptDir: string,
	request: DevelopmentRequest,
	pin: ReceiptPin,
	signal?: AbortSignal,
): Promise<DevelopmentCandidate> {
	signal?.throwIfAborted();
	require(pin.disposition === "clean" && isSha256(pin.candidateSha256), "a clean terminal pin is required");
	const input = inRun(attemptDir, pin.runId, (directory) => {
		const observed = terminal(directory, attemptDir, request, pin.runId);
		require(observed?.grant && samePin(pin, observed.pin), "terminal disposition does not match the recorded pin");
		const { grant } = observed;
		const { record, sha256 } = recordAt(directory, "candidate.json");
		require(sha256 === pin.candidateSha256, "candidate.json digest mismatch");
		identity(record, pin.runId, "candidate.json");
		require(record.actor_exit === 0 &&
			record.base === request.base &&
			record.ref === DEVELOPMENT_REF &&
			isObjectId(record.tip) &&
			record.tip.length === request.base.length &&
			record.tip !== request.base &&
			record.base_sha256 === grant.baseSha256 &&
			record.grant_sha256 === pin.grantSha256 &&
			isSha256(record.bundle_sha256) &&
			timestamp(record.closed_at), "candidate.json does not bind the recorded grant, base and tip");
		const walk = readOwnedBytes(join(directory, "walk.json"), METADATA_BYTES);
		require(digest(walk) === grant.walkSha256, "walk.json digest mismatch");
		verifyWalk(walk, join(attemptDir, "cache", "verifiably-autonomy", "scratch", pin.runId));
		const baseBundle = readOwnedBytes(join(directory, "base.bundle"), Math.min(grant.baseBytes, BASE_BYTES));
		require(digest(baseBundle) === grant.baseSha256, "base.bundle digest mismatch");
		const candidateBundle = readOwnedBytes(
			join(directory, "candidate.bundle"),
			Math.min(grant.candidateBytes, CANDIDATE_BYTES),
		);
		require(digest(candidateBundle) === record.bundle_sha256, "candidate.bundle digest mismatch");
		return { base: request.base, tip: record.tip, baseBundle, candidateBundle };
	});
	await reconstructCandidate(attemptDir, input, signal);
	return { tip: input.tip, sha256: pin.candidateSha256 };
}
