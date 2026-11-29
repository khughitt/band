// The sequencer for a supervised local-model proof (docs/local-models.md): one bounded
// rehearsal (no inference) or live run from a data-only card, with every process it starts recorded and reaped.
// Usage:
//   node scripts/local-attempt.ts rehearse --card <json>
//   node scripts/local-attempt.ts run --card <json> --approval-ref <recorded-authority>
//   node scripts/local-attempt.ts cleanup --card <json>      (after a driver that could not clean up, e.g. SIGKILL)
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	constants,
	accessSync,
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Kind, loadKind, producerOf } from "../src/config.ts";
import { type BandEvent, EventLog } from "../src/events.ts";
import { type FactEntry, PI_RPC_REQUIRED, checkFacts } from "../src/facts.ts";
import type { LocalQualification } from "../src/local.ts";
import { loreLauncher } from "../src/lore.ts";
import { canonicalJson } from "../src/request.ts";
import type { RunOutcome } from "../src/run.ts";
import { REVIEW_TOOLS } from "../src/runtime/index.ts";
import {
	type Exit,
	type Running,
	type Spawner,
	plainSpawner,
	scopeSpawner,
	stopAttemptUnits,
	stopUnit,
	userManagerAvailable,
} from "../src/scopes.ts";
import {
	type BackendRequest,
	FIXTURE_DIGEST,
	FIXTURE_VERSION,
	IDLE_MS,
	PI_MARGIN,
	PROMPTS,
	SIZING_HEADROOM,
	SIZING_RESPONSES,
	type StopCaseRun,
	backendPlacement,
	backendSampler,
	judgeStopCase,
	logSize,
	parseServerLog,
	qualifyLocalRoute,
	readLogFrom,
	sha256,
	startFakeBackend,
	startObservationRelay,
} from "./local-proof.ts";
import {
	SMOKE_TASK,
	type SmokeProject,
	admitSmokeProject,
	createSmokeProject,
	smokeCommand,
	verifySmokeOutcome,
} from "./smoke.ts";

export interface Pin {
	path: string;
	sha256: string;
}

/** Data only: no argv, shell, hooks or free-form environment. The driver builds every launch itself. */
export interface LocalRunCard {
	schema: 1;
	task: "local-model-proof";
	mode: "rehearsal" | "live";
	allocation: "full" | "wall-only";
	workDir: string;
	bandRoot: string;
	binaries: {
		band: Pin;
		tasks: Pin;
		pi: Pin & { installRoot: string; version: string };
		ollama: Pin | null;
	};
	sourceHome: string;
	sourceConfigHome: string;
	ports: { direct: number; relay: number };
	kind: Pin;
	tuple: {
		model: string;
		contextWindow: number;
		maxTokens: number;
		gpu: { minLayers: 18; totalLayers: 37 };
		sampler: { temperature: 1; topP: 1; topK: 20 };
		server: LocalQualification["server"];
		modelStore: { dir: string; manifestSha256: string } | null;
	};
	worker: { tokens: number; wallSeconds: number; checksWallSeconds: number };
	reviewer: {
		id: string;
		family: string;
		credential: { env: string; file: string } | null;
		budget: { usd: number; tokens: number; wallSeconds: number };
		provider: Pin | null;
	};
	deadlines: {
		readinessSeconds: number;
		preloadSeconds: number;
		completionSeconds: number;
		cleanupSeconds: number;
	};
	/** codeDigest(bandRoot): every tracked product, script and rubric file the run executes or reads. */
	code: { tree: string };
	/** A live card names the passed rehearsal manifest of the same code; a rehearsal card names none. */
	rehearsal: { full: Pin; wallOnly: Pin } | null;
}

const INPUT_NAMES = [
	"kind",
	"band",
	"tasks",
	"pi",
	"agents",
	"registry",
	"factsReader",
	"effortReader",
	"facts",
	"profileReader",
	"profile",
] as const;
export type CommonInputs = Record<(typeof INPUT_NAMES)[number], string>;

function effortExecutable(home: string): string {
	const installed = join(home, ".agents", "bin", "review-effort");
	const path = realpathSync(installed);
	if (!statSync(path).isFile()) throw new Error(`review-effort is not an executable file: ${installed}`);
	accessSync(path, constants.X_OK);
	return path;
}

/** The lore launcher the card's source tasks and registry resolve. */
function sourceLore(card: LocalRunCard): string {
	return loreLauncher(card.binaries.tasks.path, {
		PATH: process.env.PATH ?? "",
		HOME: card.sourceHome,
		XDG_CONFIG_HOME: card.sourceConfigHome,
	});
}

function commonFileInputs(card: LocalRunCard): Omit<CommonInputs, "facts" | "profile"> {
	return {
		kind: fileSha(card.kind.path),
		band: fileSha(card.binaries.band.path),
		tasks: fileSha(card.binaries.tasks.path),
		pi: fileSha(card.binaries.pi.path),
		agents: fileSha(realpathSync(join(card.sourceHome, ".pi", "agent", "AGENTS.md"))),
		registry: fileSha(join(card.sourceConfigHome, "tasks", "projects.toml")),
		factsReader: fileSha(realpathSync(join(card.sourceHome, ".agents", "bin", "harness-facts"))),
		effortReader: fileSha(effortExecutable(card.sourceHome)),
		profileReader: profileReaderDigest(sourceLore(card)),
	};
}

export async function observeRunInputs(
	card: LocalRunCard,
	project: SmokeProject,
	spawner: Spawner,
): Promise<CommonInputs> {
	let n = 0;
	const command = async (argv: string[]) =>
		(
			await smokeCommand(spawner, {
				unit: `input-${++n}`,
				argv,
				cwd: project.root,
				env: project.env,
				output: "pipe",
				timeoutMs: 10_000,
			})
		)
			.toString("utf8")
			.trim();
	const facts: FactEntry[] = [];
	for (const { fact } of PI_RPC_REQUIRED)
		facts.push(
			JSON.parse(
				await command([realpathSync(join(card.sourceHome, ".agents", "bin", "harness-facts")), "get", fact, "pi"]),
			),
		);
	const checked = await checkFacts(
		card.binaries.pi.version,
		false,
		async (name) => facts.find((f) => f?.fact === name) ?? null,
	);
	if (!checked.ok) throw new Error(`run inputs: ${checked.check}: ${checked.detail}`);
	const profile = await command([sourceLore(card), "profile", "session"]);
	const helper = effortExecutable(project.env.HOME);
	const effortReader = fileSha(helper);
	const declared = commonFileInputs(card);
	if (declared.effortReader !== effortReader) throw new Error("review-effort changed after provisioning");
	await command([helper, "--help"]);
	if (fileSha(helper) !== effortReader) throw new Error("private review-effort changed while checking it");
	writeJson(join(project.base, "inputs.json"), { facts, profile });
	return { ...declared, effortReader, facts: sha256(canonicalJson(facts)), profile: sha256(profile) };
}

export interface LocalRunResult {
	mode: "rehearsal" | "live";
	outcome: "passed" | "failed" | "inconclusive";
	attemptIds: string[];
	reportFile: string;
	manifestFile: string;
	cleanup: { ok: boolean; remainingUnits: string[]; remainingPids: number[] };
}

type Obj = Record<string, unknown>;

export interface GenerationObservation {
	task: number;
	journalAt: number;
	observedAt: number;
}

export function generationSnapshot(
	events: BandEvent[],
	requests: BackendRequest[],
	startedAt: number,
	observedAt: number,
): GenerationObservation | null {
	if (
		!Number.isFinite(startedAt) ||
		!Number.isFinite(observedAt) ||
		observedAt < startedAt ||
		requests.length !== 1 ||
		requests[0].released !== null ||
		requests[0].cancelled ||
		events.some((e) => e.type === "runtime-ended")
	)
		return null;
	const deltas = events.filter((e) => e.type === "runtime-text-delta").map((e) => Date.parse(e.at));
	if (deltas.some((at) => !Number.isFinite(at) || at > observedAt)) return null;
	const latest = deltas.filter((at) => at >= startedAt).at(-1);
	return latest === undefined ? null : { task: requests[0].task, journalAt: latest, observedAt };
}

