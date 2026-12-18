import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AttemptSummary } from "../src/attempts.ts";
import type { Decision, IntegrationObservation } from "../src/decision.ts";
import type { Subject } from "../src/frozen-subject.ts";
import { kindDigest } from "../src/grant.ts";
import { canonicalJson } from "../src/request.ts";
import { validateDecision } from "../src/resolution-validation.ts";
import * as resolution from "../src/resolution.ts";
import { decisionDigest, parseDecision, projectResolution, touched } from "../src/resolution.ts";
import {
	ATTEMPT,
	COMMIT,
	HASH,
	NEXT_ATTEMPT,
	decisionFixture,
	inputFixture,
	observationFixture,
	retryKind,
	retryPolicy,
	subjectFixture,
} from "./helpers/resolution.ts";

const actions: Decision["action"][] = [
	"accept",
	"request-changes",
	"defer",
	"acknowledge-no-artifact",
	"supersede",
	"not-integrated",
	"map-integration",
	"continue-after-integration",
	"retract-reconciliation",
	"evidence-unavailable",
	"authorize-retry",
	"revoke-retry",
];
const first = (i = inputFixture()) => projectResolution(i).attempts[0];
const local = (i: ReturnType<typeof inputFixture>) => {
	const a = i.store.attempts[0];
	if (!a.ok) throw new Error("fixture needs readable attempt");
	return a;
};

describe("strict decisions", () => {
	it.each(actions)("accepts the complete %s contract", (action) =>
		expect(parseDecision(decisionFixture(action)).ok).toBe(true),
	);
	it.each(actions)("rejects unknown keys on %s", (action) =>
		expect(parseDecision({ ...decisionFixture(action), expires: "tomorrow" }).ok).toBe(false),
	);
	it.each([
		null,
		[],
		{},
		{ schema: 2 },
		{ ...decisionFixture("defer"), schema: 2 },
		{ ...decisionFixture("defer"), at: "2026-02-30T12:00:00Z" },
		{ ...decisionFixture("defer"), at: "2026-10-25T12:00:00-04:00" },
		{ ...decisionFixture("defer"), id: "../bad" },
		{ ...decisionFixture("defer"), id: "--option" },
		{ ...decisionFixture("defer"), request: { id: null, reason: null } },
		{ ...decisionFixture("defer"), request: { id: "req-old", reason: null } },
		{ ...decisionFixture("defer"), expectedDecisionIds: ["z", "a"] },
		{ ...decisionFixture("defer"), expectedDecisionIds: ["a", "a"] },
	])("refuses malformed boundary data %#", (value) => expect(parseDecision(value).ok).toBe(false));
	it.each([
		"/tmp/private",
		"~/private",
		"../private",
		"C:\\private",
		"file:///tmp/private",
		"See /home/operator/private for evidence",
		"evidence: /mnt/store/private",
		"host:/private",
		"\\\\host\\private",
	])("refuses host locator %s anywhere in portable data", (reason) => {
		expect(parseDecision({ ...decisionFixture("defer"), reason }).ok).toBe(false);
		const d = decisionFixture("accept");
		if (d.action !== "accept") throw new Error("wrong fixture");
		d.dispositions = [{ findingId: "finding-1", outcome: "fixed", evidence: [reason], reason: "Resolved" }];
		expect(parseDecision(d).ok).toBe(false);
	});
	it.each(["source", "actor", "request", "subject"])("rejects nested unknown keys in %s", (key) => {
		const d = decisionFixture("defer") as unknown as Record<string, unknown>;
		d[key] = { ...(d[key] as object), extra: true };
		expect(parseDecision(d).ok).toBe(false);
	});
	it.each(actions.filter((a) => a !== "evidence-unavailable"))("refuses UnknownSubject on %s", (action) =>
		expect(parseDecision({ ...decisionFixture(action), subject: { kind: "unknown", attempt: ATTEMPT } }).ok).toBe(
			false,
		),
	);
	it("admits UnknownSubject only as evidence-unavailable", () =>
		expect(
			parseDecision({ ...decisionFixture("evidence-unavailable"), subject: { kind: "unknown", attempt: ATTEMPT } }).ok,
		).toBe(true));
	it("requires artifact acceptance and no-artifact acknowledgment", () => {
		const noArtifact = decisionFixture("acknowledge-no-artifact").subject;
		expect(parseDecision({ ...decisionFixture("accept"), subject: noArtifact }).ok).toBe(false);
		expect(parseDecision({ ...decisionFixture("acknowledge-no-artifact"), subject: subjectFixture() }).ok).toBe(false);
	});
	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0])("refuses invalid requested budget %s", (tokens) => {
		const d = decisionFixture("authorize-retry");
		if (d.action !== "authorize-retry") throw new Error("wrong fixture");
		d.constraints.budget.tokens = tokens;
		expect(parseDecision(d).ok).toBe(false);
	});
	it("validates retry mode, replacement absence, fix quantities and nested keys", () => {
		const d = decisionFixture("authorize-retry");
		if (d.action !== "authorize-retry") throw new Error("wrong fixture");
		expect(parseDecision({ ...d, replaces: "old-grant" }).ok).toBe(false);
		expect(parseDecision({ ...d, mode: "fix" }).ok).toBe(false);
		d.mode = "fix";
		d.fix = {
			predecessor: subjectFixture(),
			fixer: d.actor,
			findingIds: ["finding-1"],
			unverifiedIds: [],
			instructions: "Repair the finding",
			cost: null,
		};
		expect(parseDecision(d).ok).toBe(true);
		d.fix.cost = { tokens: 0, catalogUsd: null, wallSeconds: null, humanMinutes: null, provenance: "unobserved" };
		expect(parseDecision(d).ok).toBe(true);
		d.fix.cost.tokens = -1;
		expect(parseDecision(d).ok).toBe(false);
		expect(parseDecision({ ...d, constraints: { ...d.constraints, secret: "unexpected" } }).ok).toBe(false);
	});
	it("validates complete Git identities and permits external artifact representation", () => {
		for (const over of [{ attempt: "../a" }, { head: "abc" }, { patchDigest: "bad" }, { repository: "/host/repo" }])
			expect(parseDecision({ ...decisionFixture("defer"), subject: subjectFixture(over) }).ok).toBe(false);
		expect(
			parseDecision({
				...decisionFixture("accept"),
				subject: { kind: "external", attempt: ATTEMPT, reference: "science:result-1", revision: "v1", digest: HASH },
			}).ok,
		).toBe(true);
	});
	it("hashes canonical UTF-8 JSON with array order intact", () => {
		const d = decisionFixture("accept");
		const reversed = Object.fromEntries(Object.entries(d).reverse()) as Decision;
		expect(decisionDigest(d)).toBe(createHash("sha256").update(canonicalJson(d), "utf8").digest("hex"));
		expect(decisionDigest(d)).toBe(decisionDigest(reversed));
		expect(decisionDigest({ ...d, expectedDecisionIds: ["a", "b"] })).not.toBe(
			decisionDigest({ ...d, expectedDecisionIds: ["b", "a"] }),
		);
	});
});

