import { describe, expect, it } from "vitest";
import type { BandEvent } from "../src/events.ts";
import { supervisedLimits } from "../src/limits.ts";
import { renderReport } from "../src/report.ts";
import { projectResolution } from "../src/resolution/index.ts";
import type { AssistantUpdatePhase } from "../src/runtime/index.ts";
import { ATTEMPT, decisionFixture, inputFixture, observationFixture, subjectFixture } from "./helpers/resolution.ts";

const e = (type: string, f: Record<string, unknown> = {}): BandEvent => ({
	type,
	at: "2026-10-14T00:00:00Z",
	...f,
});

describe("worker diagnostic report", () => {
	const T0 = "2026-10-29T00:00:00.000Z";
	const T1 = "2026-10-29T00:00:01.000Z";
	const T2 = "2026-10-29T00:00:02.000Z";
	function summary() {
		const phase = () =>
			Object.fromEntries(
				[
					"start",
					"nonemptyText",
					"textOther",
					"thinking",
					"toolcall",
					"other",
					"turnStart",
					"assistantMessageStart",
					"assistantMessageEnd",
					"turnEnd",
				].map((name) => [name, { count: 0, firstAt: null, lastAt: null }]),
			) as AssistantUpdatePhase;
		return {
			promptedAt: T0,
			activeEndedAt: T1,
			haltedAt: T1,
			observationEndedAt: T2,
			active: phase(),
			afterHalt: phase(),
		};
	}
	const report = (fields: Record<string, unknown>) =>
		renderReport([e("runtime-ended", fields)], { userFileChanges: [] });
	it("distinguishes absent historical observations, unprompted and observed zero", () => {
		expect(report({})).toContain("not recorded (unknown)");
		expect(report({ assistantUpdates: null })).toContain("no prompt sent");
		const r = report({ assistantUpdates: summary() });
		expect(r).toContain("| nonemptyText | 0 | null | null |");
		expect(r).not.toContain("not recorded (unknown)");
	});
	it("shows active and after-halt receipts without echoing unknown fields", () => {
		const d = summary();
		d.active.nonemptyText = { count: 2, firstAt: T0, lastAt: T1 };
		d.afterHalt.assistantMessageEnd = { count: 1, firstAt: T2, lastAt: T2 };
		Object.assign(d, { delta: "RAW_DIAGNOSTIC_SENTINEL" });
		Object.assign(d.active.other, { raw: "RAW_DIAGNOSTIC_SENTINEL" });
		const r = report({ assistantUpdates: d, usage: null, usageComplete: false });
		expect(r).toContain("### Active");
		expect(r).toContain("### After halt");
		expect(r).toContain(`| nonemptyText | 2 | ${T0} | ${T1} |`);
		expect(r).toContain(`| assistantMessageEnd | 1 | ${T2} | ${T2} |`);
		for (const [name, at] of Object.entries({
			promptedAt: T0,
			activeEndedAt: T1,
			haltedAt: T1,
			observationEndedAt: T2,
		}))
			expect(r).toContain(`${name}: ${at}`);
		expect(r).toContain("Lifecycle receipts are not timed-text proof or backend token counts.");
		expect(r).not.toContain("RAW_DIAGNOSTIC_SENTINEL");
		expect(r).toContain("total unknown");
	});
	it.each(["bad count", "negative", "fraction", "bad time", "inconsistent empty", "missing phase"])(
		"does not echo malformed diagnostic values: %s",
		(bad) => {
			const d = summary();
			if (bad === "bad count") Object.assign(d.active.other, { count: "RAW_DIAGNOSTIC_SENTINEL" });
			if (bad === "negative") d.active.other.count = -1;
			if (bad === "fraction") d.active.other.count = 0.5;
			if (bad === "bad time") d.promptedAt = "RAW_DIAGNOSTIC_SENTINEL";
			if (bad === "inconsistent empty") d.active.other.firstAt = T0;
			if (bad === "missing phase") Object.assign(d, { afterHalt: null });
			const r = report({ assistantUpdates: d });
			expect(r).toContain("unreadable diagnostic summary");
			expect(r).not.toContain("RAW_DIAGNOSTIC_SENTINEL");
			expect(r).not.toContain("| nonemptyText | 0");
		},
	);
	it("does not turn an assistant-start-only receipt into text evidence or a passed verdict", () => {
		const d = summary();
		d.active.assistantMessageStart = { count: 1, firstAt: T0, lastAt: T0 };
		const r = renderReport(
			[e("runtime-ended", { assistantUpdates: d }), e("verdict", { outcome: "incomplete", reasons: [] })],
			{ userFileChanges: [] },
		);
		expect(r).toContain(`| assistantMessageStart | 1 | ${T0} | ${T0} |`);
		expect(r).toContain("| nonemptyText | 0 | null | null |");
		expect(r).toContain("- incomplete");
	});
});

