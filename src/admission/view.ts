import type { AttemptStore } from "../attempts.ts";
import { canonicalJson } from "../request.ts";
import { artifactExecutionHeld, artifactReviewHeld } from "./artifact-review.ts";
import { startPublication } from "./claim.ts";
import { type AdmissionSnapshot, type AdmissionStore, openAdmission, readAdmission } from "./journal.ts";
import { missingAdmissionHistory } from "./observe.ts";
import type { AdmissionConfig } from "./policy.ts";
import { revisionView } from "./revision.ts";

type Scan = { store: AdmissionStore; basis: AdmissionSnapshot } | { check: string };

/** Capture the journal revision before reading the resolution projection. Inspection never takes a writer lock. */
export function beginAdmissionScan(config: AdmissionConfig | null, policy: string, attempts: string): Scan {
	if (!config) return { check: "admission-unconfigured" };
	const store = openAdmission(config, policy, attempts);
	if (!store.ok) return { check: store.check };
	const basis = readAdmission(store.value);
	return basis.ok ? { store: store.value, basis: basis.value } : { check: basis.check };
}

export function admissionView(scan: Scan, history: AttemptStore, review: { attempts: string[]; lower_bound: boolean }) {
	const unknown = (check: string) => ({
		status: "unknown" as const,
		check,
		nextAction:
			check === "admission-unconfigured"
				? "Configure and initialize the supervised namespace."
				: "Inspect the configured namespace and attempt evidence before retrying.",
	});
	if ("check" in scan) return unknown(scan.check);
	const { store, basis } = scan;
	if (missingAdmissionHistory(basis, history).length) return unknown("admission-history");
	const current = readAdmission(store);
	if (
		!current.ok ||
		current.value.last !== basis.last ||
		current.value.policyDigest !== basis.policyDigest ||
		current.value.policyStamp !== basis.policyStamp
	)
		return unknown("admission-stale");
	const rows = [...basis.reservations.values()];
	const artifactReviews = [...basis.artifacts.values()].map((r) => ({
		key: r.key,
		attempt: r.attempt,
		source: r.source,
		stop: r.stop,
		permit: r.permit,
		executionHeld: artifactExecutionHeld(r),
		reviewHeld: artifactReviewHeld(r),
	}));
	const histories = new Map(history.attempts.flatMap((a) => (a.ok ? [[a.summary.id, a.events] as const] : [])));
	const held = new Set(review.attempts);
	for (const row of rows) if (row.reviewHeld) held.add(row.ref.attempt);
	for (const row of artifactReviews) if (row.reviewHeld) held.add(row.attempt);
	const count = rows.filter((r) => r.executionHeld).length + artifactReviews.filter((r) => r.executionHeld).length;
	const executionHeadroom = store.config.executionCap - store.config.interactiveReserve - count;
	const reviewHeadroom = review.lower_bound ? null : store.config.reviewCap - held.size;
	return {
		status: "observed" as const,
		namespace: store.namespace,
		sequence: basis.sequence,
		journalDigest: basis.last,
		policyDigest: basis.policyDigest,
		execution: {
			unit: "concurrent attempts",
			cap: store.config.executionCap,
			interactiveReserve: store.config.interactiveReserve,
			held: count,
			headroom: executionHeadroom,
		},
		review: { unit: "attempts", cap: store.config.reviewCap, outstanding: held.size, headroom: reviewHeadroom },
		artifactReviews,
		reservations: rows.map((r) => ({
			ref: r.ref,
			source: r.binding.source,
			request: r.binding.request,
			retry: r.binding.retry,
			claimPublication: histories.get(r.ref.attempt)?.some((e) => e.type === "claiming")
				? (startPublication(
						histories.get(r.ref.attempt) ?? [],
						r.ref.attempt,
						r.binding.source.ref,
						r.binding.sourceBasis.record,
						r.ref,
					)?.outcome ?? "unknown")
				: "no-intent",
			retryConsumed: r.binding.retry
				? (histories
						.get(r.binding.retry.attempt)
						?.some(
							(e) =>
								e.type === "retry-consumed" &&
								e.replacement === r.ref.attempt &&
								canonicalJson(e.grant) === canonicalJson(r.binding.retry),
						) ?? null)
				: null,
			executionHeld: r.executionHeld,
			reviewHeld: r.reviewHeld,
			cancel: r.cancel,
			settled: r.settled,
			...(r.revision ? { revision: revisionView(r.revision, histories.get(r.ref.attempt) ?? []) } : {}),
		})),
		nextAction:
			reviewHeadroom === null
				? "Inspect incomplete review evidence."
				: executionHeadroom <= 0 || reviewHeadroom <= 0
					? "Inspect held reservations and outstanding reviews."
					: "Revalidate one supervised request at run time.",
	};
}
export type AdmissionView = ReturnType<typeof admissionView>;