describe("touched evidence table", () => {
	it.each([
		[false, false, false, false, "completed", false],
		[true, false, true, false, "refused-at-start", false],
		[true, true, false, false, "completed", true],
		[true, false, false, true, "completed", true],
		[false, true, false, false, "completed", true],
		[false, false, false, true, "completed", true],
		[true, false, false, false, null, true],
		[true, false, false, false, "completed", "unknown"],
	] as const)(
		"classifies claiming=%s claimed=%s refused=%s reported=%s ended=%s",
		(claiming, claimed, claimRefused, reported, ended, want) => {
			const i = inputFixture();
			const s = { ...local(i).summary, claiming, claimed, claimRefused, reported, ended };
			expect(touched(s, i.task)).toBe(want);
		},
	);
	it("requires execution evidence rather than passive resolution notes", () => {
		const i = inputFixture();
		const s: AttemptSummary = { ...local(i).summary, claimed: false, reported: false };
		if (!i.task) throw new Error("task missing");
		i.task.task.notes.push({ at: "", by: "note", text: `band: attempt ${ATTEMPT} — resolution {}` });
		expect(touched(s, i.task)).toBe("unknown");
		i.task.task.notes.push({ at: "", by: "note", text: `band: attempt ${ATTEMPT} started — kind code-xs` });
		expect(touched(s, i.task)).toBe(true);
		i.task.task.notes = [];
		i.task.park = { session: `band:${ATTEMPT}`, next_step: "Review", waiting_on: "user" };
		expect(touched(s, i.task)).toBe(true);
		expect(touched(s, null)).toBe("unknown");
	});
});

describe("resolution and review allowance", () => {
	it("keeps agent evidence immutable and treats agent pass as pending", () => {
		const i = inputFixture();
		const before = structuredClone(i);
		expect(first(i)).toMatchObject({
			judgment: "pending",
			touched: true,
			countsReview: true,
			subject: subjectFixture(),
		});
		expect(first(i).agentEvidence).toEqual(local(i).events);
		expect(i).toEqual(before);
	});
	it.each(["todo", "done", "dropped"])("counts unfinished touched reservations on %s sources", (status) => {
		const i = inputFixture();
		local(i).summary.ended = null;
		if (i.task) i.task.task.status = status;
		i.decisions = [decisionFixture("request-changes")];
		expect(first(i).countsReview).toBe(true);
	});
	it.each([
		["defer", "todo", "not-observed", true],
		["defer", "done", "not-observed", true],
		["accept", "todo", "not-observed", true],
		["accept", "todo", "unknown", true],
		["accept", "todo", "stale", true],
		["accept", "todo", "observed-ancestry", false],
		["accept", "todo", "confirmed-mapping", false],
		["accept", "done", "not-observed", false],
		["accept", "dropped", "unknown", false],
		["request-changes", "todo", "not-observed", false],
		["acknowledge-no-artifact", "todo", "not-applicable", false],
	] as const)("%s on %s with %s integration counts %s", (action, status, state, want) => {
		const i = inputFixture();
		i.decisions = [decisionFixture(action)];
		if (action === "acknowledge-no-artifact") local(i).events = [];
		if (i.task) i.task.task.status = status;
		i.observations = [observationFixture(ATTEMPT, state)];
		expect(first(i).countsReview).toBe(want);
	});
	it("untouched refusals use no slot, unknown touched evidence stays unknown", () => {
		const i = inputFixture();
		Object.assign(local(i).summary, { claiming: false, claimed: false, reported: false });
		expect(first(i).countsReview).toBe(false);
		local(i).summary.claiming = true;
		expect(first(i).countsReview).toBe("unknown");
	});
	it("retains old request judgments and unavailable local evidence", () => {
		const i = inputFixture();
		const d = decisionFixture("accept");
		d.request = { id: `req-${"f".repeat(64)}`, reason: null };
		i.decisions = [d];
		i.store.attempts = [];
		expect(first(i)).toMatchObject({ judgment: "accepted", subject: d.subject, ended: null, countsReview: "unknown" });
		expect(first(i).issues.map((x) => x.check)).toContain("attempt-evidence-unavailable");
	});
	it("reports absent subjects, unreadable store/logs and source-discovered missing attempts", () => {
		const i = inputFixture();
		local(i).events = [];
		i.store.storeError = "store inaccessible";
		i.store.attempts.push({ ok: false, id: NEXT_ATTEMPT, error: "corrupt log" });
		if (i.task)
			i.task.task.notes.push({ at: "", by: "note", text: `band: attempt ${"01K0000000000000000000000C"} — started` });
		const r = projectResolution(i);
		expect(r.attempts).toHaveLength(3);
		expect(r.issues.map((x) => x.check)).toContain("attempt-store-unreadable");
		expect(r.attempts[0].issues.map((x) => x.check)).toContain("subject-unavailable");
		expect(r.attempts.slice(1).every((x) => x.countsReview === "unknown")).toBe(true);
	});
	it("UnknownSubject records uncertainty without enabling judgment or retry", () => {
		const i = inputFixture();
		i.store.attempts = [];
		i.decisions = [
			{ ...decisionFixture("evidence-unavailable"), subject: { kind: "unknown", attempt: ATTEMPT } } as Decision,
			decisionFixture("authorize-retry"),
		];
		const r = projectResolution(i);
		expect(r.attempts[0]).toMatchObject({ subject: null, judgment: "pending", supersededBy: null });
		expect(r.attempts[0].issues.map((x) => x.check)).toContain("evidence-unavailable");
		expect(r.retryGrants[0].usable).toBe(false);
	});
	it("represents external artifacts without fabricating Git integration", () => {
		const i = inputFixture();
		local(i).events = [];
		i.decisions = [
			{
				...decisionFixture("accept"),
				subject: { kind: "external", attempt: ATTEMPT, reference: "science:result", revision: "v1", digest: HASH },
			},
		];
		expect(first(i)).toMatchObject({
			judgment: "accepted",
			integration: { state: "not-applicable" },
			countsReview: true,
		});
	});
});