describe("renderReport", () => {
	it("shows frozen subject binding and stale review coverage without implying source acceptance", () => {
		const subject = {
			kind: "git",
			attempt: "a",
			repository: "tst",
			startCommit: "start",
			reviewBase: "base",
			head: "head",
			tree: "tree",
			manifestDigest: "digest",
		};
		const r = renderReport(
			[
				e("artifact", {
					subject,
					manifestPath: "/local/manifest.json",
					retainedRefs: ["refs/band/artifacts/a/tree/tree-tree"],
				}),
				e("review", { ok: true, subject }),
				e("review-coverage", { stale: true, reviewed: subject, current: { ...subject, head: "changed" } }),
			],
			{ userFileChanges: [] },
		);
		expect(r).toContain('"manifestDigest":"digest"');
		expect(r).toContain("review coverage stale");
		expect(r).toContain("source acceptance is separate");
	});

	it("keeps user-file changes ahead of the item and labels dollars as an estimate", () => {
		const events = [
			e("created", {
				item: {
					source: "tasks",
					ref: "tst-1",
					version: { updated: "2026-10-14T00:00:00Z", blob: "abc123" },
				},
				kind: "code-xs",
			}),
			e("preflight", {
				ok: true,
				grant: { worker: { id: "w" }, reviewer: { id: "r" }, narrowings: [] },
				piVersion: "1.1.0",
			}),
			e("runtime-ended", { stop: "settled", usage: { tokens: 10, usd: 0.5 } }),
			e("verdict", {
				outcome: "passed",
				reasons: [],
				judges: ["checks (observed, band)"],
			}),
		];
		const r = renderReport(events, {
			userFileChanges: ["/h/.gitconfig"],
			ended: "completed",
		});
		expect(r).toContain("end: completed");
		expect(r).toContain("- source tasks, ref tst-1, version updated 2026-10-14T00:00:00Z, blob abc123; kind code-xs");
		expect(r.indexOf("Changed during the attempt")).toBeLessThan(r.indexOf("## Item"));
		expect(r).toContain("/h/.gitconfig");
		expect(r).toContain("US$0.5 (catalog-price estimate, not billing)");
		expect(r).toContain("passed");
	});
	it("describes the tree after the checks when the checks changed it", () => {
		const r = renderReport(
			[
				e("created", { item: { ref: "t" } }),
				e("change", { diffStat: "before", touchesTasks: false }),
				e("change-after-checks", { diffStat: "after", touchesTasks: true }),
			],
			{ userFileChanges: [] },
		);
		expect(r).toContain("after");
		expect(r).not.toContain("before");
		expect(r).toContain("the diff touches tasks/");
	});
	it("appends a recovery ending", () => {
		expect(
			renderReport([e("created", { item: { ref: "t" } })], {
				userFileChanges: [],
				recovery: "interrupted while working; case 2",
			}),
		).toContain("## Recovery");
	});
});

