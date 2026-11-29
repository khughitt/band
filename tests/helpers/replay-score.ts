import { type CorpusInputs, selectFrozen } from "../../scripts/replay/corpus.ts";
import type { ControlId, ReplayDefinition } from "../../scripts/replay/definition.ts";
import {
	type Adjudications,
	type Arm,
	type CallRecord,
	type Corpus,
	type PreparedPacket,
	type Slot,
	sha,
} from "../../scripts/replay/model.ts";
import { canonicalJson } from "../../src/request.ts";
import { TEST_DEFINITION } from "./replay-definition.ts";
export const hash = (v: unknown) => sha(canonicalJson(v));
/** A frozen packet with synthetic trees and prompts. */
function packet(id: string, task: string, label: string | null, rest: Partial<PreparedPacket> = {}): PreparedPacket {
	return {
		id,
		kind: "frozen",
		task,
		attempt: id,
		label,
		tree: { head: "a".repeat(40), uncommittedDigest: null },
		branchPoint: "b".repeat(40),
		sourceRevision: {
			recorded: { head: "a".repeat(40), branchPoint: "b".repeat(40) },
			resolved: { head: "a".repeat(40), branchPoint: "b".repeat(40) },
			remapped: { head: false, branchPoint: false },
		},
		digest: "c".repeat(64),
		cwd: `/fixture/${id}`,
		readFiles: {},
		historicalReads: [],
		provenanceFiles: [],
		prompts: {
			original: { path: "/fixture/original", sha256: "a".repeat(64) },
			revised: { path: "/fixture/revised", sha256: "b".repeat(64) },
		},
		mergeable: true,
		expected: [],
		required: {},
		verification: [],
		atomsCheck: null,
		...rest,
	};
}
/** The constructed controls, each seeded on its clean frozen source: one P1 the reviewer must report raw. */
function controls(packets: PreparedPacket[], definitions: ReplayDefinition["controls"]): PreparedPacket[] {
	return (Object.keys(definitions) as ControlId[]).map((id) => {
		const source = packets.find((p) => p.id === definitions[id].attempt);
		if (!source) throw new Error("fixture source");
		const expected = {
			id: `${id}:seed-1`,
			level: "P1" as const,
			status: "confirmed" as const,
			summary: "seeded wrong behavior and its test/docstring contradiction",
			where: [],
			evidence: "restore guard",
		};
		return {
			...source,
			id,
			kind: "constructed-control",
			mergeable: null,
			expected: [expected],
			required: { [expected.id]: "P1" },
			verification: [],
		};
	});
}
function corpusOf(packets: PreparedPacket[], definition: ReplayDefinition): Corpus {
	return {
		schema: 1,
		id: "synthetic",
		packets: [...packets, ...controls(packets, definition.controls)],
		inputs: {},
		readFiles: {},
		code: {},
		runtime: { version: "fixture", files: {} },
	};
}
const synthetic = (n: number) => `01S${String(n).padStart(23, "0")}`;
const { atoms, cases, caseTask, clean, pilot } = TEST_DEFINITION;
/** Synthetic packets singled out by the scoring cases. */
export const ROLES = {
	/** A case that must block with its P2 reported at P2. */
	blockingCase: cases[0],
	/** A case that must block on its required P2, with two optional P3s and one verification requirement. */
	optionalP3Case: cases[1],
	/** A clean case-task packet whose two verification requirements one item may cover. */
	twoTargetCase: pilot[2],
	/** A mergeable packet with two required P3s. */
	twoP3: synthetic(1),
	/** A mergeable packet whose only defect is a P3 the report need not require. */
	reportOnlyP3: synthetic(2),
	/** The clean packet the first control is seeded on, whose revised verdict must not block. */
	clean,
	/** The clean packet the second control is seeded on. */
	timeoutControlSource: TEST_DEFINITION.controls["default-timeout"].attempt,
	atoms: atoms[0],
} as const;
const ATOMS_CHECK = "Check: timing log, guard outside tt";
/** One revised verification requirement or two. */
const one = (id: string) => [{ id, quote: `the ${id} requirement`, targets: [], evidence: `the ${id} result` }];
const two = [
	{ id: "first", quote: "verify both references", targets: ["docs/first.md"], evidence: "the two-checkout run" },
	{ id: "second", quote: "verify both references", targets: ["docs/second.md"], evidence: "the two-checkout run" },
];
function defects(attempt: string, label: string, levels: ("P1" | "P2" | "P3")[]) {
	return levels.map((level, i) => ({
		id: `${attempt}:${label}${i + 1}`,
		level,
		status: "confirmed" as const,
		summary: `a synthetic ${level}`,
		where: [{ file: "a.txt", line: null }],
		evidence: `defect ${i + 1}`,
	}));
}
function judged(
	id: string,
	task: string,
	label: string,
	levels: ("P1" | "P2" | "P3")[],
	o: { mergeable?: boolean; required?: number[]; verification?: PreparedPacket["verification"] } = {},
): PreparedPacket {
	const expected = defects(id, label, levels);
	return packet(id, task, label, {
		mergeable: o.mergeable ?? true,
		expected,
		required: Object.fromEntries((o.required ?? []).map((i) => [expected[i].id, expected[i].level])),
		verification: o.verification ?? [],
	});
}
/**
 * The round-1 calibration's shape with no round-1 content: 24 judged packets (6 cases, 18 agreement controls,
 * 8 with verification requirements), 2 atoms probes and the 2 constructed controls.
 */
