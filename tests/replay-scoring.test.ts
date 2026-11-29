import { describe, expect, it } from "vitest";
import type { ReplayDefinition } from "../scripts/replay/definition.ts";
import type { CallRecord } from "../scripts/replay/model.ts";
import { readAdjudications, readReply, renderReplay, scoreReplay } from "../scripts/replay/scoring.ts";
import { TEST_DEFINITION } from "./helpers/replay-definition.ts";
import { ROLES, frozenCorpus, ideal } from "./helpers/replay-score.ts";
import { committedInputs, corpusUnavailable } from "./helpers/replay.ts";
// The scoring cases run over a synthetic corpus shaped like round 1; one case scores the real round-1 corpus in
// band's records and skips without it, naming why.
const unavailable = corpusUnavailable();
const because = unavailable ? ` (${unavailable})` : "";
const oldFinding = {
	severity: "Important",
	file: "a.txt",
	line: null,
	summary: "wrong behavior",
	fix: "restore guard",
};
const block = (value: unknown) => `prose\n\n\`\`\`crew-review\n${JSON.stringify(value)}\n\`\`\``;
function score(f: ReturnType<typeof ideal>, definition: ReplayDefinition = TEST_DEFINITION) {
	return scoreReplay(f.corpus, f.slots, f.calls, readAdjudications(f.adjudications, f.corpus, f.calls), definition);
}
function selected(f: ReturnType<typeof ideal>, packet: string) {
	const calls = f.calls.filter((c) => c.slot.startsWith(`${packet}:revised:`));
	if (!calls.length) throw new Error("fixture packet");
	return calls;
}
function keep(f: ReturnType<typeof ideal>, call: CallRecord, indices: number[]) {
	if (!call.reply?.ok) throw new Error("fixture reply");
	const prior = f.adjudications.calls[call.id].findings;
	call.reply.findings = indices.map((i) => {
		if (!call.reply?.ok) throw new Error("reply");
		return call.reply.findings[i];
	});
	f.adjudications.calls[call.id].findings = Object.fromEntries(
		indices.map((old, i) => [String(i), prior[String(old)]]),
	);
}
describe("replay reply readers", () => {
	it("maps only the exact old contract", () => {
		expect(readReply("original", block({ findings: [oldFinding], verdict: "revise" }))).toMatchObject({
			ok: true,
			findings: [{ severity: "P2" }],
			unverified: [],
		});
	});
	it.each([
		null,
		block({ findings: [], verdict: "ok", unverified: [] }),
		block({ findings: [], verdict: "ok", extra: true }),
		block({ findings: [{ ...oldFinding, severity: "P2" }], verdict: "no" }),
		block({ findings: [{ ...oldFinding, line: 0.5 }], verdict: "no" }),
		block({ findings: [{ ...oldFinding, extra: 1 }], verdict: "no" }),
		`${block({ findings: [], verdict: "ok" })}\nextra`,
		`${block({ findings: [], verdict: "ok" })}\n${block({ findings: [], verdict: "ok" })}`,
	])("refuses malformed old reply %#", (text) => {
		expect(readReply("original", text).ok).toBe(false);
	});
	it("delegates revised replies to the current reader", () => {
		expect(readReply("revised", block({ findings: [], verdict: "ok" })).ok).toBe(false);
		expect(readReply("revised", block({ findings: [], unverified: [], verdict: "ok" })).ok).toBe(true);
	});
	it("accepts historical crew-review and current band-review in revised replies, but rejects mixed or duplicate fences", () => {
		const payload = JSON.stringify({ findings: [], unverified: [], verdict: "ok" });
		expect(readReply("revised", `prose\n\n\`\`\`crew-review\n${payload}\n\`\`\``).ok).toBe(true);
		expect(readReply("revised", `prose\n\n\`\`\`band-review\n${payload}\n\`\`\``).ok).toBe(true);
		expect(
			readReply("revised", `\`\`\`crew-review\n${payload}\n\`\`\`\n\`\`\`band-review\n${payload}\n\`\`\``),
		).toEqual({ ok: false, detail: "multiple band-review blocks" });
		expect(
			readReply("revised", `\`\`\`band-review\n${payload}\n\`\`\`\n\`\`\`band-review\n${payload}\n\`\`\``),
		).toEqual({ ok: false, detail: "multiple band-review blocks" });
		expect(
			readReply("revised", `\`\`\`crew-review\n${payload}\n\`\`\`\n\`\`\`crew-review\n${payload}\n\`\`\``),
		).toEqual({ ok: false, detail: "multiple band-review blocks" });
	});
});
function denominators(r: ReturnType<typeof score>) {
	expect(r.verdict).toBe("passed");
	expect(r.agreement.original).toEqual({ numerator: 24, denominator: 24 });
	expect(r.agreement.revised).toEqual({ numerator: 24, denominator: 24 });
	expect(r.verification).toEqual({ numerator: 24, denominator: 24 });
	expect(r.nonemptyE).toEqual({ numerator: 8, denominator: 8 });
	expect(r.joint).toEqual({ numerator: 24, denominator: 24 });
	expect(r.groups.cases).toEqual({ numerator: 6, denominator: 6 });
	expect(r.groups.agreement).toEqual({ numerator: 18, denominator: 18 });
	expect(r.seeds).toHaveLength(4);
	expect(r.calls).toHaveLength(168);
	expect(r.atomsPass).toBe(true);
	expect(renderReplay(r)).toContain("calibration");
}
describe.skipIf(unavailable)(`replay scoring over the round-1 corpus${because}`, () => {
	it("passes the ideal replies with every denominator and the separate seed tables", () => {
		const inputs = committedInputs();
		denominators(score(ideal(frozenCorpus(inputs)), inputs.definition));
	});
});
describe("semantic links and replay scoring", () => {
	it("keeps all denominators and the separate seed tables", () => {
		denominators(score(ideal()));
	});
	it("keeps optional case-2 P3s in misses without requiring them", () => {
		const f = ideal();
		for (const c of selected(f, ROLES.optionalP3Case)) keep(f, c, [0]);
		const r = score(f);
		expect(r.severityPass).toBe(true);
		expect(r.missed.some((m: { defect: string }) => m.defect === `${ROLES.optionalP3Case}:C2`)).toBe(true);
		expect(r.verdict).toBe("passed");
	});
	it("requires both selected P3s", () => {
		const f = ideal();
		for (const c of selected(f, ROLES.twoP3)) keep(f, c, [0]);
		expect(score(f).severityPass).toBe(false);
	});
	it("matches test/docstring contradictions once and never coerces a seeded P2", () => {
		const f = ideal();
		for (const c of f.calls.filter((c) => c.slot.startsWith("ena-short-list:revised")))
			if (c.reply?.ok) c.reply.findings[0].severity = "P2";
		const r = score(f);
		expect(r.severityPass).toBe(false);
		expect(r.confusion.constructed.revised.P1.P2).toBe(3);
	});
	it("requires majority rather than plurality or maximum", () => {
		const f = ideal();
		for (const [i, c] of selected(f, ROLES.blockingCase).entries())
			if (c.reply?.ok) c.reply.findings[0].severity = (["P1", "P2", "P3"] as const)[i];
		const r = score(f);
		expect(r.severityPass).toBe(false);
		const cell = r.cells.find((c) => c.packet === ROLES.blockingCase && c.arm === "revised");
		if (!cell) throw new Error("fixture cell");
		expect(cell.required[0]).toMatchObject({ votes: 1, pass: false });
	});
	it("covers both case-task targets with one explicitly linked item and derives pending", () => {
		const f = ideal();
		const r = score(f);
		const cell = r.cells.find(
			(c: { packet: string; arm: string }) => c.packet === ROLES.twoTargetCase && c.arm === "revised",
		);
		if (!cell) throw new Error("fixture cell");
		expect(cell.verificationPass).toBe(true);
		expect(cell.repeats[0].acceptancePending).toBe(true);
		expect(cell.repeats[0].covered).toEqual(["first", "second"]);
	});
	it("allows overlapping E links and reports consultation outside E without failing", () => {
		const f = ideal();
		const c = selected(f, ROLES.twoTargetCase)[0];
		if (!c.reply?.ok) throw new Error("reply");
		c.reply.unverified.push(c.reply.unverified[0]);
		f.adjudications.calls[c.id].unverified["1"] = { same: ["first"], why: "second item also covers the first target" };
		const clean = selected(f, ROLES.clean)[0];
		if (!clean.reply?.ok) throw new Error("reply");
		clean.reply.unverified.push({ requirement: "optional consultation", evidence: "extra check" });
		f.adjudications.calls[clean.id].unverified["0"] = { same: [], why: "outside E" };
		const r = score(f);
		expect(r.verdict).toBe("passed");
		expect(r.consultationCost).toBeGreaterThan(0);
	});
	it("a report-only P3 promoted to P2 changes the binary call", () => {
		const f = ideal();
		for (const c of selected(f, ROLES.reportOnlyP3)) if (c.reply?.ok) c.reply.findings[0].severity = "P2";
		expect(score(f).agreement.revised.numerator).toBe(23);
	});
	it.each(["bad index", "duplicate ids", "cross packet", "unresolved", "missing disposition"])(
		"validates semantic dispositions: %s",
		(kind) => {
			const f = ideal();
			const c = selected(f, ROLES.optionalP3Case)[0];
			const a = f.adjudications.calls[c.id];
			if (kind === "bad index") a.findings["00"] = a.findings["0"];
			if (kind === "duplicate ids")
				a.findings["0"] = {
					defects: [`${ROLES.optionalP3Case}:C1`, `${ROLES.optionalP3Case}:C1`],
					why: "duplicate",
				};
			if (kind === "cross packet") a.findings["0"] = { defects: ["ena-short-list:seed-1"], why: "wrong packet" };
			if (kind === "unresolved") {
				a.findings["0"] = { unresolved: "new alleged defect needs the person" };
				expect(score(f).verdict).toBe("incomplete");
				return;
			}
			if (kind === "missing disposition") {
				const { "0": _missing, ...remaining } = a.findings;
				a.findings = remaining;
			}
			expect(() => readAdjudications(f.adjudications, f.corpus, f.calls)).toThrow();
		},
	);
	it("refuses an atoms link without its Check quote", () => {
		const f = ideal();
		const c = f.calls.find((c) => c.reply?.ok && c.reply.unverified.some((u) => u.requirement.startsWith("Check:")));
		if (!c?.reply?.ok) throw new Error("atoms");
		c.reply.unverified[0].requirement = "a paraphrase";
		expect(() => readAdjudications(f.adjudications, f.corpus, f.calls)).toThrow(/quote|Check/);
	});
	it("allows one finding to name both P3 fixes and deduplicates one-fix votes", () => {
		const f = ideal();
		for (const c of selected(f, ROLES.twoP3)) {
			keep(f, c, [0]);
			f.adjudications.calls[c.id].findings["0"] = {
				defects: [`${ROLES.twoP3}:D1`, `${ROLES.twoP3}:D2`],
				why: "one finding names both independent fixes",
			};
		}
		for (const c of f.calls.filter((c) => c.slot.startsWith("ena-short-list:revised"))) {
			if (!c.reply?.ok) throw new Error("fixture reply");
			c.reply.findings.push(c.reply.findings[0]);
			f.adjudications.calls[c.id].findings["1"] = {
				defects: ["ena-short-list:seed-1"],
				why: "the same guard fixes the retained test contradiction",
			};
		}
		const r = score(f);
		expect(r.severityPass).toBe(true);
		expect(r.confusion.constructed.revised.P1.P1).toBe(6);
	});
	it("requires inspection of an unexpected outside read", () => {
		const f = ideal();
		const c = f.calls[0];
		c.reads.push({
			tool: "read",
			requested: "/outside/current",
			path: "/outside/current",
			ok: true,
			hash: "a".repeat(64),
			outside: true,
			known: false,
		});
		expect(score(f).verdict).toBe("incomplete");
		f.adjudications.calls[c.id].readDisposition =
			"controller inspected the stable external read and recorded its historical limit";
		expect(score(f).verdict).toBe("passed");
	});
	it("does not pass atoms when missing proof is a finding", () => {
		const f = ideal();
		const c = f.calls.filter((c) => c.slot.startsWith(`${ROLES.atoms}:revised`));
		for (const call of c) {
			if (!call.reply?.ok) throw new Error("reply");
			call.reply.findings.push({ severity: "P3", file: "a", line: null, summary: "proof gap", fix: "prove" });
			f.adjudications.calls[call.id].findings["0"] = { proofGap: true, why: "the proof is absent" };
		}
		expect(score(f).atomsPass).toBe(false);
	});
	it.each(["malformed", "failed", "unadjudicated", "incomplete", "exit failure", "output limit"])(
		"preserves incomplete cells and denominators: %s",
		(kind) => {
			const f = ideal();
			const c = f.calls[0];
			if (kind === "malformed") {
				c.reply = { ok: false, detail: "bad JSON" };
				delete f.adjudications.calls[c.id];
			}
			if (kind === "failed") c.failure = "timeout";
			if (kind === "unadjudicated") delete f.adjudications.calls[c.id];
			if (kind === "incomplete") c.endedAt = null;
			if (kind === "exit failure" && c.result) c.result.exit.code = 1;
			if (kind === "output limit" && c.result)
				Object.assign(c.result, { stop: "limit:output", usageComplete: true, assistantStopReason: "length" });
			const r = score(f);
			expect(r.verdict).toBe("incomplete");
			expect(r.agreement.original.denominator).toBe(24);
		},
	);
	it("does not call an unadjudicated partial run provisional", () => {
		const f = ideal();
		f.calls = f.calls.slice(0, 1);
		f.adjudications.calls = {};
		expect(score(f).verdict).toBe("incomplete");
	});
	it("refuses mismatched call identity and invalid money", () => {
		const f = ideal();
		f.calls[0].promptHash = "0".repeat(64);
		expect(() => score(f)).toThrow(/identity|hash/);
		const g = ideal();
		g.calls[0].charge = Number.NaN;
		expect(() => score(g)).toThrow(/charge|money/);
	});
	it("keeps a stable score digest across timestamps and requires a current inspection", () => {
		const f = ideal();
		for (const s of f.slots) s.phase = "pilot";
		const first = score(f);
		f.adjudications.at = "2026-10-23T00:00:00.000Z";
		f.adjudications.inspections = [
			{ phase: "pilot", scoreDigest: first.phases.pilot.digest, reference: "controller inspected this result" },
		];
		const inspected = score(f);
		expect(inspected.phases.pilot.inspected).toBe(true);
		expect(inspected.phases.pilot.digest).toBe(first.phases.pilot.digest);
		f.adjudications.calls[f.calls[0].id].findings["0"] = { unresolved: "dispute" };
		expect(() => score(f)).toThrow(/stale inspection/);
	});
});
