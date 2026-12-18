import { chmodSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFreshness, checkNoIntegration, observeIntegration } from "../src/adapters/tasks/integration.ts";
import type { Decision } from "../src/decision.ts";
import type { Subject } from "../src/frozen-subject.ts";
import { observationDigest, validateContinuation } from "../src/resolution.ts";
import { projectResolution } from "../src/resolution.ts";
import { ATTEMPT, NEXT_ATTEMPT, decisionFixture, inputFixture, integrationFixture } from "./helpers/resolution.ts";

type Fixture = Awaited<ReturnType<typeof integrationFixture>>;
const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
const observe = (
	p: Fixture,
	subjects: Subject[],
	decisions: Decision[] = [],
	fixes: { subject: Subject; predecessor: Subject }[] = [],
) =>
	observeIntegration({
		source,
		root: p.root,
		destinationRef: "refs/heads/main",
		subjects,
		decisions,
		fixes,
		run: p.run,
	});
const accept = (s: Subject) => ({ ...decisionFixture("accept"), id: `accept-${s.attempt}`, subject: s });
const mapping = (
	p: Fixture,
	s: Subject,
	before: string,
	landing: Extract<Subject, { kind: "git" }>,
): Extract<Decision, { action: "map-integration" }> => ({
	...decisionFixture("map-integration"),
	id: `map-${s.attempt}`,
	subject: s,
	destination: { repository: "tst", ref: "refs/heads/main", commit: p.git("rev-parse", "main") },
	before,
	after: landing.head,
	landingCommits: [landing.head],
	landingSubject: landing,
	landingAcceptanceId: null,
});
async function candidate() {
	const p = await integrationFixture();
	const base = p.git("rev-parse", "HEAD");
	p.git("checkout", "-qb", "candidate");
	p.commit("code.ts", "A\n");
	const a = p.subject(ATTEMPT, base);
	return { p, base, a };
}
async function fixed() {
	const { p, base, a } = await candidate();
	p.commit("fix.ts", "B\n");
	const b = p.subject(NEXT_ATTEMPT, base);
	const fixes = [{ subject: b, predecessor: a }];
	p.git("checkout", "-q", "main");
	return { p, base, a, b, fixes };
}