// Reports must carry the grant evidence, rather than implying every model's dollars stop the session.
describe("report evidence", () => {
	const evidence = [
		e("created", {
			item: { source: "tasks", ref: "tst-2", version: { updated: "2026-10-14", blob: "blob2" } },
			kind: "code-xs",
			request: { model: "w/model", budget: { usd: 1, tokens: 20 } },
			policyDigest: "policy-abc",
		}),
		e("preflight", {
			ok: true,
			piVersion: "1.1.0",
			policyDigest: "policy-abc",
			grant: {
				worker: { id: "w/model", credential: { env: "WORKER_KEY", file: "/keys/worker" } },
				reviewer: { id: "r/model", credential: { env: "REVIEW_KEY", file: "/keys/reviewer" } },
				tools: ["read", "bash"],
				budget: { usd: 1, tokens: 20, wallSeconds: 30 },
				reviewBudget: { usd: 2, tokens: 40, wallSeconds: 60 },
				checksWallSeconds: 15,
				required: ["budget.tokens"],
				narrowings: ["budget.tokens: requested 30, granted 20"],
			},
			limits: supervisedLimits(
				{ env: "WORKER_KEY", file: "/keys/worker" },
				{ env: "REVIEW_KEY", file: "/keys/reviewer" },
			),
		}),
		e("runtime-started", {
			runtime: "pi-cli-rpc",
			piVersion: "1.1.0",
			model: "w/model",
			usdEnforced: true,
			contextFiles: [{ path: "/attempt/agent/AGENTS.md", digest: "context-123" }],
		}),
		e("runtime-context", {
			status: "recorded",
			files: [{ path: "/project/AGENTS.md", digest: "project-456", source: "session" }],
		}),
		e("runtime-ended", {
			stop: "settled",
			usage: { tokens: 10, usd: 0.5 },
			overshoot: null,
			summary: "worker summary",
		}),
		e("review-started", { model: "r/model", usdEnforced: false }),
		e("review", {
			ok: true,
			findings: [],
			verdict: "fine",
			usage: { tokens: 25, usd: 0.75 },
			overshoot: { tokens: 0, usd: 0 },
		}),
	];
	it("includes the exact request, policy digest, full grant, context and both sessions' usage against budgets", () => {
		const r = renderReport(evidence, { userFileChanges: [], ended: "completed" });
		for (const value of [
			'request `{"model":"w/model","budget":{"usd":1,"tokens":20}}`',
			"policy digest policy-abc",
			'"tools":["read","bash"]',
			'"checksWallSeconds":15',
			'"required":["budget.tokens"]',
			"/keys/worker",
			"/keys/reviewer",
			"pi-cli-rpc",
			"/attempt/agent/AGENTS.md",
			"context-123",
			"/project/AGENTS.md",
			"project-456",
			"worker dollars: stops at the ceiling; reviewer dollars: metered, no stop",
			"tokens 10",
			"tokens 25",
			"US$0.75 (catalog-price estimate, not billing)",
			"tokens 20",
			"tokens 40",
			"wall 30 seconds",
			"wall 60 seconds",
			"one turn can exceed a ceiling",
		])
			expect(r).toContain(value);
	});
	it("uses unknown for an unrecorded dollar stop and unavailable reviewer usage", () => {
		const r = renderReport(
			[
				...evidence.filter(
					(event) => event.type !== "runtime-started" && event.type !== "review-started" && event.type !== "review",
				),
				e("review", {
					ok: false,
					reason: "review stopped: usage-unavailable (stats call failed)",
					usage: null,
					overshoot: null,
				}),
			],
			{ userFileChanges: [] },
		);
		expect(r).toContain("worker dollars: unknown; reviewer dollars: unknown");
		expect(r).toContain("review stopped: usage-unavailable (stats call failed)");
		expect(r).toContain("reviewer usage: tokens ?; US$ unknown");
		expect(r).not.toContain("US$0.75");
	});
	it("reflects each session's dollar stop without inferring it from a grant", () => {
		const r = renderReport(
			[...evidence, e("runtime-started", { usdEnforced: false }), e("review-started", { usdEnforced: true })],
			{ userFileChanges: [] },
		);
		expect(r).toContain("worker dollars: metered, no stop; reviewer dollars: stops at the ceiling");
	});
	// Contract row A5: a stop band arms in its own process is not an enforced limit.
	it("renders the recorded limit marks and marks nothing enforced without an autonomy run", () => {
		const r = renderReport(evidence, { userFileChanges: [], ended: "completed" });
		for (const value of [
			"- limit marks (enforced only where the worker cannot reach around the enforcement point):",
			"  - wall-clock time per scope: advisory, the deadline is a timer in band's process",
			"  - token ceiling: advisory, band meters pi's usage report",
			"  - dollar ceiling: advisory, where granted, band meters pi's usage report",
			"  - environment: starting-state, each child starts with an allowlisted environment",
		])
			expect(r).toContain(value);
		expect(r).not.toMatch(/: enforced\b/);
	});
	// The dollar mark must not claim a stop the session line denies (zero price, subscription, no dollar grant).
	it("keeps the dollar-ceiling mark consistent with a session whose dollar stop is not armed", () => {
		const r = renderReport(
			[...evidence, e("runtime-started", { usdEnforced: false }), e("review-started", { usdEnforced: false })],
			{ userFileChanges: [] },
		);
		const line = r.split("\n").find((l) => l.startsWith("  - dollar ceiling:")) ?? "";
		expect(line).toContain("a stop only where the worker or reviewer dollars line says it stops");
		expect(line).not.toMatch(/and stops the session/);
	});
	it("says the marks are absent for an attempt refused at preflight", () => {
		const r = renderReport([evidence[0], e("preflight", { ok: false, check: "credential", detail: "missing" })], {
			userFileChanges: [],
		});
		expect(r).toContain("- limit marks: none (refused at preflight)");
	});
	it("says the marks were not recorded rather than inferring them", () => {
		const r = renderReport(
			evidence.map((event) => (event.type === "preflight" ? { ...event, limits: undefined } : event)),
			{ userFileChanges: [] },
		);
		expect(r).toContain("- limit marks: not recorded");
		expect(r).not.toContain("advisory,");
	});
	it("renders the planned ending before ended exists without mutating the event record", () => {
		const events = [...evidence, e("state", { state: "reporting" })];
		const before = structuredClone(events);
		expect(renderReport(events, { userFileChanges: [], ended: "limit" })).toContain("end: limit");
		expect(events).toEqual(before);
		expect(events.at(-1)?.type).toBe("state");
	});
});

describe("report's unresolved user choice", () => {
	it.each([
		[
			"passed",
			"user: inspect the frozen subject and record a source judgment; integration and source closure need separate authority",
		],
		[
			"not-passed",
			"user: inspect the findings and frozen subject, then record a source judgment; retry needs explicit authorization",
		],
		[
			"incomplete",
			"user: inspect the findings and frozen subject, then record a source judgment; retry needs explicit authorization",
		],
	])("names the next user choice for %s", (outcome, next) => {
		expect(
			renderReport(
				[e("workspace", { path: ".worktrees/band-abcd", branch: "band/t-abcd" }), e("verdict", { outcome })],
				{ userFileChanges: [], ended: "completed" },
			),
		).toContain(next);
	});
	it("asks the user to resolve a preparation failure before another attempt", () => {
		expect(
			renderReport([e("preflight", { ok: false, check: "credential", detail: "file is empty" })], {
				userFileChanges: [],
				ended: "refused-at-start",
			}),
		).toContain("user: resolve the recorded failure, then consider a new attempt");
	});
});

