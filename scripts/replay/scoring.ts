import { type Finding, parseReview } from "../../src/findings.ts";
import { canonicalJson } from "../../src/request.ts";
import { LEVELS, type Level, isBlocking, storedLevel } from "../../src/severity.ts";
import { fields, list, object, text } from "../pilot/scoring.ts";
import type { ReplayDefinition } from "./definition.ts";
import {
	type Adjudications,
	type Arm,
	type CallAdjudication,
	type CallRecord,
	type Corpus,
	type ParsedReply,
	type PreparedPacket,
	type Slot,
	sha,
} from "./model.ts";
export type { ParsedReply, Adjudications } from "./model.ts";
export const replayDigest = (value: unknown): string => sha(canonicalJson(value));
export function readReply(arm: Arm, value: string | null): ParsedReply {
	if (arm === "revised") {
		if (!value) return parseReview(value);
		const bandBlocks = [...value.matchAll(/```band-review\n([\s\S]*?)\n```/g)];
		const crewBlocks = [...value.matchAll(/```crew-review\n([\s\S]*?)\n```/g)];
		if (bandBlocks.length + crewBlocks.length > 1) return { ok: false, detail: "multiple band-review blocks" };
		const normalized = crewBlocks.length === 1 ? value.replace(/```crew-review\n/, "```band-review\n") : value;
		const reply = parseReview(normalized);
		return reply.ok
			? {
					...reply,
					findings: reply.findings.map(({ severity, file, line, summary, fix }) => ({
						severity,
						file,
						line,
						summary,
						fix,
					})),
					unverified: reply.unverified.map(({ requirement, evidence }) => ({ requirement, evidence })),
				}
			: reply;
	}
	try {
		if (!value) throw new Error("no reply");
		const blocks = [...value.matchAll(/```crew-review\n([\s\S]*?)\n```/g)];
		const block = blocks[0];
		if (blocks.length !== 1 || !block || value.slice((block.index ?? 0) + block[0].length).trim())
			throw new Error("expected one final crew-review block");
		const data = fields(JSON.parse(block[1]), "old reply", ["findings", "verdict"]);
		if (typeof data.verdict !== "string") throw new Error("verdict must be text");
		const findings = list(data.findings, "findings").map((value): Finding => {
			const f = fields(value, "old finding", ["severity", "file", "line", "summary", "fix"]);
			if (
				!["Critical", "Important", "Minor"].includes(f.severity as string) ||
				!(f.line === null || Number.isInteger(f.line)) ||
				[f.file, f.summary, f.fix].some((x) => typeof x !== "string")
			)
				throw new Error("invalid old finding");
			return {
				severity: storedLevel(f.severity as string),
				file: f.file as string,
				line: f.line as number | null,
				summary: f.summary as string,
				fix: f.fix as string,
			};
		});
		return { ok: true, findings, unverified: [], verdict: data.verdict };
	} catch (error) {
		return { ok: false, detail: (error as Error).message };
	}
}
function strings(value: unknown, at: string): string[] {
	const values = list(value, at).map((v) => text(v, at));
	if (new Set(values).size !== values.length) throw new Error(`${at}: duplicate ids`);
	return values;
}
function indexed(value: unknown, count: number, at: string): Record<string, unknown> {
	const o = object(value, at);
	if (Object.keys(o).length !== count || Object.keys(o).some((k) => !/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= count))
		throw new Error(`${at}: missing/invalid indices`);
	return o;
}
export function readAdjudications(value: unknown, corpus: Corpus, calls: CallRecord[]): Adjudications {
	const a = fields(value, "adjudications", ["schema", "corpusDigest", "at", "drafted", "calls", "inspections"]);
	if (a.schema !== 1 || a.corpusDigest !== replayDigest(corpus))
		throw new Error("adjudications corpus/schema mismatch");
	if (new Date(text(a.at, "at")).toISOString() !== a.at) throw new Error("invalid adjudication timestamp");
	text(a.drafted, "drafted");
	if (new Set(calls.map((c) => c.id)).size !== calls.length) throw new Error("duplicate call ids");
	for (const call of calls) {
		const source = corpus.packets.find((p) => call.slot.startsWith(`${p.id}:`));
		const suffix = source ? call.slot.slice(source.id.length + 1).split(":") : [];
		const arm = suffix[0];
		if (
			!source ||
			(arm !== "original" && arm !== "revised") ||
			suffix.length !== 2 ||
			!["1", "2", "3"].includes(suffix[1]) ||
			call.promptHash !== source.prompts[arm].sha256 ||
			call.corpusDigest !== a.corpusDigest ||
			call.runtimeDigest !== replayDigest(corpus.runtime)
		)
			throw new Error("call identity/hash mismatch");
		if (
			!Number.isFinite(call.charge) ||
			call.charge < 0 ||
			[call.providerBefore, call.providerAfter].some((v) => v !== null && (!Number.isFinite(v) || v < 0))
		)
			throw new Error("invalid call charge/provider money");
	}
	const entries = object(a.calls, "calls");
	for (const [id, value] of Object.entries(entries)) {
		const call = calls.find((c) => c.id === id);
		if (!call) throw new Error("adjudication references an unknown call");
		const source = corpus.packets.find((p) => call.slot.startsWith(`${p.id}:`));
		if (!source || call.corpusDigest !== a.corpusDigest) throw new Error("call is outside corpus");
		const adj = fields(value, id, ["findings", "unverified"], ["readDisposition"]);
		if (adj.readDisposition !== undefined) text(adj.readDisposition, "read disposition");
		const reply = call.reply?.ok ? call.reply : null;
		for (const [index, v] of Object.entries(indexed(adj.findings, reply?.findings.length ?? 0, "findings"))) {
			const f = object(v, `finding ${index}`);
			if ("defects" in f) {
				fields(f, "matched finding", ["defects", "why"]);
				text(f.why, "match reason");
				const ids = strings(f.defects, "defects");
				if (!ids.length || ids.some((id) => !source.expected.some((d) => d.id === id)))
					throw new Error("defect id is outside packet");
			} else if ("rejected" in f) {
				fields(f, "rejected finding", ["rejected"]);
				text(f.rejected, "rejection reason");
			} else if ("proofGap" in f) {
				fields(f, "proof gap", ["proofGap", "why"]);
				if (f.proofGap !== true) throw new Error("invalid proof gap");
				text(f.why, "proof gap reason");
			} else {
				fields(f, "unresolved finding", ["unresolved"]);
				text(f.unresolved, "unresolved reason");
			}
		}
		for (const [index, v] of Object.entries(indexed(adj.unverified, reply?.unverified.length ?? 0, "unverified"))) {
			const u = fields(v, "verification match", ["same", "why"], ["atomsCheck"]);
			text(u.why, "verification reason");
			if (strings(u.same, "requirements").some((id) => !source.verification.some((e) => e.id === id)))
				throw new Error("requirement id is outside packet");
			if (
				u.atomsCheck !== undefined &&
				(u.atomsCheck !== true ||
					!source.atomsCheck ||
					!reply?.unverified[Number(index)].requirement.includes(source.atomsCheck))
			)
				throw new Error("atoms link must quote its source Check line");
		}
	}
	const inspections = list(a.inspections, "inspections").map((v) => {
		const i = fields(v, "inspection", ["phase", "scoreDigest", "reference"]);
		if (!["pilot", "controls"].includes(i.phase as string) || !/^[a-f0-9]{64}$/.test(String(i.scoreDigest)))
			throw new Error("invalid inspection");
		text(i.reference, "inspection reference");
		return i;
	});
	if (new Set(inspections.map((i) => i.phase)).size !== inspections.length)
		throw new Error("duplicate phase inspections");
	return value as Adjudications;
}
interface Repeat {
	repetition: number;
	slot: string;
	call: string | null;
	valid: boolean;
	detail: string | null;
	findings: Finding[];
	unverified: Extract<ParsedReply, { ok: true }>["unverified"];
	verdict: string | null;
	blocking: boolean | null;
	acceptancePending: boolean | null;
	covered: string[];
	atoms: boolean;
	levels: Record<string, Level[]>;
	missed: string[];
	unmatched: number[];
	consultationCost: number;
	links: CallAdjudication | null;
}
export interface Cell {
	packet: string;
	task: string;
	arm: Arm;
	kind: PreparedPacket["kind"];
	role: "case" | "agreement" | "atoms" | "seed";
	complete: boolean;
	blocking: boolean | null;
	blockingAgreement: boolean | null;
	verificationPass: boolean | null;
	joint: boolean | null;
	required: { id: string; level: Level; votes: number; pass: boolean }[];
	severityPass: boolean;
	atomsPass: boolean | null;
	repeats: Repeat[];
	flipFraction: number | null;
	coverageVariation: Record<string, number>;
	severityVariation: Record<string, Record<Level, number>>;
	noMajority: number;
}
type Confusion = Record<Level, Record<Level, number>>;
function confusion(): Confusion {
	return { P1: { P1: 0, P2: 0, P3: 0 }, P2: { P1: 0, P2: 0, P3: 0 }, P3: { P1: 0, P2: 0, P3: 0 } };
}
interface PhaseScore {
	digest: string;
	usable: boolean;
	inspected: boolean;
	reference: string | null;
	completed: number;
	planned: number;
}
export interface ReplayReport {
	schema: 1;
	calls: CallRecord[];
	corpusDigest: string;
	verdict: "passed" | "failed" | "incomplete" | "provisional";
	agreement: Record<Arm, { numerator: number; denominator: number }>;
	verification: { numerator: number; denominator: number };
	joint: { numerator: number; denominator: number };
	nonemptyE: { numerator: number; denominator: number };
	groups: { cases: { numerator: number; denominator: number }; agreement: { numerator: number; denominator: number } };
	severityPass: boolean;
	atomsPass: boolean;
	cells: Cell[];
	seeds: Cell[];
	confusion: Record<"historical" | "constructed", Record<Arm, Confusion>>;
	missed: { packet: string; arm: Arm; repetition: number; defect: string }[];
	unmatched: { packet: string; arm: Arm; repetition: number; index: number }[];
	consultationCost: number;
	incomplete: number;
	disputes: string[];
	spend: { catalog: number; providerIncrease: number; conservative: number };
	stops: Record<string, number>;
	lastStop: string | null;
	reads: { call: string; audit: CallRecord["reads"] }[];
	phases: Record<"pilot" | "controls", PhaseScore>;
	limitations: string[];
}
function repeat(p: PreparedPacket, slot: Slot, calls: CallRecord[], a: Adjudications): Repeat {
	const candidates = calls.filter((c) => c.slot === slot.id);
	const call = candidates.at(-1) ?? null;
	const reply = call?.reply?.ok ? call.reply : null;
	const adj = call ? (a.calls[call.id] ?? null) : null;
	const unresolved = adj && Object.values(adj.findings).some((d) => "unresolved" in d);
	const unread = call?.reads.some((r) => r.outside && !r.known) && !adj?.readDisposition;
	const valid = !!(
		call?.endedAt &&
		call.promptedAt &&
		call.result?.stop === "settled" &&
		!call.failure &&
		call.result.exit.code === 0 &&
		!call.result.exit.signal &&
		!call.result.exit.timedOut &&
		!call.result.exit.error &&
		!call.result.exit.stopError &&
		!call.result.exit.leftover &&
		reply &&
		adj &&
		!unresolved &&
		!unread
	);
	const blocking = reply ? reply.findings.some((f) => isBlocking(f.severity)) : null;
	const levels = Object.fromEntries(p.expected.map((d) => [d.id, [] as Level[]]));
	const unmatched: number[] = [];
	const covered = new Set<string>();
	let consultationCost = 0;
	if (reply && adj) {
		for (const [index, match] of Object.entries(adj.findings)) {
			if ("defects" in match)
				for (const id of match.defects) {
					const level = reply.findings[Number(index)].severity;
					if (!levels[id].includes(level)) levels[id].push(level);
				}
			else unmatched.push(Number(index));
		}
		for (const link of Object.values(adj.unverified)) {
			for (const id of link.same) covered.add(id);
			if (!link.same.length && !link.atomsCheck) consultationCost++;
		}
	}
	const acceptancePending = reply ? reply.unverified.length > 0 && !blocking : null;
	const atoms = !!(
		valid &&
		acceptancePending &&
		adj &&
		Object.values(adj.unverified).some((l) => l.atomsCheck) &&
		!Object.values(adj.findings).some((d) => "proofGap" in d)
	);
	return {
		repetition: slot.repetition,
		slot: slot.id,
		call: call?.id ?? null,
		valid,
		detail: valid
			? null
			: (call?.failure ??
				(unresolved
					? "unresolved semantic/ground-truth dispute"
					: unread
						? "unexpected outside reads need inspection"
						: !adj
							? "not adjudicated"
							: "incomplete/malformed/runtime failure")),
		findings: reply?.findings ?? [],
		unverified: reply?.unverified ?? [],
		verdict: reply?.verdict ?? null,
		blocking,
		acceptancePending,
		covered: [...covered].sort(),
		atoms,
		levels,
		missed: p.expected.filter((d) => !levels[d.id].length).map((d) => d.id),
		unmatched,
		consultationCost,
		links: adj,
	};
}
function callIdentity(c: CallRecord): unknown {
	const { reservedAt: _reserved, startedAt: _started, promptedAt: _prompted, endedAt: _ended, ...identity } = c;
	return { ...identity, started: c.startedAt !== null, prompted: c.promptedAt !== null, ended: c.endedAt !== null };
}
export function scoreReplay(
	corpus: Corpus,
	slots: Slot[],
	calls: CallRecord[],
	adjudications: Adjudications,
	{ atoms, cases, caseTask, clean }: Pick<ReplayDefinition, "atoms" | "cases" | "caseTask" | "clean">,
): ReplayReport {
	readAdjudications(adjudications, corpus, calls);
	const cells: Cell[] = [];
	const matrices = {
		historical: { original: confusion(), revised: confusion() },
		constructed: { original: confusion(), revised: confusion() },
	};
	const missed: ReplayReport["missed"] = [];
	const unmatched: ReplayReport["unmatched"] = [];
	for (const p of corpus.packets)
		for (const arm of ["original", "revised"] as const) {
			const repetitions = ([1, 2, 3] as const).map((repetition) => {
				const found = slots.filter((s) => s.packet === p.id && s.arm === arm && s.repetition === repetition);
				if (found.length !== 1) throw new Error("missing/duplicate planned slot");
				return repeat(p, found[0], calls, adjudications);
			});
			const complete = repetitions.every((r) => r.valid);
			const votes = (f: (r: Repeat) => boolean) => repetitions.filter((r) => r.valid && f(r)).length;
			const yes = votes((r) => r.blocking === true);
			const no = votes((r) => r.blocking === false);
			const blocking = yes >= 2 ? true : no >= 2 ? false : null;
			const role =
				p.kind === "constructed-control"
					? "seed"
					: atoms.includes(p.id)
						? "atoms"
						: cases.includes(p.id) || p.task === caseTask
							? "case"
							: "agreement";
			const blockingAgreement = p.mergeable === null ? null : complete && blocking === !p.mergeable;
			const coverageVariation = Object.fromEntries(
				p.verification.map((e) => [e.id, votes((r) => r.covered.includes(e.id))]),
			);
			const verificationPass =
				arm === "original" ? null : complete && Object.values(coverageVariation).every((n) => n >= 2);
			const required = Object.entries(p.required).map(([id, level]) => ({
				id,
				level,
				votes: votes((r) => r.levels[id]?.includes(level) ?? false),
				pass: complete && votes((r) => r.levels[id]?.includes(level) ?? false) >= 2,
			}));
			const severityPass =
				complete &&
				required.every((d) => d.pass) &&
				(!(p.id === clean || Object.values(p.required).includes("P3")) || blocking === false);
			const severityVariation = Object.fromEntries(
				p.expected.map((d) => [
					d.id,
					Object.fromEntries(LEVELS.map((l) => [l, votes((r) => r.levels[d.id].includes(l))])) as Record<Level, number>,
				]),
			);
			for (const r of repetitions) {
				for (const defect of r.missed) missed.push({ packet: p.id, arm, repetition: r.repetition, defect });
				for (const index of r.unmatched) unmatched.push({ packet: p.id, arm, repetition: r.repetition, index });
				for (const defect of p.expected)
					for (const level of r.levels[defect.id])
						matrices[p.kind === "frozen" ? "historical" : "constructed"][arm][defect.level][level]++;
			}
			cells.push({
				packet: p.id,
				task: p.task,
				arm,
				kind: p.kind,
				role,
				complete,
				blocking,
				blockingAgreement,
				verificationPass,
				joint: arm === "original" ? null : !!blockingAgreement && !!verificationPass,
				required,
				severityPass,
				atomsPass: role === "atoms" && arm === "revised" ? complete && votes((r) => r.atoms) >= 2 : null,
				repeats: repetitions,
				flipFraction:
					complete && blocking !== null ? repetitions.filter((r) => r.blocking !== blocking).length / 3 : null,
				coverageVariation,
				severityVariation,
				noMajority: Object.values(severityVariation).filter(
					(v) => Math.max(...Object.values(v)) < 2 && Object.values(v).some((n) => n > 0),
				).length,
			});
		}
	const revised = cells.filter((c) => c.arm === "revised");
	const judged = (arm: Arm) =>
		cells.filter((c) => c.arm === arm && corpus.packets.find((p) => p.id === c.packet)?.mergeable !== null);
	const count = (numerator: number, denominator: number) => ({ numerator, denominator });
	const agreement = {
		original: count(judged("original").filter((c) => c.blockingAgreement).length, 24),
		revised: count(judged("revised").filter((c) => c.blockingAgreement).length, 24),
	};
	const verification = count(judged("revised").filter((c) => c.verificationPass).length, 24);
	const joint = count(judged("revised").filter((c) => c.joint).length, 24);
	const nonemptyE = count(
		judged("revised").filter(
			(c) => c.verificationPass && corpus.packets.find((p) => p.id === c.packet)?.verification.length,
		).length,
		8,
	);
	const groups = {
		cases: count(revised.filter((c) => c.role === "case" && c.joint).length, 6),
		agreement: count(revised.filter((c) => c.role === "agreement" && c.joint).length, 18),
	};
	const severityPass = revised.filter((c) => c.required.length || c.packet === clean).every((c) => c.severityPass);
	const atomsPass =
		revised.filter((c) => c.role === "atoms").length === 2 &&
		revised.filter((c) => c.role === "atoms").every((c) => c.atomsPass);
	const incomplete = cells.flatMap((c) => c.repeats).filter((r) => !r.valid).length;
	const disputes = cells
		.flatMap((c) => c.repeats)
		.flatMap((r) =>
			r.links ? Object.values(r.links.findings).flatMap((d) => ("unresolved" in d ? [d.unresolved] : [])) : [],
		);
	const phases = {} as ReplayReport["phases"];
	for (const phase of ["pilot", "controls"] as const) {
		const planned = slots.filter((s) => s.phase === phase);
		const outcomes = cells.flatMap((c) => c.repeats).filter((r) => planned.some((s) => s.id === r.slot));
		const callIds = new Set(calls.filter((c) => planned.some((s) => s.id === c.slot)).map((c) => c.id));
		const digest = replayDigest({
			corpus: replayDigest(corpus),
			phase,
			slots: planned,
			calls: calls.filter((c) => callIds.has(c.id)).map(callIdentity),
			adjudications: Object.fromEntries(Object.entries(adjudications.calls).filter(([id]) => callIds.has(id))),
			outcomes,
		});
		const inspection = adjudications.inspections.find((i) => i.phase === phase);
		if (inspection && inspection.scoreDigest !== digest) throw new Error(`stale inspection for ${phase}`);
		phases[phase] = {
			digest,
			usable: planned.length > 0 && outcomes.every((r) => r.valid),
			inspected: !!inspection,
			reference: inspection?.reference ?? null,
			completed: outcomes.filter((r) => r.valid).length,
			planned: planned.length,
		};
	}
	const launchedInvalid = cells.flatMap((c) => c.repeats).some((r) => r.call !== null && !r.valid);
	const verdict = incomplete
		? calls.length > 0 && !launchedInvalid && !disputes.length
			? "provisional"
			: "incomplete"
		: joint.numerator === 24 && severityPass && atomsPass
			? "passed"
			: "failed";
	const catalog = calls.reduce((total, c) => total + c.charge, 0);
	const provider = calls.flatMap((c) => [c.providerBefore, c.providerAfter]).filter((v): v is number => v !== null);
	const providerIncrease = provider.length ? Math.max(...provider) - Math.min(...provider) : 0;
	const stops: Record<string, number> = {};
	for (const c of calls) {
		const stop = c.result?.stop ?? "incomplete";
		stops[stop] = (stops[stop] ?? 0) + 1;
	}
	return {
		schema: 1,
		calls,
		corpusDigest: replayDigest(corpus),
		verdict,
		agreement,
		verification,
		joint,
		nonemptyE,
		groups,
		severityPass,
		atomsPass,
		cells: cells.filter((c) => c.kind === "frozen"),
		seeds: cells.filter((c) => c.kind === "constructed-control"),
		confusion: matrices,
		missed,
		unmatched,
		consultationCost: cells.flatMap((c) => c.repeats).reduce((n, r) => n + r.consultationCost, 0),
		incomplete,
		disputes,
		spend: { catalog, providerIncrease, conservative: Math.max(catalog, providerIncrease) },
		stops,
		lastStop: null,
		reads: calls.filter((c) => c.reads.length).map((c) => ({ call: c.id, audit: c.reads })),
		phases,
		limitations: [
			"Small correlated calibration corpus; no statistical significance or held-out validation.",
			"Constructed controls carry retained test/documentation hints and measure grading with hints.",
			"Read tools are not confined. Stable current external files are not historical proof.",
			"Pilot outcomes are provisional until all three planned repetitions are complete.",
		],
	};
}
export function renderReplay(r: ReplayReport): string {
	const lines = [
		`# Reviewer replay calibration: ${r.verdict}`,
		`Corpus: ${r.corpusDigest}`,
		"| Measure | Original | Revised |",
		"| --- | ---: | ---: |",
		`| Defect agreement | ${r.agreement.original.numerator}/24 | ${r.agreement.revised.numerator}/24 |`,
		`| Verification agreement | n/a | ${r.verification.numerator}/24 |`,
		`| Joint agreement | n/a | ${r.joint.numerator}/24 |`,
		`| Nonempty E | n/a | ${r.nonemptyE.numerator}/8 |`,
		`| Six correlated cases | n/a | ${r.groups.cases.numerator}/6 |`,
		`| Agreement controls | n/a | ${r.groups.agreement.numerator}/18 |`,
		`Required severity: ${r.severityPass ? "pass" : "fail/pending"}. Atoms: ${r.atomsPass ? "pass" : "fail/pending"}. Incomplete replies: ${r.incomplete}.`,
		`Conservative spending: USD ${r.spend.conservative.toFixed(4)}; consultation items outside E: ${r.consultationCost}.`,
		`Operational stop: ${r.lastStop ?? "none"}.`,
		"## Cells and variation",
		"| Packet | Arm | Complete | Blocker | E | Exact levels | Flip fraction | No majority |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const c of r.cells)
		lines.push(
			`| ${c.packet} | ${c.arm} | ${c.complete} | ${c.blocking} | ${c.verificationPass} | ${c.required.map((d) => `${d.id}=${d.level}: ${d.votes}/3`).join("; ")} | ${c.flipFraction ?? "n/a"} | ${c.noMajority} |`,
		);
	lines.push(
		"## Constructed controls (outside frozen agreement denominator)",
		"| Control | Arm | Complete | Required raw level |",
		"| --- | --- | --- | --- |",
	);
	for (const c of r.seeds)
		lines.push(
			`| ${c.packet} | ${c.arm} | ${c.complete} | ${c.required.map((d) => `${d.level}: ${d.votes}/3`).join("; ")} |`,
		);
	lines.push(
		"## Confusion, misses and unmatched findings",
		`Historical: ${JSON.stringify(r.confusion.historical)}`,
		`Constructed: ${JSON.stringify(r.confusion.constructed)}`,
		`Missed links: ${r.missed.length}; unmatched findings: ${r.unmatched.length}.`,
		"Full raw per-repeat findings, semantic links, E/severity variation, reads and stop counts are in the structured JSON report.",
		"## Inspection gates",
	);
	for (const [phase, gate] of Object.entries(r.phases))
		lines.push(
			`${phase}: ${gate.completed}/${gate.planned}; usable=${gate.usable}; inspected=${gate.inspected}; score digest ${gate.digest}`,
		);
	lines.push("## Limits", ...r.limitations, ...r.disputes.map((d) => `Unresolved: ${d}`));
	return `${lines.join("\n\n")}\n`;
}
