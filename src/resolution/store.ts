import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type PublicationValidator,
	actorDisplay,
	parseResolutionNote,
	publishSourceDecision,
	readSourceDecisions,
	validatePublication,
} from "../adapters/tasks/resolution.ts";
import { type Attempt, syncDirectoryEntries } from "../attempts.ts";
import { type Decision, type DecisionRef, type SourceId, decisionDigest, parseDecision } from "../decision.ts";
import type { BandEvent } from "../events.ts";
import type { Issue, Result } from "../frozen-subject.ts";
import { type LockHandle, tryLock } from "../lock.ts";
import { canonicalJson } from "../request.ts";
import type { TasksCli } from "../tasks-cli.ts";
import { type RetryState, retryState } from "./resolution.ts";

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const ref = (d: Decision): DecisionRef => ({ attempt: d.subject.attempt, id: d.id, digest: decisionDigest(d) });
const failure = (detail: string, attempt: string | null = null): Result<never> => ({
	ok: false,
	issues: [{ check: "publication-invalid", detail, attempt }],
});

/** The same item lock covers all requests and lives outside attempt discovery. */
export function itemLockPath(root: string, source: SourceId): string {
	const dir = join(dirname(root), "item-locks");
	const key = createHash("sha256")
		.update(canonicalJson({ kind: source.kind, project: source.project, ref: source.ref }))
		.digest("hex");
	return join(dir, `${key}.lock`);
}

export function tryItemLock(root: string, source: SourceId): LockHandle | null {
	const path = itemLockPath(root, source);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	syncDirectoryEntries(dir);
	return tryLock(path);
}

/** Parsing is strict; retryState remains the sole local grant classification owner. */
export function readRetryRecords(events: BandEvent[]): Result<RetryState[]> {
	const decisions = new Map<string, Decision>();
	const issues: Issue[] = [];
	for (const e of events.filter((e) => e.type === "retry-authorized" || e.type === "retry-revoked")) {
		const p = parseDecision(e.decision);
		if (
			!p.ok ||
			p.value.action !== (e.type === "retry-authorized" ? "authorize-retry" : "revoke-retry") ||
			e.digest !== decisionDigest(p.value)
		) {
			issues.push({ check: "retry-evidence-invalid", detail: "invalid authoritative retry event", attempt: null });
			continue;
		}
		const prior = decisions.get(p.value.id);
		if (prior && !same(prior, p.value))
			issues.push({
				check: "decision-conflict",
				detail: "retry decision id has conflicting payloads",
				attempt: p.value.subject.attempt,
			});
		else decisions.set(p.value.id, p.value);
	}
	for (const d of decisions.values()) {
		if (d.action !== "revoke-retry") continue;
		const grant = decisions.get(d.grant.id);
		if (
			!grant ||
			grant.action !== "authorize-retry" ||
			!same(ref(grant), d.grant) ||
			!same(grant.subject, d.subject) ||
			!same(grant.source, d.source)
		)
			issues.push({
				check: "retry-evidence-invalid",
				detail: "revocation lacks its matching local grant",
				attempt: d.subject.attempt,
			});
	}
	for (const e of events.filter((e) => e.type === "retry-published" || e.type === "retry-consumed")) {
		const r = e.type === "retry-published" ? e.reference : e.grant;
		const known = [...decisions.values()].some(
			(d) => same(ref(d), r) && (e.type !== "retry-consumed" || d.action === "authorize-retry"),
		);
		if (!known)
			issues.push({
				check: "retry-evidence-invalid",
				detail: "publication or consumption lacks its matching local decision",
				attempt: null,
			});
	}
	const states = [...decisions.values()]
		.filter((d): d is Extract<Decision, { action: "authorize-retry" }> => d.action === "authorize-retry")
		.map((d) => retryState(d, events));
	issues.push(...states.flatMap((s) => s.issues.filter((i) => i.check !== "retry-publication-unconfirmed")));
	return issues.length ? { ok: false, issues } : { ok: true, value: states };
}

function readLocked(a: Attempt): Result<BandEvent[]> {
	try {
		// Detect interior corruption before repairing a torn last line.
		a.log.read();
		const dropped = a.log.repairTornTail();
		if (dropped !== null) a.log.append("torn-tail-dropped", { text: dropped.slice(0, 500) });
		return { ok: true, value: a.log.read().events };
	} catch {
		return failure("attempt log unavailable or corrupt", a.id);
	}
}