describe("failed phase evidence", () => {
	it("keeps baseline step, completion and log evidence in a workspace-failure report", () => {
		const r = renderReport(
			[
				e("baseline", {
					ok: false,
					step: "baseline",
					exit: { code: 2, signal: null, timedOut: false, stopped: false },
					logPath: "/attempt/logs/baseline.log",
				}),
			],
			{ userFileChanges: [], ended: "workspace-failed" },
		);
		expect(r).toContain("baseline:");
		expect(r).toContain('"step":"baseline"');
		expect(r).toContain('"code":2');
		expect(r).toContain("/attempt/logs/baseline.log");
	});
	it("keeps a runtime's stop diagnostic and failed completion", () => {
		const r = renderReport(
			[
				e("runtime-ended", {
					stop: "usage-unavailable",
					usage: { tokens: 10, usd: 0.1 },
					overshoot: null,
					summary: null,
					detail: "stats call failed: pi exited",
					exit: { code: 9, signal: null, timedOut: false, stopped: false, leftover: "worker scope still active" },
				}),
			],
			{ userFileChanges: [], ended: "limit" },
		);
		expect(r).toContain("stats call failed: pi exited");
		expect(r).toContain('"code":9');
		expect(r).toContain("worker scope still active");
	});
	it("keeps reporting, cleanup and controller diagnostics with their phase evidence", () => {
		const r = renderReport(
			[
				e("write-failed", { write: "park", ref: "tst-2", error: "task store unavailable" }),
				e("cleanup-failed", { detail: "scope cleanup failed: systemctl timeout; the next band start retries it" }),
				e("error", { message: "Error: report file write failed: disk full\n at reporting" }),
			],
			{ userFileChanges: [], ended: "unfinished (scope cleanup failed; recovery finishes it)" },
		);
		for (const value of [
			"write-failed:",
			'"write":"park"',
			"tst-2",
			"task store unavailable",
			"cleanup-failed:",
			"systemctl timeout",
			"error:",
			"disk full",
		])
			expect(r).toContain(value);
	});
});

describe("recovery handoff", () => {
	const retained = [e("workspace", { path: ".worktrees/band-abcd", branch: "band/t-abcd" })];
	const passed = [...retained, e("verdict", { outcome: "passed", reasons: [], judges: [] })];
	it.each([
		[
			"write-failed",
			{ write: "park", ref: "tst-2", error: "task store unavailable" },
			"unfinished (a write to the task failed; recovery finishes it)",
		],
		[
			"cleanup-failed",
			{ detail: "scope cleanup failed: timeout; the next band start retries it" },
			"unfinished (scope cleanup failed; recovery finishes it)",
		],
	])("prioritizes pending recovery over passed after %s", (type, fields, ended) => {
		const r = renderReport([...passed, e(type, fields)], { userFileChanges: [], ended });
		expect(r).toContain("user: finish recovery of the unfinished attempt, then inspect the retained work");
		expect(r).not.toContain("then merge and close");
	});
	it("requires recovery when no completion has been recorded", () => {
		expect(renderReport(passed, { userFileChanges: [] })).toContain(
			"user: finish recovery of the unfinished attempt, then inspect the retained work",
		);
	});
	it.each(["interrupted", "report-failed"])(
		"lets the user judge retained work after completed %s recovery",
		(ended) => {
			const events = [
				...retained,
				e("write-failed", { write: "note", ref: "tst-2", error: "historic task write failure" }),
				e("recovery-started", {}),
			];
			const r = renderReport(events, {
				userFileChanges: [],
				ended,
				recovery: "interrupted while working; recovery case 2",
			});
			expect(r).toContain("user: inspect the retained worktree, then decide whether to keep or discard the work");
			expect(r).not.toContain("user: finish recovery");
			expect(r).not.toContain("user: resolve the recorded failure");
		},
	);
	it("uses a recorded completed ending despite historical failures", () => {
		const r = renderReport(
			[
				...passed,
				e("write-failed", { write: "park", ref: "tst-2", error: "historic failure" }),
				e("cleanup-failed", { detail: "historic cleanup failure" }),
				e("ended", { reason: "report-failed" }),
			],
			{ userFileChanges: [] },
		);
		expect(r).toContain(
			"user: inspect the frozen subject and record a source judgment; integration and source closure need separate authority",
		);
		expect(r).not.toContain("user: finish recovery");
	});
	describe("review lines", () => {
		const reviewEvents = (severity: string) => [
			e("created", { item: { ref: "t" } }),
			e("review", {
				ok: true,
				verdict: "v",
				findings: [{ severity, file: "src/x.ts", line: 12, summary: "s", fix: "f" }],
				unverified: [{ requirement: "r", evidence: "e" }],
			}),
		];
		it("lists findings by level and unverified items apart", () => {
			const r = renderReport(reviewEvents("P2"), { userFileChanges: [] });
			expect(r).toContain("- findings: P1 0, P2 1, P3 0");
			expect(r).toContain("  - P2 src/x.ts:12 \u2014 s (fix: f)");
			expect(r).toContain('- unverified:\n  - "r" \u2014 evidence: e');
		});
		it("reads records from before P-levels through the stored mapping", () => {
			const r = renderReport(reviewEvents("Important"), { userFileChanges: [] });
			expect(r).toContain("- findings: P1 0, P2 1, P3 0");
			expect(r).toContain("  - P2 src/x.ts:12");
		});
		it("writes none for an empty unverified list and :- for a finding without a line", () => {
			const r = renderReport(
				[
					e("created", { item: { ref: "t" } }),
					e("review", {
						ok: true,
						verdict: "v",
						findings: [{ severity: "P3", file: "a", line: null, summary: "s", fix: "f" }],
						unverified: [],
					}),
				],
				{ userFileChanges: [] },
			);
			expect(r).toContain("- unverified: none");
			expect(r).toMatch(/P3 a:-\s+\u2014 s \(fix: f\)/);
		});
	});
});