describe("immutable Git integration", () => {
	it("observes exact clean ancestry after the candidate branch is deleted", async () => {
		const { p, a } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		p.git("branch", "-D", "candidate");
		expect((await observe(p, [a]))[0].state).toBe("observed-ancestry");
	});
	it("does not count unchanged base as an artifact", async () => {
		const p = await integrationFixture();
		const a = p.subject(ATTEMPT, p.git("rev-parse", "HEAD"));
		expect((await observe(p, [a]))[0].state).toBe("not-observed");
	});
	it("requires landing acceptance for extra resolution output outside candidate paths", async () => {
		const { p, a } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "--no-commit", "candidate");
		p.write("extra.txt", "unreviewed landing output\n");
		p.git("add", "extra.txt");
		p.git("commit", "-qm", "test: expanded landing");
		expect((await observe(p, [a], [accept(a)]))[0]).toMatchObject({
			state: "unknown",
			evidence: [`reachable:${a.head}`],
		});
	});
	it("keeps unchanged merge integration historical after a later revert", async () => {
		const { p, a } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("unrelated.txt", "independent main work\n");
		p.git("merge", "--no-ff", "-m", "test: unchanged merge", "candidate");
		const landing = p.git("rev-parse", "HEAD");
		expect((await observe(p, [a]))[0].state).toBe("observed-ancestry");
		p.git("revert", "--no-edit", "-m", "1", landing);
		expect((await observe(p, [a]))[0].state).toBe("observed-ancestry");
	});
	it("observes multiple exact revisions of one attempt without transferring acceptance", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: original", "candidate");
		p.git("checkout", "-q", "candidate");
		p.commit("code.ts", "new revision\n");
		const b = p.subject(a.attempt, base);
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: newer", "candidate");
		const observations = await observe(p, [a, b], [accept(a)]);
		expect(observations.map((o) => [o.subject, o.state])).toEqual([
			[a, "observed-ancestry"],
			[b, "observed-ancestry"],
		]);
		const request = { id: `req-${"f".repeat(64)}`, reason: null };
		const previous = decisionFixture("accept").request;
		const continuation = {
			...decisionFixture("continue-after-integration"),
			subject: a,
			request,
			previousRequestId: previous.id as string,
			newRequestId: request.id,
			history: observations.map((o) => ({ subject: o.subject as Subject, observationDigest: observationDigest(o) })),
		};
		const input = {
			source,
			request,
			continuationId: continuation.id,
			decisions: [continuation],
			subjects: [a, b],
			requests: [a, b].map((subject) => ({ subject, request: previous })),
			observations,
		};
		expect(validateContinuation(input).ok).toBe(true);
		expect(
			validateContinuation({ ...input, decisions: [{ ...continuation, history: continuation.history.slice(0, 1) }] })
				.ok,
		).toBe(false);
	});
	it("does not borrow commit ancestry for a dirty capture", async () => {
		const { p, a } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		expect((await observe(p, [{ ...a, dirtyDigest: "e".repeat(64) }]))[0].state).toBe("not-observed");
	});
	it("refuses a clean subject whose commit tree does not match the capture", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		expect((await observe(p, [{ ...a, tree: p.git("rev-parse", `${base}^{tree}`) }]))[0].state).toBe("unknown");
	});
	it("reports unavailable objects and destination without synthesizing a negative", async () => {
		const { p, a } = await candidate();
		expect((await observe(p, [{ ...a, head: "f".repeat(40) }]))[0].state).toBe("unknown");
		const run: typeof p.run = async () => ({ code: 128, out: "", err: "unreadable" });
		expect(
			(
				await observeIntegration({
					source,
					root: p.root,
					destinationRef: "refs/heads/main",
					subjects: [a],
					fixes: [],
					decisions: [],
					run,
				})
			)[0].state,
		).toBe("unknown");
	});
	it("reports a non-ancestor as not observed", async () => {
		const { p, a } = await candidate();
		expect((await observe(p, [a]))[0].state).toBe("not-observed");
	});
	for (const mode of ["squash", "cherry-pick", "rebase"] as const)
		it(`requires explicit correspondence for ${mode}`, async () => {
			const { p, a, base } = await candidate();
			p.git("checkout", "-q", "main");
			p.commit("unrelated", "main\n");
			const before = p.git("rev-parse", "HEAD");
			if (mode === "squash") {
				p.git("merge", "--squash", "candidate");
				p.git("commit", "-qm", "test: squash");
			} else if (mode === "cherry-pick") p.git("cherry-pick", a.head);
			else {
				p.git("checkout", "-q", "candidate");
				p.git("rebase", "main");
				p.git("checkout", "-q", "main");
				p.git("merge", "--ff-only", "candidate");
			}
			const landing = p.subject(NEXT_ATTEMPT, base);
			expect((await observe(p, [a]))[0].state).toBe("not-observed");
			const m = mapping(p, a, before, landing);
			const accepted = accept(landing);
			m.landingAcceptanceId = accepted.id;
			expect((await observe(p, [a], [m, accepted]))[0].state).toBe("confirmed-mapping");
		});
	it("requires separate exact acceptance when a conflict changes landing bytes", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		const before = p.git("rev-parse", "HEAD");
		p.commit("code.ts", "conflict resolution\n");
		const landing = p.subject(NEXT_ATTEMPT, base);
		const m = mapping(p, a, before, landing);
		expect((await observe(p, [a], [m]))[0].state).toBe("unknown");
		const accepted = accept(landing);
		m.landingAcceptanceId = accepted.id;
		expect((await observe(p, [a], [m, accepted]))[0].state).toBe("confirmed-mapping");
	});
	it("requires rebound acceptance when formerly dirty bytes are committed unchanged", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const dirty = { ...a, dirtyDigest: "e".repeat(64) };
		const landing = { ...a, attempt: NEXT_ATTEMPT };
		const m = mapping(p, dirty, base, landing);
		expect((await observe(p, [dirty], [m, accept(dirty)]))[0].state).toBe("unknown");
		const accepted = accept(landing);
		m.landingAcceptanceId = accepted.id;
		expect((await observe(p, [dirty], [m, accepted]))[0].state).toBe("confirmed-mapping");
	});
	it("refuses a partially reachable mapping range", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("landed", "some\n");
		const landing = p.subject(NEXT_ATTEMPT, base);
		const m = mapping(p, a, base, landing);
		m.landingCommits.push(a.head);
		expect((await observe(p, [a], [m, accept(landing)]))[0].state).toBe("unknown");
	});
	it("retains a reverted landing as historical integration", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const m = mapping(p, a, base, a);
		p.git("revert", "--no-edit", a.head);
		expect((await observe(p, [a], [m]))[0].state).toBe("confirmed-mapping");
	});
	it("marks a mapping stale when destination rewriting loses its landing", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const m = mapping(p, a, base, a);
		p.git("reset", "--hard", base);
		expect((await observe(p, [a], [m]))[0].state).toBe("stale");
	});
	it("refuses competing mappings instead of choosing by time", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const m = mapping(p, a, base, a);
		expect((await observe(p, [a], [m, { ...m, id: "other-map" }]))[0].state).toBe("unknown");
	});
	it("keeps source judgments readable despite unavailable Git", async () => {
		const { p, a } = await candidate();
		const decisions = [accept(a)];
		const frozen = JSON.stringify(decisions);
		const run: typeof p.run = async () => ({ code: 128, out: "", err: "unavailable" });
		await observeIntegration({
			source,
			root: p.root,
			destinationRef: "refs/heads/main",
			subjects: [a],
			fixes: [],
			decisions,
			run,
		});
		expect(JSON.stringify(decisions)).toBe(frozen);
	});
});