export function wallObservationProblem(
	first: GenerationObservation,
	last: GenerationObservation,
	startedAt: number,
): string | null {
	if (![startedAt, first.journalAt, first.observedAt, last.journalAt, last.observedAt].every(Number.isFinite))
		return "invalid observation time";
	if (first.observedAt < startedAt || first.observedAt - startedAt > 40000)
		return "first generation observed after 40 seconds";
	if (first.task !== last.task) return "backend task changed";
	if (last.observedAt - startedAt < 59500 || last.observedAt - startedAt >= 60000)
		return "missed the pre-deadline sample";
	if (last.journalAt <= first.journalAt) return "no further text delta";
	if (last.journalAt > last.observedAt || last.observedAt - last.journalAt > 5000)
		return "no fresh delta within five seconds";
	return null;
}

export function observedStopProblem(first: GenerationObservation, requests: BackendRequest[]): string | null {
	return requests.length !== 1 || requests[0].task !== first.task
		? "final cancellation does not belong to the sole observed backend task"
		: null;
}

export function phaseSampler(log: string, from: number) {
	return backendSampler(readLogFrom(log, from).text);
}
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fileSha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function exact(o: unknown, keys: string[], at: string): Obj {
	if (!isObj(o)) throw new Error(`card ${at}: not an object`);
	for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`card ${at}.${k}: not an accepted field`);
	for (const k of keys) if (!(k in o)) throw new Error(`card ${at}.${k}: missing`);
	return o;
}
const abs = (v: unknown, at: string) => {
	if (typeof v !== "string" || !isAbsolute(v)) throw new Error(`card ${at}: not an absolute path`);
	return v;
};
const positive = (v: unknown, at: string) => {
	if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new Error(`card ${at}: not a positive integer`);
	return v;
};
const digest = (v: unknown, at: string) => {
	if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) throw new Error(`card ${at}: not a lowercase sha256`);
	return v;
};
function pin(v: unknown, at: string, extra: string[] = []): Pin {
	const p = exact(v, ["path", "sha256", ...extra], at);
	const path = abs(p.path, `${at}.path`);
	const want = digest(p.sha256, `${at}.sha256`);
	if (!existsSync(path)) throw new Error(`card ${at}.path: ${path} does not exist`);
	const got = fileSha(path);
	if (got !== want) throw new Error(`card ${at}: ${path} hashes ${got}, pinned ${want}`);
	return p as unknown as Pin;
}

/** Validates a card strictly and re-hashes every pinned input and the reviewed scripts it names. */
export function readCard(value: unknown): LocalRunCard {
	const c = exact(
		value,
		[
			"schema",
			"task",
			"mode",
			"allocation",
			"workDir",
			"bandRoot",
			"binaries",
			"sourceHome",
			"sourceConfigHome",
			"ports",
			"kind",
			"tuple",
			"worker",
			"reviewer",
			"deadlines",
			"code",
			"rehearsal",
		],
		"",
	);
	if (c.schema !== 1) throw new Error("card schema: must be 1");
	if (c.task !== "local-model-proof") throw new Error("card task: must be local-model-proof");
	if (c.mode !== "rehearsal" && c.mode !== "live") throw new Error("card mode: rehearsal or live");
	if (c.allocation !== "full" && c.allocation !== "wall-only") throw new Error("card allocation: full or wall-only");
	abs(c.workDir, "workDir");
	const bandRoot = abs(c.bandRoot, "bandRoot");
	abs(c.sourceHome, "sourceHome");
	abs(c.sourceConfigHome, "sourceConfigHome");
	const b = exact(c.binaries, ["band", "tasks", "pi", "ollama"], "binaries");
	pin(b.band, "binaries.band");
	pin(b.tasks, "binaries.tasks");
	const p = pin(b.pi, "binaries.pi", ["installRoot", "version"]) as unknown as Obj;
	abs(p.installRoot, "binaries.pi.installRoot");
	if (typeof p.version !== "string" || !/^\d+\.\d+\.\d+$/.test(p.version))
		throw new Error("card binaries.pi.version: not a version");
	if (c.mode === "live") pin(b.ollama, "binaries.ollama");
	else if (b.ollama !== null) throw new Error("card binaries.ollama: a rehearsal launches no ollama");
	const ports = exact(c.ports, ["direct", "relay"], "ports");
	positive(ports.direct, "ports.direct");
	positive(ports.relay, "ports.relay");
	if (ports.direct === ports.relay) throw new Error("card ports: direct and relay must differ");
	pin(c.kind, "kind");
	const t = exact(c.tuple, ["model", "contextWindow", "maxTokens", "gpu", "sampler", "server", "modelStore"], "tuple");
	if (typeof t.model !== "string" || t.model === "") throw new Error("card tuple.model: not a model id");
	positive(t.contextWindow, "tuple.contextWindow");
	positive(t.maxTokens, "tuple.maxTokens");
	const gpu = exact(t.gpu, ["minLayers", "totalLayers"], "tuple.gpu");
	if (gpu.minLayers !== 18 || gpu.totalLayers !== 37) throw new Error("card tuple.gpu: requires min18 of37 layers");
	const sampler = exact(t.sampler, ["temperature", "topP", "topK"], "tuple.sampler");
	if (sampler.temperature !== 1 || sampler.topP !== 1 || sampler.topK !== 20)
		throw new Error("card tuple.sampler: requires temperature1/topP1/topK20");
	const s = exact(
		t.server,
		["cloudDisabled", "numParallel", "maxLoadedModels", "keepAlive", "flashAttention", "kvCacheType"],
		"tuple.server",
	);
	if (s.cloudDisabled !== true || s.numParallel !== 1 || s.maxLoadedModels !== 1 || s.keepAlive !== -1)
		throw new Error("card tuple.server: must disable cloud, run one slot and one model, and keep it loaded");
	if (typeof s.flashAttention !== "boolean" || typeof s.kvCacheType !== "string")
		throw new Error("card tuple.server: settings");
	if (c.mode === "live") {
		const m = exact(t.modelStore, ["dir", "manifestSha256"], "tuple.modelStore");
		abs(m.dir, "tuple.modelStore.dir");
		digest(m.manifestSha256, "tuple.modelStore.manifestSha256");
	} else if (t.modelStore !== null) throw new Error("card tuple.modelStore: a rehearsal uses no model store");
	const w = exact(c.worker, ["tokens", "wallSeconds", "checksWallSeconds"], "worker");
	for (const k of ["tokens", "wallSeconds", "checksWallSeconds"]) positive(w[k], `worker.${k}`);
	const r = exact(c.reviewer, ["id", "family", "credential", "budget", "provider"], "reviewer");
	if (typeof r.id !== "string" || !r.id.includes("/") || typeof r.family !== "string")
		throw new Error("card reviewer: id and family");
	if (c.mode === "live") {
		const cred = exact(r.credential, ["env", "file"], "reviewer.credential");
		abs(cred.file, "reviewer.credential.file");
	} else if (r.credential !== null)
		throw new Error("card reviewer.credential: a rehearsal never reads a live reviewer key");
	if (r.provider !== null) pin(r.provider, "reviewer.provider");
	const rb = exact(r.budget, ["usd", "tokens", "wallSeconds"], "reviewer.budget");
	if (typeof rb.usd !== "number" || !(rb.usd > 0)) throw new Error("card reviewer.budget.usd: not positive");
	positive(rb.tokens, "reviewer.budget.tokens");
	positive(rb.wallSeconds, "reviewer.budget.wallSeconds");
	if (rb.usd !== 0.25 || rb.tokens !== 100000 || rb.wallSeconds !== 900)
		throw new Error("card reviewer.budget: must retain the approved 0.25/100000/900 ceilings");
	const d = exact(
		c.deadlines,
		["readinessSeconds", "preloadSeconds", "completionSeconds", "cleanupSeconds"],
		"deadlines",
	);
	for (const k of Object.keys(d)) positive(d[k], `deadlines.${k}`);
	const code = exact(c.code, ["tree"], "code");
	const tree = codeDigest(bandRoot);
	if (tree !== digest(code.tree, "code.tree"))
		throw new Error(
			`card code.tree: ${bandRoot} hashes ${tree}, pinned ${String(code.tree)}; a changed tree needs a new card`,
		);
	// The worker budget is the design's B for this window, never narrower (local attempt design).
	const budgetB = Math.ceil(SIZING_HEADROOM * SIZING_RESPONSES * ((t.contextWindow as number) - PI_MARGIN));
	if (w.tokens !== budgetB) throw new Error(`card worker.tokens: ${String(w.tokens)}, the design's B is ${budgetB}`);
	kindProblem(c.kind as Pin, c as unknown as LocalRunCard);
	if (c.mode === "live") {
		const both = exact(c.rehearsal, ["full", "wallOnly"], "rehearsal");
		let previous: string | null = null;
		for (const [name, allocation] of [
			["full", "full"],
			["wallOnly", "wall-only"],
		] as const) {
			const reh = pin(both[name], `rehearsal.${name}`);
			const m = JSON.parse(readFileSync(reh.path, "utf8"));
			if (m.mode !== "rehearsal" || m.outcome !== "passed" || m.allocation !== allocation || m.code?.tree !== tree)
				throw new Error("card rehearsal: must bind both passed allocations of the same code tree");
			const inputs = exact(m.commonInputs, [...INPUT_NAMES], `rehearsal.${name}.commonInputs`);
			for (const key of INPUT_NAMES) digest(inputs[key], `rehearsal.${name}.commonInputs.${key}`);
			for (const [key, hash] of Object.entries(commonFileInputs(c as unknown as LocalRunCard)))
				if (inputs[key] !== hash) throw new Error(`card rehearsal inputs changed: ${key}`);
			const bytes = canonicalJson(inputs);
			if (previous !== null && previous !== bytes) throw new Error("card rehearsal common inputs differ");
			previous = bytes;
		}
	} else if (c.rehearsal !== null) throw new Error("card rehearsal: a rehearsal card names no earlier rehearsal");
	return c as unknown as LocalRunCard;
}