describe("decision history", () => {
	it("deduplicates identical ids but never orders conflicting payloads by time", () => {
		const i = inputFixture();
		const d = decisionFixture("accept");
		i.decisions = [d, structuredClone(d)];
		expect(first(i).judgment).toBe("accepted");
		i.decisions.push({ ...d, at: "2026-10-26T12:00:00Z", action: "request-changes" });
		expect(first(i).judgment).toBe("conflict");
	});
	it("applies explicit corrections and keeps unrelated opposing judgments in conflict", () => {
		const i = inputFixture();
		const accept = decisionFixture("accept");
		const reject = { ...decisionFixture("request-changes"), id: "reject-A", replaces: accept.id };
		i.decisions = [reject, accept];
		expect(first(i).judgment).toBe("request-changes");
		i.decisions = [accept, { ...reject, replaces: null }];
		expect(first(i).judgment).toBe("conflict");
	});
	it.each(["missing", "self", "cycle", "fork", "other-subject"])("refuses %s correction histories", (mode) => {
		const i = inputFixture();
		const a = decisionFixture("accept");
		const b = { ...decisionFixture("request-changes"), id: "reject-A", replaces: a.id };
		if (mode === "missing") b.replaces = "missing";
		if (mode === "self") b.replaces = b.id;
		if (mode === "cycle") a.replaces = b.id;
		if (mode === "other-subject") b.subject = subjectFixture({ head: "e".repeat(40) });
		i.decisions = [a, b];
		if (mode === "fork") i.decisions.push({ ...b, id: "reject-B" });
		expect(first(i).issues.length).toBeGreaterThan(0);
		expect(first(i).judgment).toBe("conflict");
	});
	const replacement = () => {
		const i = inputFixture();
		const a = local(i);
		const b = structuredClone(a);
		b.summary.id = NEXT_ATTEMPT;
		b.events = [{ type: "artifact", at: "", subject: subjectFixture({ attempt: NEXT_ATTEMPT }) }];
		i.store.attempts.push(b);
		i.decisions = [decisionFixture("supersede")];
		return i;
	};
	it("supersedes an ended loser with a pending existing candidate without judging it", () => {
		const i = replacement();
		const r = projectResolution(i);
		expect(r.attempts[0]).toMatchObject({
			supersededBy: subjectFixture({ attempt: NEXT_ATTEMPT }),
			countsReview: false,
		});
		expect(r.attempts[1]).toMatchObject({ judgment: "pending", countsReview: true });
	});
	it.each(["self", "cycle", "cross-item", "integrated", "running"])("refuses %s supersession", (mode) => {
		const i = replacement();
		const d = i.decisions[0];
		if (d.action !== "supersede") throw new Error("wrong fixture");
		if (mode === "self") d.replacement = d.subject;
		if (mode === "cycle") i.decisions.push({ ...d, id: "reverse", subject: d.replacement, replacement: d.subject });
		if (mode === "cross-item") {
			const b = i.store.attempts[1];
			if (b.ok) b.summary.ref = "tst-fedcba";
		}
		if (mode === "integrated") i.observations = [{ ...observationFixture(), state: "observed-ancestry" }];
		if (mode === "running") local(i).summary.ended = null;
		expect(first(i).supersededBy).toBeNull();
		expect(first(i).issues.map((x) => x.check)).toContain("supersession-invalid");
	});
	it("permits A to be superseded by its credited integrated fix B", () => {
		const i = replacement();
		i.decisions.push(decisionFixture("request-changes"), {
			...decisionFixture("accept"),
			subject: subjectFixture({ attempt: NEXT_ATTEMPT }),
		});
		i.observations = [
			{
				...observationFixture(ATTEMPT, "included-via-fix"),
				state: "included-via-fix",
				evidence: ["proof:fix-lineage"],
				creditedAttempt: NEXT_ATTEMPT,
				issues: [],
			},
			{
				...observationFixture(NEXT_ATTEMPT),
				state: "observed-ancestry",
				evidence: ["proof:landing"],
				creditedAttempt: null,
				issues: [],
			},
		];
		const before = structuredClone(i);
		const r = projectResolution(i);
		expect(r.attempts[0]).toMatchObject({
			judgment: "request-changes",
			supersededBy: subjectFixture({ attempt: NEXT_ATTEMPT }),
			integration: { state: "included-via-fix", creditedAttempt: NEXT_ATTEMPT },
			countsReview: false,
		});
		expect(r.attempts[0].issues.map((x) => x.check)).not.toContain("supersession-invalid");
		expect(r.attempts[1]).toMatchObject({ judgment: "accepted", countsReview: false });
		expect(i).toEqual(before);
	});
	it("retains included-via-fix as positive capacity evidence without supersession", () => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		i.observations = [observationFixture(ATTEMPT, "included-via-fix")];
		expect(first(i)).toMatchObject({ supersededBy: null, countsReview: false });
	});
	it("refuses supersession through an unrelated credited fix", () => {
		const i = replacement();
		i.observations = [
			{
				...observationFixture(ATTEMPT, "included-via-fix"),
				state: "included-via-fix",
				evidence: [],
				creditedAttempt: "01K0000000000000000000000C",
				issues: [],
			},
		];
		expect(first(i).supersededBy).toBeNull();
		expect(first(i).issues.map((x) => x.check)).toContain("supersession-invalid");
	});
	it.each(["missing-A", "missing-B", "missing-both", "unreadable-A", "unreadable-B"])(
		"preserves source supersession with %s execution evidence",
		(loss) => {
			const i = replacement();
			const lost = loss.endsWith("A") ? [ATTEMPT] : loss.endsWith("B") ? [NEXT_ATTEMPT] : [ATTEMPT, NEXT_ATTEMPT];
			i.store.attempts = i.store.attempts.filter((a) => !lost.includes(a.ok ? a.summary.id : a.id));
			if (loss.startsWith("unreadable"))
				i.store.attempts.push({ ok: false, id: lost[0], error: "corrupt historical execution log" });
			const before = structuredClone(i);
			const r = projectResolution(i);
			expect(r.attempts).toHaveLength(2);
			expect(r.attempts[0]).toMatchObject({
				subject: subjectFixture(),
				supersededBy: subjectFixture({ attempt: NEXT_ATTEMPT }),
			});
			expect(r.attempts[0].issues.map((x) => x.check)).not.toContain("supersession-invalid");
			expect(r.attempts[1]).toMatchObject({ subject: subjectFixture({ attempt: NEXT_ATTEMPT }), judgment: "pending" });
			for (const id of lost) {
				const a = r.attempts.find((a) => a.id === id);
				expect(a).toMatchObject({ touched: "unknown", ended: null, countsReview: "unknown", agentEvidence: [] });
				expect(a?.issues.map((x) => x.check)).toContain("attempt-evidence-unavailable");
				expect(r.issues.some((x) => x.check === "attempt-evidence-unavailable" && x.attempt === id)).toBe(true);
			}
			expect(r.retryGrants).toEqual([]);
			expect(i).toEqual(before);
		},
	);
	it.each(["cycle", "subject", "foreign-source"])("keeps the %s supersession guard after local log loss", (problem) => {
		const i = replacement();
		const d = decisionFixture("supersede");
		i.store.attempts = [];
		if (problem === "cycle") i.decisions.push({ ...d, id: "reverse", subject: d.replacement, replacement: d.subject });
		if (problem === "subject")
			i.decisions.push({
				...decisionFixture("accept"),
				subject: subjectFixture({ attempt: NEXT_ATTEMPT, head: "e".repeat(40) }),
			});
		if (problem === "foreign-source")
			i.decisions.push({
				...decisionFixture("accept"),
				source: { ...i.source, ref: "tst-fedcba" },
				subject: d.replacement,
			});
		expect(first(i).supersededBy).toBeNull();
		expect(first(i).issues.map((x) => x.check)).toContain("supersession-invalid");
	});
	it("correction replaces only a supersession edge and rechecks the chain", () => {
		const i = replacement();
		const old = i.decisions[0];
		if (old.action !== "supersede") throw new Error("wrong fixture");
		i.decisions.push({ ...old, id: "supersede-new", replaces: old.id, replacement: old.subject });
		expect(first(i).supersededBy).toBeNull();
	});
});

