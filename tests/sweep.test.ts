import { describe, expect, it } from "vitest";
import type { OptedIn, ProjectSnapshot, TaskFacts } from "../src/adapters/tasks/snapshot.ts";
import type { AttemptRead, AttemptStore, AttemptSummary } from "../src/attempts.ts";
import { loadKind } from "../src/config.ts";
import { decisionDigest } from "../src/decision.ts";
import { kindDigest } from "../src/grant.ts";
import { buildRequest } from "../src/request.ts";
import { projectResolution, resolutionReport } from "../src/resolution/index.ts";
import { buildReport, decideTask, exitStatus, reviewCapacity } from "../src/sweep.ts";
import {
	ATTEMPT,
	NEXT_ATTEMPT,
	decisionFixture,
	inputFixture,
	observationFixture,
	retryKind,
	retryPolicy,
	subjectFixture,
} from "./helpers/resolution.ts";

const kind = retryKind;
const facts = (over: Partial<TaskFacts> = {}): TaskFacts => ({
	id: "tst-1",
	title: "Fix",
	status: "todo",
	process: "direct",
	size: "xs",
	complexity: "low",
	deferredUntil: null,
	needs: [],
	claim: null,
	park: null,
	dependencies: [],
	attemptNotes: [],
	...over,
});
const opted = (over: Partial<TaskFacts> = {}, o: Partial<OptedIn> = {}): OptedIn => {
	const f = facts(over);
	return {
		kind,
		id: f.id,
		facts: f,
		request: buildRequest({ ref: f.id, action: kind.name, title: f.title, body: "b" }),
		resolution: projectResolution({
			...inputFixture(),
			source: { kind: "tasks", project: "tst", ref: f.id },
			store: { attempts: [], storeError: null },
		}),
		...o,
	};
};
const snap = (over: Partial<ProjectSnapshot> = {}): ProjectSnapshot => ({
	prefix: "tst",
	root: "/r",
	notOptedIn: 1,
	ready: { "code-xs": ["tst-1"] },
	haltIds: [],
	projectRefusal: null,
	projectCheckError: null,
	optedIn: [],
	policy: retryPolicy,
	errors: [],
	...over,
});
const summary = (over: Partial<AttemptSummary> = {}): AttemptSummary => ({
	id: "01A",
	ref: "tst-1",
	project: "tst",
	kind: "code-xs",
	requestId: null,
	claiming: true,
	claimed: true,
	claimRefused: false,
	reported: true,
	ended: "completed",
	verdict: "passed",
	branch: "band/tst-1-a",
	branchPoint: "abc",
	tornTail: false,
	...over,
});
const store = (attempts: AttemptRead[] = [], storeError: string | null = null): AttemptStore => ({
	attempts,
	storeError,
});
const ok = (s: AttemptSummary): AttemptRead => ({ ok: true, summary: s, events: [] });
const notReady = { ready: { "code-xs": [] } };
const decide = (o: OptedIn, p: Partial<ProjectSnapshot> = {}, s: AttemptStore = store()) => {
	const i = inputFixture();
	if (!i.task) throw new Error("fixture task missing");
	i.source.ref = o.id;
	i.store = s;
	i.task.park = o.facts?.park ?? null;
	i.task.task.notes = (o.facts?.attemptNotes ?? []).map((id) => ({
		at: "",
		by: "human",
		text: `band: attempt ${id} started — old`,
	}));
	const resolution = projectResolution(i);
	return decideTask(
		snap(p),
		{ ...o, resolution },
		reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: 10 }),
	);
};
const checks = (d: { reasons: { class: string; check: string }[] }) => d.reasons.map((r) => `${r.class}:${r.check}`);