const CODE_PATHS = ["src", "scripts", "bin", "rubrics", "package.json", "package-lock.json"];

/** The SHA-256 over every tracked file under src/, scripts/, bin/ and rubrics/ and the package files. */
export function codeDigest(bandRoot: string): string {
	return trackedDigest(bandRoot, trackedFiles(bandRoot, CODE_PATHS));
}

function trackedFiles(root: string, paths: string[]): string[] {
	const r = spawnSync("git", ["-C", root, "ls-files", "-z", ...paths], {
		env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`git ls-files in ${root}: ${r.stderr}`);
	return r.stdout.split("\0").filter(Boolean).sort();
}

function trackedDigest(root: string, files: string[]): string {
	const h = createHash("sha256");
	for (const f of files) h.update(`${f}\0${fileSha(join(root, f))}\n`);
	return h.digest("hex");
}

/**
 * The profile reader's identity: lore's launcher runs its own checkout's package
 * (`<root>/bin/lore` imports `<root>/src`), so the reader is that checkout's tracked
 * `bin/` and `src/` files as they stand, uncommitted edits included.
 */
export function profileReaderDigest(loreBin: string): string {
	const launcher = realpathSync(loreBin);
	const root = dirname(dirname(launcher));
	let files: string[];
	try {
		files = trackedFiles(root, ["bin", "src"]);
	} catch (error) {
		throw new Error(`profile reader ${launcher}: ${(error as Error).message}`);
	}
	if (!files.includes(relative(root, launcher)))
		throw new Error(`profile reader ${launcher}: not tracked in the git checkout at ${root}`);
	return trackedDigest(root, files);
}

/** The kind must request exactly the qualified tuple and the card's budgets, with no dollar dimension. */
function kindProblem(kind: Pin, card: LocalRunCard): void {
	let k: Kind;
	try {
		k = loadKind(kind.path);
	} catch (error) {
		throw new Error(`card kind: ${(error as Error).message}`);
	}
	if (k.deliverable !== "change") throw new Error(`card kind: ${k.name} is not a change kind`);
	const producer = producerOf(k);
	const problems = [
		k.name !== "local-smoke" && `name ${k.name}`,
		producer.model.provider !== "ollama" || producer.model.model !== card.tuple.model ? "model" : false,
		producer.model.thinking !== "off" && `thinking ${producer.model.thinking}`,
		[...k.tools].sort().join(",") !== "bash,read,write" && `tools ${k.tools.join(",")}`,
		[...k.context].sort().join(",") !== "global,profile,project" && `context ${k.context.join(",")}`,
		producer.budget.usd !== undefined && "a worker dollar dimension",
		producer.budget.tokens !== card.worker.tokens && `budget.tokens ${producer.budget.tokens}`,
		producer.budget.wallSeconds !== card.worker.wallSeconds && `budget.wallSeconds ${producer.budget.wallSeconds}`,
		k.checks.wallSeconds !== card.worker.checksWallSeconds && `checks ${k.checks.wallSeconds}`,
		k.review.models.length > 0 && "review.models (the policy names the reviewer)",
	].filter(Boolean);
	if (problems.length > 0) throw new Error(`card kind: ${problems.join("; ")}`);
}

/** Band's recorded grant must be the card's request, unnarrowed: a narrowing is resolved before launch, not spent. */
export function grantProblem(grant: unknown, card: LocalRunCard): string | null {
	if (!isObj(grant)) return "band recorded no grant";
	const g = grant as {
		worker?: { thinking?: unknown };
		tools?: unknown;
		budget?: { tokens?: unknown; wallSeconds?: unknown; usd?: unknown };
		checksWallSeconds?: unknown;
		narrowings?: unknown;
	};
	if (!Array.isArray(g.narrowings) || g.narrowings.length > 0)
		return `band narrowed the grant: ${JSON.stringify(g.narrowings)}`;
	if (g.worker?.thinking !== "off") return `granted thinking ${String(g.worker?.thinking)}`;
	if (!Array.isArray(g.tools) || [...g.tools].sort().join(",") !== "bash,read,write")
		return `granted tools ${JSON.stringify(g.tools)}`;
	if (
		g.budget?.tokens !== card.worker.tokens ||
		g.budget?.wallSeconds !== card.worker.wallSeconds ||
		g.budget?.usd !== undefined
	)
		return `granted budget ${JSON.stringify(g.budget)}`;
	if (g.checksWallSeconds !== card.worker.checksWallSeconds) return `granted checks ${String(g.checksWallSeconds)}`;
	return null;
}

/** A process's start time (clock ticks since boot), so cleanup never signals a reused pid. */
export function processStart(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
	} catch {
		return null;
	}
}

/** Every request the server logged from arming on must be released untruncated, and every relay record readable. */
export function laterRequestsProblem(logText: string, relay: { kind?: string; error?: string }[]): string | null {
	let reqs: BackendRequest[];
	try {
		reqs = parseServerLog(logText);
	} catch (error) {
		return `server log: ${(error as Error).message}`;
	}
	for (const r of reqs) {
		if (!r.released) return `request task ${r.task} was never released`;
		if (r.released.truncated) return `request task ${r.task} was truncated`;
	}
	const unreadable = relay.find((x) => x.error !== undefined);
	if (unreadable) return `a relay record's log slice was unreadable: ${unreadable.error}`;
	return null;
}

/** When band's worker session began (its runtime-started event), from a scratch project's private state. */
export function runtimeStartedAt(state: string): number | null {
	const event = attemptEvents(state).find((e) => e.type === "runtime-started");
	const at = event ? Date.parse(event.at) : Number.NaN;
	return Number.isFinite(at) ? at : null;
}

function attemptEvents(state: string): BandEvent[] {
	const root = join(state, "band", "attempts");
	if (!existsSync(root)) return [];
	const ids = readdirSync(root);
	if (ids.length > 1) throw new Error("scratch project has ambiguous attempt journals");
	if (ids.length === 0) return [];
	const path = join(root, ids[0], "events.jsonl");
	return existsSync(path) ? new EventLog(path).read().events : [];
}

/** The last attempt event of `type` under a scratch project's private state. */
function attemptEvent(state: string, type: string): Obj | null {
	return (
		attemptEvents(state)
			.filter((e) => e.type === type)
			.at(-1) ?? null
	);
}

/** Processes and scopes a run started, recorded before launch (units) and at spawn (pids) for cleanup. */
interface Owned {
	units: string[];
	/** Each pid with its start time, so a reused pid is never signalled. */
	pids: { pid: number; start: string | null }[];
	attempts: { id: string; state: string }[];
}

