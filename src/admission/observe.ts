import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AttemptStore } from "../attempts.ts";
import { type BandEvent, EventLog } from "../events.ts";
import { canonicalJson } from "../request.ts";
import type { AdmissionSnapshot, Checked, Reservation } from "./journal.ts";

export function admissionValue<T>(result: Checked<T>): T {
	if (!result.ok) throw Error(`${result.check}: ${result.detail}`);
	return result.value;
}

export function evidenceDigest(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function matchesReservation(events: BandEvent[], r: Reservation): boolean {
	const created = events.filter((e) => e.type === "created");
	const c = created[0];
	const b = r.binding;
	const item = c?.item as { source?: string; ref?: string } | undefined;
	const request = c?.request as { id?: string | null; idReason?: string } | undefined;
	return (
		created.length === 1 &&
		c.project === b.source.project &&
		item?.source === b.source.kind &&
		item.ref === b.source.ref &&
		request?.id === b.request.id &&
		(request?.idReason ?? null) === b.request.reason &&
		c.policyDigest === b.policyDigest &&
		canonicalJson(c.admission) ===
			canonicalJson({
				namespace: r.ref.namespace,
				sourceBasis: b.sourceBasis,
				kindDigest: b.kindDigest,
				grantDigest: b.grantDigest,
			}) &&
		canonicalJson((c.retry as { grant?: unknown } | undefined)?.grant ?? null) === canonicalJson(b.retry)
	);
}

export function missingAdmissionHistory(basis: AdmissionSnapshot, history: AttemptStore): string[] {
	const records = new Map(history.attempts.flatMap((a) => (a.ok ? [[a.summary.id, a] as const] : [])));
	const missing = new Set<string>();
	for (const initial of basis.opening.attempts) {
		const a = records.get(initial.id);
		if (!a || a.events.length < initial.count || evidenceDigest(a.events.slice(0, initial.count)) !== initial.digest)
			missing.add(initial.id);
	}
	for (const a of records.values()) {
		const markers = a.events.filter((e) => e.type === "reserved");
		const r = basis.reservations.get(a.summary.id);
		if (
			markers.length &&
			(markers.length !== 1 || !r || canonicalJson(markers[0].reservation) !== canonicalJson(r.ref))
		)
			missing.add(a.summary.id);
	}
	for (const r of basis.reservations.values()) {
		const id = r.ref.attempt;
		const a = records.get(id);
		if (!a || a.summary.tornTail || !matchesReservation(a.events, r)) {
			missing.add(id);
			continue;
		}
		const refs = [r.settled.execution, r.settled.review].filter((proof) => proof !== null);
		if (!refs.length) continue;
		try {
			const dir = join(basis.identity.attempts, id);
			const evidence = new EventLog(join(dir, "admission-evidence.jsonl")).read();
			const execution = readFileSync(join(dir, "events.jsonl"));
			if (
				evidence.tornTail ||
				!refs.every(
					(ref) =>
						ref.record === `attempt:${id}:admission-evidence.jsonl` &&
						evidence.events.some(
							(e) =>
								e.type === "settlement-observed" &&
								canonicalJson(e.ref) === canonicalJson(r.ref) &&
								evidenceDigest(e) === ref.digest &&
								typeof e.eventsLength === "number" &&
								Number.isSafeInteger(e.eventsLength) &&
								e.eventsLength > 0 &&
								e.eventsLength <= execution.length &&
								createHash("sha256").update(execution.subarray(0, e.eventsLength)).digest("hex") === e.eventsDigest,
						),
				)
			)
				missing.add(id);
		} catch {
			missing.add(id);
		}
	}
	return [...missing].sort();
}
