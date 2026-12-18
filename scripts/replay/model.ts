import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { SessionResult } from "../../src/runtime/index.ts";
import type { Level } from "../../src/severity.ts";
import { type Where, fields, list, object, oneOf, text, where } from "../pilot/scoring.ts";

export type Arm = "original" | "revised";
export type Phase = "pilot" | "controls" | "full";
export const MODEL = "openrouter/openai/gpt-6.1-sol";
export const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
export interface ExpectedDefect {
	id: string;
	level: Level;
	status: "confirmed" | "uncertain";
	summary: string;
	where: Where[];
	evidence: string;
}
export interface Requirement {
	id: string;
	quote: string;
	targets: string[];
	evidence: string;
}
export interface PreparedPacket {
	id: string;
	kind: "frozen" | "constructed-control";
	task: string;
	attempt: string;
	label: string | null;
	tree: { head: string; uncommittedDigest: string | null };
	branchPoint: string;
	sourceRevision: {
		recorded: { head: string; branchPoint: string };
		resolved: { head: string; branchPoint: string };
		remapped: { head: boolean; branchPoint: boolean };
	};
	digest: string;
	cwd: string;
	readFiles: Record<string, string | null>;
	historicalReads: string[];
	provenanceFiles: string[];
	prompts: Record<Arm, { path: string; sha256: string }>;
	mergeable: boolean | null;
	expected: ExpectedDefect[];
	required: Record<string, Level>;
	verification: Requirement[];
	atomsCheck: string | null;
}
export interface Corpus {
	schema: 1;
	id: string;
	packets: PreparedPacket[];
	inputs: Record<string, string>;
	readFiles: Record<string, string | null>;
	code: Record<string, string>;
	runtime: { version: string; files: Record<string, string> };
}

export function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
	const fd = openSync(temporary, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(temporary, path);
	const parent = openSync(dirname(path), "r");
	try {
		fsyncSync(parent);
	} finally {
		closeSync(parent);
	}
}

export type ParsedReply =
	| {
			ok: true;
			findings: import("../../src/findings.ts").Finding[];
			unverified: import("../../src/findings.ts").Unverified[];
			verdict: string;
	  }
	| { ok: false; detail: string };
export interface Slot {
	id: string;
	packet: string;
	arm: Arm;
	repetition: 1 | 2 | 3;
	phase: Phase;
}
export interface ReadAudit {
	tool: string;
	requested: string | null;
	path: string;
	ok: boolean | null;
	hash: string | null;
	outside: boolean;
	known: boolean;
}
/** Stored completeness can be absent; worker-only diagnostics are not persisted by replay. */
export type StoredSessionResult = Omit<SessionResult, "usageComplete" | "assistantStopReason" | "assistantUpdates"> &
	Partial<Pick<SessionResult, "usageComplete" | "assistantStopReason" | "assistantUpdates">>;

export interface CallRecord {
	id: string;
	slot: string;
	replaces: string | null;
	reservedAt: string;
	startedAt: string | null;
	promptedAt: string | null;
	endedAt: string | null;
	promptHash: string;
	corpusDigest: string;
	runtimeDigest: string;
	rawFile: string | null;
	rawHash: string | null;
	reply: ParsedReply | null;
	// Records written before usage completeness was recorded have neither terminal field; none is inferred for them.
	result: StoredSessionResult | null;
	charge: number;
	providerBefore: number | null;
	providerAfter: number | null;
	reads: ReadAudit[];
	failure: string | null;
	systemHash: string | null;
	systemFile: string | null;
	argv: string[];
	sessionFile: string | null;
	sessionId: string | null;
	sessionHash: string | null;
}
export type FindingDisposition =
	| { defects: string[]; why: string }
	| { rejected: string }
	| { proofGap: true; why: string }
	| { unresolved: string };
export interface CallAdjudication {
	findings: Record<string, FindingDisposition>;
	unverified: Record<string, { same: string[]; why: string; atomsCheck?: true }>;
	readDisposition?: string;
}
export interface Adjudications {
	schema: 1;
	corpusDigest: string;
	at: string;
	drafted: string;
	calls: Record<string, CallAdjudication>;
	inspections: { phase: "pilot" | "controls"; scoreDigest: string; reference: string }[];
}

export interface Authorization {
	schema: 1;
	planCommit: string;
	approvalRef: string;
	approvedAt: string;
	corpusDigest: string;
	policyDigest: string;
	pilotUsd: number;
	totalUsd: number;
	perCall: Required<import("../../src/config.ts").Budget>;
	keyRef: string;
	keyCapUsd: number;
	keyApprovalRef: string;
	replacements: { failedCall: string; approvalRef: string }[];
}
export const LIMITS = { pilotUsd: 2, totalUsd: 10, perCall: { usd: 0.4, tokens: 300000, wallSeconds: 300 } };
export const SCHEDULE_SEED = 1165219004;

