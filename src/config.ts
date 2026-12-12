import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { parse } from "smol-toml";
import { type AdmissionConfig, decodeAdmission } from "./admission/policy.ts";
import { assertCredentialEnv } from "./environment.ts";
import {
	PI_LAUNCH_PROVIDERS,
	PI_RESERVED_PROVIDERS,
	type ProviderRef,
	providerDefinitionProblems,
	readProviderDefinition,
} from "./provider.ts";

export interface Budget {
	usd?: number;
	tokens?: number;
	wallSeconds?: number;
}
export type BudgetDim = "usd" | "tokens" | "wallSeconds";
export const BUDGET_DIMS: BudgetDim[] = ["usd", "tokens", "wallSeconds"];

export interface ProducerParticipant {
	role?: { instructions: string };
	model: { provider: string; model: string; thinking: string };
	budget: Budget;
}
export interface DocumentProducerParticipant extends ProducerParticipant {
	role: { instructions: string };
}
export interface CriticParticipant {
	role: { instructions: string };
	model: { models: string[] };
	budget: Budget;
}
export type SinglePassFlow = { procedure: "single-pass/1"; producer: string };
export type RevisionFlow = {
	procedure: "document-revision/1";
	producer: string;
	reviewer: string;
	maxRounds: 2;
};

interface KindBase {
	name: string;
	source: "tasks";
	process: "direct";
	size: "xs";
	required: string[];
}
/** A kind whose result is a change to a Git worktree, judged by its checks and a review of the diff. */
export type ChangeKind = KindBase & {
	deliverable: "change";
	consult: "never";
	flow: SinglePassFlow;
	team: Record<string, ProducerParticipant>;
	context: ("global" | "project" | "profile")[];
	tools: string[];
	review: { models: string[]; budget: Budget; rubric: string };
	checks: { wallSeconds: number };
};
export type SinglePassDocumentKind = KindBase & {
	deliverable: "document";
	format: "curation-proposal/1";
	consult: "never";
	flow: SinglePassFlow;
	team: Record<string, DocumentProducerParticipant>;
	context: ("global" | "project" | "profile")[];
	tools: string[];
	review: { models: string[]; budget: Budget; rubric: string };
	input: { maxTargets: number; maxRecords: number; maxBytes: number };
};
export type RevisionDocumentKind = KindBase & {
	deliverable: "document";
	format: "curation-proposal/1";
	consult: "never" | "review-clarification";
	flow: RevisionFlow;
	team: Record<string, DocumentProducerParticipant | CriticParticipant>;
	context: ("global" | "project" | "profile")[];
	tools: string[];
	review: { rubric: string };
	input: { maxTargets: number; maxRecords: number; maxBytes: number };
};
/** A kind whose result is a document in the attempt directory; it is granted no tools and no context files. */
export type DocumentKind = SinglePassDocumentKind | RevisionDocumentKind;
export type Kind = ChangeKind | DocumentKind;

export function isRevisionKind(kind: Kind): kind is RevisionDocumentKind {
	return kind.flow.procedure === "document-revision/1";
}

export function producerOf(kind: Kind): ProducerParticipant {
	const p = kind.team[kind.flow.producer] as ProducerParticipant | undefined;
	if (!p || !("provider" in p.model)) throw new ConfigError(`${kind.name}: missing producer "${kind.flow.producer}"`);
	return p;
}
export function documentProducerOf(kind: DocumentKind): DocumentProducerParticipant {
	const p = producerOf(kind);
	if (!p.role?.instructions) throw new ConfigError(`${kind.name}: producer "${kind.flow.producer}" lacks role`);
	return p as DocumentProducerParticipant;
}
export function criticOf(kind: RevisionDocumentKind): CriticParticipant {
	const c = kind.team[kind.flow.reviewer] as CriticParticipant | undefined;
	if (!c || !("models" in c.model)) throw new ConfigError(`${kind.name}: missing reviewer "${kind.flow.reviewer}"`);
	return c;
}

/** A held key read from `file` into the env var `env`. */
export type SecretCredential = { env: string; file: string };
/** Either a held key, or an explicit grant of an unauthenticated local endpoint (no key exists). */
export type Credential = SecretCredential | { mode: "none" };