function binding(a: Attempt, events: BandEvent[], d: Decision): Result<null> {
	const created = events.find((e) => e.type === "created");
	const item = created?.item as { source?: unknown; ref?: unknown } | undefined;
	if (
		a.id !== d.subject.attempt ||
		created?.project !== d.source.project ||
		item?.source !== d.source.kind ||
		item?.ref !== d.source.ref
	)
		return failure("decision and predecessor source/attempt disagree", a.id);
	return { ok: true, value: null };
}

async function verifyIndexDisplay(tasks: TasksCli, d: Decision): Promise<Result<null>> {
	const detail = await tasks.showNoFetch(d.source.ref);
	for (const note of detail.task.notes) {
		const parsed = parseResolutionNote(note.text);
		if (
			parsed?.ok &&
			same(parsed.value.retry, ref(d)) &&
			(parsed.value.action !== d.action || parsed.value.actorDisplay !== actorDisplay(d))
		)
			return failure("retry index display disagrees with authoritative payload", d.subject.attempt);
	}
	return { ok: true, value: null };
}

/** Caller holds item and required attempt locks. Authority is fsynced before the portable index. */
export async function recordRetryDecision(
	a: Attempt,
	tasks: TasksCli,
	d: Decision,
	validate: PublicationValidator,
): Promise<Result<DecisionRef>> {
	const parsed = parseDecision(d);
	if (!parsed.ok) return parsed;
	if (d.action !== "authorize-retry" && d.action !== "revoke-retry") return failure("expected a retry decision", a.id);
	const read = readLocked(a);
	if (!read.ok) return read;
	const bound = binding(a, read.value, d);
	if (!bound.ok) return bound;
	const classified = readRetryRecords(read.value);
	if (!classified.ok) return classified;
	const existing = read.value
		.filter((e) => e.type === "retry-authorized" || e.type === "retry-revoked")
		.filter((e) => (e.decision as Decision).id === d.id);
	if (existing.some((e) => !same(e.decision, d))) return failure("same local retry id has a conflicting payload", a.id);
	const reference = ref(d);
	const source = await readSourceDecisions(tasks, d.source);
	if (
		source.registrations.some((r) => r.reference.operationId === d.id) ||
		source.decisions.some((p) => p.id === d.id) ||
		source.retryRefs.some((p) => p.id === d.id && !same(p, reference))
	)
		return failure("source contains a conflicting decision id", a.id);
	const indexed = source.retryRefs.some((p) => same(p, reference));
	if (indexed && !existing.length)
		return failure("source index lacks local retry authority; prior consumption is unknown", a.id);
	if (indexed) {
		const display = await verifyIndexDisplay(tasks, d);
		if (!display.ok) return display;
	}
	const confirmed = read.value.some((e) => e.type === "retry-published" && same(e.reference, reference));
	if (existing.length && indexed) {
		if (!confirmed && source.issues.length) return { ok: false, issues: source.issues };
		if (!confirmed) a.log.append("retry-published", { reference });
		return { ok: true, value: reference };
	}
	const checked = await validatePublication(tasks, d, validate);
	if (!checked.ok) return checked;
	if (
		d.action === "revoke-retry" &&
		!classified.value.some((s) => same(s.reference, d.grant) && same(s.grant.subject, d.subject))
	)
		return failure("revocation lacks its exact predecessor grant", a.id);
	if (!existing.length)
		a.log.append(d.action === "authorize-retry" ? "retry-authorized" : "retry-revoked", {
			decision: d,
			digest: reference.digest,
		});
	if (!indexed) {
		if (!existing.length) {
			const current = await validatePublication(tasks, d, validate);
			if (!current.ok) return current;
		}
		await tasks.note(
			d.source.ref,
			`band: attempt ${a.id} — resolution ${JSON.stringify({ action: d.action, actorDisplay: actorDisplay(d), id: d.id, retry: reference })}`,
		);
	}
	const reread = await readSourceDecisions(tasks, d.source);
	if (reread.issues.length || !reread.retryRefs.some((p) => same(p, reference)))
		return {
			ok: false,
			issues: [
				...reread.issues,
				{ check: "retry-publication-unconfirmed", detail: "source index was not verified", attempt: a.id },
			],
		};
	const display = await verifyIndexDisplay(tasks, d);
	if (!display.ok) return display;
	if (!confirmed) a.log.append("retry-published", { reference });
	return { ok: true, value: reference };
}

