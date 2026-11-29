import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { prepareAgentDir, readCredentialEnv } from "../../src/agent-dir.ts";
import {
	type Budget,
	type ModelPolicy,
	type Policy,
	type SecretCredential,
	secretCredential,
} from "../../src/config.ts";
import { EventLog } from "../../src/events.ts";
import { ulid } from "../../src/ids.ts";
import { type LockHandle, tryLock } from "../../src/lock.ts";
import { REVIEW_TOOLS } from "../../src/runtime/index.ts";
import { PiSession, piArgv, raceDeadline } from "../../src/runtime/index.ts";
import { dollarStopArmed, modelMismatch, runSession, stopUnprompted } from "../../src/runtime/index.ts";
import { type Running, type Spawner, startInScope } from "../../src/scopes.ts";
import { digestFiles } from "../../src/userfiles.ts";
import { fields, list, object, text } from "../pilot/scoring.ts";
import type { ReplayDefinition } from "./definition.ts";
import {
	type Adjudications,
	type Authorization,
	type CallRecord,
	type Corpus,
	LIMITS,
	MODEL,
	type Phase,
	type ReadAudit,
	SCHEDULE_SEED,
	type Slot,
	atomicWrite,
	sha,
} from "./model.ts";
import { readAdjudications, readReply, replayDigest, scoreReplay } from "./scoring.ts";
export interface RunState {
	schema: 1;
	corpusDigest: string;
	policyDigest: string;
	authDigest: string;
	authorization: Authorization;
	baseline: number | null;
	providerHighWater: number | null;
	slots: Slot[];
	calls: CallRecord[];
	lastStop: string | null;
	pair: { slots: [string, string]; reservedUsd: number } | null;
	gates: Record<"pilot" | "controls", { scoreDigest: string; reference: string } | null>;
}
export interface ReplayRunDeps {
	definition: ReplayDefinition;
	directory: string;
	corpus: Corpus;
	authorization: Authorization;
	policy: Policy;
	spawner: Spawner;
	pi: string;
	env: Record<string, string>;
	privatePaths: string[];
	lock?: LockHandle;
	credentialEnv?: Record<string, string>;
	signal?: AbortSignal;
	graceMs?: number;
	verifyCorpus(): Promise<void>;
	usage(): Promise<number>;
	reap(id: string): Promise<void>;
	now(): Date;
	adjudications(): Adjudications;
	onReport?(state: RunState): Promise<void>;
}
/** The pilot includes the listed first repetitions and a second repetition of its third packet. */
export function schedule(corpus: Corpus, seed: number, pilot: readonly string[]): Slot[] {
	if (!Number.isInteger(seed)) throw new Error("schedule seed must be an integer");
	const pairs = corpus.packets
		.toSorted((a, b) => a.id.localeCompare(b.id))
		.flatMap((p) =>
			([1, 2, 3] as const).map((repetition) => ({
				packet: p.id,
				repetition,
				phase: (p.kind === "constructed-control" && repetition === 1
					? "controls"
					: p.kind === "frozen" && pilot.includes(p.id) && (repetition === 1 || (p.id === pilot[2] && repetition === 2))
						? "pilot"
						: "full") as Phase,
			})),
		);
	let rng = seed >>> 0;
	for (let i = pairs.length - 1; i > 0; i--) {
		rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
		const j = rng % (i + 1);
		[pairs[i], pairs[j]] = [pairs[j], pairs[i]];
	}
	const order = { pilot: 0, controls: 1, full: 2 };
	pairs.sort((a, b) => order[a.phase] - order[b.phase]);
	return pairs.flatMap((p, i) =>
		(i % 2 ? (["revised", "original"] as const) : (["original", "revised"] as const)).map((arm) => ({
			id: `${p.packet}:${arm}:${p.repetition}`,
			...p,
			arm,
		})),
	);
}
function positive(value: unknown, at: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
		throw new Error(`${at}: expected a finite positive ceiling`);
	return value;
}
function money(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
		throw new Error("invalid provider usage/money");
	return value;
}
export function reviewerPolicy(
	policy: Policy,
	corpus: Corpus,
	requested: Required<Budget>,
): { reviewer: ModelPolicy & { credential: SecretCredential }; budget: Required<Budget> } {
	const reviewers = policy.tasks.reviewers.filter((r) => r.id === MODEL);
	if (reviewers.length !== 1 || reviewers[0].subscription)
		throw new Error("exact metered reviewer required; no subscription configuration");
	const credential = secretCredential(reviewers[0], "replay's metered reviewer");
	for (const tool of REVIEW_TOOLS)
		if (!policy.tasks.tools.includes(tool)) throw new Error(`policy denies review tool ${tool}`);
	for (const p of corpus.packets)
		if (!policy.tasks.projects.includes(p.task.split("-")[0]))
			throw new Error(`policy denies source project ${p.task.split("-")[0]}`);
	const budget = Object.fromEntries(
		(["usd", "tokens", "wallSeconds"] as const).map((dim) => [
			dim,
			Math.min(
				positive(requested[dim], dim),
				positive(policy.tasks.reviewCeilings[dim], `policy ceiling dimension ${dim}`),
			),
		]),
	) as Required<Budget>;
	return { reviewer: { ...reviewers[0], credential }, budget };
}
export function readAuthorization(value: unknown, corpus: Corpus, policy: Policy, planCommit: string): Authorization {
	const a = fields(value, "authorization", [
		"schema",
		"planCommit",
		"approvalRef",
		"approvedAt",
		"corpusDigest",
		"policyDigest",
		"pilotUsd",
		"totalUsd",
		"perCall",
		"keyRef",
		"keyCapUsd",
		"keyApprovalRef",
		"replacements",
	]);
	if (
		a.schema !== 1 ||
		a.planCommit !== planCommit ||
		a.corpusDigest !== replayDigest(corpus) ||
		a.policyDigest !== policy.digest
	)
		throw new Error("authorization plan/input digest mismatch");
	for (const key of ["approvalRef", "keyApprovalRef"]) text(a[key], key);
	if (new Date(text(a.approvedAt, "approval timestamp")).toISOString() !== a.approvedAt)
		throw new Error("invalid approval timestamp");
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(text(a.keyRef, "opaque key reference")))
		throw new Error("keyRef must be opaque");
	if (
		positive(a.pilotUsd, "pilotUsd") > LIMITS.pilotUsd ||
		positive(a.totalUsd, "totalUsd") > LIMITS.totalUsd ||
		positive(a.keyCapUsd, "keyCapUsd") > LIMITS.totalUsd ||
		Number(a.pilotUsd) > Number(a.totalUsd)
	)
		throw new Error("authorization exceeds approved spending limits");
	const budget = fields(a.perCall, "per-call ceilings", ["usd", "tokens", "wallSeconds"]);
	for (const dim of ["usd", "tokens", "wallSeconds"] as const)
		if (positive(budget[dim], dim) > LIMITS.perCall[dim]) throw new Error("per-call ceiling exceeds approval");
	if (!Number.isInteger(budget.tokens)) throw new Error("token ceiling must be an integer");
	const replacementIds = list(a.replacements, "replacement approvals").map((v) => {
		const r = fields(v, "replacement", ["failedCall", "approvalRef"]);
		text(r.approvalRef, "replacement approval");
		return text(r.failedCall, "failed call");
	});
	if (new Set(replacementIds).size !== replacementIds.length) throw new Error("duplicate replacement approval");
	return value as Authorization;
}
function spent(state: RunState, usage: number): number {
	return Math.max(
		state.calls.reduce((n, c) => n + c.charge, 0),
		usage - (state.baseline ?? usage),
	);
}
export function admitPair(
	state: RunState,
	slots: [Slot, Slot],
	auth: Authorization,
	usage: number,
): { ok: boolean; spent: number; need: number; detail: string } {
	money(usage);
	const total = spent(state, usage);
	const need = 2 * auth.perCall.usd;
	const pilot = Math.max(
		state.calls
			.filter((c) => state.slots.find((s) => s.id === c.slot)?.phase === "pilot")
			.reduce((n, c) => n + c.charge, 0),
		usage - (state.baseline ?? usage),
	);
	const ok =
		(state.providerHighWater === null || usage >= state.providerHighWater) &&
		total + need <= auth.totalUsd + 1e-9 &&
		(!(slots[0].phase === "pilot") || pilot + need <= auth.pilotUsd + 1e-9);
	return {
		ok,
		spent: total,
		need,
		detail: ok ? "pair reserved" : "provider usage fell or pair reserve exceeds phase/total spending ceiling",
	};
}
function save(deps: ReplayRunDeps, state: RunState): void {
	atomicWrite(join(deps.directory, "run.json"), `${JSON.stringify(state, null, 2)}\n`);
}
function authBase(a: Authorization): unknown {
	return { ...a, replacements: [] };
}
export function readRunState(
	value: unknown,
	deps: Pick<ReplayRunDeps, "directory" | "corpus" | "policy" | "authorization" | "definition">,
): RunState {
	const s = fields(value, "run state", [
		"schema",
		"corpusDigest",
		"policyDigest",
		"authDigest",
		"authorization",
		"baseline",
		"providerHighWater",
		"slots",
		"calls",
		"lastStop",
		"pair",
		"gates",
	]);
	if (s.schema !== 1 || s.corpusDigest !== replayDigest(deps.corpus) || s.policyDigest !== deps.policy.digest)
		throw new Error("run input identity changed; preserve this ledger and explicitly disposition a new revision");
	const prior = readAuthorization(s.authorization, deps.corpus, deps.policy, deps.definition.planCommit);
	if (
		s.authDigest !== replayDigest(prior) ||
		replayDigest(authBase(prior)) !== replayDigest(authBase(deps.authorization)) ||
		prior.replacements.some(
			(r) =>
				!deps.authorization.replacements.some((n) => n.failedCall === r.failedCall && n.approvalRef === r.approvalRef),
		)
	)
		throw new Error("authorization changed or replacement approval removed");
	if (s.baseline !== null) money(s.baseline);
	if (s.providerHighWater !== null) money(s.providerHighWater);
	if (s.baseline !== null && (s.providerHighWater === null || Number(s.providerHighWater) < Number(s.baseline)))
		throw new Error("provider high-water fell");
	if (replayDigest(s.slots) !== replayDigest(schedule(deps.corpus, SCHEDULE_SEED, deps.definition.pilot)))
		throw new Error("frozen schedule changed");
	const calls = list(s.calls, "calls") as CallRecord[];
	if (calls.length && s.baseline === null) throw new Error("called run is missing its provider baseline");
	for (const c of calls) {
		fields(c, "call", [
			"id",
			"slot",
			"replaces",
			"reservedAt",
			"startedAt",
			"promptedAt",
			"endedAt",
			"promptHash",
			"corpusDigest",
			"runtimeDigest",
			"rawFile",
			"rawHash",
			"reply",
			"result",
			"charge",
			"providerBefore",
			"providerAfter",
			"reads",
			"failure",
			"systemHash",
			"systemFile",
			"argv",
			"sessionFile",
			"sessionId",
			"sessionHash",
		]);
		if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(c.id)) throw new Error("invalid replay call id");
		text(c.reservedAt, "reservation timestamp");
		for (const date of [c.reservedAt, c.startedAt, c.promptedAt, c.endedAt])
			if (date !== null && (typeof date !== "string" || new Date(date).toISOString() !== date))
				throw new Error("invalid call timestamp");
		if (c.promptedAt !== null && c.startedAt === null) throw new Error("prompted call was never started");
		for (const value of [c.rawHash, c.systemHash, c.sessionHash])
			if (value !== null && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)))
				throw new Error("invalid call artifact hash");
		const directory = join(deps.directory, "calls", c.id);
		for (const [path, expected] of [
			[c.rawFile, join(directory, "reply.md")],
			[c.systemFile, join(directory, "system.json")],
		] as const)
			if (path !== null && (path !== expected || realpathSync(path) !== path))
				throw new Error("call artifact path changed");
		if (
			c.sessionFile !== null &&
			(!c.sessionFile.startsWith(`${directory}/sessions/`) ||
				resolve(c.sessionFile) !== c.sessionFile ||
				realpathSync(c.sessionFile) !== c.sessionFile)
		)
			throw new Error("invalid call session path");
		if (c.sessionId !== null) text(c.sessionId, "session id");
		if (c.failure !== null) text(c.failure, "failure");
		for (const v of list(c.argv, "argv")) text(v, "argv entry");
		if (c.rawFile !== null && sha(readFileSync(c.rawFile)) !== c.rawHash) throw new Error("raw reply identity changed");
		if (c.systemFile !== null && replayDigest(JSON.parse(readFileSync(c.systemFile, "utf8"))) !== c.systemHash)
			throw new Error("system context identity changed");
		if (c.sessionHash !== null && (!c.sessionFile || sha(readFileSync(c.sessionFile)) !== c.sessionHash))
			throw new Error("session identity changed");
		if (c.reply !== null) {
			if (c.reply.ok === true) {
				fields(c.reply, "parsed reply", ["ok", "findings", "unverified", "verdict"]);
				if (typeof c.reply.verdict !== "string") throw new Error("invalid verdict");
				for (const finding of list(c.reply.findings, "findings")) {
					const f = fields(finding, "stored finding", ["severity", "file", "line", "summary", "fix"]);
					if (
						!["P1", "P2", "P3"].includes(String(f.severity)) ||
						!(f.line === null || Number.isInteger(f.line)) ||
						[f.file, f.summary, f.fix].some((v) => typeof v !== "string")
					)
						throw new Error("invalid stored finding level/shape");
				}
				for (const item of list(c.reply.unverified, "unverified")) {
					const u = fields(item, "stored unverified", ["requirement", "evidence"]);
					text(u.requirement, "requirement");
					if (typeof u.evidence !== "string") throw new Error("invalid evidence");
				}
			} else {
				fields(c.reply, "parse failure", ["ok", "detail"]);
				if (c.reply.ok !== false) throw new Error("invalid parse result");
				text(c.reply.detail, "parse detail");
			}
			if (!c.rawFile) throw new Error("parsed reply has no raw artifact");
			const arm = c.slot.split(":")[1];
			if (
				(arm !== "original" && arm !== "revised") ||
				replayDigest(readReply(arm, readFileSync(c.rawFile, "utf8"))) !== replayDigest(c.reply)
			)
				throw new Error("stored parse differs from raw reply");
		}
		if (c.result) {
			const r = fields(
				c.result,
				"session result",
				["stop", "usage", "overshoot", "summary", "exit"],
				["detail", "usageComplete", "assistantStopReason"],
			);
			if (
				("usageComplete" in r && !(r.usageComplete === null || typeof r.usageComplete === "boolean")) ||
				("assistantStopReason" in r &&
					!(r.assistantStopReason === null || (typeof r.assistantStopReason === "string" && r.assistantStopReason)))
			)
				throw new Error("invalid session result completeness");
			const exit = fields(
				r.exit,
				"scope exit",
				["code", "signal", "timedOut", "stopped"],
				["error", "stopError", "leftover"],
			);
			if (
				![
					"settled",
					"limit:tokens",
					"limit:usd",
					"limit:wall",
					"limit:output",
					"usage-unavailable",
					"cancelled",
					"errored",
				].includes(c.result.stop) ||
				!(exit.code === null || Number.isInteger(exit.code)) ||
				!(exit.signal === null || typeof exit.signal === "string") ||
				typeof exit.timedOut !== "boolean" ||
				typeof exit.stopped !== "boolean" ||
				!(r.summary === null || typeof r.summary === "string")
			)
				throw new Error("invalid session result/exit");
			if (c.result.overshoot) {
				fields(c.result.overshoot, "overshoot", ["tokens", "usd"]);
				money(c.result.overshoot.tokens);
				money(c.result.overshoot.usd);
			}
			if (c.result.usage) {
				fields(c.result.usage, "usage", ["tokens", "usd"]);
				money(c.result.usage.tokens);
				if (c.result.usage.usd !== null) money(c.result.usage.usd);
			}
		}
		for (const v of list(c.reads, "reads")) {
			const r = fields(v, "read audit", ["tool", "requested", "path", "ok", "hash", "outside", "known"]);
			if (
				!REVIEW_TOOLS.includes(String(r.tool)) ||
				typeof r.path !== "string" ||
				!isAbsolute(r.path) ||
				!(r.requested === null || typeof r.requested === "string") ||
				!(r.ok === null || typeof r.ok === "boolean") ||
				typeof r.known !== "boolean" ||
				typeof r.outside !== "boolean" ||
				!(r.hash === null || (typeof r.hash === "string" && /^[a-f0-9]{64}$/.test(r.hash)))
			)
				throw new Error("invalid read audit");
		}
		const previous = calls
			.slice(0, calls.indexOf(c))
			.filter((p) => p.slot === c.slot)
			.at(-1);
		if (
			c.replaces !== (previous?.id ?? null) ||
			(previous && (successful(previous) || !prior.replacements.some((r) => r.failedCall === previous.id)))
		)
			throw new Error("invalid/unapproved call replacement chain");
	}
	readAdjudications(
		{
			schema: 1,
			corpusDigest: s.corpusDigest,
			at: "2026-10-22T00:00:00.000Z",
			drafted: "state validator",
			calls: {},
			inspections: [],
		},
		deps.corpus,
		calls,
	);
	if (s.lastStop !== null) text(s.lastStop, "last stop");
	const gates = fields(s.gates, "gates", ["pilot", "controls"]);
	for (const value of Object.values(gates))
		if (value !== null) {
			const g = fields(value, "score gate", ["scoreDigest", "reference"]);
			if (!/^[a-f0-9]{64}$/.test(String(g.scoreDigest))) throw new Error("invalid gate digest");
			text(g.reference, "inspection reference");
		}
	if (s.pair !== null) {
		const p = fields(s.pair, "pair reserve", ["slots", "reservedUsd"]);
		if (list(p.slots, "pair slots").length !== 2) throw new Error("invalid pair slots");
		money(p.reservedUsd);
	}
	return value as RunState;
}
// Only runPhase owns the state lock and may launch calls through this interface.
const active = new Map<string, { deps: ReplayRunDeps; state: RunState; lock: LockHandle }>();
async function usage(deps: ReplayRunDeps, state: RunState): Promise<number> {
	const value = money(await deps.usage());
	if (state.providerHighWater !== null && value < state.providerHighWater) throw new Error("provider usage fell");
	state.providerHighWater = value;
	save(deps, state);
	return value;
}
function successful(c: CallRecord): boolean {
	const exit = c.result?.exit;
	return !!(
		c.endedAt &&
		c.promptedAt &&
		c.reply?.ok &&
		c.result?.stop === "settled" &&
		!c.failure &&
		exit?.code === 0 &&
		!exit.signal &&
		!exit.timedOut &&
		!exit.error &&
		!exit.stopError &&
		!exit.leftover
	);
}
function sessionEvidence(
	path: string,
	cwd: string,
	historicalReads: string[],
	forbidden: string[],
	sessionId: string,
): { system: unknown; hash: string; reads: ReadAudit[] } {
	const entries = readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => object(JSON.parse(line), "session entry"));
	const headers = entries.filter((e) => e.type === "session");
	if (headers.length !== 1 || headers[0].id !== sessionId)
		throw new Error("persisted session id differs from reported state");
	const systems: unknown[] = [];
	const reads: ReadAudit[] = [];
	const realCwd = realpathSync(cwd);
	const contains = (parent: string, child: string) => {
		const r = relative(parent, child);
		return r === "" || (!r.startsWith(`..${sep}`) && r !== ".." && !isAbsolute(r));
	};
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = object(entry.message, "session message");
		if (message.role === "system") {
			const sections = object(message.sections, "persisted system sections");
			if ("project_context" in sections) throw new Error("unexpected system project context");
			const clean = { ...sections };
			if ("cwd" in clean) {
				if (clean.cwd !== `<cwd>\n${realCwd.replaceAll("\\", "/")}\n</cwd>`)
					throw new Error("unexpected system cwd metadata");
				clean.cwd = "<cwd>recorded separately</cwd>";
			}
			systems.push({
				content: message.content,
				sections: clean,
				...(message.toolsAdded ? { toolsAdded: message.toolsAdded } : {}),
				...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved } : {}),
			});
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const value of message.content) {
			const b = object(value, "assistant block");
			if (b.type !== "toolCall") continue;
			if (!REVIEW_TOOLS.includes(String(b.name))) throw new Error("unexpected reviewer tool");
			const args = object(b.arguments, "tool args");
			if (args.path !== undefined && typeof args.path !== "string") throw new Error("invalid read path");
			const requested = typeof args.path === "string" ? args.path : null;
			const target = resolve(cwd, requested ?? ".");
			const realTarget = existsSync(target) ? realpathSync(target) : resolve(realCwd, relative(cwd, target));
			if (forbidden.some((p) => contains(realTarget, p) || contains(p, realTarget)))
				throw new Error(
					"read touched private evidence or a credential path; comparability invalid, identity was not hashed",
				);
			const within = contains(realCwd, realTarget);
			const known =
				within || historicalReads.some((p) => (existsSync(p) ? realpathSync(p) : resolve(p)) === realTarget);
			const result =
				typeof b.id === "string"
					? (entries.find((e) => e.type === "message" && (e.message as Record<string, unknown>)?.toolCallId === b.id)
							?.message as Record<string, unknown> | undefined)
					: undefined;
			reads.push({
				tool: String(b.name),
				requested,
				path: target,
				ok: result ? result.isError !== true : null,
				hash: digestFiles([target])[target],
				outside: !within,
				known,
			});
		}
	}
	if (!systems.length) throw new Error("no persisted system context");
	return { system: systems, hash: replayDigest(systems), reads };
}
export async function executeCall(slot: Slot, deps: ReplayRunDeps): Promise<CallRecord> {
	const owner = active.get(deps.directory);
	if (!owner || owner.deps !== deps) throw new Error("executeCall requires the active replay state lock");
	const { state } = owner;
	const packet = deps.corpus.packets.find((p) => p.id === slot.packet);
	if (!packet) throw new Error("unknown packet");
	await deps.verifyCorpus();
	for (const call of state.calls)
		for (const read of call.reads)
			if (digestFiles([read.path])[read.path] !== read.hash) throw new Error(`read target drift: ${read.path}`);
	const before = await usage(deps, state);
	const remaining = state.pair?.reservedUsd ?? deps.authorization.perCall.usd;
	if (
		spent(state, before) + remaining > deps.authorization.totalUsd + 1e-9 ||
		(slot.phase === "pilot" && spent(state, before) + remaining > deps.authorization.pilotUsd + 1e-9)
	)
		throw new Error("remaining pair exceeds spending ceiling");
	const prompt = readFileSync(packet.prompts[slot.arm].path, "utf8");
	if (sha(prompt) !== packet.prompts[slot.arm].sha256) throw new Error("prompt hash drift");
	const previous = state.calls.filter((c) => c.slot === slot.id).at(-1);
	if (previous && !deps.authorization.replacements.some((r) => r.failedCall === previous.id))
		throw new Error("replacement approval required");
	const id = ulid();
	const directory = join(deps.directory, "calls", id);
	mkdirSync(join(deps.directory, "calls"), { recursive: true, mode: 0o700 });
	mkdirSync(directory, { mode: 0o700 });
	const call: CallRecord = {
		id,
		slot: slot.id,
		replaces: previous?.id ?? null,
		reservedAt: deps.now().toISOString(),
		startedAt: null,
		promptedAt: null,
		endedAt: null,
		promptHash: packet.prompts[slot.arm].sha256,
		corpusDigest: state.corpusDigest,
		runtimeDigest: replayDigest(deps.corpus.runtime),
		rawFile: null,
		rawHash: null,
		reply: null,
		result: null,
		charge: deps.authorization.perCall.usd,
		providerBefore: before,
		providerAfter: null,
		reads: [],
		failure: null,
		systemHash: null,
		systemFile: null,
		argv: [],
		sessionFile: null,
		sessionId: null,
		sessionHash: null,
	};
	state.calls.push(call);
	save(deps, state);
	const lock = tryLock(join(directory, "lock"));
	if (!lock) throw new Error("new replay call lock occupied");
	let running: Running | undefined;
	try {
		const { reviewer, budget } = reviewerPolicy(deps.policy, deps.corpus, deps.authorization.perCall);
		const agentDir = join(directory, "agent");
		const credential = prepareAgentDir(agentDir, {
			globalInstructions: null,
			credential: reviewer.credential,
			provider: reviewer.provider,
		});
		if (
			deps.credentialEnv &&
			(Object.keys(deps.credentialEnv).length !== 1 ||
				deps.credentialEnv[reviewer.credential.env] !== credential.credentialEnv[reviewer.credential.env])
		)
			throw new Error("reviewer credential changed since provider accounting started");
		const sessionDir = join(directory, "sessions");
		mkdirSync(sessionDir);
		call.argv = piArgv({
			pi: deps.pi,
			provider: "openrouter",
			model: "openai/gpt-6.1-sol",
			thinking: "high",
			tools: REVIEW_TOOLS,
			sessionDir,
			extra: ["--no-mcp", "--no-context-files"],
		});
		const graceMs = deps.graceMs ?? 10000;
		call.startedAt = deps.now().toISOString();
		save(deps, state);
		running = startInScope(
			{ id, dir: directory, log: new EventLog(join(directory, "events.jsonl")), lock },
			deps.spawner,
			"review",
			{
				argv: call.argv,
				env: { ...deps.env, ...credential.credentialEnv, PI_CODING_AGENT_DIR: agentDir },
				cwd: packet.cwd,
				output: "pipe",
				signal: deps.signal,
				timeoutMs: budget.wallSeconds * 1000 + 2 * graceMs,
			},
		);
		const session = PiSession.attach(running);
		const ready = await raceDeadline(session.state(), graceMs);
		const reported = ready.kind === "value" && ready.value.success ? ready.value.data : null;
		const mismatch = modelMismatch(reported?.model, MODEL);
		const price = dollarStopArmed(reported?.model?.cost, reviewer.subscription);
		const failure = !reported
			? "pi state unavailable"
			: (mismatch ??
				(reported.thinkingLevel !== "high"
					? "reported thinking level is not high"
					: price !== true
						? "catalog pricing unavailable or unmetered"
						: null));
		if (!reported || failure) {
			const reason = failure ?? "pi state unavailable";
			const { assistantUpdates: _diagnostics, ...stored } = await stopUnprompted(session, reason);
			call.result = stored;
			call.failure = reason;
			call.charge = 0;
		} else {
			if (
				typeof reported.sessionFile !== "string" ||
				typeof reported.sessionId !== "string" ||
				!reported.sessionFile.startsWith(`${sessionDir}/`)
			)
				throw new Error("pi session identity unavailable/outside call directory");
			call.sessionFile = reported.sessionFile;
			call.sessionId = reported.sessionId;
			new EventLog(join(directory, "events.jsonl")).append("review-started", {
				model: MODEL,
				thinkingLevel: reported.thinkingLevel,
				sessionId: reported.sessionId,
				pricing: reported.model?.cost,
			});
			call.promptedAt = deps.now().toISOString();
			save(deps, state);
			const { assistantUpdates: _diagnostics, ...stored } = await runSession(
				session,
				prompt,
				{ tokens: budget.tokens, usd: budget.usd, usdEnforced: true, wallMs: budget.wallSeconds * 1000 },
				{ graceMs, signal: deps.signal },
			);
			call.result = stored;
			const rawFile = join(directory, "reply.md");
			const raw = call.result.summary ?? "";
			atomicWrite(rawFile, raw);
			call.rawFile = rawFile;
			call.rawHash = sha(raw);
			call.reply = readReply(slot.arm, call.result.summary);
			const exit = call.result.exit;
			call.failure =
				call.result.stop !== "settled"
					? `session stopped: ${call.result.stop}`
					: exit.code !== 0 || exit.signal || exit.timedOut || exit.error || exit.stopError || exit.leftover
						? "scope exit/cleanup failed"
						: !call.reply.ok
							? `reply malformed: ${call.reply.detail}`
							: null;
			call.charge =
				call.result.stop === "settled"
					? (call.result.usage?.usd ?? budget.usd)
					: Math.max(call.result.usage?.usd ?? 0, budget.usd);
			const evidence = sessionEvidence(
				call.sessionFile,
				packet.cwd,
				packet.historicalReads,
				[
					...deps.privatePaths,
					...Object.keys(deps.corpus.inputs),
					...deps.corpus.packets.flatMap((p) => [...p.provenanceFiles, ...Object.values(p.prompts).map((v) => v.path)]),
					...[
						"calls",
						"prepared.json",
						"corpus.json",
						"run.json",
						"adjudications.json",
						"report.json",
						"report.md",
						"credential-binding.json",
					].map((p) => join(deps.directory, p)),
					reviewer.credential.file,
				].map((p) => (existsSync(p) ? realpathSync(p) : resolve(p))),
				reported.sessionId,
			);
			call.reads = evidence.reads;
			call.systemHash = evidence.hash;
			const systemFile = join(directory, "system.json");
			atomicWrite(systemFile, `${JSON.stringify(evidence.system, null, 2)}\n`);
			call.systemFile = systemFile;
		}
	} catch (error) {
		call.failure = (error as Error).message;
		if (!call.promptedAt) call.charge = 0;
	} finally {
		try {
			if (running) {
				await running.stop();
				await running.done;
			}
			await deps.reap(id);
		} catch (error) {
			call.failure = `${call.failure ?? "cleanup"}; ${(error as Error).message}`;
		}
		try {
			call.providerAfter = await usage(deps, state);
		} catch (error) {
			if (call.promptedAt) call.charge = Math.max(call.charge, deps.authorization.perCall.usd);
			call.failure = `${call.failure ?? "provider accounting"}; ${(error as Error).message}`;
		}

		try {
			if (call.sessionFile && existsSync(call.sessionFile)) call.sessionHash = sha(readFileSync(call.sessionFile));
		} catch (error) {
			call.failure = `session identity: ${(error as Error).message}`;
		} finally {
			lock.release();
		}
		call.endedAt = deps.now().toISOString();
		if (state.pair) state.pair.reservedUsd = Math.max(0, state.pair.reservedUsd - deps.authorization.perCall.usd);
		save(deps, state);
	}
	return call;
}
export async function runPhase(phase: Phase, maxPairs: number, deps: ReplayRunDeps): Promise<RunState> {
	if (!Number.isInteger(maxPairs) || maxPairs < 1) throw new Error("max-pairs must be a positive integer");
	if (deps.lock && deps.lock.path !== join(deps.directory, "replay.lock")) throw new Error("wrong replay lock path");
	const lock = deps.lock ?? tryLock(join(deps.directory, "replay.lock"));
	if (!lock) throw new Error("replay state lock is held");
	let state: RunState | undefined;
	try {
		const auth = readAuthorization(deps.authorization, deps.corpus, deps.policy, deps.definition.planCommit);
		const admission = reviewerPolicy(deps.policy, deps.corpus, auth.perCall);
		if (replayDigest(admission.budget) !== replayDigest(auth.perCall))
			throw new Error("authorization must record the frozen policy-narrowed effective ceilings");
		const path = join(deps.directory, "run.json");
		const credentialEnv = readCredentialEnv(admission.reviewer.credential);
		if (deps.credentialEnv && replayDigest(deps.credentialEnv) !== replayDigest(credentialEnv))
			throw new Error("credential identity changed before accounting");
		const bindingPath = join(deps.directory, "credential-binding.json");
		const binding = { schema: 1, keyRef: auth.keyRef, digest: replayDigest(credentialEnv) };
		if (existsSync(bindingPath)) {
			const saved = fields(JSON.parse(readFileSync(bindingPath, "utf8")), "credential binding", [
				"schema",
				"keyRef",
				"digest",
			]);
			if (replayDigest(saved) !== replayDigest(binding))
				throw new Error("credential identity changed; preserve the ledger and obtain a new disposition");
		} else {
			if (existsSync(path)) throw new Error("existing run is missing its private credential identity binding");
			atomicWrite(bindingPath, `${JSON.stringify(binding)}\n`);
		}
		state = existsSync(path)
			? readRunState(JSON.parse(readFileSync(path, "utf8")), deps)
			: {
					schema: 1,
					corpusDigest: replayDigest(deps.corpus),
					policyDigest: deps.policy.digest,
					authDigest: replayDigest(auth),
					authorization: auth,
					baseline: null,
					providerHighWater: null,
					slots: schedule(deps.corpus, SCHEDULE_SEED, deps.definition.pilot),
					calls: [],
					lastStop: null,
					pair: null,
					gates: { pilot: null, controls: null },
				};
		state.authorization = auth;
		state.authDigest = replayDigest(auth);
		for (const call of state.calls) {
			await deps.reap(call.id);
			if (call.endedAt === null) {
				call.charge = call.promptedAt ? Math.max(call.charge, auth.perCall.usd) : 0;
				call.failure = "interrupted call reconciled; replacement approval required";
				call.endedAt = deps.now().toISOString();
				new EventLog(join(deps.directory, "calls", call.id, "events.jsonl")).append("replay-reconciled", {
					charge: call.charge,
					detail: call.failure,
				});
			}
		}
		save(deps, state);
		active.set(deps.directory, { deps, state, lock });
		const adj = readAdjudications(deps.adjudications(), deps.corpus, state.calls);
		for (const call of state.calls)
			if (call.reads.some((r) => r.outside && !r.known) && !adj.calls[call.id]?.readDisposition)
				throw new Error("outside read inspection required before further paid work");
		for (const gate of phase === "full"
			? (["pilot", "controls"] as const)
			: phase === "controls"
				? (["pilot"] as const)
				: []) {
			const report = scoreReplay(deps.corpus, state.slots, state.calls, adj, deps.definition);
			const required = report.phases[gate];
			if (!required.usable || !required.inspected || !required.reference)
				throw new Error(`${gate} must be scored and inspected before ${phase}`);
			state.gates[gate] = { scoreDigest: required.digest, reference: required.reference };
		}
		const target = phase === "full" ? state.slots : state.slots.filter((s) => s.phase === phase);
		let pairs = 0;
		state.lastStop = null;
		for (let i = 0; i < target.length && pairs < maxPairs; i += 2) {
			const pair = target.slice(i, i + 2) as [Slot, Slot];
			const pending = pair.filter((s) => {
				const latest = state?.calls.filter((c) => c.slot === s.id).at(-1);
				if (latest && !successful(latest) && !auth.replacements.some((r) => r.failedCall === latest.id))
					throw new Error(`replacement approval required for ${latest.id}`);
				return !latest || !successful(latest);
			});
			if (!pending.length) continue;
			if (deps.signal?.aborted) throw new Error("run cancelled before pair");
			const current = await usage(deps, state);
			if (state.baseline === null) {
				state.baseline = current;
				save(deps, state);
			}
			const reservation = admitPair(state, pair, auth, current);
			if (!reservation.ok) throw new Error(reservation.detail);
			state.pair = { slots: [pair[0].id, pair[1].id], reservedUsd: reservation.need };
			save(deps, state);
			if (pending.length === 1) state.pair.reservedUsd = auth.perCall.usd;
			for (const slot of pending) {
				const call = await executeCall(slot, deps);
				if (call.failure) throw new Error(call.failure);
				await deps.verifyCorpus();
				if (
					spent(state, state.providerHighWater ?? 0) > auth.totalUsd + 1e-9 ||
					(phase === "pilot" && spent(state, state.providerHighWater ?? 0) > auth.pilotUsd + 1e-9)
				)
					throw new Error("provider/catalog spending ceiling exceeded after call");
				if (call.reads.some((r) => r.outside && !r.known))
					throw new Error("unexpected outside read: inspection required");
				const other = pair.find((s) => s.arm !== slot.arm);
				const prior = state.calls.filter((c) => c.slot === other?.id && successful(c)).at(-1);
				if (prior && prior.systemHash !== call.systemHash) {
					call.failure = "pair system context differs";
					prior.failure = call.failure;
					throw new Error(call.failure);
				}
			}
			pairs++;
			state.pair = null;
			save(deps, state);
		}
		return state;
	} catch (error) {
		if (state) {
			state.lastStop = (error as Error).message;
			save(deps, state);
			if (/replacement approval|must be scored|outside read inspection/.test(state.lastStop)) throw error;
			return state;
		}
		throw error;
	} finally {
		try {
			if (state) {
				state.pair = null;
				save(deps, state);
				await deps.onReport?.(state);
			}
		} finally {
			active.delete(deps.directory);
			if (!deps.lock) lock.release();
		}
	}
}