describe("retry projection", () => {
	const grantInput = () => {
		const i = inputFixture();
		const d = decisionFixture("authorize-retry");
		const ref = { attempt: ATTEMPT, id: d.id, digest: decisionDigest(d) };
		i.decisions = [d];
		local(i).events.push({ type: "retry-authorized", at: "", decision: d, digest: ref.digest });
		return { i, d, ref };
	};
	it("requires matching local publication rather than a source index", () => {
		const { i, ref } = grantInput();
		expect(projectResolution(i).retryGrants[0].usable).toBe(false);
		local(i).events.push({ type: "retry-published", at: "", reference: ref });
		expect(projectResolution(i).retryGrants[0]).toMatchObject({
			confirmed: true,
			usable: true,
			consumedBy: null,
			revoked: false,
		});
	});
	it("never restores consumed grants through revocation", () => {
		const { i, ref } = grantInput();
		local(i).events.push(
			{ type: "retry-published", at: "", reference: ref },
			{ type: "retry-consumed", at: "", grant: ref, replacement: NEXT_ATTEMPT },
		);
		const revoke = decisionFixture("revoke-retry");
		if (revoke.action !== "revoke-retry") throw new Error("wrong fixture");
		revoke.id = "revoke-A";
		revoke.grant = ref;
		i.decisions.push(revoke);
		local(i).events.push({ type: "retry-revoked", at: "", decision: revoke, digest: decisionDigest(revoke) });
		expect(projectResolution(i).retryGrants[0]).toMatchObject({
			usable: false,
			consumedBy: NEXT_ATTEMPT,
			revoked: true,
		});
	});
	it.each(["digest", "published-ref", "two-consumers", "malformed"])("refuses %s retry evidence", (mode) => {
		const { i, ref } = grantInput();
		const a = local(i);
		a.events.push({
			type: "retry-published",
			at: "",
			reference: mode === "published-ref" ? { ...ref, digest: "e".repeat(64) } : ref,
		});
		if (mode === "digest") a.events[a.events.length - 2].digest = "e".repeat(64);
		if (mode === "two-consumers")
			a.events.push(
				{ type: "retry-consumed", at: "", grant: ref, replacement: NEXT_ATTEMPT },
				{ type: "retry-consumed", at: "", grant: ref, replacement: "01K0000000000000000000000C" },
			);
		if (mode === "malformed") a.events.push({ type: "retry-consumed", at: "", grant: ref });
		expect(projectResolution(i).retryGrants[0].usable).toBe(false);
	});
});

describe("notes cursor", () => {
	it.each(["unreadable", "missing-created", "source-only"])("keeps the newest %s attempt cursor unknown", (loss) => {
		const i = inputFixture();
		if (!i.task) throw new Error("task missing");
		i.task.task.notes.push({ at: "", by: "human", text: `band: attempt ${NEXT_ATTEMPT} started` });
		if (loss === "unreadable") i.store.attempts.push({ ok: false, id: NEXT_ATTEMPT, error: "unreadable" });
		else if (loss === "missing-created") {
			const newer = structuredClone(local(i));
			newer.summary.id = NEXT_ATTEMPT;
			newer.events = [];
			i.store.attempts.unshift(newer);
		}
		expect(projectResolution(i).notesSince).toMatchObject({ state: "unknown", count: null, otherCount: null });
	});
	it("uses the newest readable cursor despite older unreadable history", () => {
		const i = inputFixture();
		const newer = local(i);
		newer.summary.id = NEXT_ATTEMPT;
		i.store.attempts.push({ ok: false, id: ATTEMPT, error: "unreadable" });
		expect(projectResolution(i).notesSince).toMatchObject({ state: "known", count: 0 });
	});
	it("counts all appended notes while preserving classifications", () => {
		const i = inputFixture();
		if (!i.task) throw new Error("task missing");
		i.task.task.notes.push({ at: "", by: "note", text: "decision" }, { at: "", by: "note", text: "instruction" });
		i.noteClasses = [
			{ index: 0, kind: "resolution", decisionId: "decision-A", orphan: false, issues: [] },
			{ index: 1, kind: "other", decisionId: null, orphan: false, issues: [] },
		];
		expect(projectResolution(i).notesSince).toMatchObject({
			state: "known",
			count: 2,
			otherCount: 1,
			notes: i.task.task.notes,
			classifications: i.noteClasses,
		});
	});
	it("reports missing and changed prefix cursors as unknown", () => {
		const i = inputFixture();
		local(i).events = [];
		expect(projectResolution(i).notesSince.state).toBe("unknown");
		local(i).events = [{ type: "created", at: "", noteCursor: { count: 1, digest: HASH } }];
		expect(projectResolution(i).notesSince.state).toBe("unknown");
	});
});

describe("boundary and evidence regressions", () => {
	it.each([
		"See ../private for details",
		"See ../../private for details",
		"result=/tmp/private",
		"[evidence](/tmp/private)",
	])("refuses embedded unsafe locator %s", (reason) => {
		expect(parseDecision({ ...decisionFixture("defer"), reason }).ok).toBe(false);
	});
	it.each(["resolution-attachment files:decision.json", "resolution malformed", "resolution-reference malformed"])(
		"passive or malformed %s does not establish claiming",
		(suffix) => {
			const i = inputFixture();
			if (!i.task) throw new Error("task missing");
			i.task.task.notes.push({ at: "", by: "note", text: `band: attempt ${ATTEMPT} — ${suffix}` });
			expect(touched({ ...local(i).summary, claimed: false, reported: false }, i.task)).toBe("unknown");
		},
	);
	it.each([
		`band: attempt ${ATTEMPT} started — kind code-xs`,
		`band: attempt ${ATTEMPT} interrupted while working`,
		`band: attempt ${ATTEMPT} — verdict not-passed`,
	])("recognizes actual execution note %s", (text) => {
		const i = inputFixture();
		if (!i.task) throw new Error("task missing");
		i.task.task.notes.push({ at: "", by: "band", text });
		expect(touched({ ...local(i).summary, claimed: false, reported: false }, i.task)).toBe(true);
	});
	it("keeps known judgments readable alongside explicit unavailable evidence", () => {
		const i = inputFixture();
		i.store.attempts = [];
		i.decisions = [
			decisionFixture("accept"),
			{ ...decisionFixture("evidence-unavailable"), subject: { kind: "unknown", attempt: ATTEMPT } } as Decision,
		];
		expect(first(i)).toMatchObject({ subject: subjectFixture(), judgment: "accepted", countsReview: "unknown" });
	});
	it("source decisions win over conflicting local source-decision copies", () => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		local(i).events.push({ type: "resolution", at: "", decision: decisionFixture("request-changes") });
		expect(first(i).judgment).toBe("accepted");
	});
	it("keeps supersession after the replacement is rejected", () => {
		const i = inputFixture();
		const b = structuredClone(local(i));
		b.summary.id = NEXT_ATTEMPT;
		b.events = [{ type: "artifact", at: "", subject: subjectFixture({ attempt: NEXT_ATTEMPT }) }];
		i.store.attempts.push(b);
		i.decisions = [
			decisionFixture("supersede"),
			{ ...decisionFixture("request-changes"), subject: subjectFixture({ attempt: NEXT_ATTEMPT }) },
		];
		const r = projectResolution(i);
		expect(r.attempts.map((a) => a.countsReview)).toEqual([false, false]);
		expect(r.attempts[0].supersededBy?.attempt).toBe(NEXT_ATTEMPT);
	});
	it("only confirms publication after the matching authoritative grant", () => {
		const i = inputFixture();
		const d = decisionFixture("authorize-retry");
		const reference = { attempt: ATTEMPT, id: d.id, digest: decisionDigest(d) };
		i.decisions = [d];
		local(i).events.push(
			{ type: "retry-published", at: "", reference },
			{ type: "retry-authorized", at: "", decision: d, digest: reference.digest },
		);
		expect(projectResolution(i).retryGrants[0].usable).toBe(false);
	});
	it("malformed captured subject does not erase a known source judgment", () => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		local(i).events.push({ type: "artifact", at: "", subject: { kind: "unknown", attempt: ATTEMPT } });
		expect(first(i).judgment).toBe("accepted");
		expect(first(i).issues.map((x) => x.check)).toContain("subject-invalid");
	});
	it("does not let an invalid correction erase an older accepted judgment's subject", () => {
		const i = inputFixture();
		i.store.attempts = [];
		i.decisions = [decisionFixture("accept"), { ...decisionFixture("request-changes"), replaces: "missing" }];
		expect(first(i).subject).toEqual(subjectFixture());
		expect(first(i).judgment).toBe("conflict");
	});
});