describe("fix lineage before attribution", () => {
	it("credits an accepted fix through an ordinary two-parent merge", async () => {
		const { p, a, b, fixes } = await fixed();
		p.git("merge", "--no-ff", "-m", "test: integrate fix", "candidate");
		const [observedA, observedB] = await observe(p, [a, b], [accept(b)], fixes);
		expect(observedB.state).toBe("observed-ancestry");
		expect(observedA).toMatchObject({ state: "included-via-fix", creditedAttempt: b.attempt });
	});
	it("does not independently attribute a fast-forward predecessor without a boundary", async () => {
		const { p, a, b, fixes } = await fixed();
		p.git("merge", "--ff-only", "candidate");
		expect((await observe(p, [a, b], [accept(b)], fixes))[0].state).toBe("unknown");
	});
	it("uses an explicit fast-forward boundary", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("merge", "--ff-only", "candidate");
		expect((await observe(p, [a, b], [accept(b), mapping(p, b, base, b)], fixes))[0]).toMatchObject({
			state: "included-via-fix",
			creditedAttempt: b.attempt,
		});
	});
	it("retains exact credited fix lineage after the fixer is recaptured", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("merge", "--no-ff", "-m", "test: original fix", "candidate");
		p.git("checkout", "-q", "candidate");
		p.commit("fix.ts", "later unaccepted output\n");
		const later = p.subject(b.attempt, base);
		p.git("checkout", "-q", "main");
		const observations = await observe(p, [a, b, later], [accept(b)], fixes);
		expect(observations[0]).toMatchObject({ subject: a, state: "included-via-fix", creditedAttempt: b.attempt });
		expect(observations[1]).toMatchObject({ subject: b, state: "observed-ancestry" });
		expect(observations[2]).toMatchObject({ subject: later, state: "not-observed", creditedAttempt: null });
		const rebound = await observe(p, [a, b, later], [{ ...accept(later), id: "accept-later" }], fixes);
		expect(rebound[0].state).toBe("unknown");
	});
	it("does not treat a later merge as introducing an already reachable fix", async () => {
		const { p, a, b, fixes } = await fixed();
		p.git("merge", "--ff-only", "candidate");
		p.git("checkout", "-qb", "side");
		p.commit("side", "side\n");
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: later merge", "side");
		expect((await observe(p, [a, b], [accept(b)], fixes))[0].state).toBe("unknown");
	});
	it("keeps independently integrated A separate", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("merge", "--ff-only", a.head);
		const independent = mapping(p, a, base, a);
		p.git("merge", "--no-ff", "-m", "test: fix after A", "candidate");
		expect((await observe(p, [a, b], [independent, accept(b)], fixes))[0].state).toBe("confirmed-mapping");
	});
	it("credits every generation to the final accepted fix", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("checkout", "-q", "candidate");
		p.commit("second-fix", "C\n");
		const c = p.subject("01K0000000000000000000000C", base);
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: final fix", "candidate");
		const observed = await observe(p, [a, b, c], [accept(c)], [...fixes, { subject: c, predecessor: b }]);
		expect(observed.slice(0, 2).map((o) => [o.state, o.creditedAttempt])).toEqual([
			["included-via-fix", c.attempt],
			["included-via-fix", c.attempt],
		]);
	});
	it("refuses octopus boundaries", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("checkout", "-qb", "other", base);
		p.commit("other", "other\n");
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: octopus", "candidate", "other");
		expect((await observe(p, [a, b], [accept(b)], fixes))[0].state).toBe("unknown");
	});
	it("does not let an undeclared ancestry chain hide A", async () => {
		const { p, a, b } = await fixed();
		p.git("merge", "--no-ff", "-m", "test: merge", "candidate");
		expect((await observe(p, [a, b], [accept(b)]))[0]).toMatchObject({
			state: "unknown",
			evidence: [`reachable:${a.head}`],
			creditedAttempt: null,
		});
	});
});

describe("tracker-only freshness", () => {
	async function setup() {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		return { p, a, base };
	}
	const check = (p: Fixture, a: Subject, before: string, after = p.git("rev-parse", "main")) =>
		checkFreshness({
			root: p.root,
			recordsRoot: p.root,
			trackerDir: join(p.root, "tasks"),
			before,
			after,
			subject: a,
			run: p.run,
		});
	it("allows unrelated notes, attachments and human handback without changing base authorization", async () => {
		const { p, a, base } = await setup();
		const original = JSON.stringify(a);
		p.commit("tasks/other.md", "human handback\n");
		p.commit("tasks/files/other/evidence.txt", "attachment\n");
		const result = await check(p, a, base);
		expect(result.ok).toBe(true);
		if (result.ok)
			expect(result.value.commits.map((c) => c.paths)).toEqual([
				["tasks/other.md"],
				["tasks/files/other/evidence.txt"],
			]);
		expect(JSON.stringify(a)).toBe(original);
		expect(a.startCommit).toBe(base);
	});
	for (const path of ["code.ts", "AGENTS.md"])
		it(`refuses substantive ${path} plus notes`, async () => {
			const { p, a, base } = await setup();
			p.write("tasks/note.md", "note\n");
			p.commit(path, "changed\n");
			expect((await check(p, a, base)).ok).toBe(false);
		});
	it("examines both rename sides", async () => {
		const { p, a } = await setup();
		const before = p.commit("tasks/note.md", "move me\n");
		p.git("mv", "tasks/note.md", "outside.md");
		p.git("commit", "-qm", "test: move out");
		expect((await check(p, a, before)).ok).toBe(false);
	});
	it("refuses a tracker-only merge", async () => {
		const { p, a, base } = await setup();
		p.git("checkout", "-qb", "notes");
		p.commit("tasks/note.md", "note\n");
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: merge notes", "notes");
		expect((await check(p, a, base)).ok).toBe(false);
	});
	it("refuses rewritten history and missing commits", async () => {
		const { p, a, base } = await setup();
		expect((await check(p, a, a.head, base)).ok).toBe(false);
		expect((await check(p, a, "f".repeat(40))).ok).toBe(false);
	});
	it("refuses dirty destinations including untracked files", async () => {
		const { p, a, base } = await setup();
		p.write("tasks/uncommitted.md", "note\n");
		expect((await check(p, a, base)).ok).toBe(false);
	});
	it("refuses a deliverable touching tracker data", async () => {
		const { p, a, base } = await setup();
		p.git("checkout", "-q", "candidate");
		p.commit("tasks/attempt.md", "deliverable\n");
		const changed = p.subject(ATTEMPT, base);
		p.git("checkout", "-q", "main");
		p.commit("tasks/note.md", "note\n");
		expect((await check(p, changed, base)).ok).toBe(false);
		expect(a.startCommit).toBe(base);
	});
	it("refuses a guessed records-root allowance and missing tracker layout", async () => {
		const { p, a, base } = await setup();
		p.commit("tasks/note.md", "note\n");
		expect(
			(
				await checkFreshness({
					root: p.root,
					recordsRoot: p.root,
					trackerDir: p.root,
					before: base,
					after: p.git("rev-parse", "main"),
					subject: a,
					run: p.run,
				})
			).ok,
		).toBe(false);
		expect(
			(
				await checkFreshness({
					root: p.root,
					recordsRoot: p.root,
					trackerDir: join(p.root, "missing"),
					before: base,
					after: p.git("rev-parse", "main"),
					subject: a,
					run: p.run,
				})
			).ok,
		).toBe(false);
	});
	it("refuses symlink layout even when it points inside records root", async () => {
		const { p, a, base } = await setup();
		rmSync(join(p.root, "tasks"), { recursive: true });
		symlinkSync("other-tasks", join(p.root, "tasks"));
		expect((await check(p, a, base)).ok).toBe(false);
	});
	it("refuses a symlink introduced in tracker history", async () => {
		const { p, a, base } = await setup();
		symlinkSync("../AGENTS.md", join(p.root, "tasks", "link"));
		p.git("add", "-A");
		p.git("commit", "-qm", "test: tracker symlink");
		expect((await check(p, a, base)).ok).toBe(false);
	});
});