const RELAY_PROVIDER = "ollama";
const DIRECT_PROVIDER = "ollama-direct";
const REHEARSAL_REVIEWER = "rehearsal-reviewer/fixture-reviewer";
const STOP_TASK = {
	title: `Write story.txt: ${PROMPTS.stop}`,
	body: "Done: story.txt holds the story; this task exists to observe band stopping a generating worker.",
};
const WALL_TASK = {
	title: "Stream a long lighthouse story directly in your assistant reply.",
	body: "Begin immediately with narrative prose, without a preamble or a plan. Write at least 3000 words about a lighthouse keeper directly in this reply. Do not call tools, write files, run commands, or make commits. Continue the narrative until interrupted. This task exists only to observe band stopping a generating worker; no repository artifact is requested.",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const writeJson = (path: string, v: unknown) => writeFileSync(path, `${JSON.stringify(v, null, 2)}\n`);
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/** The recorded process is still that process: alive with the start time recorded at spawn. */
const same = (o: { pid: number; start: string | null }) =>
	o.start !== null && alive(o.pid) && processStart(o.pid) === o.start;

/** One provider definition for the qualified local model at `baseUrl`. */
function providerDefinition(card: LocalRunCard, baseUrl: string): Obj {
	return {
		baseUrl,
		api: "openai-completions",
		apiKey: "ollama",
		compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
		models: [
			{
				id: card.tuple.model,
				reasoning: true,
				contextWindow: card.tuple.contextWindow,
				maxTokens: card.tuple.maxTokens,
				thinkingLevelMap: { off: "none" },
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	};
}

/**
 * Runs the whole card: prepare scratch projects, start and check the backend, preload, run both qualification
 * suites, pin the policy, arm the relay, run the completion attempt and the two direct stop attempts, then clean up
 * and report. Any failed phase stops the sequence: no slot runs twice and nothing after a failure calls a model.
 */
export async function runLocalAttempt(
	card: LocalRunCard,
	outerSignal: AbortSignal,
	spawner: Spawner,
	approvalRef: string | null = null,
): Promise<LocalRunResult> {
	const run = join(card.workDir, card.mode, stamp());
	mkdirSync(run, { recursive: true });
	writeJson(join(run, "card.json"), card);
	const owned: Owned = { units: [], pids: [], attempts: [] };
	const saveOwned = () => writeJson(join(run, "owned.json"), owned);
	saveOwned();
	const event = (type: string, fields: Obj = {}) =>
		appendFileSync(join(run, "events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), type, ...fields })}\n`);
	// The live authority is the run's first record, so a crash cannot lose it.
	if (approvalRef !== null) event("approval", { ref: approvalRef });
	const runId = run.split("/").at(-1) as string;
	const running = new Set<Running>();
	let n = 0;
	/** Owned scopes get the driver's own unit namespace, never band's band-<attempt>-* sweep. */
	const own: Spawner = (spec) => {
		const unit = `bandlp-${runId}-${spec.unit.replace(/[^A-Za-z0-9]+/g, "-")}-${++n}`;
		owned.units.push(unit);
		saveOwned();
		const r = spawner({ ...spec, unit, stopDeadlineMs: endsAt });
		if (r.child.pid !== undefined) owned.pids.push({ pid: r.child.pid, start: processStart(r.child.pid) });
		saveOwned();
		running.add(r);
		// An interrupted run stops what it owns at once; cleanup then awaits it.
		const onAbort = () => void r.stop();
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		void r.done.finally(() => {
			running.delete(r);
			signal.removeEventListener("abort", onAbort);
		});
		return r;
	};

	// Private HOME and PATH, provisioned by value from the declared sources (starting-state hygiene, not a sandbox).
	const home = join(run, "home");
	const bin = join(run, "bin");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(join(home, ".agents", "bin"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	copyFileSync(
		realpathSync(join(card.sourceHome, ".pi", "agent", "AGENTS.md")),
		join(home, ".pi", "agent", "AGENTS.md"),
	);
	const facts = realpathSync(join(card.sourceHome, ".agents", "bin", "harness-facts"));
	symlinkSync(facts, join(home, ".agents", "bin", "harness-facts"));
	copyFileSync(
		effortExecutable(card.sourceHome),
		join(home, ".agents", "bin", "review-effort"),
		constants.COPYFILE_EXCL,
	);
	symlinkSync(card.binaries.pi.path, join(bin, "pi"));
	symlinkSync(card.binaries.tasks.path, join(bin, "tasks"));
	writeFileSync(join(home, ".gitconfig"), "");
	const baseEnv: Record<string, string> = {
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		HOME: home,
		USER: userInfo().username,
		LANG: "C.UTF-8",
		PI_INSTALL_ROOT: card.binaries.pi.installRoot,
		GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
		...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
	};
	event("provisioned", {
		home,
		agentsSha256: fileSha(join(home, ".pi", "agent", "AGENTS.md")),
		harnessFacts: facts,
		harnessFactsSha256: fileSha(facts),
	});

	const serverLog = join(run, "server.log");
	writeFileSync(serverLog, "");
	const closers: (() => Promise<void>)[] = [];
	const attemptIds: string[] = [];
	let outcome: LocalRunResult["outcome"] = "failed";
	const phases: Obj[] = [];
	const phase = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
		if (signal.aborted) throw new Error(`stopped before ${name}`);
		const started = Date.now();
		event("phase-started", { name });
		try {
			const v = await fn();
			phases.push({ name, ok: true, seconds: (Date.now() - started) / 1000 });
			event("phase-ended", { name, ok: true });
			return v;
		} catch (error) {
			phases.push({ name, ok: false, seconds: (Date.now() - started) / 1000, error: (error as Error).message });
			event("phase-ended", { name, ok: false, error: (error as Error).message });
			throw error;
		}
	};
	const origin = `http://127.0.0.1:${card.ports.direct}`;
	const stopDetail: Obj = {};
	let failure: string | null = null;
	let projects: Record<string, SmokeProject> = {};
	let commonInputs: CommonInputs | null = null;
	const bound = card.mode === "rehearsal" ? 300 : card.allocation === "wall-only" ? 2940 : 6660;
	const endsAt = Date.now() + bound * 1000;
	if (card.deadlines.cleanupSeconds >= bound) throw new Error("cleanup reserve consumes the run bound");
	const work = new AbortController();
	const signal = AbortSignal.any([outerSignal, work.signal]);
	const workTimer = setTimeout(
		() => work.abort(new Error("run work deadline exceeded")),
		(bound - card.deadlines.cleanupSeconds) * 1000,
	);
	const observeSampler = (phase: string, from: number) => {
		const sampler = phaseSampler(serverLog, from);
		writeJson(join(run, "sampler.json"), { mode: card.mode, sampler });
		event("sampler-observed", { phase, sampler });
		if (canonicalJson(sampler) !== canonicalJson(card.tuple.sampler))
			throw new Error("effective backend sampler differs from the card");
	};
	const readPlacement = (): ReturnType<typeof backendPlacement> => {
		const placement = backendPlacement(readFileSync(serverLog, "utf8"));
		if (placement.total !== card.tuple.gpu.totalLayers || placement.offloaded < card.tuple.gpu.minLayers)
			throw new Error("backend GPU placement is below or differs from the card");
		return placement;
	};
	try {
		// Scratch projects first: preparing them spends no slot.
		const registryFile = join(card.sourceConfigHome, "tasks", "projects.toml");
		const policyFile = join(run, "policy.toml");
		writeFileSync(policyFile, "# written after both suites pass\n");
		projects = {};
		await phase("prepare-projects", async () => {
			for (const [name, task] of (card.allocation === "wall-only"
				? [["stop-wall", WALL_TASK]]
				: [
						["completion", SMOKE_TASK],
						["stop-cancel", STOP_TASK],
						["stop-wall", WALL_TASK],
					]) as [string, typeof STOP_TASK][]) {
				const base = join(run, "projects", name);
				mkdirSync(base, { recursive: true });
				projects[name] = await createSmokeProject({
					base,
					env: baseEnv,
					policyText: "",
					registryFile,
					task,
					spawner: own,
				});
				if (signal.aborted) throw new Error("cancelled during project preparation");
			}
			commonInputs = await observeRunInputs(card, Object.values(projects)[0], own);
			writeJson(join(run, "common-inputs.json"), commonInputs);
			if (card.mode === "live")
				for (const ref of Object.values(card.rehearsal as { full: Pin; wallOnly: Pin })) {
					pin(ref, "rehearsal");
					const expected = JSON.parse(readFileSync(ref.path, "utf8")).commonInputs;
					if (canonicalJson(commonInputs) !== canonicalJson(expected))
						throw new Error("live run inputs differ from the rehearsals");
				}
		});

		// The backend: the isolated Ollama (live) or the synthetic fixture (rehearsal), on the direct port.
		await phase("backend", async () => {
			const launch: Obj = { mode: card.mode, port: card.ports.direct, server: card.tuple.server };
			if (card.mode === "live") {
				// systemd-run needs the manager's variables; insideScope strips them from ollama itself.
				const manager = {
					...(baseEnv.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: baseEnv.XDG_RUNTIME_DIR } : {}),
					...(baseEnv.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: baseEnv.DBUS_SESSION_BUS_ADDRESS } : {}),
				};
				const env = {
					...manager,
					PATH: process.env.PATH ?? "",
					HOME: home,
					OLLAMA_HOST: `127.0.0.1:${card.ports.direct}`,
					OLLAMA_MODELS: card.tuple.modelStore?.dir as string,
					OLLAMA_NO_CLOUD: "1",
					OLLAMA_NUM_PARALLEL: "1",
					OLLAMA_MAX_LOADED_MODELS: "1",
					OLLAMA_CONTEXT_LENGTH: String(card.tuple.contextWindow),
					OLLAMA_FLASH_ATTENTION: card.tuple.server.flashAttention ? "1" : "0",
					OLLAMA_KV_CACHE_TYPE: card.tuple.server.kvCacheType,
					OLLAMA_KEEP_ALIVE: "-1",
					OLLAMA_DEBUG: "1",
				};
				const r = own({
					unit: "ollama",
					argv: [card.binaries.ollama?.path as string, "serve"],
					env,
					cwd: run,
					output: { logPath: serverLog },
				});
				Object.assign(launch, { argv: [card.binaries.ollama?.path, "serve"], env, pid: r.child.pid });
				closers.push(async () => {
					await fetch(`${origin}/api/generate`, {
						method: "POST",
						body: JSON.stringify({ model: card.tuple.model, keep_alive: 0 }),
						signal: AbortSignal.timeout(10_000),
					}).catch(() => {});
					await r.stop();
					await r.done;
				});
			} else {
				const ac = new AbortController();
				const fixture = await startFakeBackend({
					listen: `127.0.0.1:${card.ports.direct}`,
					models: { [card.tuple.model]: "worker", "fixture-reviewer": "reviewer" },
					contextLength: card.tuple.contextWindow,
					serverLog,
					parameters: "temperature 0",
					signal: ac.signal,
				});
				Object.assign(launch, { fixture: true, version: FIXTURE_VERSION, digest: FIXTURE_DIGEST });
				closers.push(async () => {
					ac.abort();
					await fixture.close();
				});
			}
			for (const side of card.allocation === "full" ? ["direct", "relay"] : ["direct"]) {
				mkdirSync(join(run, "evidence", side), { recursive: true });
				writeJson(join(run, "evidence", side, "server-launch.json"), launch);
			}
		});

		await phase("readiness", async () => {
			const until = Date.now() + card.deadlines.readinessSeconds * 1000;
			for (;;) {
				if (signal.aborted) throw new Error("cancelled during readiness");
				try {
					const res = await fetch(`${origin}/api/version`, { signal: AbortSignal.timeout(2000), redirect: "error" });
					if (res.status === 200) {
						event("ready", { version: await res.json() });
						return;
					}
				} catch {}
				if (Date.now() > until) throw new Error(`backend not ready within ${card.deadlines.readinessSeconds} s`);
				await sleep(250);
			}
		});

		await phase("preload", async () => {
			const res = await fetch(`${origin}/api/generate`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: card.tuple.model, keep_alive: -1 }),
				redirect: "error",
				signal: AbortSignal.any([AbortSignal.timeout(card.deadlines.preloadSeconds * 1000), signal]),
			});
			if (res.status !== 200) throw new Error(`preload answered HTTP ${res.status}`);
			await res.text();
			const ps = (await (await fetch(`${origin}/api/ps`, { signal: AbortSignal.timeout(10_000) })).json()) as {
				models?: { name?: string; context_length?: number }[];
			};
			const loaded = ps.models?.filter((m) => m.name === card.tuple.model) ?? [];
			event("preloaded", { ps });
			if (loaded.length !== 1) throw new Error(`${card.tuple.model} not loaded once after preload`);
		});
		await phase("placement", async () => {
			const placement = readPlacement();
			writeJson(join(run, "placement.json"), { mode: card.mode, placement });
			event("placement-observed", { placement });
			for (const side of card.allocation === "full" ? ["direct", "relay"] : ["direct"]) {
				const path = join(run, "evidence", side, "server-launch.json");
				writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), placement });
			}
		});

		const relayAc = new AbortController();
		const relay =
			card.allocation === "full"
				? await phase("relay", async () => {
						const r = await startObservationRelay({
							backend: origin,
							listen: `127.0.0.1:${card.ports.relay}`,
							model: card.tuple.model,
							contextWindow: card.tuple.contextWindow,
							maxTokens: card.tuple.maxTokens,
							budgetTokens: card.worker.tokens,
							evidenceDir: join(run, "evidence", "relay"),
							serverLog,
							signal: relayAc.signal,
						});
						closers.unshift(async () => {
							relayAc.abort();
							await r.close();
						});
						return r;
					})
				: null;

		const defs: Record<string, Obj> = {
			[DIRECT_PROVIDER]: providerDefinition(card, `${origin}/v1`),
		};
		if (relay) defs[RELAY_PROVIDER] = providerDefinition(card, relay.url);
		const refs: Record<string, { file: string; sha256: string }> = {};
		for (const [id, def] of Object.entries(defs)) {
			const file = join(run, `${id}.json`);
			writeFileSync(file, JSON.stringify(def));
			refs[id] = { file, sha256: fileSha(file) };
		}
		const quals: Record<string, { file: string; sha256: string }> = {};
		for (const [side, id] of (card.allocation === "wall-only"
			? [["direct", DIRECT_PROVIDER]]
			: [
					["direct", DIRECT_PROVIDER],
					["relay", RELAY_PROVIDER],
				]) as [string, string][])
			await phase(`suite-${side}`, async () => {
				const from = logSize(serverLog);
				await qualifyLocalRoute({
					pi: card.binaries.pi.path,
					provider: { id, ...refs[id] },
					env: baseEnv,
					evidenceDir: join(run, "evidence", side),
					serverLog,
					server: card.tuple.server,
					spawner: own,
					signal,
				});
				const file = join(run, "evidence", side, "qualification.json");
				quals[id] = { file, sha256: fileSha(file) };
				observeSampler(`suite-${side}`, from);
			});

		await phase("policy", async () => {
			const kindTarget = join(card.bandRoot, "kinds", "local-smoke.toml");
			copyFileSync(card.kind.path, kindTarget);
			closers.push(async () => rmSync(kindTarget, { force: true }));
			const model = (id: string) =>
				`[[sources.tasks.workers]]\nid = "${id}/${card.tuple.model}"\nfamily = "qwen/qwen3"\nsubscription = false\n` +
				`credential = { mode = "none" }\nlocal = { qualification_file = "${quals[id].file}", sha256 = "${quals[id].sha256}" }\n`;
			let reviewer: string;
			let providers = Object.entries(refs)
				.map(([id, r]) => `[sources.tasks.providers.${id}]\nfile = "${r.file}"\nsha256 = "${r.sha256}"\n`)
				.join("");
			if (card.mode === "live") {
				const cred = card.reviewer.credential as { env: string; file: string };
				reviewer = `[[sources.tasks.reviewers]]\nid = "${card.reviewer.id}"\nfamily = "${card.reviewer.family}"\nsubscription = false\ncredential = { env = "${cred.env}", file = "${cred.file}" }\n`;
				if (card.reviewer.provider) {
					const id = card.reviewer.id.split("/")[0];
					providers += `[sources.tasks.providers.${id}]\nfile = "${card.reviewer.provider.path}"\nsha256 = "${card.reviewer.provider.sha256}"\n`;
				}
			} else {
				const q = rehearsalReviewer(run, `${origin}/v1`, card);
				reviewer = `[[sources.tasks.reviewers]]\nid = "${REHEARSAL_REVIEWER}"\nfamily = "fixture/reviewer"\nsubscription = false\ncredential = { mode = "none" }\nlocal = { qualification_file = "${q.qualification.file}", sha256 = "${q.qualification.sha256}" }\n`;
				providers += `[sources.tasks.providers.rehearsal-reviewer]\nfile = "${q.provider.file}"\nsha256 = "${q.provider.sha256}"\n`;
			}
			const text =
				`[sources.tasks]\nprojects = ["smk"]\ntools = ["read", "write", "bash", ${REVIEW_TOOLS.filter(
					(t) => t !== "read",
				)
					.map((t) => `"${t}"`)
					.join(", ")}]\nunattended = false\n` +
				`[sources.tasks.ceilings]\ntokens = ${card.worker.tokens}\nwall_seconds = ${card.worker.wallSeconds}\n` +
				`[sources.tasks.review_ceilings]\nusd = ${card.reviewer.budget.usd}\ntokens = ${card.reviewer.budget.tokens}\nwall_seconds = ${card.reviewer.budget.wallSeconds}\n` +
				`[sources.tasks.checks]\nwall_seconds = ${card.worker.checksWallSeconds}\n` +
				`${card.allocation === "full" ? model(RELAY_PROVIDER) : ""}${model(DIRECT_PROVIDER)}${reviewer}${providers}`;
			writeFileSync(policyFile, text);
			for (const p of Object.values(projects)) {
				writeFileSync(join(p.config, "band", "policy.toml"), text);
				await admitSmokeProject(p);
			}
			event("policy", { sha256: fileSha(policyFile), kindSha256: fileSha(kindTarget) });
		});

		// The completion attempt through the relay: its first payload drives the one fit pilot.
		const band = (p: SmokeProject, model: string, extra: string[]) =>
			launchBand(
				p,
				[card.binaries.band.path, "run", p.id, "--kind", "local-smoke", "--model", model, ...extra],
				owned,
				saveOwned,
				running,
				Math.min(60, card.deadlines.cleanupSeconds) * 1000,
			);
		if (relay)
			await phase("completion", async () => {
				const armedAt = logSize(serverLog);
				relay.armFit();
				const c = band(projects.completion, `${RELAY_PROVIDER}/${card.tuple.model}`, []);
				const result = await c.finish(card.deadlines.completionSeconds * 1000, signal);
				if (result.attemptId) attemptIds.push(result.attemptId);
				recordAttempts(projects.completion, owned, saveOwned);
				writeJson(join(run, "completion-result.json"), result);
				const pilot = JSON.parse(readFileSync(join(run, "evidence", "relay", "pilot.json"), "utf8")) as {
					ok?: boolean;
				};
				if (pilot.ok !== true) throw new Error("the relay's fit pilot did not pass");
				// Missing or ambiguous logs fail closed, and a later truncation invalidates the attempt.
				const records = readFileSync(join(run, "evidence", "relay", "relay.jsonl"), "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as { kind?: string; error?: string });
				const later = laterRequestsProblem(readLogFrom(serverLog, armedAt).text, records);
				if (later) throw new Error(`completion evidence: ${later}`);
				const granted = grantProblem(attemptEvent(projects.completion.state, "preflight")?.grant, card);
				if (granted) throw new Error(`completion grant: ${granted}`);
				const context = attemptEvent(projects.completion.state, "runtime-context");
				if (context?.status !== "recorded")
					throw new Error(`completion context: ${String(context?.status ?? "not recorded")}`);
				const verdict = await verifySmokeOutcome({
					project: projects.completion,
					result,
					workerModel: `${RELAY_PROVIDER}/${card.tuple.model}`,
					spawner: own,
				});
				if (verdict !== "passed") throw new Error(`the completion attempt was ${verdict}`);
				observeSampler("completion", armedAt);
			});

		// Two direct stops, never through the relay: an active cancel, then the wall limit. Both are timed from
		// band's runtime-started event, which is where band's own wall clock starts.
		for (const [name, wall, expected] of (card.allocation === "wall-only"
			? [["stop-wall", 60, "limit:wall"]]
			: [
					["stop-cancel", 180, "cancelled"],
					["stop-wall", 60, "limit:wall"],
				]) as [string, number, string][])
			await phase(name, async () => {
				if (name === "stop-wall") {
					const placement = readPlacement();
					writeJson(join(run, "wall-placement.json"), { mode: card.mode, placement });
					event("placement-observed", { phase: "stop-wall", placement });
				}
				const state = projects[name].state;
				const from = logSize(serverLog);
				const c = band(projects[name], `${DIRECT_PROVIDER}/${card.tuple.model}`, ["--max-wall-seconds", String(wall)]);
				const detail: Obj = { launchedAt: new Date().toISOString() };
				const startedUntil = Date.now() + card.deadlines.completionSeconds * 1000;
				let startedAt = runtimeStartedAt(state);
				while (startedAt === null && Date.now() < startedUntil && !signal.aborted && c.running()) {
					await sleep(200);
					startedAt = runtimeStartedAt(state);
				}
				detail.runtimeStartedAt = startedAt === null ? null : new Date(startedAt).toISOString();
				const window = (name === "stop-wall" ? 40 : wall) * 1000;
				const generating =
					startedAt === null
						? null
						: await awaitGeneration(state, serverLog, from, startedAt, startedAt + window, signal);
				detail.generationAt = generating;
				if (name === "stop-cancel" && generating) {
					detail.cancelRequestedAt = new Date().toISOString();
					c.interrupt();
				}
				if (name === "stop-wall" && generating && startedAt !== null) {
					await delay(Math.max(0, startedAt + 59500 - Date.now()), undefined, { signal });
					const last = generationSnapshot(
						attemptEvents(state),
						parseServerLog(completeLog(serverLog, from)),
						startedAt,
						Date.now(),
					);
					detail.deadlineObservation = last;
					detail.observationProblem = last
						? wallObservationProblem(generating, last, startedAt)
						: "no live deadline snapshot";
					detail.activeAtDeadline = detail.observationProblem === null;
				}
				const result = await c.finish((wall + 120) * 1000, signal);
				if (result.attemptId) attemptIds.push(result.attemptId);
				recordAttempts(projects[name], owned, saveOwned);
				const ended = attemptEvent(state, "runtime-ended");
				const journal = attemptEvents(state);
				const workers = journal.filter((e) => e.type === "scope" && e.role === "worker");
				const workerExit = journal.find((e) => e.type === "scope-ended" && e.unit === workers[0]?.unit)?.exit as
					| Exit
					| undefined;
				detail.workerScopeExit = workerExit ?? null;
				detail.stoppedAt = ended?.at ?? null;
				const until = Date.now() + 30_000;
				let requests = parseServerLog(completeLog(serverLog, from));
				let req = requests[0] ?? null;
				while (requests.length <= 1 && !(req?.released && req.cancelled) && Date.now() < until) {
					await delay(100, undefined, { signal });
					requests = parseServerLog(completeLog(serverLog, from));
					req = requests[0] ?? null;
				}
				const idleFrom = logSize(serverLog);
				await delay(IDLE_MS, undefined, { signal });
				const idleText = readLogFrom(serverLog, idleFrom).text;
				const stop: StopCaseRun = {
					mechanism: "process",
					generationObserved: generating !== null,
					settledAborted: false,
					clientExited: true,
					request: req,
					idle: parseServerLog(idleText),
					idleText,
				};
				const verdict = judgeStopCase(stop);
				const correlationProblem = generating ? observedStopProblem(generating, requests) : "no generation";
				Object.assign(detail, { result, workerStop: ended?.stop ?? null, requests, correlationProblem, stop, verdict });
				stopDetail[name] = detail;
				writeJson(join(run, `${name}.json`), detail);
				observeSampler(name, from);
				if (!generating) throw new Error(`${name}: no generation observed in time: inconclusive`);
				if (correlationProblem) throw new Error(`${name}: ${correlationProblem}`);
				if (name === "stop-wall" && detail.activeAtDeadline !== true)
					throw new Error("stop-wall: generation was not active at the deadline: inconclusive");
				if (!verdict.ok) throw new Error(`${name}: ${verdict.detail}`);
				if (
					workers.length !== 1 ||
					!workerExit ||
					workerExit.error ||
					workerExit.stopError ||
					workerExit.leftover ||
					(workerExit.code === null && workerExit.signal === null)
				)
					throw new Error(`${name}: worker scope exit/cleanup was not established`);
				if (ended?.stop !== expected)
					throw new Error(`${name}: band's worker stopped ${String(ended?.stop)}, expected ${expected}`);
			});
		outcome = "passed";
	} catch (error) {
		failure = (error as Error).message;
		outcome = /inconclusive/.test(failure) ? "inconclusive" : "failed";
		event("failed", { error: failure });
	}

	// Cleanup always runs: cooperative band stops, owned scopes, servers, then a sweep of band's own attempt units.
	const cleanupSeconds = Math.max(0, Math.min(card.deadlines.cleanupSeconds, (endsAt - Date.now()) / 1000));
	event("cleanup-started", { seconds: cleanupSeconds, deadline: new Date(endsAt).toISOString() });
	const cleanup = await cleanupOwned({
		run,
		owned,
		running,
		closers,
		seconds: cleanupSeconds,
		event,
		states: Object.values(projects).map((p) => p.state),
		save: saveOwned,
	});
	clearTimeout(workTimer);
	if (!cleanup.ok && outcome === "passed") outcome = "failed";
	const reportFile = join(run, "report.md");
	writeFileSync(
		reportFile,
		[
			`# Local attempt ${card.mode}: ${outcome}`,
			"",
			`- run: ${run}`,
			`- attempts: ${attemptIds.join(", ") || "none"}`,
			failure ? `- stopped: ${failure}` : "- every phase passed",
			`- cleanup: ${cleanup.ok ? "nothing left" : `remaining units ${cleanup.remainingUnits.join(", ")}; pids ${cleanup.remainingPids.join(", ")}`}`,
			card.mode === "rehearsal"
				? "- rehearsal: synthetic fixture identities and counts; this proves integration only, never a live tuple"
				: "- live: see the evidence directories for the qualified tuple",
			"",
			"## Phases",
			"",
			...phases.map((p) => `- ${p.name}: ${p.ok ? "ok" : `failed: ${p.error}`} (${p.seconds} s)`),
			"",
			"## Stops",
			"",
			"```json",
			JSON.stringify(stopDetail, null, 2),
			"```",
			"",
		].join("\n"),
	);
	const manifestFile = join(run, "manifest.json");
	writeJson(manifestFile, manifest(run, card, outcome, attemptIds, approvalRef, commonInputs));
	return { mode: card.mode, outcome, attemptIds, reportFile, manifestFile, cleanup };
}