it("does not invent retained work for an unfinished preparation", () => {
	expect(renderReport([], { userFileChanges: [], ended: "unfinished" })).toContain(
		"user: finish recovery of the unfinished attempt, then consider a new attempt",
	);
});
it("recognizes completed interruption from the recorded ending", () => {
	expect(
		renderReport([e("workspace", { path: ".worktrees/band-abcd" }), e("ended", { reason: "interrupted" })], {
			userFileChanges: [],
		}),
	).toContain("user: inspect the retained worktree, then decide whether to keep or discard the work");
});

it("keeps original fix evidence and current cost separate", () => {
	const fix = {
		predecessor: { attempt: "original-attempt", head: "original-head" },
		findingIds: ["finding-original"],
		unverifiedIds: ["unverified-original"],
		fixer: { kind: "human", name: "operator" },
		instructions: "Prove it",
		cost: { humanMinutes: 12, provenance: "reported by operator" },
	};
	const report = renderReport(
		[
			e("created", { fix }),
			e("runtime-ended", { usage: { tokens: 7, usd: 0.1 } }),
			e("review", { findingRefs: ["finding-current"], unverifiedRefs: ["unverified-current"] }),
		],
		{ userFileChanges: [] },
	);
	expect(report).toContain(JSON.stringify(fix));
	expect(report).toContain("original score remains with the predecessor");
	expect(report).toContain("tokens 7");
	expect(report).toContain("finding-current");
	expect(report).toContain("unverified-current");
});

it("leads with the next action and separates admission resolution facts from immutable execution evidence", () => {
	const input = inputFixture();
	const accept = decisionFixture("accept");
	accept.dispositions = [
		{ findingId: "finding-one", outcome: "waived", evidence: [accept.authorityRef], reason: "operator assertion" },
	];
	input.decisions = [accept];
	const resolution = projectResolution(input);
	const before = structuredClone(resolution);
	const report = renderReport([e("workspace"), e("verdict", { outcome: "passed" })], {
		userFileChanges: [],
		ended: "completed",
		resolution,
		sourceStatus: "doing",
	});
	expect(report.indexOf("## Next action")).toBeLessThan(report.indexOf("## Changed during"));
	for (const text of [
		ATTEMPT,
		"agent verdict: passed",
		"Resolution observed at admission",
		"were observed at admission",
		"source judgment: accepted",
		"waivers",
		"supervised assertions",
		"retry permission",
		"superseded by",
		"integration: unknown",
		"source status: doing",
		"accepted work retains review capacity",
	])
		expect(report).toContain(text);
	expect(resolution).toEqual(before);
});

it("shows the current final verdict by explicit attempt id when artifact evidence is unavailable", () => {
	const input = inputFixture();
	const current = input.store.attempts[0];
	if (!current.ok) throw new Error("fixture unavailable");
	current.events = current.events.filter((e) => !["artifact", "verdict"].includes(e.type));
	const report = renderReport([e("artifact-unavailable"), e("verdict", { outcome: "incomplete" })], {
		userFileChanges: [],
		ended: "completed",
		resolution: projectResolution(input),
		sourceStatus: "doing",
		attemptId: ATTEMPT,
	});
	expect(report).toContain(`attempt ${ATTEMPT}: agent verdict: incomplete; source judgment: pending`);
	expect(report).toContain("observed at admission");
});

it("retains exact historical integration beside the current candidate in admission reports", () => {
	const input = inputFixture();
	const historical = { ...observationFixture(), subject: subjectFixture({ head: "9".repeat(40) }) };
	input.observations = [historical];
	const report = renderReport([], { userFileChanges: [], resolution: projectResolution(input) });
	expect(report).toContain("historical integration");
	expect(report).toContain(JSON.stringify(historical.subject));
	expect(report).toContain('"state":"observed-ancestry"');
	expect(report).toContain("integration: unknown");
});