describe("decideTask: R1 rows without dispositions", () => {
	it("a proven untouched ended refusal needs no retry authorization", () => {
		const d = decide(
			opted(),
			{},
			store([
				ok(summary({ claiming: false, claimed: false, reported: false, ended: "preflight-refused", branch: null })),
			]),
		);
		expect(d.decision).toBe("candidate");
	});

	it("row 1: an opted-in ready task with no attempts is a candidate", () => {
		const d = decide(opted());
		expect(d).toMatchObject({ decision: "candidate", reasons: [] });
		expect(d.request_id).toMatch(/^req-/);
		expect(d.not_performed).toEqual(["just --summary", "just --dry-run gate", "preflight", "claim"]);
	});
	it("row 3: an open dependency refuses", () => {
		const d = decide(opted({ dependencies: [{ id: "tst-z", status: "doing", resolved: true }] }), notReady);
		expect(d.decision).toBe("refused");
		expect(checks(d)).toEqual(["refusal:dependency"]);
	});
	it("row 4: a live claim refuses", () => {
		const d = decide(opted({ status: "doing", claim: { live: true, session: "s", owner: "main" } }), notReady);
		expect(d.decision).toBe("refused");
		expect(checks(d)).toEqual(["refusal:status", "refusal:live-claim"]);
	});
	it("row 5: pending review with band's park refuses", () => {
		const park = { session: "band:01A", next_step: "review band attempt 01A", waiting_on: "user", reason: "review" };
		const d = decide(opted({ status: "doing", park }), notReady, store([ok(summary())]));
		expect(d.decision).toBe("refused");
		expect(checks(d)).toEqual([
			"refusal:status",
			"refusal:parked-on-user",
			"unknown:subject-unavailable",
			"unknown:frozen-evidence-unavailable",
			"unknown:integration-unavailable",
			"refusal:retry-authorization-required",
			"refusal:prior-request-unresolved",
			"info:note-history-unknown",
		]);
	});
	it("rows 6 and 7: an ended attempt refuses after the park is cleared, interrupted included", () => {
		for (const ended of ["completed", "interrupted"]) {
			const d = decide(opted(), {}, store([ok(summary({ ended }))]));
			expect(d.decision).toBe("refused");
			expect(d.attempts[0].ended).toBe(ended);
			expect(checks(d)).toContain("refusal:retry-authorization-required");
		}
	});
	it("row 8: an unfinished attempt refuses", () => {
		const d = decide(opted(), {}, store([ok(summary({ ended: null }))]));
		expect(checks(d)).toContain("refusal:unfinished-attempt");
	});
	it("row 9: any unreadable log makes every opted-in task unknown", () => {
		const d = decide(opted(), {}, store([{ ok: false, id: "01X", error: "line 1: not a JSON event" }]));
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toContain("unknown:attempt-evidence-unavailable");
	});
	it("row 16: unassessed complexity is unknown", () => {
		const d = decide(opted({ complexity: undefined }), notReady);
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toEqual(["unknown:complexity", "unknown:ready-omitted"]);
	});
	it("row 17: an unreadable store is unknown", () => {
		const d = decide(opted(), {}, store([], "/a: EACCES"));
		expect(checks(d)).toContain("unknown:attempt-store-unreadable");
	});
});

describe("decideTask: selection", () => {
	it("an idea, another size or a high task is not selected, whatever else holds", () => {
		expect(decide(opted({ status: "idea" }), notReady).decision).toBe("not-selected");
		expect(decide(opted({ size: "s" }), notReady).decision).toBe("not-selected");
		expect(decide(opted({ complexity: "high", process: undefined }), notReady).decision).toBe("not-selected");
	});
});