/** A synthetic qualification for the rehearsal's fixture reviewer: labelled synthetic, never a live pin. */
function rehearsalReviewer(run: string, baseUrl: string, card: LocalRunCard) {
	const dir = join(run, "evidence", "rehearsal-reviewer");
	mkdirSync(dir, { recursive: true });
	const def = {
		...providerDefinition(card, baseUrl),
		models: [{ ...(providerDefinition(card, baseUrl).models as Obj[])[0], id: "fixture-reviewer" }],
	};
	const providerFile = join(run, "rehearsal-reviewer.json");
	writeFileSync(providerFile, JSON.stringify(def));
	const proof = (name: string) => {
		const text = `${JSON.stringify({ synthetic: true, proof: name, note: "rehearsal fixture; proves nothing about a model" })}\n`;
		writeFileSync(join(dir, `${name}.json`), text);
		return { file: `${name}.json`, sha256: sha256(text), outcome: "passed" };
	};
	const q = {
		schema: 1,
		backend: "ollama",
		provider: "rehearsal-reviewer",
		model: "fixture-reviewer",
		endpoint: baseUrl,
		providerSha256: fileSha(providerFile),
		piVersion: card.binaries.pi.version,
		ollamaVersion: FIXTURE_VERSION,
		modelDigest: FIXTURE_DIGEST,
		quantization: "FIXTURE",
		contextWindow: card.tuple.contextWindow,
		maxTokens: card.tuple.maxTokens,
		effectiveContext: card.tuple.contextWindow,
		thinking: ["high"],
		tools: REVIEW_TOOLS,
		parameters: "temperature 0",
		server: card.tuple.server,
		usage: { promptIncludesCache: true, cacheWrite: 0, abortedComplete: false },
		limitations: { limits: "advisory", backendStopNeedsObservation: true },
		evidence: {
			instructions: proof("instructions"),
			tools: Object.fromEntries(REVIEW_TOOLS.map((t) => [t, proof(`tool-${t}`)])),
			outputLimit: proof("output-limit"),
			usage: proof("usage"),
			abort: proof("abort"),
			processStop: proof("process-stop"),
			serverLaunch: proof("server-launch"),
		},
	};
	const file = join(dir, "qualification.json");
	writeJson(file, q);
	return {
		qualification: { file, sha256: fileSha(file) },
		provider: { file: providerFile, sha256: fileSha(providerFile) },
	};
}