/** A policy pin on a local model's qualification JSON: its absolute path and the SHA-256 of its bytes. */
export interface QualificationRef {
	file: string;
	sha256: string;
}

export interface ModelPolicy {
	id: string;
	family: string;
	credential: Credential;
	subscription: boolean;
	// The granted custom pi provider this model runs on; null for built-in providers.
	provider: ProviderRef | null;
	// The pinned qualification of a no-secret local model; null for every secret-bearing model.
	local: QualificationRef | null;
}

/** The held key of a model whose use bills a hosted account; a no-secret credential has none to bill. */
export function secretCredential(m: ModelPolicy, use: string): SecretCredential {
	if ("mode" in m.credential) throw new Error(`${use} needs a hosted key; ${m.id} has a no-secret credential`);
	return m.credential;
}

type RouteEntryBase = {
	model: string;
	family: string;
	recipe_file: string;
	recipe_sha256: string;
	qualification_file: string;
	qualification_sha256: string;
};
export type PiEntry = RouteEntryBase & { harness: "pi"; funding: "metered" };
export type ClaudeEntry = RouteEntryBase & { harness: "claude-code"; funding: "included-only" };
export type RouteEntry = PiEntry | ClaudeEntry;
export type RouteBinding = { name: string; digest: string };
export type Selection = { binding: RouteBinding; entry: RouteEntry };

export interface RevisionPolicyEntry {
	maxLaunches: number;
	tokens: number;
	wallSeconds: number;
	questionRoute: string | null;
}

export interface SourcePolicy {
	projects: string[];
	/** Document kinds this policy grants by name; absent in the file means none. */
	documentKinds: string[];
	/** Per-kind operator bounds and consultation route for document-revision/1 kinds. */
	revision?: ReadonlyMap<string, RevisionPolicyEntry>;
	tools: string[];
	unattended: false;
	ceilings: Budget;
	reviewCeilings: Budget;
	reviewCap: number | null;
	admission: AdmissionConfig | null;
	checksWallSeconds: number;
	workers: ModelPolicy[];
	reviewers: ModelPolicy[];
	reviewRoutes: ReadonlyMap<string, RouteEntry>;
	reviewDisclosure?: ReadonlyMap<string, readonly string[]>;
	providers: ReadonlyMap<string, ProviderRef>;
	projectEnv: Record<string, Record<string, string | true>>;
}

export interface Policy {
	tasks: SourcePolicy;
	digest: string;
}

export class ConfigError extends Error {}

type Table = Record<string, unknown>;