describe("continuation after historical integration", () => {
	const oldRequest = { id: `req-${"e".repeat(64)}`, reason: null } as const;
	const newRequest = { id: `req-${"a".repeat(64)}`, reason: null } as const;
	async function setup() {
		const { p, a } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const observations = await observe(p, [a]);
		const continuation = {
			...decisionFixture("continue-after-integration"),
			id: "continue-A",
			subject: a,
			request: newRequest,
			history: [{ subject: a, observationDigest: observationDigest(observations[0]) }],
			previousRequestId: oldRequest.id,
			newRequestId: newRequest.id,
		};
		return {
			p,
			a,
			continuation,
			input: {
				source,
				request: newRequest as import("../src/decision.ts").RequestBinding,
				continuationId: continuation.id,
				decisions: [continuation] as Decision[],
				subjects: [a] as Subject[],
				requests: [{ subject: a, request: oldRequest as import("../src/decision.ts").RequestBinding }],
				observations,
			},
		};
	}
	it("allows scoped new work with current exact history and recorded owner instruction", async () => {
		const { input } = await setup();
		expect(validateContinuation(input)).toEqual({ ok: true, value: null });
	});
	it("keeps the proof stable across legitimate tracker-only source commits", async () => {
		const { p, a, input } = await setup();
		const before = input.observations[0];
		p.commit("tasks/note.md", "human handback\n");
		const current = (await observe(p, [a]))[0];
		expect(current.destination?.commit).not.toBe(before.destination?.commit);
		expect(observationDigest(current)).toBe(observationDigest(before));
		expect(validateContinuation({ ...input, observations: [current] }).ok).toBe(true);
	});
	it.each(["null", "same", "different-current"])("refuses %s request binding", async (mode) => {
		const { input } = await setup();
		input.request =
			mode === "null"
				? { id: null, reason: "external" }
				: mode === "same"
					? oldRequest
					: { id: `req-${"f".repeat(64)}`, reason: null };
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("refuses absent recorded reopen authority", async () => {
		const { input, continuation } = await setup();
		continuation.reopenAuthorityRef = "";
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("refuses absent and conflicting historical request bindings", async () => {
		const { input, a } = await setup();
		expect(validateContinuation({ ...input, requests: [] }).ok).toBe(false);
		input.requests.push({ subject: a, request: newRequest });
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("binds previous request to the primary subject", async () => {
		const { input, continuation } = await setup();
		continuation.previousRequestId = `req-${"f".repeat(64)}`;
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("refuses another integrated candidate missing from acknowledged history", async () => {
		const { p, a, input } = await setup();
		p.commit("second", "new integration\n");
		const b = p.subject(NEXT_ATTEMPT, a.head);
		input.subjects.push(b);
		input.requests.push({ subject: b, request: oldRequest });
		input.observations = await observe(p, [a, b]);
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("refuses unknown, stale and unobserved acknowledged integration", async () => {
		const { input } = await setup();
		for (const state of ["unknown", "stale", "not-observed"] as const)
			expect(validateContinuation({ ...input, observations: [{ ...input.observations[0], state }] }).ok).toBe(false);
	});
	it("refuses missing history and a changed proof identity", async () => {
		const { input } = await setup();
		expect(validateContinuation({ ...input, observations: [] }).ok).toBe(false);
		expect(
			validateContinuation({ ...input, observations: [{ ...input.observations[0], landingCommits: ["f".repeat(40)] }] })
				.ok,
		).toBe(false);
	});
	it("invalidates a retracted or corrected dependent unused continuation", async () => {
		const { input, continuation } = await setup();
		input.decisions.push({
			...decisionFixture("retract-reconciliation"),
			id: "retract-A",
			subject: continuation.subject,
			decisionId: continuation.id,
			replaces: continuation.id,
		});
		expect(validateContinuation(input).ok).toBe(false);
	});
	it("does not accept a conflicting correction or foreign source record", async () => {
		const { input, continuation } = await setup();
		input.decisions.push({ ...continuation, reason: "conflicting payload" });
		expect(validateContinuation(input).ok).toBe(false);
		expect(
			validateContinuation({ ...input, decisions: [{ ...continuation, source: { ...source, ref: "tst-fedcba" } }] }).ok,
		).toBe(false);
	});
	it("covers the credited fix and its lineage across distinct prior requests", async () => {
		const { p, a, b, fixes } = await fixed();
		p.git("merge", "--no-ff", "-m", "test: integrated fix", "candidate");
		const observations = await observe(p, [a, b], [accept(b)], fixes);
		const continuation = {
			...decisionFixture("continue-after-integration"),
			subject: b,
			previousRequestId: oldRequest.id,
			history: observations.map((o) => ({ subject: o.subject as Subject, observationDigest: observationDigest(o) })),
		};
		const input = {
			source,
			request: newRequest,
			continuationId: continuation.id,
			decisions: [continuation],
			subjects: [a, b],
			requests: [
				{ subject: a, request: { id: `req-${"f".repeat(64)}`, reason: null } as const },
				{ subject: b, request: oldRequest },
			],
			observations,
		};
		expect(validateContinuation(input).ok).toBe(true);
		continuation.history.pop();
		expect(validateContinuation(input).ok).toBe(false);
	});
});

describe("source no-integration assertions", () => {
	async function setup() {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		const observation = (await observe(p, [a]))[0];
		const decision = {
			...decisionFixture("not-integrated"),
			id: "not-integrated-A",
			subject: a,
			destination: { repository: "tst", ref: "refs/heads/main", commit: base },
		};
		return {
			p,
			a,
			base,
			input: {
				source,
				decision,
				decisions: [decision] as Decision[],
				subject: a,
				root: p.root,
				recordsRoot: p.root,
				trackerDir: join(p.root, "tasks"),
				destinationRef: "refs/heads/main",
				observation,
				run: p.run,
			},
		};
	}
	it("keeps a human assertion separate from unchanged current Git freshness", async () => {
		const { input, base } = await setup();
		const result = await checkNoIntegration(input);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.assertedDestination.commit).toBe(base);
			expect(result.value.reference.id).toBe("not-integrated-A");
			expect(result.value.freshness.commits).toEqual([]);
		}
	});
	it("carries an assertion over tracker-only commits without replacing its exact destination", async () => {
		const { p, a, base, input } = await setup();
		p.commit("tasks/note.md", "human handback\n");
		input.observation = (await observe(p, [a]))[0];
		const result = await checkNoIntegration(input);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.assertedDestination.commit).toBe(base);
			expect(result.value.freshness.after).toBe(p.git("rev-parse", "main"));
			expect(input.decision.destination.commit).toBe(base);
		}
	});
	it("does not equate the historical human source state with current readiness", async () => {
		const { input } = await setup();
		input.decision.sourceState = "doing";
		expect((await checkNoIntegration(input)).ok).toBe(true);
	});
	it("refuses source/ref/revision mismatches", async () => {
		const { input, a } = await setup();
		for (const decision of [
			{ ...input.decision, source: { ...source, ref: "tst-fedcba" } },
			{ ...input.decision, subject: { ...a, manifestDigest: "e".repeat(64) } },
			{ ...input.decision, destination: { ...input.decision.destination, ref: "refs/heads/other" } },
		])
			expect((await checkNoIntegration({ ...input, decision })).ok).toBe(false);
	});
	it("refuses retracted, corrected and conflicting assertions", async () => {
		const { input } = await setup();
		expect((await checkNoIntegration({ ...input, decisions: [] })).ok).toBe(false);
		input.decisions.push({ ...input.decision, reason: "conflict" });
		expect((await checkNoIntegration(input)).ok).toBe(false);
	});
	it("requires the recorded examined scope and source state", async () => {
		const { input } = await setup();
		input.decision.scopeExamined = [];
		expect((await checkNoIntegration(input)).ok).toBe(false);
		input.decision.scopeExamined = ["refs/heads/main"];
		input.decision.sourceState = "";
		expect((await checkNoIntegration(input)).ok).toBe(false);
	});
	it("refuses positive, unknown and stale observations", async () => {
		const { input } = await setup();
		for (const state of ["observed-ancestry", "confirmed-mapping", "included-via-fix", "unknown", "stale"] as const)
			expect((await checkNoIntegration({ ...input, observation: { ...input.observation, state } })).ok).toBe(false);
	});
	it("refuses substantive destination movement", async () => {
		const { p, a, input } = await setup();
		p.commit("code.ts", "other work\n");
		input.observation = (await observe(p, [a]))[0];
		expect((await checkNoIntegration(input)).ok).toBe(false);
	});
	it("rechecks the named target and refuses movement after observation", async () => {
		const { p, input } = await setup();
		p.commit("tasks/note.md", "note\n");
		expect((await checkNoIntegration(input)).ok).toBe(false);
	});
});

describe("integration proof boundaries", () => {
	it("does not map an unchanged base into an integrated artifact", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const empty = { ...a, head: base, tree: p.git("rev-parse", `${base}^{tree}`) };
		const m = mapping(p, empty, base, a);
		const accepted = accept(a);
		m.landingAcceptanceId = accepted.id;
		expect((await observe(p, [empty], [m, accepted]))[0].state).toBe("not-observed");
	});
	it("credits a declared predecessor through an explicit squash fix mapping", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("merge", "--squash", "candidate");
		p.git("commit", "-qm", "test: squash fix");
		const landing = p.subject("01K0000000000000000000000C", base);
		const observed = await observe(p, [a, b], [accept(b), mapping(p, b, base, landing)], fixes);
		expect(observed[0]).toMatchObject({ state: "included-via-fix", creditedAttempt: b.attempt });
	});
	it("keeps a source-proved independent squash of A before B", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.commit("unrelated", "main\n");
		const before = p.git("rev-parse", "HEAD");
		p.git("merge", "--squash", a.head);
		p.git("commit", "-qm", "test: independent A squash");
		const landing = p.subject("01K0000000000000000000000C", base);
		const accepted = accept(landing);
		const m = mapping(p, a, before, landing);
		m.landingAcceptanceId = accepted.id;
		p.git("merge", "--no-ff", "-m", "test: B follows independent A", "candidate");
		expect((await observe(p, [a, b], [m, accepted, accept(b)], fixes))[0].state).toBe("confirmed-mapping");
	});
	it("refuses ambiguous declared predecessors for the same fix", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("checkout", "-q", "candidate");
		p.commit("C", "C\n");
		const c = p.subject("01K0000000000000000000000C", base);
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: B and C", "candidate");
		expect((await observe(p, [a, b, c], [accept(b)], [...fixes, { subject: b, predecessor: c }]))[0].state).toBe(
			"unknown",
		);
	});
	it("requires immutable objects for every declared fix generation", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("checkout", "-q", "candidate");
		p.commit("C", "C\n");
		const c = p.subject("01K0000000000000000000000C", base);
		const bad = { ...b, tree: "f".repeat(40) };
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: final C", "candidate");
		const observed = await observe(
			p,
			[a, bad, c],
			[accept(c)],
			[
				{ ...fixes[0], subject: bad },
				{ subject: c, predecessor: bad },
			],
		);
		expect(observed[0].state).toBe("unknown");
	});
	it("refuses an ambiguous fork of the declared fix chain", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("checkout", "-q", "candidate");
		p.commit("C", "C\n");
		const c = p.subject("01K0000000000000000000000C", base);
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: final C", "candidate");
		expect((await observe(p, [a, b, c], [accept(c)], [...fixes, { subject: c, predecessor: a }]))[0].state).toBe(
			"unknown",
		);
	});
	it("fails unavailable Git ancestry instead of treating exit errors as a negative", async () => {
		const { p, a } = await candidate();
		const run: typeof p.run = (cmd, args, cwd) =>
			args.includes("merge-base") ? Promise.resolve({ code: 2, out: "", err: "read failed" }) : p.run(cmd, args, cwd);
		expect(
			(
				await observeIntegration({
					source,
					root: p.root,
					destinationRef: "refs/heads/main",
					subjects: [a],
					fixes: [],
					decisions: [],
					run,
				})
			)[0].state,
		).toBe("unknown");
	});
	it("preserves NUL-delimited path boundaries for newlines", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("tasks/note\nname.md", "note\n");
		const result = await checkFreshness({
			root: p.root,
			recordsRoot: p.root,
			trackerDir: join(p.root, "tasks"),
			before: base,
			after: p.git("rev-parse", "HEAD"),
			subject: a,
			run: p.run,
		});
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value.commits[0].paths).toEqual(["tasks/note\nname.md"]);
	});
});