/** Records band's attempt ids under a project's private state, so cleanup (and `cleanup`) can sweep their units. */
function recordAttempts(p: SmokeProject, owned: Owned, save: () => void) {
	recordAttemptsIn(p.state, owned, save);
}
function recordAttemptsIn(state: string, owned: Owned, save: () => void) {
	const root = join(state, "band", "attempts");
	if (!existsSync(root)) return;
	for (const id of readdirSync(root)) if (!owned.attempts.some((a) => a.id === id)) owned.attempts.push({ id, state });
	save();
}

/**
 * Launches `bin/band run` as a tracked child. It cannot run inside an owned scope: insideScope strips the
 * user-manager variables band needs to start its own scopes. A stop is cooperative first (SIGINT, so band cancels
 * and cleans up), and after `graceMs` the process group is killed.
 */
export function launchBand(
	p: SmokeProject,
	argv: string[],
	owned: Owned,
	save: () => void,
	running: Set<Running>,
	graceMs = 60_000,
) {
	const r = plainSpawner({ unit: "band", argv, env: { ...p.env }, cwd: p.root, output: "pipe" });
	if (r.child.pid !== undefined) owned.pids.push({ pid: r.child.pid, start: processStart(r.child.pid) });
	save();
	running.add(r);
	let stdout = "";
	let stderr = "";
	r.child.stdout?.setEncoding("utf8");
	r.child.stderr?.setEncoding("utf8");
	r.child.stdout?.on("data", (d) => {
		stdout += d;
	});
	r.child.stderr?.on("data", (d) => {
		stderr += d;
	});
	const closed = new Promise<void>((done) => r.child.once("close", () => done()));
	let escalation: ReturnType<typeof setTimeout> | undefined;
	const interrupt = () => {
		if (r.child.pid === undefined || r.child.exitCode !== null || r.child.signalCode !== null) return;
		try {
			process.kill(r.child.pid, "SIGINT");
		} catch {}
		escalation ??= setTimeout(() => void r.stop(), graceMs);
	};
	return {
		interrupt,
		running: () => r.child.exitCode === null && r.child.signalCode === null,
		finish: async (ms: number, signal: AbortSignal): Promise<RunOutcome> => {
			const onAbort = () => interrupt();
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(interrupt, ms);
			let exit: Exit;
			try {
				exit = await r.done;
				await closed;
			} finally {
				clearTimeout(timer);
				if (escalation) clearTimeout(escalation);
				signal.removeEventListener("abort", onAbort);
				running.delete(r);
				writeFileSync(join(p.base, "band.stdout"), stdout);
				writeFileSync(join(p.base, "band.stderr"), stderr);
			}
			const last = stdout.trim().split("\n").at(-1) ?? "";
			try {
				return JSON.parse(last) as RunOutcome;
			} catch {
				throw new Error(`band printed no outcome (exit ${JSON.stringify(exit)}): ${stderr.trim().slice(-500)}`);
			}
		},
	};
}