describe("full judgment and reservation matrix", () => {
	const cases = [
		["defer", "todo", "not-observed", true],
		["defer", "done", "not-observed", true],
		["defer", "dropped", "not-observed", true],
		["accept", "todo", "not-observed", true],
		["accept", "done", "not-observed", false],
		["accept", "dropped", "not-observed", false],
		["accept", "todo", "observed-ancestry", false],
		["accept", "done", "observed-ancestry", false],
		["accept", "dropped", "observed-ancestry", false],
		["request-changes", "todo", "not-observed", false],
		["request-changes", "done", "not-observed", false],
		["request-changes", "dropped", "not-observed", false],
		["acknowledge-no-artifact", "todo", "not-applicable", false],
		["acknowledge-no-artifact", "done", "not-applicable", false],
		["acknowledge-no-artifact", "dropped", "not-applicable", false],
	] as const;
	it.each(cases)("ended %s, source %s, integration %s uses slot %s", (action, status, state, want) => {
		const i = inputFixture();
		if (!i.task) throw new Error("task missing");
		i.task.task.status = status;
		i.decisions = [decisionFixture(action)];
		if (action === "acknowledge-no-artifact") local(i).events = [];
		i.observations = [observationFixture(ATTEMPT, state)];
		expect(first(i).countsReview).toBe(want);
	});
	it.each(cases)("unfinished %s, source %s, integration %s keeps its reservation", (action, status, state) => {
		const i = inputFixture();
		if (!i.task) throw new Error("task missing");
		i.task.task.status = status;
		i.decisions = [decisionFixture(action)];
		local(i).summary.ended = null;
		if (action === "acknowledge-no-artifact") local(i).events = [];
		i.observations = [observationFixture(ATTEMPT, state)];
		expect(first(i).countsReview).toBe(true);
	});
});

describe("portable and local evidence edge cases", () => {
	it.each(["~operator/private", "$HOME/private", "${HOME}/private"])("rejects expandable host locator %s", (reason) =>
		expect(parseDecision({ ...decisionFixture("defer"), reason }).ok).toBe(false),
	);
	it("does not silently drop an old attempt with an unknown project binding", () => {
		const i = inputFixture();
		local(i).summary.project = null;
		expect(projectResolution(i).attempts).toHaveLength(1);
		expect(first(i).issues.map((x) => x.check)).toContain("attempt-source-unknown");
	});
	it("keeps source-discovered missing attempts unknown even when their directory was empty", () => {
		const i = inputFixture();
		i.store.attempts = [];
		if (i.task)
			i.task.task.notes = [
				{ at: "", by: "band", text: `band: attempt ${ATTEMPT} — resolution attachment unavailable` },
			];
		expect(first(i)).toMatchObject({ subject: null, touched: "unknown", countsReview: "unknown" });
	});
	it("does not count a sparse expected-id array as a valid JSON decision", () => {
		const d = decisionFixture("defer");
		d.expectedDecisionIds = new Array(1);
		expect(parseDecision(d).ok).toBe(false);
	});
	it("blocks mismatched revocation subject evidence", () => {
		const i = inputFixture();
		const d = decisionFixture("authorize-retry");
		const ref = { attempt: ATTEMPT, id: d.id, digest: decisionDigest(d) };
		const revoke = decisionFixture("revoke-retry");
		revoke.grant = ref;
		revoke.subject = subjectFixture({ head: "e".repeat(40) });
		i.decisions = [d, revoke];
		local(i).events.push(
			{ type: "retry-authorized", at: "", decision: d, digest: ref.digest },
			{ type: "retry-published", at: "", reference: ref },
			{ type: "retry-revoked", at: "", decision: revoke, digest: decisionDigest(revoke) },
		);
		const state = projectResolution(i).retryGrants[0];
		expect(state.usable).toBe(false);
		expect(state.issues.map((x) => x.check)).toContain("retry-evidence-invalid");
	});
	it("represents a non-Git source without making it runnable or fabricating integration", () => {
		const i = inputFixture();
		i.source = { kind: "science", project: "lab", ref: "experiment:1" };
		i.task = null;
		i.store.attempts = [];
		i.decisions = [
			{
				...decisionFixture("accept"),
				source: i.source,
				subject: { kind: "external", attempt: ATTEMPT, reference: "result:1", revision: "v1", digest: HASH },
			},
		];
		expect(first(i)).toMatchObject({
			judgment: "accepted",
			integration: { state: "not-applicable" },
			countsReview: "unknown",
		});
	});
});

describe("issue aggregation", () => {
	it("surfaces unavailable source payloads even when no note cursor can be verified", () => {
		const i = inputFixture();
		local(i).events = [];
		i.noteClasses = [
			{
				index: 0,
				kind: "invalid",
				decisionId: null,
				orphan: false,
				issues: [
					{
						check: "resolution-attachment-unavailable",
						detail: "verified source payload unavailable",
						attempt: ATTEMPT,
					},
				],
			},
		];
		expect(projectResolution(i).issues.map((x) => x.check)).toContain("resolution-attachment-unavailable");
		expect(first(i).judgment).toBe("pending");
	});
	it("reports each decision conflict once in the aggregate", () => {
		const i = inputFixture();
		const a = decisionFixture("accept");
		i.decisions = [a, { ...a, reason: "Conflicting payload" }];
		const conflicts = projectResolution(i).issues.filter((x) => x.check === "decision-conflict");
		expect(conflicts.length).toBe(new Set(conflicts.map((x) => JSON.stringify(x))).size);
	});
});

describe("terminal subjects", () => {
	it("hashes the exact immutable prefix through ended rather than reserializing events", () => {
		const prefix = Buffer.from(
			'{ "type": "created", "at":"2026-10-25T00:00:00Z" }\n{"type":"ended","at":"2026-10-25T00:01:00Z","reason":"refused-at-start"}\n',
		);
		const result = resolution.terminalSubject(ATTEMPT, prefix, "preflight refused before workspace creation");
		expect(result).toEqual({
			ok: true,
			value: {
				kind: "no-artifact",
				attempt: ATTEMPT,
				terminalDigest: createHash("sha256").update(prefix).digest("hex"),
				reason: "preflight refused before workspace creation",
			},
		});
	});
	it.each([
		"",
		'{"type":"created","at":"now"}\n',
		'{"type":"ended","at":"now"}',
		'{"type":"ended","at":"now"}\n{"type":"review","at":"now"}\n',
	])("refuses a prefix without an exact terminal boundary %#", (raw) => {
		expect(resolution.terminalSubject(ATTEMPT, Buffer.from(raw), "no workspace").ok).toBe(false);
	});
});

it("projects a captured terminal subject without inventing historical artifact review", () => {
	const i = inputFixture();
	const a = local(i);
	a.events = a.events.filter((e) => e.type !== "artifact");
	const terminal = {
		kind: "no-artifact",
		attempt: ATTEMPT,
		terminalDigest: HASH,
		reason: "preflight refused before workspace",
	};
	a.events.push({ type: "terminal-subject", at: "2026-10-25T00:00:00Z", subject: terminal });
	expect(first(i).subject).toEqual(terminal);
	expect(first(i).judgment).toBe("pending");
	expect(first(i).agentEvidence.some((e) => e.type === "review")).toBe(false);
});