describe("decideTask: readiness against tasks ready", () => {
	it("a park on the user refuses", () => {
		const park = { session: "s1", next_step: "answer", waiting_on: "user", reason: "decision" };
		expect(checks(decide(opted({ park }), notReady))).toEqual(["refusal:parked-on-user"]);
	});
	it("a park on an agent is information while ready keeps the task", () => {
		const park = { session: "s1", next_step: "resume", waiting_on: "agent" };
		const d = decide(opted({ park }));
		expect(d.decision).toBe("candidate");
		expect(checks(d)).toEqual(["info:parked-on-agent"]);
	});
	it("a band park waiting on the user reports both readiness and attempt reasons", () => {
		const park = { session: "band:01A", next_step: "answer", waiting_on: "user" };
		const d = decide(opted({ park }), notReady);
		expect(d.decision).toBe("refused");
		expect(checks(d)).toContain("refusal:parked-on-user");
		expect(checks(d)).toContain("unknown:attempt-evidence-unavailable");
	});
	it("a band park waiting on an agent keeps its absent attempt unknown", () => {
		const park = { session: "band:01A", next_step: "resume", waiting_on: "agent" };
		const d = decide(opted({ park }));
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toContain("unknown:attempt-evidence-unavailable");
	});
	it("a band user park listed as ready is reconciled, while its attempt refusal remains", () => {
		const park = { session: "band:01A", next_step: "answer", waiting_on: "user" };
		const d = decide(opted({ park }));
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toContain("unknown:ready-disagrees");
		expect(checks(d)).toContain("unknown:attempt-evidence-unavailable");
	});
	it("ready-disagrees: a refusing reason on a task ready lists becomes unknown, detail kept", () => {
		const d = decide(opted({ deferredUntil: "2030-01-01" }));
		expect(d.decision).toBe("unknown");
		expect(d.reasons).toEqual([
			{ class: "unknown", check: "deferred", detail: "until 2030-01-01" },
			{ class: "unknown", check: "ready-disagrees", detail: expect.stringContaining("deferred") },
		]);
	});
	it("a refusing reason while ready omits the task stays a refusal", () => {
		expect(decide(opted({ deferredUntil: "2030-01-01" }), notReady).decision).toBe("refused");
	});
	it("a due deferral does not refuse", () => {
		expect(decide(opted({ deferredUntil: null })).decision).toBe("candidate");
	});
	it("ready-omitted: no visible reason is unknown, never an unmet dependency", () => {
		const d = decide(opted(), notReady);
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toEqual(["unknown:ready-omitted"]);
	});
	it("a moved or unresolved dependency is unknown", () => {
		const deps = [
			{ id: "tst-m", status: "moved", resolved: true },
			{ id: "xx-1", status: null, resolved: false },
		];
		expect(checks(decide(opted({ dependencies: deps }), notReady))).toEqual([
			"unknown:dependency",
			"unknown:dependency",
			"unknown:ready-omitted",
		]);
	});
	it("needs inform inside ready and refuse outside it", () => {
		expect(decide(opted({ needs: ["quiet"] })).decision).toBe("candidate");
		expect(checks(decide(opted({ needs: ["quiet"] }), notReady))).toEqual(["refusal:needs"]);
	});
	it("an open halt refuses", () => {
		expect(checks(decide(opted(), { ...notReady, haltIds: ["tst-h"] }))).toEqual(["refusal:halt"]);
	});
});

describe("decideTask: attempt evidence and project checks", () => {
	it("an attempt named on the task but missing here refuses", () => {
		expect(checks(decide(opted({ attemptNotes: ["01REMOTE"] })))).toContain("unknown:attempt-evidence-unavailable");
	});
	it("a surviving branch without a frozen artifact supplies no integration proof", () => {
		const d = decide(opted(), {}, store([ok(summary())]));
		expect(d.decision).toBe("refused");
		expect(d.attempts[0].integration).toBe("unknown");
	});
	it("a flows project refuses", () => {
		const d = decide(opted(), { projectRefusal: { check: "uses-flows", detail: "/r/AGENTS.md" } });
		expect(checks(d)).toEqual(["refusal:uses-flows"]);
	});
	it("an unreadable project check is unknown, not a refusal", () => {
		const d = decide(opted(), { projectCheckError: "project checks: EACCES /r/AGENTS.md" });
		expect(d.decision).toBe("unknown");
		expect(checks(d)).toEqual(["unknown:project-checks-unreadable"]);
	});
	it("an external spec leaves no request id and is unknown", () => {
		const request = buildRequest({
			ref: "tst-1",
			action: "code-xs",
			title: "Fix",
			body: "b",
			spec: { ref: "x:doc", body: null },
		});
		const d = decide(opted({}, { request }));
		expect(d).toMatchObject({ decision: "unknown", request_id: null });
		expect(checks(d)).toEqual(["unknown:request-input-external"]);
	});
	it("an unreadable task is unknown", () => {
		const d = decide(opted({}, { facts: null, factsError: "tasks show tst-1: exit 1", request: null }));
		expect(d).toMatchObject({ decision: "unknown", title: null, request_id: null });
	});
});