/** Waits for the backend to start generating a new request after `from`; the ISO time it did, or null. */
async function awaitGeneration(
	state: string,
	log: string,
	from: number,
	startedAt: number,
	until: number,
	signal: AbortSignal,
): Promise<GenerationObservation | null> {
	while (Date.now() < until && !signal.aborted) {
		const events = attemptEvents(state);
		if (events.some((e) => e.type === "runtime-text-delta")) {
			const snapshot = generationSnapshot(events, parseServerLog(completeLog(log, from)), startedAt, Date.now());
			if (snapshot) return snapshot;
		}
		await delay(200, undefined, { signal });
	}
	return null;
}

function completeLog(log: string, from: number): string {
	const text = readLogFrom(log, from).text;
	return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** Ends everything the run owns and reports what is left; never throws. */
export async function cleanupOwned(i: {
	run: string;
	owned: Owned;
	running: Set<Running>;
	closers: (() => Promise<void>)[];
	seconds: number;
	event: (type: string, fields?: Obj) => void;
	/** Every scratch project's private state: band's attempts there are swept even when band printed nothing. */
	states: string[];
	save: () => void;
}): Promise<LocalRunResult["cleanup"]> {
	const errors: string[] = [];
	const deadline = Date.now() + i.seconds * 1000;
	for (const state of i.states) recordAttemptsIn(state, i.owned, i.save);
	const attempt = async (what: string, fn: () => Promise<unknown>) => {
		try {
			await fn();
		} catch (error) {
			errors.push(`${what}: ${(error as Error).message}`);
		}
	};
	// Cooperative stop for band children first, so band's own cancel and cleanup run.
	for (const r of i.running)
		if (r.unit === "band" && r.child.pid !== undefined && r.child.exitCode === null) {
			try {
				process.kill(r.child.pid, "SIGINT");
			} catch {}
		}
	const grace = Date.now() + Math.min(60, i.seconds) * 1000;
	while ([...i.running].some((r) => r.unit === "band" && r.child.exitCode === null) && Date.now() < grace)
		await sleep(100);
	for (const close of i.closers) await attempt("close", close);
	await Promise.all(
		[...i.running].map((r) =>
			attempt(`stop ${r.unit}`, async () => {
				await r.stop();
				await r.done;
			}),
		),
	);
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
		...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
	};
	let manager = false;
	if (process.env.XDG_RUNTIME_DIR)
		await attempt("manager", async () => {
			const r = await spawnCapture("systemctl", ["--user", "is-system-running"], env, deadline);
			manager = (r.code === 0 && r.out.trim() === "running") || (r.code === 1 && r.out.trim() === "degraded");
			if (!manager) throw new Error("user manager unavailable during cleanup");
		});
	if (manager)
		for (const a of i.owned.attempts)
			await attempt(`sweep ${a.id}`, () =>
				stopAttemptUnits(a.id, env, (cmd, args, env) => spawnCapture(cmd, args, env, deadline)),
			);
	const remainingPids = i.owned.pids.filter(same).map((o) => o.pid);
	const remainingUnits: string[] = [];
	if (manager)
		for (const unit of i.owned.units) {
			try {
				const r = await spawnCapture("systemctl", ["--user", "is-active", `${unit}.scope`], env, deadline);
				if (["active", "activating", "deactivating"].includes(r.out.trim())) remainingUnits.push(unit);
			} catch (error) {
				errors.push(`inspect ${unit}: ${(error as Error).message}`);
				remainingUnits.push(unit);
			}
		}
	else if (errors.length > 0) remainingUnits.push(...i.owned.units);
	if (Date.now() > deadline) errors.push("cleanup allocation exhausted");
	const ok = errors.length === 0 && remainingPids.length === 0 && remainingUnits.length === 0;
	i.event("cleanup", { ok, errors, remainingPids, remainingUnits });
	return { ok, remainingUnits, remainingPids };
}