describe("read-only Git observation boundary", () => {
	it("ignores local replace refs instead of changing immutable commit meaning", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		p.git("replace", a.head, base);
		expect((await observe(p, [a]))[0].state).toBe("observed-ancestry");
	});
	it("does not run a configured project fsmonitor command", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("tasks/note.md", "note\n");
		const hook = join(p.env.HOME, "monitor");
		const sentinel = join(p.env.HOME, "monitor-ran");
		writeFileSync(hook, `#!/bin/sh\nprintf touched > '${sentinel}'\nexit 0\n`);
		chmodSync(hook, 0o755);
		p.git("config", "core.fsmonitor", hook);
		await checkFreshness({
			root: p.root,
			recordsRoot: p.root,
			trackerDir: join(p.root, "tasks"),
			before: base,
			after: p.git("rev-parse", "HEAD"),
			subject: a,
			run: p.run,
		});
		expect(existsSync(sentinel)).toBe(false);
	});
	it("refuses incomplete shallow history", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		writeFileSync(join(p.root, ".git", "shallow"), `${base}\n`);
		expect((await observe(p, [a]))[0].state).toBe("unknown");
	});
	it("rechecks HEAD and dirtiness after the tracker path proof", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("tasks/note.md", "note\n");
		const after = p.git("rev-parse", "HEAD");
		let moved = false;
		const run: typeof p.run = (cmd, args, cwd) => {
			if (args.includes("ls-tree") && !moved) {
				moved = true;
				p.commit("code.ts", "concurrent edit\n");
			}
			return p.run(cmd, args, cwd);
		};
		const result = await checkFreshness({
			root: p.root,
			recordsRoot: p.root,
			trackerDir: join(p.root, "tasks"),
			before: base,
			after,
			subject: a,
			run,
		});
		expect(result.ok).toBe(false);
	});
	it("needs no tracker exception for an unchanged destination with detached records", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		const observation = (await observe(p, [a]))[0];
		const decision = {
			...decisionFixture("not-integrated"),
			subject: a,
			destination: { repository: "tst", ref: "refs/heads/main", commit: base },
		};
		const result = await checkNoIntegration({
			source,
			decision,
			decisions: [decision],
			subject: a,
			root: p.root,
			recordsRoot: p.env.HOME,
			trackerDir: join(p.env.HOME, "tasks"),
			destinationRef: "refs/heads/main",
			observation,
			run: p.run,
		});
		expect(result.ok).toBe(true);
	});
});