it("does not release accepted capacity using integration for a different frozen capture", () => {
	const i = inputFixture();
	i.decisions = [decisionFixture("accept")];
	i.observations = [{ ...observationFixture(), subject: subjectFixture({ manifestDigest: "e".repeat(64) }) }];
	expect(first(i)).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
});
it("does not release accepted capacity for a positive observation missing immutable landing proof", () => {
	const i = inputFixture();
	i.decisions = [decisionFixture("accept")];
	i.observations = [{ ...observationFixture(), destination: null }];
	expect(first(i)).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
});

describe("positive integration proof validation", () => {
	const states = ["observed-ancestry", "confirmed-mapping", "included-via-fix"] as const;
	const destination = { repository: "repo:fixture", ref: "refs/heads/main", commit: COMMIT };
	const invalidProofs: [string, Partial<IntegrationObservation>][] = [
		["missing destination", { destination: null }],
		["empty repository", { destination: { ...destination, repository: "" } }],
		["empty destination ref", { destination: { ...destination, ref: "" } }],
		["unnamed destination ref", { destination: { ...destination, ref: "main" } }],
		["invalid destination ref", { destination: { ...destination, ref: "refs/heads/../bad" } }],
		["destination ref with whitespace", { destination: { ...destination, ref: "refs/heads/bad name" } }],
		["destination ref with NUL", { destination: { ...destination, ref: "refs/heads/a\u0000b" } }],
		["destination ref with DEL", { destination: { ...destination, ref: "refs/heads/a\u007fb" } }],
		["destination ref lock suffix", { destination: { ...destination, ref: "refs/heads/a.lock" } }],
		["destination ref empty component", { destination: { ...destination, ref: "refs/heads//a" } }],
		["empty destination commit", { destination: { ...destination, commit: "" } }],
		["abbreviated destination commit", { destination: { ...destination, commit: "abcd" } }],
		["missing landing commits", { landingCommits: [] }],
		["empty landing object id", { landingCommits: [""] }],
		["invalid landing object among valid ids", { landingCommits: ["c".repeat(40), "bad"] }],
		["sparse landing objects", { landingCommits: new Array<string>(1) }],
		["missing after", { after: null }],
		["empty after", { after: "" }],
		["abbreviated after", { after: "abcd" }],
	];
	const validObservation = (state: (typeof states)[number]): IntegrationObservation => ({
		...observationFixture(),
		state,
		before: state === "observed-ancestry" ? null : COMMIT,
		creditedAttempt: state === "included-via-fix" ? NEXT_ATTEMPT : null,
	});
	it.each(states)("releases accepted capacity for complete valid %s proof", (state) => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		i.observations = [validObservation(state)];
		expect(first(i)).toMatchObject({ countsReview: false, integration: { state } });
	});
	it.each(states.flatMap((state) => invalidProofs.map(([name, patch]) => ({ state, name, patch }))))(
		"keeps accepted capacity for $state with $name",
		({ state, patch }) => {
			const i = inputFixture();
			i.decisions = [decisionFixture("accept")];
			i.observations = [{ ...validObservation(state), ...patch }];
			const projected = first(i);
			expect(projected).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
			expect(projected.issues.map((issue) => issue.check)).toContain("integration-unavailable");
		},
	);
	it.each(["confirmed-mapping", "included-via-fix"] as const)("requires a non-null before boundary for %s", (state) => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		i.observations = [{ ...validObservation(state), before: null }];
		expect(first(i)).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
	});
	it.each(states)("requires a full immutable before id when supplied for %s", (state) => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		i.observations = [{ ...validObservation(state), before: "abcd" }];
		expect(first(i)).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
	});
	it.each([null, "", "short", ATTEMPT])("refuses invalid/self credited fix attempt %s", (creditedAttempt) => {
		const i = inputFixture();
		i.decisions = [decisionFixture("accept")];
		i.observations = [{ ...validObservation("included-via-fix"), creditedAttempt }];
		expect(first(i)).toMatchObject({ countsReview: true, integration: { state: "unknown" } });
	});
});

describe("shared resolution authority", () => {
	it("preserves exact historical source judgments when the current request changes", () => {
		const i = inputFixture();
		i.decisions = [decisionFixture("request-changes")];
		i.request = { id: `req-${"f".repeat(64)}`, reason: null };
		const r = projectResolution(i);
		expect(r.attempts[0].judgment).toBe("request-changes");
		expect(r.decisions).toEqual(i.decisions);
	});
});