function spawnCapture(
	cmd: string,
	args: string[],
	env: Record<string, string>,
	deadline = Date.now() + 30000,
): Promise<{ code: number | null; out: string; err: string }> {
	return new Promise((resolve, reject) => {
		if (deadline <= Date.now()) {
			reject(new Error("cleanup allocation exhausted"));
			return;
		}
		const c = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let error: string | null = null;
		const timer = setTimeout(() => {
			error = `${cmd}: cleanup deadline exceeded`;
			c.kill("SIGKILL");
		}, deadline - Date.now());
		let out = "";
		let err = "";
		c.stdout.on("data", (d) => {
			out += d;
		});
		c.stderr.on("data", (d) => {
			err = (err + d).slice(-4000);
		});
		c.on("close", (code) => {
			clearTimeout(timer);
			if (error) reject(new Error(error));
			else resolve({ code, out, err });
		});
		c.on("error", (e) => {
			error = e.message;
		});
	});
}

function manifest(
	run: string,
	card: LocalRunCard,
	outcome: string,
	attemptIds: string[],
	approvalRef: string | null,
	commonInputs: CommonInputs | null,
) {
	const files: Record<string, string> = {};
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			const rel = relative(run, p);
			if (rel === "home" || rel === "bin" || rel === "manifest.json" || rel.startsWith("projects/")) continue;
			const st = statSync(p);
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) files[rel] = fileSha(p);
		}
	};
	walk(run);
	return {
		schema: 1,
		mode: card.mode,
		allocation: card.allocation,
		outcome,
		approvalRef,
		attemptIds,
		code: card.code,
		commonInputs,
		files,
	};
}

/**
 * Stops whatever the card's earlier runs may have left behind when their driver could not clean up (SIGKILL):
 * every run whose own cleanup did not record success. Units are stopped by name; a pid is signalled only while it is still the
 * process recorded at spawn, so a reused pid is never touched.
 */
export async function cleanupRuns(
	card: LocalRunCard,
): Promise<{ stopped: string[]; remainingUnits: string[]; remainingPids: number[] }> {
	const root = join(card.workDir, card.mode);
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
		...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
	};
	const manager = userManagerAvailable(process.env);
	const stopped: string[] = [];
	const remainingUnits: string[] = [];
	const remainingPids: number[] = [];
	const signal = (o: Owned["pids"][number], sig: NodeJS.Signals) => {
		if (!same(o)) return;
		try {
			process.kill(-o.pid, sig);
		} catch {
			try {
				process.kill(o.pid, sig);
			} catch {}
		}
	};
	for (const name of existsSync(root) ? readdirSync(root) : []) {
		const file = join(root, name, "owned.json");
		const events = join(root, name, "events.jsonl");
		if (!existsSync(file)) continue;
		// Only a run whose own cleanup succeeded is skipped; a failed cleanup is retried here.
		if (
			existsSync(events) &&
			readFileSync(events, "utf8")
				.split("\n")
				.some((l) => l.includes('"type":"cleanup"') && (JSON.parse(l) as { ok?: unknown }).ok === true)
		)
			continue;
		const owned = JSON.parse(readFileSync(file, "utf8")) as Owned;
		if (manager) {
			for (const unit of owned.units) {
				await stopUnit(unit, env);
				stopped.push(unit);
			}
			for (const a of owned.attempts) stopped.push(...(await stopAttemptUnits(a.id, env)));
		}
		for (const o of owned.pids) signal(o, "SIGTERM");
		const until = Date.now() + 10_000;
		while (owned.pids.some(same) && Date.now() < until) await sleep(100);
		for (const o of owned.pids) signal(o, "SIGKILL");
		await sleep(200);
		remainingPids.push(...owned.pids.filter(same).map((o) => o.pid));
		if (manager)
			for (const unit of owned.units) {
				const state = (await spawnCapture("systemctl", ["--user", "is-active", `${unit}.scope`], env)).out.trim();
				if (["active", "activating", "deactivating"].includes(state)) remainingUnits.push(unit);
			}
	}
	return { stopped, remainingUnits, remainingPids };
}

async function main(argv: string[]): Promise<number> {
	const { positionals, values } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { card: { type: "string" }, "approval-ref": { type: "string" } },
	});
	const command = positionals[0];
	if (positionals.length !== 1 || !values.card || !["rehearse", "run", "cleanup"].includes(command)) {
		console.error("usage: local-attempt.ts rehearse|run|cleanup --card <json> [--approval-ref <ref>]");
		return 2;
	}
	const card = readCard(JSON.parse(readFileSync(values.card, "utf8")));
	if (command === "cleanup") {
		const r = await cleanupRuns(card);
		console.log(JSON.stringify(r));
		return r.remainingPids.length === 0 && r.remainingUnits.length === 0 ? 0 : 1;
	}
	// Neither mode can switch itself to the other: the command and the card must agree.
	if ((command === "rehearse") !== (card.mode === "rehearsal")) {
		console.error(`local-attempt: ${command} needs a ${command === "rehearse" ? "rehearsal" : "live"} card`);
		return 2;
	}
	if (command === "run" && !values["approval-ref"]) {
		console.error("local-attempt: run needs --approval-ref naming the recorded live authority");
		return 2;
	}
	if (command === "rehearse" && values["approval-ref"]) {
		console.error("local-attempt: a rehearsal takes no approval reference");
		return 2;
	}
	const ac = new AbortController();
	const onSignal = () => ac.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		const result = await runLocalAttempt(card, ac.signal, scopeSpawner, values["approval-ref"] ?? null);
		console.log(JSON.stringify(result));
		return result.outcome === "passed" && result.cleanup.ok ? 0 : 1;
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
	}
}

if (import.meta.main)
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(`local-attempt: ${(error as Error).message}`);
			process.exitCode = 1;
		},
	);