describe("independent integrations in a fix lineage", () => {
	it("retains the first credited fix when a later accepted generation is integrated independently", async () => {
		const { p, a, b, base, fixes } = await fixed();
		p.git("merge", "--no-ff", "-m", "test: integrate B", "candidate");
		p.git("checkout", "-q", "candidate");
		p.commit("second-fix", "C\n");
		const c = p.subject("01K0000000000000000000000C", base);
		p.git("checkout", "-q", "main");
		p.git("merge", "--no-ff", "-m", "test: integrate C later", "candidate");
		const observed = await observe(p, [a, b, c], [accept(b), accept(c)], [...fixes, { subject: c, predecessor: b }]);
		expect(observed[0]).toMatchObject({ state: "included-via-fix", creditedAttempt: b.attempt });
		expect(observed[1].state).toBe("observed-ancestry");
	});
	it("requires acceptance of an actual conflict resolution landing", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("code.ts", "main conflict\n");
		const before = p.git("rev-parse", "HEAD");
		expect(() => p.git("merge", "--no-ff", "-m", "test: conflict", "candidate")).toThrow();
		p.write("code.ts", "resolved landing\n");
		p.git("add", "code.ts");
		p.git("commit", "-qm", "test: resolved merge");
		const landing = p.subject(NEXT_ATTEMPT, base);
		const unmapped = (await observe(p, [a], [accept(a)]))[0];
		expect(unmapped.state).toBe("unknown");
		expect(unmapped.evidence).toContain(`reachable:${a.head}`);
		expect(unmapped.issues[0].detail).toContain("landing");
		const input = inputFixture();
		input.decisions = [accept(a)];
		const read = input.store.attempts[0];
		if (!read.ok) throw new Error("fixture");
		const captured = read.events.find((e) => e.type === "artifact");
		if (!captured) throw new Error("fixture artifact missing");
		captured.subject = a;
		input.observations = [unmapped];
		expect(projectResolution(input).attempts[0].countsReview).toBe(true);
		const m = mapping(p, a, before, landing);
		expect((await observe(p, [a], [m]))[0].state).toBe("unknown");
		const accepted = accept(landing);
		m.landingAcceptanceId = accepted.id;
		expect((await observe(p, [a], [m, accepted]))[0].state).toBe("confirmed-mapping");
	});
});

