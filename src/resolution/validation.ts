import { isDocumentAttempt } from "../attempts.ts";
import { type Decision, activeDecisions, parseDecision } from "../decision.ts";
import type { Result, Subject } from "../frozen-subject.ts";
import { canonicalJson } from "../request.ts";
import {
	type ResolutionInput,
	projectResolution,
	retryReviewIssue,
	validateContinuation,
	verifyEvidenceRestoration,
} from "./resolution.ts";

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Verified snapshot in, semantic decision out. The caller holds all required locks; this takes none. */
export function validateDecision(d: Decision, input: ResolutionInput): Result<null> {
	const parsed = parseDecision(d);
	if (!parsed.ok) return parsed;
	const fail = (check: string, detail: string): Result<null> => ({
		ok: false,
		issues: [{ check, detail, attempt: d.subject.attempt }],
	});
	if (!same(input.source, d.source) || !input.task) return fail("source-unavailable", "exact source snapshot required");
	// These decisions can supply/correct reconciliation; unavailable evidence is never waived.
	const corrective = ["accept", "map-integration", "retract-reconciliation"].includes(d.action);
	const bad = input.issues.filter(
		(i) => i.check !== "publication-incomplete" && !(corrective && i.check === "integration-reconciliation-required"),
	);
	if (d.action !== "evidence-unavailable" && bad.length) return { ok: false, issues: bad };
	const r = projectResolution(input);
	const a = r.attempts.find((a) => a.id === d.subject.attempt);
	if (d.action === "evidence-unavailable") {
		if (!d.missing.length || !d.recoveryTried.length || !d.affectedOperations.length)
			return fail(
				"unavailable-boundary-incomplete",
				"name missing evidence, attempted recovery and affected operations",
			);
		if (
			input.issues.some((i) =>
				["source-unavailable", "source-changed", "resolution-invalid", "decision-conflict"].includes(i.check),
			)
		)
			return fail("source-unavailable", "source authority must remain readable");
		return { ok: true, value: null };
	}
	// A retry grant binds Git start and review commits, which a document kind's attempt never has (spec §7).
	if (d.action === "authorize-retry" && a && isDocumentAttempt(a.agentEvidence))
		return fail("retry-unsupported", "a document kind's request takes one attempt; file a new request instead");
	const verified = (s: Subject) => input.evidence.some((e) => same(e.subject, s) && e.issues.length === 0);
	if (!verified(d.subject))
		return fail("frozen-evidence-unavailable", "exact frozen subject and retained objects required");
	if (!a || a.ended === null) return fail("unfinished-attempt", "confirm termination before deciding this subject");
	if (
		isDocumentAttempt(a.agentEvidence) &&
		["accept", "request-changes", "defer", "acknowledge-no-artifact"].includes(d.action) &&
		!same(d.subject, a.subject)
	)
		return fail(
			"subject-not-selected",
			"source judgment must bind the attempt's selected subject displayed for judgment",
		);
	const current = d.action === "authorize-retry" || d.action === "continue-after-integration";
	if (current) {
		if (input.request.id === null || d.request.id === null)
			return fail("retry-request-unbound", "supply the exact current action and stable local request");
		if (d.request.id !== input.request.id) return fail("request-mismatch", "decision differs from current request");
	} else if (d.action === "revoke-retry") {
		const grant = r.retryGrants.find((g) => same(g.reference, d.grant));
		if (!grant || !same(d.request, grant.grant.request))
			return fail("request-mismatch", "revocation must preserve its original authorization request");
	} else if (d.action === "retract-reconciliation") {
		const previous = input.decisions.find((p) => p.id === d.decisionId);
		if (previous?.action === "evidence-unavailable") return verifyEvidenceRestoration(previous, d, input);
		if (!previous || !same(d.request, previous.request))
			return fail("request-mismatch", "retraction must preserve its original reconciliation request");
	} else if (!same(d.request, a.request))
		return fail("request-mismatch", "historical decision must preserve the attempt's original request binding");
	const decisions = [...input.decisions, d];
	const active = activeDecisions(decisions);
	if (active.issues.length) return { ok: false, issues: active.issues };
	if (d.action === "accept" || d.action === "request-changes") {
		const evidence = input.evidence.find((e) => same(e.subject, d.subject));
		if (!evidence) return fail("frozen-evidence-unavailable", "exact evidence required");
		const refs = new Map([
			...evidence.findings.map((f) => [f.id, f.finding.severity] as const),
			...evidence.unverified.map((u) => [u.id, "unverified"] as const),
		]);
		const seen = new Set<string>();
		for (const disposition of d.dispositions) {
			const level = refs.get(disposition.findingId);
			if (!level || seen.has(disposition.findingId))
				return fail("disposition-invalid", "unknown, duplicate or rebound finding reference");
			seen.add(disposition.findingId);
			if (disposition.outcome === "fixed" && !disposition.evidence.length)
				return fail("disposition-evidence-required", "fixed or answered items require portable evidence");
			if (disposition.outcome === "waived" && !disposition.evidence.includes(d.authorityRef))
				return fail(
					"waiver-authority-required",
					"each asserted source waiver must cite the supplied instruction authority",
				);
			if (d.action === "accept" && disposition.outcome === "deferred" && level !== "P3")
				return fail("disposition-invalid", "acceptance defers only P3 findings");
		}
		if (d.action === "accept") {
			if ([...refs].some(([id, level]) => level !== "P3" && !seen.has(id)))
				return fail("disposition-incomplete", "acceptance requires all exact P1/P2 and unverified dispositions");
			// A human can judge an external or newly rebound artifact; no model verdict is fabricated.
			if (evidence.findings.length && !evidence.reviewBound)
				return fail("review-evidence-invalid", "findings must be bound to the exact subject");
		}
	}
	if (d.action === "supersede") {
		if (!verified(d.replacement)) return fail("frozen-evidence-unavailable", "replacement evidence required");
		const replacement = r.attempts.find((a) => same(a.subject, d.replacement));
		if (!replacement || replacement.ended === null)
			return fail("supersession-invalid", "replacement must be an ended existing artifact");
		const candidate = projectResolution({ ...input, decisions });
		const issues = candidate.attempts.flatMap((a) => a.issues.filter((i) => i.check === "supersession-invalid"));
		if (issues.length) return { ok: false, issues };
	}
	if (d.action === "authorize-retry") {
		const conflict = retryReviewIssue(d.constraints, a.agentEvidence);
		if (conflict) return fail("retry-constraints-changed", conflict);
		for (const subject of d.comparisonSubjects)
			if (!verified(subject))
				return fail("comparison-evidence-unavailable", "comparison subjects require exact retained evidence");
		if (d.fix) {
			if (!same(d.fix.predecessor, d.subject))
				return fail("fix-lineage-invalid", "fix predecessor differs from grant subject");
			const evidence = input.evidence.find((e) => same(e.subject, d.subject));
			if (!evidence) return fail("frozen-evidence-unavailable", "exact evidence required");
			if (
				d.fix.findingIds.some((id) => !evidence.findings.some((f) => f.id === id)) ||
				d.fix.unverifiedIds.some((id) => !evidence.unverified.some((u) => u.id === id))
			)
				return fail("fix-evidence-invalid", "fix must name original bound finding and unverified references");
		}
		if (d.continuationId !== null)
			return validateContinuation({
				source: d.source,
				request: input.request,
				continuationId: d.continuationId,
				decisions: input.decisions,
				subjects: input.evidence.map((e) => e.subject),
				requests: input.evidence.flatMap((e) => {
					const a = r.attempts.find((a) => a.id === e.subject.attempt);
					return a ? [{ subject: e.subject, request: a.request }] : [];
				}),
				observations: input.observations,
			});
	}
	if (
		d.action === "revoke-retry" &&
		!r.retryGrants.some((g) => same(g.reference, d.grant) && same(g.grant.subject, d.subject))
	)
		return fail("retry-evidence-unavailable", "revocation requires exact original grant");
	if (d.action === "continue-after-integration")
		return validateContinuation({
			source: d.source,
			request: input.request,
			continuationId: d.id,
			decisions,
			subjects: input.evidence.map((e) => e.subject),
			requests: input.evidence.flatMap((e) => {
				const a = r.attempts.find((a) => a.id === e.subject.attempt);
				return a ? [{ subject: e.subject, request: a.request }] : [];
			}),
			observations: input.observations,
		});
	if (
		d.action === "retract-reconciliation" &&
		!active.active.some(
			(old) =>
				old.id === d.decisionId &&
				old.id !== d.id &&
				same(old.subject, d.subject) &&
				["map-integration", "not-integrated", "continue-after-integration"].includes(old.action),
		)
	)
		return fail("reconciliation-invalid", "retraction requires the exact active same-subject reconciliation");
	if (d.action === "map-integration" && !verified(d.landingSubject))
		return fail("frozen-evidence-unavailable", "landing subject needs exact captured evidence");
	return { ok: true, value: null };
}