describe("shared retry reasons", () => {
	const ready = () => {
		const i = inputFixture();
		const grant = decisionFixture("authorize-retry");
		grant.constraints = {
			...grant.constraints,
			kindDigest: kindDigest(retryKind),
			budget: retryKind.team.worker.budget,
			reviewBudget: retryKind.review.budget,
		};
		const negative = decisionFixture("not-integrated");
		i.decisions = [decisionFixture("request-changes"), negative, grant];
		i.evidence = [
			{
				subject: subjectFixture(),
				paths: ["result.txt"],
				findings: [],
				unverified: [],
				reviewBound: false,
				checks: [],
				issues: [],
			},
		];
		i.noIntegration = [
			{ reference: { attempt: ATTEMPT, id: negative.id, digest: decisionDigest(negative) }, issues: [] },
		];
		i.observations = [
			{ ...observationFixture(ATTEMPT, "not-observed"), landingCommits: [], before: null, after: null },
		];
		local(i).events.push(
			{ type: "retry-authorized", at: "", decision: grant, digest: decisionDigest(grant) },
			{ type: "retry-published", at: "", reference: { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) } },
		);
		return { i, grant };
	};
	const assess = (
		i: ReturnType<typeof inputFixture>,
		grant = i.decisions.find((d) => d.action === "authorize-retry") as ReturnType<
			typeof decisionFixture<"authorize-retry">
		>,
		headroom: number | null = 1,
	) =>
		resolution.classifyRetryReasons({
			resolution: projectResolution(i),
			request: i.request,
			constraints: grant.constraints,
			capacity: {
				cap: 2,
				outstanding: headroom === null ? 0 : 2 - headroom,
				headroom,
				lower_bound: headroom === null,
				attempts: [],
				uncertain: [],
			},
			currentAttemptId: null,
			policy: retryPolicy,
			kind: retryKind,
		});
	it("allows only a published unused bound grant after explicit reconciliation", () => {
		const { i, grant } = ready();
		expect(assess(i, grant)).toMatchObject({ required: true, common: [], grants: [{ id: grant.id, issues: [] }] });
	});
	it.each([
		"consumed",
		"revoked",
		"unconfirmed",
		"changed-request",
		"unbound",
		"negative-absent",
		"negative-rebound",
		"pending",
		"cap-zero",
		"cap-unknown",
		"frozen-absent",
		"frozen-rebound",
	])("refuses %s without manufacturing authority", (state) => {
		const { i, grant } = ready();
		if (state === "consumed")
			local(i).events.push({
				type: "retry-consumed",
				at: "",
				grant: { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) },
				replacement: NEXT_ATTEMPT,
			});
		if (state === "revoked") {
			const revoke = {
				...decisionFixture("revoke-retry"),
				grant: { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) },
			};
			local(i).events.push({ type: "retry-revoked", at: "", decision: revoke, digest: decisionDigest(revoke) });
		}
		if (state === "unconfirmed") local(i).events = local(i).events.filter((e) => e.type !== "retry-published");
		if (state === "changed-request") i.request = { id: `req-${"f".repeat(64)}`, reason: null };
		if (state === "unbound") i.request = { id: null, reason: "external" };
		if (state === "negative-absent") i.noIntegration = [];
		if (state === "negative-rebound") i.noIntegration[0].reference.digest = "f".repeat(64);
		if (state === "workspace-ambiguous")
			local(i).events.push({ type: "workspace-intent", at: "", path: "/local/unknown" });
		if (state === "frozen-absent") i.evidence = [];
		if (state === "frozen-rebound") i.evidence[0].subject = subjectFixture({ head: "f".repeat(40) });
		if (state === "pending") i.decisions = i.decisions.filter((d) => d.action !== "request-changes");
		const r = assess(i, grant, state === "cap-zero" ? 0 : state === "cap-unknown" ? null : 1);
		expect(r.common.length + r.grants[0].issues.length).toBeGreaterThan(0);
	});
	it("a comparison exception applies per grant and never expands capacity", () => {
		const { i, grant } = ready();
		i.decisions = i.decisions.filter((d) => d.action !== "request-changes");
		const comparison = { ...grant, id: "compare", comparisonSubjects: [subjectFixture()] };
		i.decisions.push(comparison);
		local(i).events.push(
			{ type: "retry-authorized", at: "", decision: comparison, digest: decisionDigest(comparison) },
			{
				type: "retry-published",
				at: "",
				reference: { attempt: ATTEMPT, id: comparison.id, digest: decisionDigest(comparison) },
			},
		);
		const r = assess(i);
		expect(r.common).toEqual([]);
		expect(r.grants[0].issues.map((x) => x.check)).toContain("prior-request-unresolved");
		expect(r.grants[1].issues).toEqual([]);
		expect(assess(i, grant, 0).common.map((x) => x.check)).toContain("review-capacity");
	});
	it("source-note discovered absent older attempts remain blockers", () => {
		const { i } = ready();
		i.task?.task.notes.push({ at: "", by: "human", text: `band: attempt ${NEXT_ATTEMPT} started — historic` });
		expect(assess(i).common.map((x) => x.check)).toContain("attempt-evidence-unavailable");
	});
	it("an ended attempt with unresolved workspace intent still blocks retry", () => {
		const { i } = ready();
		local(i).events.push({ type: "workspace-intent", at: "", path: "/local/unknown" });
		expect(assess(i).common.map((x) => x.check)).toContain("workspace-effects-unknown");
	});
	it("a missing consumed replacement cannot be hidden by another unused grant", () => {
		const { i, grant } = ready();
		const consumed = { ...grant, id: "consumed-old" };
		i.decisions.push(consumed);
		local(i).events.push(
			{ type: "retry-authorized", at: "", decision: consumed, digest: decisionDigest(consumed) },
			{
				type: "retry-published",
				at: "",
				reference: { attempt: ATTEMPT, id: consumed.id, digest: decisionDigest(consumed) },
			},
			{
				type: "retry-consumed",
				at: "",
				grant: { attempt: ATTEMPT, id: consumed.id, digest: decisionDigest(consumed) },
				replacement: NEXT_ATTEMPT,
			},
		);
		expect(assess(i).common.map((x) => x.check)).toContain("attempt-evidence-unavailable");
	});
	it("an unrelated unusable grant does not block an eligible grant", () => {
		const { i, grant } = ready();
		const other = { ...grant, id: "other", constraints: { ...grant.constraints, workerModel: "fixture/other" } };
		i.decisions.push(other);
		local(i).events.push({ type: "retry-authorized", at: "", decision: other, digest: decisionDigest(other) });
		const r = assess(i);
		expect(r.common).toEqual([]);
		expect(r.grants[0].issues).toEqual([]);
		expect(r.grants[1].issues.length).toBeGreaterThan(0);
	});
	it("selects only the named assessment and returns shared issues unchanged", () => {
		const { i, grant } = ready();
		const r = projectResolution(i);
		const a = assess(i);
		expect(resolution.checkRetry(a, r, grant.id)).toEqual({ ok: true, value: grant });
		expect(resolution.checkRetry(a, r, undefined)).toMatchObject({
			ok: false,
			issues: [{ check: "retry-selection-required" }],
		});
		expect(resolution.checkRetry(a, r, "unknown")).toMatchObject({
			ok: false,
			issues: [{ check: "retry-selection-unknown" }],
		});
		const blocked = assess(i, grant, 0);
		expect(resolution.checkRetry(blocked, r, grant.id)).toEqual({ ok: false, issues: blocked.common });
		expect(resolution.checkRetry({ required: false, common: [], grants: [] }, r, undefined)).toEqual({
			ok: true,
			value: null,
		});
	});
	it.each(["valid", "consumption", "request", "history", "capacity", "unknown", "current-events"])(
		"checks claimed transition %s against current facts",
		(variant) => {
			const { i, grant } = ready();
			const reference = { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) };
			const fresh = structuredClone(local(i));
			fresh.summary = {
				...fresh.summary,
				id: NEXT_ATTEMPT,
				claiming: false,
				claimed: false,
				reported: false,
				ended: null,
				branch: null,
				branchPoint: null,
			};
			fresh.events = [
				{
					type: "created",
					at: "",
					item: { source: "tasks", ref: i.source.ref },
					project: i.source.project,
					request: { id: i.request.id },
					retry: { predecessor: ATTEMPT, grant: reference },
				},
			];
			i.store.attempts.push(fresh);
			const before = structuredClone(projectResolution(i));
			local(i).events.push({
				type: "retry-consumed",
				at: "",
				grant: reference,
				replacement: variant === "consumption" ? "01K0000000000000000000000C" : NEXT_ATTEMPT,
			});
			fresh.summary.claiming = true;
			fresh.summary.claimed = true;
			const intent = {
				type: "claiming",
				at: "",
				ref: i.source.ref,
				fence: 1,
				session: `band:${NEXT_ATTEMPT}`,
				writer: "3".repeat(64),
				stateDigest: "4".repeat(64),
				basis: { record: `/records/tasks/${i.source.ref}.md`, digest: "5".repeat(64) },
				reservation: null,
			};
			fresh.events.push(
				intent,
				{ ...intent, type: "claim-publication", result: { outcome: "committed", commit: "2".repeat(40) } },
				{ type: "claimed", at: "", ref: i.source.ref, session: `band:${NEXT_ATTEMPT}` },
			);
			if (variant === "current-events") fresh.events.push({ type: "claim-refused", at: "" });
			if (variant === "history") local(i).summary.ended = "interrupted";
			const after = projectResolution(i);
			const result = resolution.checkClaimedAdmission({
				before,
				after,
				attemptId: NEXT_ATTEMPT,
				grant: reference,
				request: variant === "request" ? { id: `req-${"f".repeat(64)}`, reason: null } : i.request,
				kind: retryKind,
				policy: retryPolicy,
				capacity: {
					cap: 1,
					outstanding: variant === "capacity" ? 2 : 1,
					headroom: variant === "capacity" ? -1 : 0,
					lower_bound: variant === "unknown",
					attempts: [NEXT_ATTEMPT],
					uncertain: [],
				},
			});
			expect(result.ok, JSON.stringify(result)).toBe(variant === "valid");
			const ordinary = resolution.classifyRetryReasons({
				resolution: after,
				request: i.request,
				constraints: grant.constraints,
				capacity: {
					cap: null,
					outstanding: 1,
					headroom: null,
					lower_bound: false,
					attempts: [NEXT_ATTEMPT],
					uncertain: [],
				},
				currentAttemptId: NEXT_ATTEMPT,
				kind: retryKind,
				policy: retryPolicy,
			});
			expect(ordinary.common.some((x) => x.check === "unfinished-attempt")).toBe(true);
		},
	);
});