/** Existing logs hold publication intents and receipts; no second journal can become authoritative. */
export async function repairPublication(
	a: Attempt,
	tasks: TasksCli,
	validate: PublicationValidator,
): Promise<Result<DecisionRef[]>> {
	const read = readLocked(a);
	if (!read.ok) return read;
	const retries = readRetryRecords(read.value);
	if (!retries.ok) return retries;
	const repaired: DecisionRef[] = [];
	const seen = new Map<string, Decision>();
	for (const e of read.value.filter((e) =>
		["resolution-intent", "retry-authorized", "retry-revoked"].includes(e.type),
	)) {
		const parsed = parseDecision(e.decision);
		if (!parsed.ok) return parsed;
		const d = parsed.value;
		if (e.digest !== decisionDigest(d)) return failure("publication intent digest disagrees", a.id);
		if (e.type === "resolution-intent" && ["authorize-retry", "revoke-retry"].includes(d.action))
			return failure("retry authority cannot be a source intent", a.id);
		const bound = binding(a, read.value, d);
		if (!bound.ok) return bound;
		const old = seen.get(d.id);
		if (old) {
			if (!same(old, d)) return failure("conflicting publication intents", a.id);
			continue;
		}
		seen.set(d.id, d);
	}
	for (const d of seen.values()) {
		const reference = ref(d);
		const retry = d.action === "authorize-retry" || d.action === "revoke-retry";
		const receiptType = retry ? "retry-published" : "resolution-published";
		if (read.value.some((p) => p.type === receiptType && same(p.reference, reference))) continue;
		const result = retry
			? await recordRetryDecision(a, tasks, d, validate)
			: await publishSourceDecision(tasks, d, validate);
		if (!result.ok) return result;
		if (!retry) a.log.append("resolution-published", { reference: result.value });
		repaired.push(result.value);
	}
	return { ok: true, value: repaired };
}

/** Caller holds the item, predecessor and continuously held replacement locks. */
export function consumeRetry(
	predecessor: Attempt,
	grant: DecisionRef,
	replacement: Attempt,
	reservation?: import("../admission/index.ts").ReservationRef,
): Result<DecisionRef> {
	if (predecessor.id === replacement.id || grant.attempt !== predecessor.id)
		return failure("retry predecessor/replacement identity mismatch", predecessor.id);
	let old: BandEvent[];
	let fresh: BandEvent[];
	try {
		const before = predecessor.log.read();
		const after = replacement.log.read();
		if (before.tornTail || after.tornTail || before.events.some((e) => e.type === "torn-tail-dropped"))
			return failure("retry consumption evidence is incomplete", predecessor.id);
		old = before.events;
		fresh = after.events;
	} catch {
		return failure("retry consumption evidence unavailable or corrupt", predecessor.id);
	}
	if (old.filter((e) => e.type === "created").length !== 1)
		return failure("retry predecessor identity unavailable or ambiguous", predecessor.id);
	const classified = readRetryRecords(old);
	if (!classified.ok) return classified;
	const state = classified.value.find((s) => same(s.reference, grant));
	if (!state?.usable) return failure("retry grant is absent, unconfirmed, revoked or consumed", predecessor.id);
	const bound = binding(predecessor, old, state.grant);
	if (!bound.ok) return bound;
	const created = fresh.filter((e) => e.type === "created");
	const item = created[0]?.item as { source?: unknown; ref?: unknown } | undefined;
	const request = created[0]?.request as { id?: unknown } | undefined;
	if (
		created.length !== 1 ||
		!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(replacement.id) ||
		!same(created[0].retry, { predecessor: predecessor.id, grant }) ||
		created[0].project !== state.grant.source.project ||
		item?.source !== state.grant.source.kind ||
		item?.ref !== state.grant.source.ref ||
		state.grant.request.id === null ||
		request?.id !== state.grant.request.id ||
		fresh.some((e) => ["claiming", "claimed", "workspace-intent", "workspace", "ended"].includes(e.type))
	)
		return failure("replacement lacks its exact pre-claim reciprocal created binding", replacement.id);
	predecessor.log.append("retry-consumed", {
		grant,
		replacement: replacement.id,
		...(reservation ? { reservation } : {}),
	});
	return { ok: true, value: grant };
}