describe("active reconciliation dependencies", () => {
	it("refuses an explicit retraction without a replaces edge", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.git("merge", "--ff-only", "candidate");
		const observations = await observe(p, [a]);
		const d = {
			...decisionFixture("continue-after-integration"),
			subject: a,
			history: [{ subject: a, observationDigest: observationDigest(observations[0]) }],
		};
		const retract = { ...decisionFixture("retract-reconciliation"), subject: a, decisionId: d.id };
		expect(
			validateContinuation({
				source,
				request: d.request,
				continuationId: d.id,
				decisions: [d, retract],
				subjects: [a],
				requests: [{ subject: a, request: { id: d.previousRequestId, reason: null } }],
				observations,
			}).ok,
		).toBe(false);
		const m = mapping(p, a, base, a);
		expect((await observe(p, [a], [m, { ...retract, decisionId: m.id }]))[0].state).toBe("observed-ancestry");
	});
	it("refuses an active no-integration retraction without a replaces edge", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		const d = {
			...decisionFixture("not-integrated"),
			subject: a,
			destination: { repository: "tst", ref: "refs/heads/main", commit: base },
		};
		const retract = { ...decisionFixture("retract-reconciliation"), subject: a, decisionId: d.id };
		const observation = (await observe(p, [a]))[0];
		expect(
			(
				await checkNoIntegration({
					source,
					decision: d,
					decisions: [d, retract],
					subject: a,
					root: p.root,
					recordsRoot: p.root,
					trackerDir: join(p.root, "tasks"),
					destinationRef: "refs/heads/main",
					observation,
					run: p.run,
				})
			).ok,
		).toBe(false);
	});
	it("refuses changed landing acceptance with an invalid correction chain", async () => {
		const { p, a, base } = await candidate();
		p.git("checkout", "-q", "main");
		p.commit("code.ts", "changed landing\n");
		const landing = p.subject(NEXT_ATTEMPT, base);
		const accepted = accept(landing);
		const m = mapping(p, a, base, landing);
		m.landingAcceptanceId = accepted.id;
		const conflict = { ...decisionFixture("request-changes"), subject: landing, replaces: "missing-judgment" };
		expect((await observe(p, [a], [m, accepted, conflict]))[0].state).toBe("unknown");
	});
});
it("does not revive an old continuation binding after its retraction is corrected", async () => {
	const { p, a } = await candidate();
	p.git("checkout", "-q", "main");
	p.git("merge", "--ff-only", "candidate");
	const observations = await observe(p, [a]);
	const d = {
		...decisionFixture("continue-after-integration"),
		subject: a,
		history: [{ subject: a, observationDigest: observationDigest(observations[0]) }],
	};
	const retract = { ...decisionFixture("retract-reconciliation"), subject: a, decisionId: d.id };
	const renewed = { ...d, id: "new-continuation", replaces: retract.id };
	const input = {
		source,
		request: d.request,
		continuationId: d.id,
		decisions: [d, retract, renewed],
		subjects: [a],
		requests: [{ subject: a, request: { id: d.previousRequestId, reason: null } as const }],
		observations,
	};
	expect(validateContinuation(input).ok).toBe(false);
	expect(validateContinuation({ ...input, continuationId: renewed.id }).ok).toBe(true);
});