describe("schema-1 routed retry binding", () => {
	const pin = { name: "native-sonnet", digest: HASH };
	it("binds exactly the optional route and preserves the historical decision digest", () => {
		const old = decisionFixture("authorize-retry");
		const oldRead = parseDecision(JSON.parse(JSON.stringify(old)));
		expect(oldRead.ok && decisionDigest(oldRead.value)).toBe(decisionDigest(old));
		const routed = { ...old, constraints: { ...old.constraints, reviewRoute: pin } };
		const parsed = parseDecision(JSON.parse(JSON.stringify(routed)));
		expect(parsed).toEqual({ ok: true, value: routed });
		expect(decisionDigest(routed)).not.toBe(decisionDigest(old));
	});
	it.each([
		null,
		"native-sonnet",
		{ name: "native-sonnet" },
		{ ...pin, mode: "native-plan" },
		{ ...pin, digest: "short" },
	])("refuses malformed retry pin %#", (reviewRoute) => {
		const decision = decisionFixture("authorize-retry");
		expect(parseDecision({ ...decision, constraints: { ...decision.constraints, reviewRoute } }).ok).toBe(false);
	});
});

describe("routed retry predecessor evidence", () => {
	const route = { name: "included", digest: HASH };
	const reviewBudget = { tokens: 100, wallSeconds: 60 };
	const stamp = {
		...route,
		harness: "claude-code",
		model: "sonnet",
		funding: "included-only",
		recipeSha256: HASH,
		qualificationSha256: HASH,
	};
	function routed() {
		const input = inputFixture();
		const predecessor = local(input);
		const decision = decisionFixture("authorize-retry");
		decision.constraints = { ...decision.constraints, reviewRoute: route, reviewerModel: "sonnet", reviewBudget };
		input.evidence.push({
			subject: decision.subject,
			paths: [],
			findings: [],
			unverified: [],
			reviewBound: false,
			checks: [],
			issues: [],
		});
		predecessor.events.splice(1, 0, {
			type: "preflight",
			at: decision.at,
			ok: true,
			reviewRoute: stamp,
			grant: {
				reviewer: { id: "sonnet" },
				reviewBudget,
				budget: { tokens: 100, wallSeconds: 60 },
				checksWallSeconds: 60,
				funding: { sessions: 1, maxAdditionalUsd: 0 },
			},
		});
		return { input, predecessor, decision };
	}
	it("admits the exact predecessor binding", () => {
		const { input, decision } = routed();
		expect(validateDecision(decision, input)).toEqual({ ok: true, value: null });
	});
	it.each(["drop", "add", "different alias", "different pin", "different model", "widen ceiling", "add USD"])(
		"refuses %s on the original route",
		(mutation) => {
			const { input, predecessor, decision } = routed();
			switch (mutation) {
				case "drop":
					Reflect.deleteProperty(decision.constraints, "reviewRoute");
					break;
				case "add":
					predecessor.events.splice(1, 1);
					break;
				case "different alias":
					decision.constraints.reviewRoute = { ...route, name: "elsewhere" };
					break;
				case "different pin":
					decision.constraints.reviewRoute = { ...route, digest: "b".repeat(64) };
					break;
				case "different model":
					decision.constraints.reviewerModel = "different";
					break;
				case "widen ceiling":
					decision.constraints.reviewBudget = { ...reviewBudget, tokens: 101 };
					break;
				case "add USD":
					decision.constraints.reviewBudget = { ...reviewBudget, usd: 1 };
					break;
			}
			expect(validateDecision(decision, input)).toMatchObject({
				ok: false,
				issues: [{ check: "retry-constraints-changed" }],
			});
		},
	);
});

describe("document subjects", () => {
	const document = (over: Record<string, unknown> = {}) => ({
		kind: "document",
		attempt: ATTEMPT,
		format: "curation-proposal/1",
		inputDigest: "e".repeat(64),
		digest: HASH,
		...over,
	});
	it.each(["accept", "request-changes", "defer", "evidence-unavailable"] as const)(
		"parses %s on a document",
		(action) => expect(parseDecision({ ...decisionFixture(action), subject: document() }).ok).toBe(true),
	);
	const assumesGit: [string, () => unknown][] = [
		["supersede with a document subject", () => ({ ...decisionFixture("supersede"), subject: document() })],
		[
			"supersede with a document replacement",
			() => ({ ...decisionFixture("supersede"), replacement: document({ attempt: NEXT_ATTEMPT }) }),
		],
		["not-integrated on a document", () => ({ ...decisionFixture("not-integrated"), subject: document() })],
		["map-integration on a document", () => ({ ...decisionFixture("map-integration"), subject: document() })],
		[
			"map-integration landing on a document",
			() => ({ ...decisionFixture("map-integration"), landingSubject: document() }),
		],
		[
			"continue-after-integration on a document",
			() => ({ ...decisionFixture("continue-after-integration"), subject: document() }),
		],
		[
			"continue-after-integration through a document history",
			() => ({
				...decisionFixture("continue-after-integration"),
				history: [{ subject: document(), observationDigest: HASH }],
			}),
		],
	];
	it.each(assumesGit)("refuses %s as decision-invalid", (_, make) =>
		expect(parseDecision(make())).toMatchObject({ ok: false, issues: [{ check: "decision-invalid" }] }),
	);
	it.each([
		["a short digest", { digest: "abc" }],
		["an upper-case input digest", { inputDigest: "E".repeat(64) }],
		["a non-ULID attempt", { attempt: "../a" }],
		["a format without a version", { format: "curation-proposal" }],
		["a format version 0", { format: "curation-proposal/0" }],
		["an upper-case format", { format: "Curation-proposal/1" }],
		["an extra field", { path: "proposal.json" }],
	])("refuses a document subject with %s", (_, over) =>
		expect(parseDecision({ ...decisionFixture("defer"), subject: document(over) }).ok).toBe(false),
	);
	it("acknowledges only no-artifact, never a document", () =>
		expect(parseDecision({ ...decisionFixture("acknowledge-no-artifact"), subject: document() }).ok).toBe(false));
	it("projects a captured document as not applicable to integration", () => {
		const i = inputFixture();
		const a = local(i);
		a.events[1] = { ...a.events[1], subject: document(), path: "proposal.json", inputPath: "input.json" };
		expect(first(i)).toMatchObject({ subject: document(), integration: { state: "not-applicable", issues: [] } });
	});
	it("refuses a retry grant on a document kind's attempt before the request checks", () => {
		const i = inputFixture();
		const a = local(i);
		a.events[0] = { ...a.events[0], request: { kind: { name: "curation-proposal", deliverable: "document" } } };
		a.events[1] = { ...a.events[1], subject: document(), path: "proposal.json", inputPath: "input.json" };
		i.evidence = [
			{
				subject: document() as Subject,
				paths: [],
				findings: [],
				unverified: [],
				reviewBound: false,
				checks: [],
				issues: [],
			},
		];
		const grant = { ...decisionFixture("authorize-retry"), subject: document(), request: { id: null, reason: "x" } };
		expect(validateDecision(grant as Decision, i)).toMatchObject({
			ok: false,
			issues: [{ check: "retry-unsupported" }],
		});
	});
});