function fail(file: string, msg: string): never {
	throw new ConfigError(`${file}: ${msg}`);
}
function str(file: string, t: Table, key: string, field = key): string {
	const v = t[key];
	if (typeof v !== "string" || v === "") fail(file, `${field} must be a non-empty string`);
	return v;
}
function strs(file: string, t: Table, key: string, field = key): string[] {
	const v = t[key];
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(file, `${field} must be a list of strings`);
	return v as string[];
}
function object(file: string, v: unknown, field: string): Table {
	if (typeof v !== "object" || v === null || Array.isArray(v) || v instanceof Date)
		fail(file, `${field} must be a table`);
	return v as Table;
}
function table(file: string, t: Table, key: string, field = key): Table {
	return object(file, t[key], field);
}
function readConfig(file: string): { bytes: Buffer; data: Table } {
	let bytes: Buffer;
	try {
		bytes = readFileSync(file);
	} catch (error) {
		fail(file, `file: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		return { bytes, data: parse(bytes.toString("utf8")) as Table };
	} catch (error) {
		fail(file, `toml: ${error instanceof Error ? error.message : String(error)}`);
	}
}
function budget(file: string, t: Table, key: string, field = key): Budget {
	const b = table(file, t, key, field);
	const out: Budget = {};
	for (const [k, dim] of [
		["usd", "usd"],
		["tokens", "tokens"],
		["wall_seconds", "wallSeconds"],
	] as const) {
		if (b[k] === undefined) continue;
		if (typeof b[k] !== "number" || !Number.isFinite(b[k]) || !(b[k] > 0))
			fail(file, `${field}.${k} must be a finite positive number`);
		out[dim] = b[k] as number;
	}
	return out;
}
function expandHome(p: string): string {
	return p.startsWith("~/") ? `${os.homedir()}${p.slice(1)}` : p;
}

function positiveInt(file: string, t: Table, key: string, field: string): number {
	const v = t[key];
	if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) fail(file, `${field} must be a positive integer`);
	return v;
}

function positiveSafeInt(file: string, t: Table, key: string, field: string): number {
	const v = t[key];
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0)
		fail(file, `${field} must be a positive safe integer`);
	return v;
}

function rejectExtraKeys(file: string, t: Table, allowed: readonly string[], prefix: string): void {
	const set = new Set(allowed);
	for (const k of Object.keys(t)) if (!set.has(k)) fail(file, `${prefix}.${k}: unexpected field`);
}

function parseProducerParticipant(
	file: string,
	raw: unknown,
	prefix: string,
	deliverable: "change" | "document",
): ProducerParticipant {
	const p = object(file, raw, prefix);
	if (deliverable === "change" && p.role !== undefined) fail(file, `${prefix}.role: a change kind takes no role`);
	rejectExtraKeys(file, p, deliverable === "document" ? ["role", "model", "budget"] : ["model", "budget"], prefix);
	const model = table(file, p, "model", `${prefix}.model`);
	rejectExtraKeys(file, model, ["provider", "model", "thinking"], `${prefix}.model`);
	const parsedModel = {
		provider: str(file, model, "provider", `${prefix}.model.provider`),
		model: str(file, model, "model", `${prefix}.model.model`),
		thinking: str(file, model, "thinking", `${prefix}.model.thinking`),
	};
	const parsedBudget = budget(file, p, "budget", `${prefix}.budget`);
	if (deliverable === "document") {
		const role = table(file, p, "role", `${prefix}.role`);
		rejectExtraKeys(file, role, ["instructions"], `${prefix}.role`);
		return {
			role: { instructions: str(file, role, "instructions", `${prefix}.role.instructions`) },
			model: parsedModel,
			budget: parsedBudget,
		};
	}
	return { model: parsedModel, budget: parsedBudget };
}

function parseCriticParticipant(file: string, raw: unknown, prefix: string): CriticParticipant {
	const p = object(file, raw, prefix);
	rejectExtraKeys(file, p, ["role", "model", "budget"], prefix);
	const role = table(file, p, "role", `${prefix}.role`);
	rejectExtraKeys(file, role, ["instructions"], `${prefix}.role`);
	const model = table(file, p, "model", `${prefix}.model`);
	rejectExtraKeys(file, model, ["models"], `${prefix}.model`);
	return {
		role: { instructions: str(file, role, "instructions", `${prefix}.role.instructions`) },
		model: { models: strs(file, model, "models", `${prefix}.model.models`) },
		budget: budget(file, p, "budget", `${prefix}.budget`),
	};
}

const PARTICIPANT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function loadKind(file: string): Kind {
	return taskKind(file, readConfig(file).data);
}

export function loadTaskKinds(dir: string): Kind[] {
	const kinds: Kind[] = [];
	for (const name of readdirSync(dir)
		.filter((name) => name.endsWith(".toml"))
		.sort()) {
		const file = join(dir, name);
		const { data } = readConfig(file);
		if (str(file, data, "source") === "tasks") kinds.push(taskKind(file, data));
	}
	return kinds;
}

function taskKind(file: string, t: Table): Kind {
	if (t.model !== undefined) fail(file, "model: move [model] to [team.<producer>.model]");
	if (t.budget !== undefined) fail(file, "budget: move [budget] to [team.<producer>.budget]");
	if (t.role !== undefined) fail(file, "role: move [role] to [team.<participant>.role]");
	if (t.question_route !== undefined)
		fail(file, "question_route: a kind cannot name a question destination; configure sources.tasks.revision in policy");
	if (t.source !== "tasks") fail(file, 'source must be "tasks"');
	if (t.process !== "direct") fail(file, 'process must be "direct"');
	if (t.size !== "xs") fail(file, 'size must be "xs"');
	const deliverable = t.deliverable;
	if (deliverable !== "change" && deliverable !== "document") fail(file, 'deliverable must be "change" or "document"');
	const refuse = (keys: string[]) => {
		for (const k of keys) if (t[k] !== undefined) fail(file, `${k}: a ${deliverable} kind takes no ${k}`);
	};
	const flow = table(file, t, "flow");
	const procedure = str(file, flow, "procedure", "flow.procedure");
	if (procedure !== "single-pass/1" && procedure !== "document-revision/1")
		fail(file, 'flow.procedure must be "single-pass/1" or "document-revision/1"');
	const teamRaw = table(file, t, "team");
	const review = table(file, t, "review");
	const defaults = ["budget.usd", "budget.tokens", "budget.wallSeconds"];
	const requested = t.required === undefined ? defaults : strs(file, t, "required");
	for (const field of requested)
		if (!["model", "tools", ...defaults].includes(field)) fail(file, `required: unknown "${field}"`);
	const required = [...new Set(["model", "tools", "budget.tokens", "budget.wallSeconds", ...requested])];
	const name = str(file, t, "name");

	if (procedure === "document-revision/1") {
		if (deliverable !== "document") fail(file, 'flow.procedure: document-revision/1 requires deliverable = "document"');
		refuse(["context", "tools", "checks"]);
		if (t.format !== "curation-proposal/1") fail(file, 'format must be "curation-proposal/1"');
		const consult = t.consult;
		if (consult !== "never" && consult !== "review-clarification")
			fail(file, 'consult must be "never" or "review-clarification"');
		rejectExtraKeys(file, flow, ["procedure", "producer", "reviewer", "max_rounds"], "flow");
		const producer = str(file, flow, "producer", "flow.producer");
		const reviewer = str(file, flow, "reviewer", "flow.reviewer");
		if (!PARTICIPANT_NAME.test(producer)) fail(file, `flow.producer "${producer}" has invalid participant name`);
		if (!PARTICIPANT_NAME.test(reviewer)) fail(file, `flow.reviewer "${reviewer}" has invalid participant name`);
		if (producer === reviewer) fail(file, "flow.reviewer must differ from flow.producer");
		const maxRounds = positiveInt(file, flow, "max_rounds", "flow.max_rounds");
		if (maxRounds !== 2) fail(file, "flow.max_rounds must be 2");
		if (teamRaw[producer] === undefined) fail(file, `flow.producer "${producer}" is not in team`);
		if (teamRaw[reviewer] === undefined) fail(file, `flow.reviewer "${reviewer}" is not in team`);
		for (const k of Object.keys(teamRaw))
			if (k !== producer && k !== reviewer) fail(file, `team.${k}: unused participant`);
		if (review.models !== undefined) fail(file, `review.models: move reviewer models to team.${reviewer}.model.models`);
		if (review.budget !== undefined)
			fail(file, `review.budget: duplicate review budget; move to team.${reviewer}.budget`);
		rejectExtraKeys(file, review, ["rubric"], "review");
		const input = table(file, t, "input");
		rejectExtraKeys(
			file,
			t,
			[
				"name",
				"source",
				"process",
				"size",
				"deliverable",
				"format",
				"consult",
				"flow",
				"team",
				"review",
				"input",
				"required",
			],
			"kind",
		);
		const prod = parseProducerParticipant(
			file,
			teamRaw[producer],
			`team.${producer}`,
			"document",
		) as DocumentProducerParticipant;
		const crit = parseCriticParticipant(file, teamRaw[reviewer], `team.${reviewer}`);
		return {
			name,
			source: "tasks",
			process: "direct",
			size: "xs",
			deliverable: "document",
			format: "curation-proposal/1",
			consult,
			flow: { procedure: "document-revision/1", producer, reviewer, maxRounds: 2 },
			team: { [producer]: prod, [reviewer]: crit },
			context: [],
			tools: [],
			review: { rubric: str(file, review, "rubric", "review.rubric") },
			input: {
				maxTargets: positiveInt(file, input, "max_targets", "input.max_targets"),
				maxRecords: positiveInt(file, input, "max_records", "input.max_records"),
				maxBytes: positiveInt(file, input, "max_bytes", "input.max_bytes"),
			},
			required,
		};
	}

	if (t.consult !== "never") fail(file, 'consult must be "never" in single-pass/1');
	rejectExtraKeys(file, flow, ["procedure", "producer"], "flow");
	const producer = str(file, flow, "producer", "flow.producer");
	if (!PARTICIPANT_NAME.test(producer)) fail(file, `flow.producer "${producer}" has invalid participant name`);
	if (teamRaw[producer] === undefined) fail(file, `flow.producer "${producer}" is not in team`);
	for (const k of Object.keys(teamRaw)) if (k !== producer) fail(file, `team.${k}: unused participant`);
	rejectExtraKeys(file, review, ["models", "budget", "rubric"], "review");
	const parsedReview = {
		models: strs(file, review, "models", "review.models"),
		budget: budget(file, review, "budget", "review.budget"),
		rubric: str(file, review, "rubric", "review.rubric"),
	};
	if (deliverable === "document") {
		refuse(["context", "tools", "checks"]);
		if (t.format !== "curation-proposal/1") fail(file, 'format must be "curation-proposal/1"');
		const input = table(file, t, "input");
		rejectExtraKeys(
			file,
			t,
			[
				"name",
				"source",
				"process",
				"size",
				"deliverable",
				"format",
				"consult",
				"flow",
				"team",
				"review",
				"input",
				"required",
			],
			"kind",
		);
		const prod = parseProducerParticipant(
			file,
			teamRaw[producer],
			`team.${producer}`,
			"document",
		) as DocumentProducerParticipant;
		return {
			name,
			source: "tasks",
			process: "direct",
			size: "xs",
			deliverable: "document",
			format: "curation-proposal/1",
			consult: "never",
			flow: { procedure: "single-pass/1", producer },
			team: { [producer]: prod },
			context: [],
			tools: [],
			review: parsedReview,
			input: {
				maxTargets: positiveInt(file, input, "max_targets", "input.max_targets"),
				maxRecords: positiveInt(file, input, "max_records", "input.max_records"),
				maxBytes: positiveInt(file, input, "max_bytes", "input.max_bytes"),
			},
			required,
		};
	}
	refuse(["format", "input"]);
	rejectExtraKeys(
		file,
		t,
		[
			"name",
			"source",
			"process",
			"size",
			"deliverable",
			"consult",
			"flow",
			"team",
			"context",
			"tools",
			"review",
			"checks",
			"required",
		],
		"kind",
	);
	const context = strs(file, t, "context");
	for (const c of context) if (!["global", "project", "profile"].includes(c)) fail(file, `context: unknown "${c}"`);
	// pi reads the worktree's context files whatever the kind asks; turning them off would also drop the global copy.
	if (!context.includes("project"))
		fail(file, `context must include "project": pi always loads the repository's instructions`);
	const checks = table(file, t, "checks");
	const prod = parseProducerParticipant(file, teamRaw[producer], `team.${producer}`, "change");
	return {
		name,
		source: "tasks",
		process: "direct",
		size: "xs",
		deliverable: "change",
		consult: "never",
		flow: { procedure: "single-pass/1", producer },
		team: { [producer]: prod },
		context: context as ChangeKind["context"],
		tools: strs(file, t, "tools"),
		review: parsedReview,
		checks: {
			wallSeconds: budget(file, { checks }, "checks").wallSeconds ?? fail(file, "checks.wall_seconds is required"),
		},
		required,
	};
}

function credential(file: string, m: Table, field: string): Credential {
	const cred = table(file, m, "credential", `${field}.credential`);
	if (cred.mode !== undefined) {
		if (cred.mode !== "none") fail(file, `${field}.credential.mode must be "none" when given`);
		const extra = Object.keys(cred).filter((k) => k !== "mode");
		if (extra.length > 0) fail(file, `${field}.credential: mode "none" takes no other keys (${extra.join(", ")})`);
		return { mode: "none" };
	}
	const env = str(file, cred, "env", `${field}.credential.env`);
	try {
		assertCredentialEnv(env);
	} catch (error) {
		fail(file, `${field}.credential.env: ${(error as Error).message}`);
	}
	return { env, file: expandHome(str(file, cred, "file", `${field}.credential.file`)) };
}

function qualification(file: string, m: Table, field: string): QualificationRef {
	const t = table(file, m, "local", `${field}.local`);
	const extra = Object.keys(t).filter((k) => k !== "qualification_file" && k !== "sha256");
	if (extra.length > 0) fail(file, `${field}.local: not accepted keys (${extra.join(", ")})`);
	const path = expandHome(str(file, t, "qualification_file", `${field}.local.qualification_file`));
	if (!isAbsolute(path)) fail(file, `${field}.local.qualification_file must be an absolute path (or start with ~/)`);
	const sha256 = str(file, t, "sha256", `${field}.local.sha256`);
	if (!/^[0-9a-f]{64}$/.test(sha256)) fail(file, `${field}.local.sha256 must be 64 lowercase hex characters`);
	return { file: path, sha256 };
}

function models(file: string, list: unknown, key: string): ModelPolicy[] {
	if (!Array.isArray(list) || list.length === 0) fail(file, `${key} must list at least one model`);
	return list.map((value, index) => {
		const field = `${key}[${index}]`;
		const m = object(file, value, field);
		const cred = credential(file, m, field);
		const id = str(file, m, "id", `${field}.id`);
		if (!id.includes("/")) fail(file, `${field}.id "${id}" must be provider/model`);
		if (m.subscription !== undefined && typeof m.subscription !== "boolean")
			fail(file, `${field}.subscription must be a boolean`);
		const none = "mode" in cred;
		if (none && m.subscription === true)
			fail(file, `${field}.subscription: a no-secret local model has no subscription`);
		if (!none && m.local !== undefined)
			fail(file, `${field}.local: a secret-bearing model cannot carry a local qualification`);
		if (none && m.local === undefined) fail(file, `${field}.local: a no-secret model needs its pinned qualification`);
		return {
			id,
			family: str(file, m, "family", `${field}.family`),
			credential: cred,
			subscription: m.subscription === true,
			provider: null,
			local: none ? qualification(file, m, field) : null,
		};
	});
}

const providerOf = (m: ModelPolicy) => m.id.slice(0, m.id.indexOf("/"));

function providers(file: string, tasks: Table, prefix: string, all: ModelPolicy[]): Map<string, ProviderRef> {
	const out = new Map<string, ProviderRef>();
	if (tasks.providers === undefined) {
		return out;
	}
	for (const [id, value] of Object.entries(table(file, tasks, "providers", `${prefix}.providers`))) {
		const field = `${prefix}.providers.${id}`;
		if (PI_RESERVED_PROVIDERS.has(id))
			fail(file, `${field}: "${id}" is a built-in pi provider; only new providers can be granted`);
		const t = object(file, value, field);
		const path = expandHome(str(file, t, "file", `${field}.file`));
		if (!isAbsolute(path)) fail(file, `${field}.file must be an absolute path (or start with ~/)`);
		const ref: ProviderRef = { id, file: path, sha256: str(file, t, "sha256", `${field}.sha256`) };
		const on = all.filter((m) => providerOf(m) === id);
		if (on.length === 0) fail(file, `${field}: no worker or reviewer uses provider "${id}"`);
		const envs = [...new Set(on.map((m) => ("mode" in m.credential ? null : m.credential.env)))];
		if (envs.length !== 1) {
			if (envs.includes(null))
				fail(file, `${field}: models on this provider mix a no-secret credential with a held key`);
			fail(file, `${field}: models on this provider name different credential.env values (${envs.join(", ")})`);
		}
		const env = envs[0] as string | null;
		let def: Record<string, unknown>;
		try {
			def = readProviderDefinition(ref);
		} catch (error) {
			fail(file, `${field}: ${(error as Error).message}`);
		}
		const problems = providerDefinitionProblems(def, env);
		if (problems.length > 0) fail(file, `${field}: ${problems.join("; ")}`);
		const listed = new Map((def.models as Record<string, unknown>[]).map((m) => [m.id, m]));
		for (const m of on) {
			const model = m.id.slice(id.length + 1);
			const entry = listed.get(model);
			if (!entry) fail(file, `${field}: ${m.id} names model "${model}" the definition does not list`);
			// A local model's fit and output checks need the limits pi was told, not pi's defaults.
			if (env === null && (entry.contextWindow === undefined || entry.maxTokens === undefined))
				fail(file, `${field}: ${m.id} needs explicit contextWindow and maxTokens on an unauthenticated local provider`);
		}
		out.set(id, ref);
	}
	return out;
}

function reviewRoutes(file: string, policy: Table, prefix: string): ReadonlyMap<string, RouteEntry> {
	const routes = new Map<string, RouteEntry>();
	if (policy.review_routes === undefined) return routes;
	const field = `${prefix}.review_routes`;
	const allowed = new Set([
		"harness",
		"model",
		"family",
		"funding",
		"recipe_file",
		"recipe_sha256",
		"qualification_file",
		"qualification_sha256",
	]);
	for (const [name, value] of Object.entries(table(file, policy, "review_routes", field))) {
		const key = `${field}.${name}`;
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) fail(file, `${key}: invalid route alias`);
		const entry = object(file, value, key);
		for (const extra of Object.keys(entry)) if (!allowed.has(extra)) fail(file, `${key}.${extra}: unexpected field`);
		const read = (k: string) => str(file, entry, k, `${key}.${k}`);
		const path = (k: string) => {
			const v = read(k);
			if (!isAbsolute(v) || normalize(v) !== v || v.endsWith("/") || v.includes("\\") || v.includes("\0"))
				fail(file, `${key}.${k}: expected a canonical absolute file path`);
			return v;
		};
		const hash = (k: string) => {
			const v = read(k);
			if (!/^[a-f0-9]{64}$/.test(v)) fail(file, `${key}.${k}: expected SHA-256 digest`);
			return v;
		};
		const harness = read("harness");
		const funding = read("funding");
		const model = read("model");
		const base = {
			model,
			family: read("family"),
			recipe_file: path("recipe_file"),
			recipe_sha256: hash("recipe_sha256"),
			qualification_file: path("qualification_file"),
			qualification_sha256: hash("qualification_sha256"),
		};
		if (harness === "pi" && funding === "metered" && /^hyper\/[\w./:-]+$/.test(model))
			routes.set(name, { ...base, harness, funding });
		else if (harness === "claude-code" && funding === "included-only" && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(model))
			routes.set(name, { ...base, harness, funding });
		else fail(file, `${key}: incompatible review harness, funding or model`);
	}
	return routes;
}

function revisionPolicies(file: string, policy: Table, prefix: string): ReadonlyMap<string, RevisionPolicyEntry> {
	const entries = new Map<string, RevisionPolicyEntry>();
	if (policy.revision === undefined) return entries;
	const field = `${prefix}.revision`;
	const allowed = ["max_launches", "tokens", "wall_seconds", "question_route"] as const;
	for (const [kindName, value] of Object.entries(table(file, policy, "revision", field))) {
		const key = `${field}.${kindName}`;
		if (!PARTICIPANT_NAME.test(kindName)) fail(file, `${key}: invalid kind name`);
		const entry = object(file, value, key);
		rejectExtraKeys(file, entry, allowed, key);
		let questionRoute: string | null = null;
		if (entry.question_route !== undefined) {
			const route = str(file, entry, "question_route", `${key}.question_route`);
			if (!/^[A-Za-z0-9][A-Za-z0-9_:-]*$/.test(route))
				fail(file, `${key}.question_route: invalid operator relay route "${route}"`);
			questionRoute = route;
		}
		entries.set(kindName, {
			maxLaunches: positiveSafeInt(file, entry, "max_launches", `${key}.max_launches`),
			tokens: positiveSafeInt(file, entry, "tokens", `${key}.tokens`),
			wallSeconds: positiveSafeInt(file, entry, "wall_seconds", `${key}.wall_seconds`),
			questionRoute,
		});
	}
	return entries;
}

export function loadPolicy(file: string, options: { bootstrap?: boolean } = {}): Policy {
	const { bytes, data: t } = readConfig(file);
	const prefix = "sources.tasks";
	const tasks = table(file, table(file, t, "sources"), "tasks", prefix);
	if (tasks.unattended !== false) fail(file, `${prefix}.unattended must be false`);
	const projectEnv: SourcePolicy["projectEnv"] = {};
	if (tasks.project_env !== undefined) {
		const projects = table(file, tasks, "project_env", `${prefix}.project_env`);
		for (const [project, value] of Object.entries(projects)) {
			const field = `${prefix}.project_env.${project}`;
			const env = object(file, value, field);
			for (const [key, v] of Object.entries(env))
				if (typeof v !== "string" && v !== true) fail(file, `${field}.${key} must be a string or true`);
			Object.defineProperty(projectEnv, project, { value: env, enumerable: true });
		}
	}
	let admission: AdmissionConfig | null = null;
	let reviewCap: number | null = null;
	if (tasks.dispatch !== undefined) {
		const dispatch = table(file, tasks, "dispatch", `${prefix}.dispatch`);
		const v = dispatch.review_cap;
		if (v !== undefined) {
			if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
				fail(file, `${prefix}.dispatch.review_cap must be a whole number of attempts, 0 or more`);
			reviewCap = v;
		}
		if (dispatch.admission !== undefined) {
			try {
				admission = decodeAdmission(table(file, dispatch, "admission"), reviewCap, options.bootstrap === true);
			} catch (error) {
				fail(file, `${prefix}.dispatch.admission: ${(error as Error).message}`);
			}
		}
	}

	const workers = models(file, tasks.workers, `${prefix}.workers`);
	const reviewers = models(file, tasks.reviewers, `${prefix}.reviewers`);
	const granted = providers(file, tasks, prefix, [...workers, ...reviewers]);
	for (const [key, list] of [
		["workers", workers],
		["reviewers", reviewers],
	] as const) {
		list.forEach((m, index) => {
			const provider = providerOf(m);
			m.provider = granted.get(provider) ?? null;
			if (m.provider === null && !PI_LAUNCH_PROVIDERS.has(provider))
				fail(
					file,
					`${prefix}.${key}[${index}].id "${m.id}": provider "${provider}" is neither a built-in pi provider nor granted in ${prefix}.providers`,
				);
			if ("mode" in m.credential && m.provider === null)
				fail(file, `${prefix}.${key}[${index}].credential: mode "none" needs a granted custom provider`);
		});
	}

	const projects = strs(file, tasks, "projects", `${prefix}.projects`);
	const revision = revisionPolicies(file, tasks, prefix);
	const routes = reviewRoutes(file, tasks, prefix);
	const disclosure = new Map<string, readonly string[]>();
	if (tasks.review_disclosure !== undefined) {
		const field = `${prefix}.review_disclosure`;
		const grants = table(file, tasks, "review_disclosure", field);
		for (const name of Object.keys(grants)) {
			const scope = strs(file, grants, name, `${field}.${name}`);
			if (
				!routes.has(name) ||
				!scope.length ||
				new Set(scope).size !== scope.length ||
				scope.some((project) => !projects.includes(project))
			)
				fail(file, `${field}.${name}: expected a configured route with distinct eligible projects`);
			disclosure.set(name, scope);
		}
	}
	return {
		digest: createHash("sha256").update(bytes).digest("hex"),
		tasks: {
			projects,
			documentKinds:
				tasks.document_kinds === undefined ? [] : strs(file, tasks, "document_kinds", `${prefix}.document_kinds`),
			revision,
			tools: strs(file, tasks, "tools", `${prefix}.tools`),
			unattended: false,
			ceilings: budget(file, tasks, "ceilings", `${prefix}.ceilings`),
			reviewCeilings: budget(file, tasks, "review_ceilings", `${prefix}.review_ceilings`),
			checksWallSeconds:
				budget(file, tasks, "checks", `${prefix}.checks`).wallSeconds ??
				fail(file, `${prefix}.checks.wall_seconds is required`),
			workers,
			reviewers,
			reviewRoutes: routes,
			reviewDisclosure: disclosure,
			providers: granted,
			projectEnv,
			admission,
			reviewCap,
		},
	};
}