export function readCorpus(value: unknown): Corpus {
	const c = fields(value, "corpus", ["schema", "id", "packets", "inputs", "readFiles", "code", "runtime"]);
	if (c.schema !== 1) throw new Error("unsupported corpus schema");
	text(c.id, "corpus id");
	const hashes = (value: unknown, nullable = false) => {
		for (const [path, hash] of Object.entries(object(value, "file inventory"))) {
			if (!isAbsolute(path)) throw new Error("inventory path must be absolute");
			if (!(nullable && hash === null) && !(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)))
				throw new Error("invalid inventory hash");
		}
	};
	hashes(c.inputs);
	hashes(c.readFiles, true);
	const runtime = fields(c.runtime, "runtime", ["version", "files"]);
	text(runtime.version, "pi version");
	hashes(runtime.files);
	for (const [path, hash] of Object.entries(object(c.code, "code")))
		if (
			!/^(src\/|scripts\/(replay\/|pilot\/)|scripts\/replay.ts$|package(?:-lock)?\.json$)/.test(path) ||
			path.split("/").includes("..") ||
			typeof hash !== "string" ||
			!/^[a-f0-9]{64}$/.test(hash)
		)
			throw new Error("invalid code inventory");
	const ids = new Set<string>();
	for (const value of list(c.packets, "packets")) {
		const p = fields(value, "packet", [
			"id",
			"kind",
			"task",
			"attempt",
			"label",
			"tree",
			"branchPoint",
			"sourceRevision",
			"digest",
			"cwd",
			"readFiles",
			"historicalReads",
			"provenanceFiles",
			"prompts",
			"mergeable",
			"expected",
			"required",
			"verification",
			"atomsCheck",
		]);
		const id = text(p.id, "packet id");
		if (ids.has(id)) throw new Error("duplicate packet");
		ids.add(id);
		if (
			!["frozen", "constructed-control"].includes(String(p.kind)) ||
			!(p.mergeable === null || typeof p.mergeable === "boolean") ||
			!(p.label === null || typeof p.label === "string") ||
			!(p.atomsCheck === null || typeof p.atomsCheck === "string")
		)
			throw new Error("invalid packet metadata");
		for (const key of ["task", "attempt", "cwd"]) text(p[key], key);
		if (!isAbsolute(String(p.cwd))) throw new Error("packet cwd must be absolute");
		const tree = fields(p.tree, "tree", ["head", "uncommittedDigest"]);
		if (
			tree.uncommittedDigest !== null ||
			![tree.head, p.branchPoint].every((v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v)) ||
			typeof p.digest !== "string" ||
			!/^[a-f0-9]{64}$/.test(p.digest)
		)
			throw new Error("invalid committed packet revision");
		const revision = fields(p.sourceRevision, "source revision", ["recorded", "resolved", "remapped"]);
		const recorded = fields(revision.recorded, "recorded revision", ["head", "branchPoint"]);
		const resolved = fields(revision.resolved, "resolved revision", ["head", "branchPoint"]);
		const remapped = fields(revision.remapped, "remap decision", ["head", "branchPoint"]);
		for (const key of ["head", "branchPoint"])
			if (
				![recorded[key], resolved[key]].every((v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v)) ||
				remapped[key] !== (recorded[key] !== resolved[key])
			)
				throw new Error("invalid source revision provenance");
		if (p.kind === "frozen" && (resolved.head !== tree.head || resolved.branchPoint !== p.branchPoint))
			throw new Error("packet differs from resolved source revision");
		hashes(p.readFiles, true);
		for (const key of ["historicalReads", "provenanceFiles"])
			for (const path of list(p[key], key))
				if (typeof path !== "string" || !isAbsolute(path) || !Object.hasOwn(object(p.readFiles, "read files"), path))
					throw new Error("read provenance is not in the frozen inventory");
		const prompts = fields(p.prompts, "prompts", ["original", "revised"]);
		for (const value of Object.values(prompts)) {
			const prompt = fields(value, "prompt", ["path", "sha256"]);
			if (
				typeof prompt.path !== "string" ||
				!isAbsolute(prompt.path) ||
				typeof prompt.sha256 !== "string" ||
				!/^[a-f0-9]{64}$/.test(prompt.sha256)
			)
				throw new Error("invalid prompt reference");
		}
		const expected = list(p.expected, "expected defects").map((value) => {
			const d = fields(value, "expected defect", ["id", "level", "status", "summary", "where", "evidence"]);
			text(d.id, "defect id");
			oneOf(d.level, ["P1", "P2", "P3"], "level");
			oneOf(d.status, ["confirmed", "uncertain"], "status");
			text(d.summary, "summary");
			text(d.evidence, "evidence");
			where(d.where, "where");
			return d;
		});
		if (new Set(expected.map((d) => d.id)).size !== expected.length) throw new Error("duplicate expected id");
		for (const [id, level] of Object.entries(object(p.required, "required levels")))
			if (!expected.some((d) => d.id === id && d.level === level && d.status === "confirmed"))
				throw new Error("invalid required defect");
		const verification = list(p.verification, "verification").map((value) => {
			const e = fields(value, "requirement", ["id", "quote", "targets", "evidence"]);
			text(e.id, "requirement id");
			text(e.quote, "quote");
			text(e.evidence, "evidence");
			for (const t of list(e.targets, "targets")) text(t, "target");
			return e;
		});
		if (new Set(verification.map((e) => e.id)).size !== verification.length)
			throw new Error("duplicate requirement id");
	}
	if (
		ids.size !== 28 ||
		(c.packets as PreparedPacket[]).filter((p) => p.kind === "frozen").length !== 26 ||
		!["ena-short-list", "default-timeout"].every((id) =>
			(c.packets as PreparedPacket[]).some((p) => p.kind === "constructed-control" && p.id === id),
		)
	)
		throw new Error("corpus must contain 26 frozen packets and two controls");
	return value as Corpus;
}