describe("decideTask: document kinds", () => {
	const doc = loadKind("kinds/curation-proposal.toml");
	// A task tagged band-curation-proposal, opted in under the document kind.
	const optedDoc = () => {
		const o = opted();
		return {
			...o,
			kind: doc,
			request: buildRequest({ ref: o.id, action: doc.name, title: "Fix", body: "b" }),
		};
	};
	const ready = { ready: { "curation-proposal": ["tst-1"] } };
	it("refuses a document kind the policy does not list", () => {
		const d = decide(optedDoc(), ready);
		expect(d.decision).toBe("refused");
		expect(d.reasons).toContainEqual({ class: "refusal", check: "kind-not-granted", detail: "curation-proposal" });
		expect(d.not_performed).toEqual([]);
	});
	it("offers a listed document kind, naming what a sweep does not do for it", () => {
		const d = decide(optedDoc(), { ...ready, policy: { ...retryPolicy, documentKinds: ["curation-proposal"] } });
		expect(d).toMatchObject({ decision: "candidate", reasons: [], action: "curation-proposal" });
		expect(d.not_performed).toEqual(["preflight", "input freeze", "claim"]);
	});
});

describe("reviewCapacity", () => {
	const capacity = (i: ReturnType<typeof inputFixture>, cap: number | null) =>
		reviewCapacity({ resolutions: [projectResolution(i)], storeIssues: [], cap });
	it.each([0, 1, 2])("rejection frees ended A at cap %s before negative reconciliation", (cap) => {
		const i = inputFixture();
		if (!i.task) throw new Error("fixture task missing");
		i.decisions = [decisionFixture("request-changes")];
		expect(capacity(i, cap)).toMatchObject({ outstanding: 0, headroom: cap, lower_bound: false });
	});
	it.each(["source-changed", "resolution-invalid", "decision-invalid", "decision-conflict"])(
		"%s makes released review slots uncertain and blocks an unrelated item",
		(check) => {
			const i = inputFixture();
			i.decisions = [decisionFixture("request-changes")];
			i.issues = [{ check, detail: "current source authority unavailable", attempt: null }];
			const review = capacity(i, 1);
			expect(review).toMatchObject({ outstanding: 0, lower_bound: true, headroom: null });
			const other = decideTask(snap(), opted(), review);
			expect(other.decision).toBe("unknown");
			expect(checks(other)).toContain("unknown:review-capacity-unknown");
		},
	);
	it("acceptance holds B until positive integration or source closure", () => {
		const i = inputFixture();
		if (!i.task) throw new Error("fixture task missing");
		i.decisions = [decisionFixture("accept")];
		expect(capacity(i, 1)).toMatchObject({ outstanding: 1, headroom: 0 });
		i.observations = [observationFixture()];
		expect(capacity(i, 1).headroom).toBe(1);
		i.observations = [];
		i.task.task.status = "done";
		expect(capacity(i, 1).headroom).toBe(1);
	});
	it("closed running work stays counted", () => {
		const i = inputFixture();
		if (!i.task) throw new Error("fixture task missing");
		i.task.task.status = "done";
		if (i.store.attempts[0].ok) i.store.attempts[0].summary.ended = null;
		expect(capacity(i, 1)).toMatchObject({ outstanding: 1, headroom: 0 });
	});
	it("unavailable history gives unknown headroom and null cap remains unconfigured", () => {
		const i = inputFixture();
		if (!i.task) throw new Error("fixture task missing");
		i.store.attempts = [{ ok: false, id: ATTEMPT, error: "unavailable" }];
		expect(capacity(i, 2)).toMatchObject({ lower_bound: true, headroom: null });
		i.store.attempts = [];
		expect(capacity(i, null)).toMatchObject({ outstanding: 0, cap: null, headroom: null, lower_bound: false });
	});
	it("deduplicates the same source encountered through multiple kinds", () => {
		const r = projectResolution(inputFixture());
		expect(reviewCapacity({ resolutions: [r, r], storeIssues: [], cap: 2 }).outstanding).toBe(1);
	});
});