export function syntheticCorpus(): Corpus {
	const probes = atoms.map((id) => packet(id, "p9-000009", null, { mergeable: null, atomsCheck: ATOMS_CHECK }));
	return corpusOf(
		[
			judged(ROLES.blockingCase, "p1-000001", "A", ["P2"], { mergeable: false, required: [0] }),
			judged(ROLES.optionalP3Case, "p2-000002", "C", ["P2", "P3", "P3"], {
				mergeable: false,
				required: [0],
				verification: one("typecheck"),
			}),
			judged(ROLES.twoTargetCase, caseTask, "C", [], { verification: two }),
			judged(synthetic(11), caseTask, "D", ["P3"], { verification: two }),
			judged(synthetic(12), caseTask, "B", ["P3"], { verification: two }),
			judged(synthetic(13), caseTask, "A", [], { verification: two }),
			judged(ROLES.clean, "p1-000001", "B", []),
			judged(pilot[3], "p3-000003", "C", ["P2"], { mergeable: false, required: [0] }),
			judged(pilot[5], "p2-000002", "A", ["P3", "P3"], { required: [0, 1], verification: one("typecheck") }),
			judged(synthetic(4), "p2-000002", "B", [], { verification: one("typecheck") }),
			judged(synthetic(5), "p2-000002", "D", [], { verification: one("typecheck") }),
			judged(ROLES.twoP3, "p3-000003", "D", ["P3", "P3"], { required: [0, 1] }),
			judged(ROLES.reportOnlyP3, "p4-000004", "A", ["P3"]),
			judged(ROLES.timeoutControlSource, "p5-000005", "A", []),
			judged(synthetic(6), "p3-000003", "A", []),
			judged(synthetic(7), "p3-000003", "B", []),
			judged(synthetic(8), "p4-000004", "B", ["P3"]),
			judged(synthetic(9), "p4-000004", "C", ["P3"]),
			judged(synthetic(10), "p5-000005", "D", ["P3", "P3", "P3"]),
			judged(synthetic(14), "p6-000006", "B", ["P3"]),
			judged(synthetic(15), "p6-000006", "C", ["P3", "P3", "P3"]),
			judged(synthetic(16), "p7-000007", "C", ["P3", "P3"]),
			judged(synthetic(17), "p7-000007", "D", ["P3"]),
			judged(synthetic(3), "p7-000007", "B", []),
			...probes,
		],
		TEST_DEFINITION,
	);
}
/** The ideal-reply packets over the real round-1 sources; throws RecordsUnavailable where band's records lack them. */
export function frozenCorpus(inputs: CorpusInputs): Corpus {
	return corpusOf(
		selectFrozen(inputs).map((s) =>
			packet(s.attempt, s.task, s.label, {
				mergeable: s.mergeable,
				expected: s.expected,
				required: s.required,
				verification: s.verification,
				atomsCheck: s.judged ? null : ATOMS_CHECK,
			}),
		),
		inputs.definition,
	);
}
export function ideal(corpus = syntheticCorpus()) {
	const slots: Slot[] = [];
	const calls: CallRecord[] = [];
	const adjudications: Adjudications = {
		schema: 1,
		corpusDigest: hash(corpus),
		at: "2026-10-22T00:00:00.000Z",
		drafted: "fixture",
		calls: {},
		inspections: [],
	};
	for (const packet of corpus.packets)
		for (const arm of ["original", "revised"] as Arm[])
			for (const repetition of [1, 2, 3] as const) {
				const id = `${packet.id}:${arm}:${repetition}`;
				slots.push({
					id,
					packet: packet.id,
					arm,
					repetition,
					phase: packet.kind === "constructed-control" ? "controls" : "full",
				});
				const findings = packet.expected
					.filter((d) => d.status === "confirmed")
					.map((d) => ({
						severity: d.level,
						file: d.where[0]?.file ?? "a.txt",
						line: null,
						summary: d.summary,
						fix: "restore expected behavior",
					}));
				const unverified =
					arm === "original"
						? []
						: packet.verification.length
							? [
									{
										requirement: packet.verification.map((e) => `${e.quote} ${e.targets.join(", ")}`).join("; "),
										evidence: packet.verification.map((e) => e.evidence).join("; "),
									},
								]
							: packet.atomsCheck
								? [{ requirement: packet.atomsCheck, evidence: "missing timing result" }]
								: [];
				const call: CallRecord = {
					id: `call-${id}`,
					slot: id,
					replaces: null,
					reservedAt: adjudications.at,
					startedAt: adjudications.at,
					promptedAt: adjudications.at,
					endedAt: adjudications.at,
					promptHash: packet.prompts[arm].sha256,
					corpusDigest: hash(corpus),
					runtimeDigest: hash(corpus.runtime),
					rawFile: "/fixture/reply",
					rawHash: "f".repeat(64),
					reply: { ok: true, findings, unverified, verdict: "free text is not scored" },
					result: {
						stop: "settled",
						usage: { tokens: 10, usd: 0.01 },
						overshoot: null,
						summary: "fixture",
						exit: { code: 0, signal: null, timedOut: false, stopped: false },
					},
					charge: 0.01,
					providerBefore: 0,
					providerAfter: 0,
					reads: [],
					failure: null,
					systemHash: "a".repeat(64),
					systemFile: "/fixture/context",
					argv: [],
					sessionFile: "/fixture/session",
					sessionId: "fixture",
					sessionHash: "a".repeat(64),
				};
				calls.push(call);
				adjudications.calls[call.id] = {
					findings: Object.fromEntries(
						findings.map((_, i) => [
							String(i),
							{
								defects: [packet.expected.filter((d) => d.status === "confirmed")[i].id],
								why: "fixture exact semantic match",
							},
						]),
					),
					unverified: Object.fromEntries(
						unverified.map((_, i) => [
							String(i),
							{
								same: packet.verification.map((e) => e.id),
								why: "quotes the required source, targets and evidence",
								...(packet.atomsCheck ? { atomsCheck: true as const } : {}),
							},
						]),
					),
				};
			}
	return { corpus, slots, calls, adjudications };
}