describe("independent integration with pending fixes", () => {
	it.each([false, true])(
		"preserves independently mapped A while B is unintegrated (accepted B: %s)",
		async (acceptedB) => {
			const { p, a, b, base, fixes } = await fixed();
			p.git("merge", "--ff-only", a.head);
			const independent = mapping(p, a, base, a);
			const decisions: Decision[] = [independent, ...(acceptedB ? [accept(b)] : [])];
			const [observedA, observedB] = await observe(p, [a, b], decisions, fixes);
			expect(observedA.state).toBe("confirmed-mapping");
			expect(observedA.before).toBe(base);
			expect(observedA.after).toBe(a.head);
			expect(observedB.state).toBe("not-observed");
		},
	);
	it("preserves exact independent A ancestry when B has not landed", async () => {
		const { p, a, b, fixes } = await fixed();
		p.git("merge", "--ff-only", a.head);
		const [observedA, observedB] = await observe(p, [a, b], [accept(a)], fixes);
		expect(observedA.state).toBe("observed-ancestry");
		expect(observedB.state).toBe("not-observed");
	});
});

describe("Git-valid Unicode refs through projection", () => {
	it.each([
		["nonbreaking space", "\u00a0"],
		["em space", "\u2003"],
	])("keeps exact positive Git proof for a ref containing %s", async (_label, separator) => {
		const { p, a } = await candidate();
		const destinationRef = `refs/heads/release${separator}candidate`;
		p.git("check-ref-format", destinationRef);
		p.git("update-ref", destinationRef, a.head);
		const observations = await observeIntegration({
			source,
			root: p.root,
			destinationRef,
			subjects: [a],
			fixes: [],
			decisions: [],
			run: p.run,
		});
		expect(observations[0]).toMatchObject({
			state: "observed-ancestry",
			destination: { ref: destinationRef },
			issues: [],
		});
		const input = inputFixture();
		const read = input.store.attempts[0];
		if (!read.ok) throw new Error("fixture needs readable attempt");
		read.events = read.events.map((event) => (event.type === "artifact" ? { ...event, subject: a } : event));
		input.decisions = [accept(a)];
		input.observations = observations;
		expect(projectResolution(input).attempts[0]).toMatchObject({
			countsReview: false,
			integration: { state: "observed-ancestry", destination: { ref: destinationRef } },
		});
	});
});

it.each(["tasks/metadata.txt", "code.txt", "tasks/.config.toml"])(
	"pre-workspace freshness with no subject checks %s",
	async (path) => {
		const p = await integrationFixture();
		const before = p.git("rev-parse", "HEAD");
		p.commit(path, "change\n");
		const result = await checkFreshness({
			root: p.root,
			recordsRoot: p.root,
			trackerDir: join(p.root, "tasks"),
			before,
			after: p.git("rev-parse", "HEAD"),
			subject: null,
			run: p.run,
		});
		expect(result.ok, JSON.stringify(result)).toBe(path === "tasks/metadata.txt");
	},
);

describe("document subjects", () => {
	const document = {
		kind: "document",
		attempt: NEXT_ATTEMPT,
		format: "curation-proposal/1",
		inputDigest: "e".repeat(64),
		digest: "f".repeat(64),
	} as Subject;
	const notApplicable = {
		attempt: NEXT_ATTEMPT,
		subject: document,
		state: "not-applicable",
		destination: null,
		landingCommits: [],
		evidence: [],
		issues: [],
	};
	it("observes a document beside a change as not applicable", async () => {
		const { p, a } = await candidate();
		const [code, doc] = await observe(p, [a, document]);
		expect(code.state).toBe("not-observed");
		expect(doc).toMatchObject(notApplicable);
	});
	it("keeps a document not applicable when the destination cannot be read", async () => {
		const { p, a } = await candidate();
		const observations = await observeIntegration({
			source,
			root: p.root,
			destinationRef: "refs/heads/absent",
			subjects: [a, document],
			decisions: [],
			fixes: [],
			run: p.run,
		});
		expect(observations[0]).toMatchObject({ state: "unknown", issues: [{ check: "integration-unavailable" }] });
		expect(observations[1]).toMatchObject(notApplicable);
	});
});