describe("buildReport", () => {
	const meta = {
		at: "2026-10-15T00:00:00Z",
		band_commit: null,
		tasks_version: null,
		policy_digest: "d",
		attempts_root: "/a",
		kinds: ["code-xs"],
		projects: ["tst"],
	};
	it("decides each opted-in task per kind and reports the project's count", () => {
		const other = { ...retryKind, name: "code-s" };
		const p = snap({
			notOptedIn: 4,
			optedIn: [
				opted(),
				opted({}, { kind: other, request: buildRequest({ ref: "tst-1", action: "code-s", title: "Fix", body: "b" }) }),
			],
		});
		const r = buildReport({ meta, projects: [p], store: store(), resolutions: [], cap: 1, errors: [] });
		expect(r.decisions.map((d) => d.action)).toEqual(["code-xs", "code-s"]);
		expect(r.decisions[0].request_id).not.toBe(r.decisions[1].request_id);
		expect(r.projects).toEqual([{ prefix: "tst", root: "/r", not_opted_in: 4, errors: [] }]);
		expect(exitStatus(r)).toBe(0);
	});
	it("reports each unreadable attempt as a scoped error and exits 1", () => {
		const r = buildReport({
			meta,
			projects: [],
			store: store([{ ok: false, id: "9", error: "EACCES" }]),
			resolutions: [],
			cap: 1,
			errors: [],
		});
		expect(r.errors).toEqual([{ scope: "attempt:9", detail: "EACCES" }]);
		expect(exitStatus(r)).toBe(1);
	});
	it("a request read error is not itself unknown review backlog", () => {
		const report = buildReport({
			meta,
			projects: [],
			store: store(),
			resolutions: [],
			cap: 2,
			errors: [{ scope: "request", detail: "local request document unreadable" }],
		});
		expect(report.review).toMatchObject({ outstanding: 0, lower_bound: false, headroom: 2 });
		expect(exitStatus(report)).toBe(1);
	});
	it("exits 1 when any input could not be read", () => {
		const r = buildReport({
			meta,
			projects: [snap({ errors: ["tasks list: exit 1"] })],
			store: store(),
			resolutions: [],
			cap: null,
			errors: [],
		});
		expect(exitStatus(r)).toBe(1);
		const s = buildReport({
			meta,
			projects: [],
			store: store([], "/a: EACCES"),
			resolutions: [],
			cap: null,
			errors: [],
		});
		expect(s.errors).toEqual([{ scope: "attempts", detail: "/a: EACCES" }]);
		expect(exitStatus(s)).toBe(1);
	});
});