describe("role-aware advisory reasons", () => {
	const secret = { env: "K", file: "/k" };
	const none = { mode: "none" } as const;
	const reason = (limits: ReturnType<typeof supervisedLimits>, limit: string) =>
		limits.find((l) => l.limit === limit)?.reason ?? "";
	it("keeps the held-key reason for two secret-bearing roles", () => {
		const limits = supervisedLimits(secret, secret);
		expect(reason(limits, "token ceiling")).toContain("the credential is in the trajectory");
		expect(reason(limits, "token ceiling")).not.toContain("unauthenticated");
	});
	it("names the unauthenticated endpoint for a local worker and the held key for a hosted reviewer", () => {
		for (const limit of ["token ceiling", "dollar ceiling"]) {
			const text = reason(supervisedLimits(none, secret), limit);
			expect(text).toContain("the worker holds no model key");
			expect(text).toContain("unauthenticated");
			expect(text).toContain("the reviewer's credential is in the trajectory");
			expect(text).not.toContain("the worker's credential");
		}
	});
	it("claims no key for two local roles", () => {
		const text = reason(supervisedLimits(none, none), "token ceiling");
		expect(text).not.toContain("credential is in the trajectory");
		expect(text).toContain("unauthenticated");
	});
	it("names a hosted worker's key and a local reviewer's endpoint", () => {
		const text = reason(supervisedLimits(secret, none), "token ceiling");
		expect(text).toContain("the worker's credential is in the trajectory");
		expect(text).toContain("the reviewer holds no model key");
	});
	it("never changes a mark", () => {
		const marks = (l: ReturnType<typeof supervisedLimits>) => l.map((m) => [m.limit, m.mark]);
		const expected = marks(supervisedLimits(secret, secret));
		for (const [w, r] of [
			[none, secret],
			[none, none],
			[secret, none],
		] as const)
			expect(marks(supervisedLimits(w, r))).toEqual(expected);
		expect(expected.filter(([, mark]) => mark === "enforced")).toEqual([]);
	});
});

describe("local and incomplete usage in reports", () => {
	const snapshot = {
		qualification: { file: "/q/qualification.json", sha256: "a".repeat(64) },
		provider: { id: "ollama", file: "/q/ollama.json", sha256: "b".repeat(64) },
		model: "ollama/qwen3:8b",
		endpoint: "http://127.0.0.1:11434/v1",
		piVersion: "1.1.0",
		observed: {
			ollamaVersion: "0.40.11",
			modelDigest: "c".repeat(64),
			quantization: "Q4_K_M",
			contextLength: 32768,
			parameters: "temperature 0.6",
			capabilities: ["completion", "tools"],
		},
		qualified: {
			server: {
				cloudDisabled: true,
				numParallel: 1,
				maxLoadedModels: 1,
				keepAlive: -1,
				flashAttention: true,
				kvCacheType: "q8_0",
			},
			usage: { promptIncludesCache: true, cacheWrite: 0, abortedComplete: false },
			limitations: { limits: "advisory", backendStopNeedsObservation: true },
		},
	};
	const ok = { ok: true, snapshot };
	const preflight = e("preflight", {
		ok: true,
		piVersion: "1.1.0",
		grant: {
			worker: { id: "ollama/qwen3:8b", credential: { mode: "none" } },
			reviewer: { id: "r/model", credential: { env: "REVIEW_KEY", file: "/keys/reviewer" } },
			narrowings: [],
		},
		limits: supervisedLimits({ mode: "none" }, { env: "REVIEW_KEY", file: "/keys/reviewer" }),
		local: { worker: ok, reviewer: null },
	});
	const review = e("review", {
		ok: true,
		findings: [],
		verdict: "fine",
		usage: { tokens: 25, usd: 0.75 },
		usageComplete: true,
		local: { before: null, after: null },
	});
	const worker = (f: Record<string, unknown>) =>
		e("runtime-ended", { stop: "settled", usage: { tokens: 10, usd: 0 }, usageComplete: true, ...f });

	it("aborted zero report is incomplete: shows a lower bound and an unknown total", () => {
		const r = renderReport(
			[
				preflight,
				worker({
					stop: "cancelled",
					usage: { tokens: 0, usd: 0 },
					usageComplete: false,
					assistantStopReason: "aborted",
				}),
			],
			{ userFileChanges: [] },
		);
		expect(r).toContain("tokens 0 (reported lower bound; total unknown)");
		expect(r).toContain("total unknown");
		expect(r).toContain("last assistant stop reason: aborted");
	});

	it("mixed cost provenance: local charges are zero only for the qualified local role, never the attempt", () => {
		const r = renderReport([preflight, worker({ local: { before: ok, after: ok } }), review], { userFileChanges: [] });
		expect(r).toContain("local model API charges: zero");
		expect(r).toContain("excludes electricity and hardware");
		expect(r).toContain("worker credential: none (unauthenticated local endpoint");
		expect(r).toContain("reviewer credential: held key");
		expect(r).toContain("US$0.75 (catalog-price estimate, not billing)");
		expect(r).toContain("Q4_K_M");
		expect(r).toContain("c".repeat(64));
		expect(r).not.toMatch(/\bfree\b|local-only/i);
	});

	it("claims no local charges without valid local evidence", () => {
		const failed = { ok: false, check: "local-identity", detail: "0 loaded models match qwen3:8b" };
		const r = renderReport(
			[preflight, worker({ local: { before: failed, after: null }, usageComplete: null, usage: null })],
			{
				userFileChanges: [],
			},
		);
		expect(r).not.toContain("local model API charges: zero");
		expect(r).toContain("worker local check before the prompt: local-identity: 0 loaded models match qwen3:8b");
		expect(r).toContain("no prompt sent");
	});

	it("names a local check that failed after the session", () => {
		const failed = { ok: false, check: "local-context", detail: "loaded context 16384, qualified 32768" };
		const r = renderReport([preflight, worker({ local: { before: ok, after: failed } })], { userFileChanges: [] });
		expect(r).toContain("worker local check after the session: local-context: loaded context 16384, qualified 32768");
		expect(r).not.toContain("local model API charges: zero");
	});

	it("old and new session records: an old record carries no completeness or local claim", () => {
		const r = renderReport(
			[
				e("preflight", {
					ok: true,
					grant: { worker: { id: "w", credential: { env: "K", file: "/k" } }, reviewer: { id: "r" }, narrowings: [] },
				}),
				e("runtime-ended", { stop: "cancelled", usage: { tokens: 0, usd: 0 } }),
			],
			{ userFileChanges: [] },
		);
		expect(r).not.toContain("lower bound");
		expect(r).not.toContain("usage complete");
		expect(r).not.toContain("local model API charges");
		expect(r).toContain("worker credential: held key");
	});
});

it.each([
	{ ok: true, lookup: { status: "assigned", arm: "medium" }, expected: '{"status":"assigned","arm":"medium"}' },
	{ ok: false, lookup: { status: "lookup-failed" }, expected: '{"status":"lookup-failed"}' },
	{ ok: true, lookup: undefined, expected: "unknown" },
])("renders review effort evidence for ok=$ok and lookup=$expected", ({ ok, lookup, expected }) => {
	const report = renderReport(
		[
			{ type: "scope", at: "2026-11-19T00:00:00Z", role: "review", argv: ["pi", "--thinking", "medium"] },
			{ type: "review-started", at: "2026-11-19T00:00:01Z", thinkingLevel: null, sessionId: "pi-1" },
			{ type: "review", at: "2026-11-19T00:00:02Z", ok, ...(lookup ? { effortLookup: lookup } : {}) },
		],
		{ userFileChanges: [] },
	);
	expect(report).toContain(`reviewer effort lookup: ${lookup ? `\`${expected}\`` : expected}`);
	expect(report).toContain("Pi requested thinking: medium");
	expect(report).toContain("Pi reported thinking: null");
	expect(report).toContain("provider effort: unknown");
});

describe("document attempt report", () => {
	const id = "01JXDOC";
	const inputDigest = "b".repeat(64);
	const digest = "c".repeat(64);
	const subject = { kind: "document", attempt: id, format: "curation-proposal/1", inputDigest, digest };
	const ops = (set: number, note: number) => ({ set, note, depend: 0, create: 0, drop: 0 });
	const head = [
		e("created", {
			item: { source: "tasks", ref: "tst-000009" },
			kind: "curation-proposal",
			request: { kind: { name: "curation-proposal", deliverable: "document" } },
		}),
		e("claimed", { session: `band:${id}` }),
		e("input", {
			digest: inputDigest,
			bytes: 900,
			targets: ["tst-000001", "tst-000002"],
			context: ["tst-000003"],
			revisions: { "tst-000001": "rev-1", "tst-000002": "rev-2", "tst-000003": "rev-3" },
		}),
	];
	const valid = e("validation", {
		ok: true,
		problems: [],
		inputDigest,
		records: [
			{ id: "tst-000001", verdict: "keep", operations: ops(0, 0) },
			{ id: "tst-000002", verdict: "change", operations: ops(2, 1) },
		],
	});
	const artifact = e("artifact", { subject, path: "proposal.json", inputPath: "input.json" });
	const started = e("review-started", { model: "r/model", subject, packet: {} });
	const reviewed = (ok: boolean) => e("review", { ok, subject, findings: [], unverified: [], verdict: "fine" });
	const recheck = e("input-recheck", {
		records: { "tst-000001": "unchanged", "tst-000002": "changed", "tst-000003": "unknown" },
	});
	const passed = [
		...head,
		valid,
		artifact,
		started,
		reviewed(true),
		recheck,
		e("verdict", { outcome: "passed", reasons: [], judges: [] }),
	];

	it("presents the proposal in place of the change", () => {
		const r = renderReport(passed, { userFileChanges: [], ended: "completed" });
		expect(r).toContain("## Proposal");
		expect(r).not.toMatch(/^## Change$/m);
		expect(r).not.toContain("worktree none");
		expect(r).not.toContain("worktree");
		for (const value of [
			`- input: input.json, sha256 ${inputDigest}`,
			`- proposal: proposal.json, sha256 ${digest}; rendered as proposal.md`,
			"- record tst-000001: verdict keep; operations set 0, note 0, depend 0, create 0, drop 0; frozen revision rev-1; recheck unchanged",
			"- record tst-000002: verdict change; operations set 2, note 1, depend 0, create 0, drop 0; frozen revision rev-2; recheck changed",
			"- record tst-000003: no proposal entry; frozen revision rev-3; recheck unknown",
			"- validation problems: none",
		])
			expect(r).toContain(value);
		expect(r).toContain(
			`- user: read the proposal attempt:${id}/proposal.md and record a source judgment; applying its operations is your own act`,
		);
	});
	it("lists the validation problems of an invalid proposal", () => {
		const r = renderReport(
			[
				...head,
				e("validation", {
					ok: false,
					problems: [
						{ record: "tst-000001", path: "records[0].verdict", detail: "is not a known verdict" },
						{ record: null, path: "summary", detail: "is missing" },
					],
					inputDigest,
					records: [],
				}),
				e("verdict", { outcome: "not-passed", reasons: ["proposal invalid: 2 problems"], judges: [] }),
			],
			{ userFileChanges: [], ended: "completed" },
		);
		expect(r).toContain("- proposal: none recorded");
		expect(r).toContain("- validation problems:");
		expect(r).toContain("  - tst-000001 records[0].verdict: is not a known verdict");
		expect(r).toContain("  - proposal summary: is missing");
		expect(r).toContain("- record tst-000001: no proposal entry; frozen revision rev-1; recheck not read");
		expect(r).toContain("- user: resolve the recorded failure, then consider a new request");
	});
	it("names the proposal when the verdict did not pass", () => {
		const events = [...passed.slice(0, -1), e("verdict", { outcome: "not-passed", reasons: ["x"], judges: [] })];
		expect(renderReport(events, { userFileChanges: [], ended: "completed" })).toContain(
			`- user: inspect the findings and the proposal attempt:${id}/proposal.md, then record a source judgment; a new try is a new request`,
		);
	});
	it.each([
		["nothing", head, `decide on interrupted band attempt ${id}: no proposal was recorded`],
		[
			"unreviewed",
			[...head, valid, artifact],
			`decide on interrupted band attempt ${id}: proposal attempt:${id}/proposal.md kept, unreviewed`,
		],
		[
			"review-unsettled",
			[...head, valid, artifact, started],
			`decide on interrupted band attempt ${id}: proposal attempt:${id}/proposal.md kept, review started, no recorded result`,
		],
		[
			"review-failed",
			[...head, valid, artifact, started, reviewed(false)],
			`decide on interrupted band attempt ${id}: proposal attempt:${id}/proposal.md kept, its review failed`,
		],
		[
			"reviewed",
			[...head, valid, artifact, started, reviewed(true)],
			`decide on interrupted band attempt ${id}: proposal attempt:${id}/proposal.md kept, reviewed, no verdict recorded`,
		],
	])("says what an attempt without a verdict left: %s", (_left, events, step) => {
		const r = renderReport(events, { userFileChanges: [], ended: "interrupted", recovery: "recovered" });
		expect(r).toContain(`- without a verdict: ${step}`);
		expect(r).not.toContain("worktree");
	});
	it("asks for the retained proposal, not a worktree, after an interruption", () => {
		const r = renderReport([...head, valid, artifact], { userFileChanges: [], ended: "interrupted" });
		expect(r).toContain(`- user: read the retained proposal attempt:${id}/proposal.md, then judge or discard it`);
		expect(
			renderReport([...head, valid, artifact], { userFileChanges: [] }).includes(
				"- user: finish recovery of the unfinished attempt, then read the retained proposal",
			),
		).toBe(true);
	});
	it("leaves a change attempt's Change section in place", () => {
		const r = renderReport([e("workspace", { path: ".worktrees/band-abcd", branch: "band/t-abcd" })], {
			userFileChanges: [],
			ended: "completed",
		});
		expect(r).toMatch(/^## Change$/m);
		expect(r).not.toContain("## Proposal");
	});

	it("lists uncommitted leftover proposal files using the verified round projection rather than raw artifact paths", async () => {
		const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "band-rep-leftover-"));
		try {
			writeFileSync(join(dir, "proposal.json"), "{}\n");
			writeFileSync(join(dir, "proposal-2.json"), "{}\n");
			// 1. Committed single-pass `proposal.json` + uncommitted `proposal-2.json` -> lists only `proposal-2.json`
			const r1 = renderReport(passed, {
				userFileChanges: [],
				ended: "completed",
				attemptId: id,
				attemptDir: dir,
			});
			expect(r1).toContain("- uncommitted leftover files (ignored for judgment): proposal-2.json");
			expect(r1).not.toContain("ignored for judgment): proposal.json");

			// 2. Unverified `artifact` event without preceding `validation` -> `projectRounds` fails, so BOTH files are flagged as uncommitted!
			const rBad = renderReport([...head, artifact], {
				userFileChanges: [],
				ended: "interrupted",
				attemptId: id,
				attemptDir: dir,
			});
			expect(rBad).toContain("- uncommitted leftover files (ignored for judgment): proposal-2.json, proposal.json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