describe("R1 disposition rows and explicit single-use variants", () => {
	const setup = (authorize: boolean, pending = false, changed = false) => {
		const i = inputFixture();
		const grant = decisionFixture("authorize-retry");
		grant.constraints = {
			...grant.constraints,
			kindDigest: kindDigest(retryKind),
			budget: retryKind.team.worker.budget,
			reviewBudget: retryKind.review.budget,
		};
		const negative = decisionFixture("not-integrated");
		const o = opted();
		if (!o.request?.ok) throw new Error("fixture request missing");
		i.source.ref = o.id;
		i.request = { id: o.request.id, reason: null };
		if (!i.task) throw new Error("fixture task missing");
		i.task.task.id = o.id;
		const local = i.store.attempts[0];
		if (!local.ok) throw new Error("fixture log missing");
		local.summary.ref = o.id;
		local.summary.requestId = changed ? `req-${"e".repeat(64)}` : o.request.id;
		const judgment = {
			...decisionFixture("request-changes"),
			source: i.source,
			request: { id: local.summary.requestId, reason: null },
		};
		negative.source = i.source;
		grant.source = i.source;
		grant.request = i.request;
		i.decisions = [negative, ...(pending ? [] : [judgment]), ...(authorize ? [grant] : [])];
		i.noIntegration = [
			{ reference: { attempt: ATTEMPT, id: negative.id, digest: decisionDigest(negative) }, issues: [] },
		];
		i.evidence = [
			{
				subject: subjectFixture(),
				paths: ["output"],
				findings: [],
				unverified: [],
				checks: [],
				reviewBound: false,
				issues: [],
			},
		];
		i.observations = [
			{ ...observationFixture(ATTEMPT, "not-observed"), landingCommits: [], before: null, after: null },
		];
		if (authorize)
			local.events.push(
				{ type: "retry-authorized", at: "", decision: grant, digest: decisionDigest(grant) },
				{
					type: "retry-published",
					at: "",
					reference: { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) },
				},
			);
		return { i, o, grant, local };
	};
	const run = (i: ReturnType<typeof inputFixture>, o: OptedIn) =>
		decideTask(
			snap(),
			{ ...o, resolution: projectResolution(i) },
			{ cap: 2, outstanding: 0, headroom: 2, lower_bound: false, attempts: [], uncertain: [] },
		);
	it("explains accepted integration backlog as information without changing retry eligibility", () => {
		const { i, o } = setup(true);
		i.decisions = i.decisions.map((d) =>
			d.action === "request-changes" ? { ...d, action: "accept", id: "accepted" } : d,
		);
		const resolution = projectResolution(i);
		const capacity = reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: 2 });
		const d = decideTask(snap(), { ...o, resolution }, capacity);
		expect(capacity).toMatchObject({ outstanding: 1, headroom: 1, lower_bound: false });
		expect(d).toMatchObject({ decision: "candidate" });
		expect(d.reasons).toContainEqual({
			class: "info",
			check: "accepted-awaiting-integration",
			detail: `${ATTEMPT}: accepted output on an open source retains review capacity`,
		});
	});
	it.each([10, 11, 13, 14])("original R1 row %s prose/time/hash never authorizes; exact grant does", (row) => {
		for (const authorize of [false, true]) {
			const { i, o, local } = setup(authorize, false, row === 14);
			if (!i.task) throw new Error("fixture task missing");
			i.task.task.notes.push({ by: "human", at: "2026-10-25T12:00:00Z", text: "retry-requested" });
			if (row === 13) i.task.task.notes.push({ by: "human", at: "", text: "incidental note" });
			if (row === 10) {
				const second = structuredClone(local);
				second.summary.id = NEXT_ATTEMPT;
				const secondSubject = subjectFixture({ attempt: NEXT_ATTEMPT });
				second.events = second.events.filter((e) => !e.type.startsWith("retry-"));
				for (const e of second.events) if (e.type === "artifact") e.subject = secondSubject;
				i.store.attempts.push(second);
				const rejected = {
					...decisionFixture("request-changes"),
					source: i.source,
					id: "rejected-second",
					subject: secondSubject,
				};
				const negative = {
					...decisionFixture("not-integrated"),
					source: i.source,
					id: "negative-second",
					subject: secondSubject,
				};
				i.decisions.push(rejected, negative);
				i.noIntegration.push({
					reference: { attempt: NEXT_ATTEMPT, id: negative.id, digest: decisionDigest(negative) },
					issues: [],
				});
				i.evidence.push({ ...i.evidence[0], subject: secondSubject });
				i.observations.push({ ...i.observations[0], attempt: NEXT_ATTEMPT, subject: secondSubject });
			}
			const result = run(i, o);
			expect(result.decision).toBe(authorize ? "candidate" : "refused");
			if (!authorize) expect(result.reasons.map((r) => r.check)).toContain("retry-authorization-required");
			if (row === 13) expect(result.reasons.map((r) => r.check)).toContain("notes-since-last-attempt");
		}
	});
	it("row 12 remains one action result per kind without overlapping rule selection", () => {
		const { i, o } = setup(true);
		expect(run(i, o)).toMatchObject({ action: "code-xs", decision: "candidate" });
	});
	it("row 15: a changed request leaves older pending work unresolved unless explicitly compared", () => {
		const { i, o, grant, local } = setup(true, true, true);
		expect(run(i, o).reasons.map((r) => r.check)).toContain("prior-request-unresolved");
		grant.comparisonSubjects = [subjectFixture()];
		local.events = local.events.filter((e) => !e.type.startsWith("retry-"));
		local.events.push(
			{ type: "retry-authorized", at: "", decision: grant, digest: decisionDigest(grant) },
			{ type: "retry-published", at: "", reference: { attempt: ATTEMPT, id: grant.id, digest: decisionDigest(grant) } },
		);
		expect(run(i, o).decision).toBe("candidate");
	});

	it.each([
		["review-route-input-unreadable", "unknown"],
		["review-route-input-invalid", "unknown"],
		["review-route-not-granted", "refusal"],
		["review-route-pin-changed", "refusal"],
		["review-runtime-mismatch", "refusal"],
		["review-auth-mismatch", "refusal"],
		["review-capability-missing", "refusal"],
		["review-limit-not-enforceable", "refusal"],
		["included-funding-unverified", "refusal"],
		["review-allowance-exhausted", "refusal"],
		["retry-constraints-changed", "refusal"],
		["review-snapshot-refused", "refusal"],
		["review-route-not-enabled", "refusal"],
	])("classifies a projected %s without probing a runtime", (check, expectedClass) => {
		const { i, o } = setup(true);
		i.issues.push({ check, detail: "fixture observation", attempt: ATTEMPT });
		expect(checks(run(i, o))).toContain(`${expectedClass}:${check}`);
	});
	it("assesses each grant against its own constraints/current policy and pins classifier reasons", () => {
		const { i, o, grant, local } = setup(true);
		const other = { ...grant, id: "other-worker", constraints: { ...grant.constraints, workerModel: "fixture/other" } };
		i.decisions.push(other);
		local.events.push(
			{ type: "retry-authorized", at: "", decision: other, digest: decisionDigest(other) },
			{ type: "retry-published", at: "", reference: { attempt: ATTEMPT, id: other.id, digest: decisionDigest(other) } },
		);
		const r = run(i, o);
		expect(r.retry?.grants).toEqual([
			{ id: grant.id, issues: [] },
			{ id: other.id, issues: [] },
		]);
		const narrowed = {
			...retryPolicy,
			ceilings: { ...retryPolicy.ceilings, tokens: 1 },
			workers: retryPolicy.workers.filter((w) => w.id !== grant.constraints.workerModel),
		};
		const report = decideTask(
			snap({ policy: narrowed }),
			{ ...o, resolution: projectResolution(i) },
			{ cap: 2, outstanding: 0, headroom: 2, lower_bound: false, attempts: [], uncertain: [] },
		);
		expect(report.decision).toBe("candidate");
		expect(report.retry?.grants[0].issues.map((x) => x.check)).toContain("model-not-granted");
		expect(report.retry?.grants[1].issues).toEqual([]);
	});
	it("keeps local evidence locators out of sweep output while preserving original agent verdict", () => {
		const { i, o, local } = setup(true);
		local.events.push({ type: "checks", at: "", logPath: "/private/check.log" });
		i.issues.push({ check: "frozen-evidence-unavailable", detail: "ENOENT: /private/artifact.json", attempt: ATTEMPT });
		const report = run(i, o);
		expect(report.attempts[0].agentVerdict).toBe("passed");
		expect(JSON.stringify(report)).not.toContain("/local/manifest.json");
		expect(JSON.stringify(report)).not.toContain("/private/check.log");
		expect(JSON.stringify(report)).not.toContain("/private/artifact.json");
	});
	it.each([
		{
			label: "multiple verdicts takes the last valid outcome",
			verdicts: [{ outcome: "passed" }, { outcome: "not-passed" }],
			expected: "not-passed",
		},
		{
			label: "incomplete verdict outcome is preserved",
			verdicts: [{ outcome: "incomplete" }],
			expected: "incomplete",
		},
		{
			label: "invalid then valid verdict takes the last valid outcome",
			verdicts: [{ outcome: "bogus" }, { outcome: "incomplete" }],
			expected: "incomplete",
		},
		{
			label: "valid then invalid verdict returns null",
			verdicts: [{ outcome: "passed" }, { outcome: "bogus" }],
			expected: null,
		},
		{
			label: "invalid verdict string returns null instead of leaking raw text",
			verdicts: [{ outcome: "/private/leak" }],
			expected: null,
		},
		{
			label: "non-string verdict outcome returns null",
			verdicts: [{ outcome: 42 }],
			expected: null,
		},
		{
			label: "absent verdict returns null",
			verdicts: [],
			expected: null,
		},
	])("matches resolve agentVerdict when $label", ({ verdicts, expected }) => {
		const { i, o, local } = setup(true);
		local.events = local.events.filter((e) => e.type !== "verdict");
		for (const v of verdicts) local.events.push({ type: "verdict", at: "", ...v });
		const review = { cap: 2, outstanding: 0, headroom: 2, lower_bound: false, attempts: [], uncertain: [] };
		const sweepReport = decideTask(snap(), { ...o, resolution: projectResolution(i) }, review);
		const resolveOut = resolutionReport(i, review);
		expect(sweepReport.attempts[0].agentVerdict).toBe(expected);
		expect(resolveOut.resolution.attempts[0].agentVerdict).toBe(expected);
		expect(sweepReport.attempts[0].agentVerdict).toBe(resolveOut.resolution.attempts[0].agentVerdict);
	});
});

it("shows exact historical integration beside current candidate facts", () => {
	const input = inputFixture();
	const historical = { ...observationFixture(), subject: subjectFixture({ head: "9".repeat(40) }) };
	input.observations = [historical];
	const resolution = projectResolution(input);
	const result = decideTask(
		snap(),
		opted({}, { resolution }),
		reviewCapacity({ resolutions: [resolution], storeIssues: [], cap: 10 }),
	);
	expect(result).toHaveProperty("observations", [historical]);
	expect(result.attempts[0].integration).toBe("unknown");
});
