// The cheap-model pilot's operator (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, its scripts/pilot.ts section).
// band's attempt records are the truth and are never written here; the manifest is reconciled from them before every act.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskText } from "../src/adapters/tasks/brief.ts";
import { defaultBranch } from "../src/adapters/tasks/workspace.ts";
import { attemptsRoot } from "../src/attempts.ts";
import { loadPolicy, secretCredential } from "../src/config.ts";
import { bandEnv, which, workEnv, writeTasksShim } from "../src/environment.ts";
import { tryLock } from "../src/lock.ts";
import { loreLauncher } from "../src/lore.ts";
import { bandRecords } from "../src/records.ts";
import { scopeSpawner } from "../src/scopes.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";
import { spentFrom } from "./pilot/admission.ts";
import {
	type Manifest,
	type PilotTask,
	RESERVES,
	SELECTED,
	latestManifest,
	loadManifest,
	newManifest,
	saveManifest,
} from "./pilot/manifest.ts";
import { countedFor, handback, planNext, repairNeeded, settled } from "./pilot/next.ts";
import { keyUsage } from "./pilot/openrouter.ts";
import { type Locations, pilotLocations } from "./pilot/paths.ts";
import { auditAttempt, reconcile } from "./pilot/reconcile.ts";
import { type AttemptRecord, charges, scanAttempts, summarize } from "./pilot/records.ts";
import { ledger, tables, writeLedger } from "./pilot/report.ts";
import { loadRetrospective, readRound1Ledger, reportName, retrospectiveReport } from "./pilot/retrospective.ts";
import {
	assignLabels,
	findingsView,
	judgeable,
	packetEntry,
	parseJudgment,
	reveal,
	scoredInputs,
} from "./pilot/review.ts";
import { parseAdjudication, parseBlind } from "./pilot/scoring.ts";
import { draw, exclusion, parsePool, scratchBaseline } from "./pilot/select.ts";

const USAGE =
	"usage: pilot select [--seed N] | select --more N | screen <task> ok|reject <reason> | baseline | approve | next [--run] | review <task> [--preview] | judge <task> A=yes|no … [--merged L] [--note …] | judge <task> --file <set.json> | judge <task> --merged L | adjudicate <task> --file <adj.json> | include <attempt> yes|no <reason> | handback <task> | repair <attempt> <reason> | report | retrospective <annotation.json>";
const COMMANDS = new Set([
	"select",
	"screen",
	"baseline",
	"approve",
	"next",
	"review",
	"judge",
	"adjudicate",
	"include",
	"handback",
	"repair",
	"report",
	"retrospective",
]);

/** Reject malformed commands before opening the manifest or consulting any external tool. */
function validArgs(cmd: string, args: string[]): boolean {
	const text = (s: string | undefined) => Boolean(s?.trim()) && !s?.startsWith("--");
	if (cmd === "select")
		return (
			args.length === 0 ||
			(args.length === 2 &&
				["--seed", "--more"].includes(args[0]) &&
				/^-?\d+$/.test(args[1]) &&
				Number.isSafeInteger(Number(args[1])) &&
				(args[0] !== "--more" || Number(args[1]) > 0))
		);
	if (["baseline", "approve", "report"].includes(cmd)) return args.length === 0;
	if (cmd === "next") return args.length === 0 || (args.length === 1 && args[0] === "--run");
	if (cmd === "review") return text(args[0]) && (args.length === 1 || (args.length === 2 && args[1] === "--preview"));
	if (cmd === "handback" || cmd === "retrospective") return args.length === 1 && text(args[0]);
	if (cmd === "repair") return args.length === 2 && args.every(text);
	if (cmd === "screen" || cmd === "include")
		return (
			args.length === 3 &&
			text(args[0]) &&
			text(args[2]) &&
			(cmd === "screen" ? ["ok", "reject"] : ["yes", "no"]).includes(args[1])
		);
	if (cmd === "adjudicate") return args.length === 3 && text(args[0]) && args[1] === "--file" && text(args[2]);
	if (cmd === "judge") {
		if (args.length === 3 && args[1] === "--file") return text(args[0]) && text(args[2]);
		if (!text(args[0]) || args.length < 2) return false;
		const seen = new Set<string>();
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (arg === "--merged" || arg === "--note") {
				if (seen.has(arg) || !text(args[++i])) return false;
				seen.add(arg);
			} else {
				if (!/^[A-Z]=(yes|no)$/.test(arg) || seen.has(arg[0])) return false;
				seen.add(arg[0]);
			}
		}
		return true;
	}
	return false;
}

const bandRoot = dirname(dirname(fileURLToPath(import.meta.url)));
/** The pilot's reports live in band's records, resolved on first use so a command that needs none never asks `tasks`. */
let reportsCache: string | undefined;
const reportsDir = (): string => {
	reportsCache ??= join(bandRecords(bandRoot), "docs", "reports");
	return reportsCache;
};
let manifestCache: { requestedPath: string; path: string } | undefined;
const manifestPaths = () => {
	if (manifestCache === undefined) {
		const requestedPath = process.env.PILOT_MANIFEST || latestManifest(join(reportsDir(), "cheap-model-pilot"));
		const path = existsSync(requestedPath) ? realpathSync(requestedPath) : requestedPath;
		manifestCache = { requestedPath, path };
	}
	return manifestCache;
};
const manifestFile = () => manifestPaths().path;
const bandBin = join(bandRoot, "bin", "band");
const env = bandEnv(process.env);
const run = runCommand(env);
const policyPath = join(process.env.XDG_CONFIG_HOME || join(process.env.HOME ?? "", ".config"), "band", "policy.toml");
const stateDir = join(process.env.XDG_STATE_HOME || join(process.env.HOME ?? "", ".local", "state"), "band", "pilot");

const records = (m: Manifest): AttemptRecord[] =>
	scanAttempts(attemptsRoot(process.env), new Set(m.tasks.map((t) => t.id)), m.startedAt);
const catalog = (rs: AttemptRecord[]) => rs.reduce((a, r) => a + charges(r).worker + charges(r).reviewer, 0);
const pilotKey = () =>
	readFileSync(secretCredential(loadPolicy(policyPath).tasks.workers[0], "pilot key usage").file, "utf8").trim();
const keySinceStart = async (m: Manifest) =>
	m.keyUsageAtStart === null ? null : (await keyUsage(pilotKey())) - m.keyUsageAtStart;

function readJson(file: string): unknown {
	const text = readFileSync(file, "utf8");
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`${file}: ${String(error)}`);
	}
}

/** Load, reconcile with band's records, save what changed. Refuses to act on attempts whose evidence is missing. */
function settle(m: Manifest, rs: AttemptRecord[], locations: Locations, allowMissing = false): void {
	const r = reconcile(m, rs, auditAttempt, new Date());
	if (r.changed) saveManifest(manifestFile(), m, locations);
	if (r.missing.length && !allowMissing)
		throw new Error(
			`attempts ${r.missing.join(", ")} lack session evidence; restore it or decide with the person how to treat them`,
		);
}

async function main(argv: string[]): Promise<number> {
	const [cmd, ...rest] = argv;
	if (!cmd || !COMMANDS.has(cmd) || !validArgs(cmd, rest)) {
		console.error(USAGE);
		return 2;
	}
	const tasksBin = which("tasks", process.env.PATH ?? "");
	const tasks = new TasksCli({ bin: tasksBin, cwd: bandRoot, env });
	const projectsResult = await run(tasksBin, ["projects"], bandRoot);
	if (projectsResult.code !== 0) throw new Error(`tasks projects: ${projectsResult.err}`);
	const projects = JSON.parse(projectsResult.out) as { projects: { prefix: string; root: string }[] };
	const roots = Object.fromEntries(projects.projects.map((p) => [p.prefix, p.root]));
	const locations = pilotLocations(roots, process.env);

	if (cmd === "retrospective") {
		// Round 1 stays frozen (records crew/docs/specs/2026-10-18-severity-scoring-design.md, its round 1 section):
		// read its manifest and ledger, write only the new report.
		const reports = reportsDir();
		const round1Manifest = join(reports, "cheap-model-pilot", "round-1.json");
		const bytes = readFileSync(round1Manifest);
		const m = loadManifest(round1Manifest, locations);
		const rows = readRound1Ledger(readFileSync(join(reports, "2026-10-18-cheap-model-pilot-round-1.jsonl"), "utf8"));
		const r = loadRetrospective(readJson(rest[0]), bytes, m, rows);
		const out = join(reports, reportName(r));
		writeFileSync(out, retrospectiveReport(r, m, rows));
		console.log(out);
		return 0;
	}

	const path = manifestFile();
	// Manifest saves replace the inode, so lock a sidecar that every invocation can reopen.
	const lock = tryLock(join(realpathSync(dirname(path)), `.${basename(path)}.lock`));
	if (!lock) throw new Error(`manifest lock is held for ${path}; retry after the other pilot command exits`);
	try {
		return await runManifestCommand(cmd, rest, tasks, roots, locations);
	} finally {
		lock.release();
	}
}

async function runManifestCommand(
	cmd: string,
	rest: string[],
	tasks: TasksCli,
	roots: Record<string, string>,
	locations: Locations,
): Promise<number> {
	const tasksBin = tasks.bin;
	const { path, requestedPath } = manifestPaths();
	const load = () => loadManifest(path, locations, requestedPath);
	if (cmd === "select") {
		// `select` draws the first 12; `select --more N` draws N more from what is left, after screening rejected some.
		const moreArg = rest.indexOf("--more");
		const more = moreArg >= 0 ? Number(rest[moreArg + 1]) : null;
		if (more === null && existsSync(manifestFile())) throw new Error(`${manifestFile()} exists; use select --more N`);
		const seedArg = rest.indexOf("--seed");
		const m =
			more === null ? newManifest(seedArg >= 0 ? Number(rest[seedArg + 1]) : Date.now() % 2 ** 31, new Date()) : load();
		if (more !== null) {
			settle(m, records(m), locations);
			if (m.approvedAt) throw new Error("approved selection is frozen");
		}

		const ready = await run(
			tasksBin,
			["ready", "--all-projects", "--process", "direct", "--size", "xs", "--max-complexity", "mid", "-n", "1000"],
			bandRoot,
		);
		if (ready.code !== 0) throw new Error(`tasks ready: ${ready.err}`);
		const trialsDir = roots.flows ? join(roots.flows, "evals", "trials") : null;
		let lore: string | undefined;
		const profile = async (root: string) => {
			lore ??= loreLauncher(tasksBin, env);
			const r = await run(lore, ["profile", "resolve", root, "--json"], root);
			if (r.code !== 0) throw new Error(`lore profile resolve ${root}: ${r.err}`);
			return (JSON.parse(r.out) as { profiles: { name: string }[] }).profiles[0]?.name ?? "none";
		};
		const known = new Set(m.candidates.map((c) => c.id));
		const pool = parsePool(ready.out, roots).filter((r) => !known.has(r.id));
		const candidate = (row: (typeof pool)[number], excluded: string | null) => ({
			id: row.id,
			project: row.project,
			root: row.root,
			title: excluded === null ? row.title : null,
			complexity: row.complexity,
			excluded,
			screen: null,
			baseline: null,
		});
		const eligible: typeof pool = [];
		for (const row of pool) {
			const excluded = await exclusion(row, { run, tasks, trialsDir, now: new Date(), profile });
			if (excluded) m.candidates.push(candidate(row, excluded));
			else eligible.push(row);
		}
		// Rejected draws remain history but free their project slots for replacements.
		const drawnPer = new Map<string, number>();
		for (const c of m.candidates.filter((x) => !x.excluded && x.screen?.ok !== false && x.baseline?.ok !== false))
			drawnPer.set(c.project, (drawnPer.get(c.project) ?? 0) + 1);
		const want = more ?? SELECTED + RESERVES;
		const drawn: typeof pool = [];
		for (const row of draw(eligible, m.seed + m.candidates.length, eligible.length)) {
			if (drawn.length === want) break;
			const n = drawnPer.get(row.project) ?? 0;
			if (n >= 2) continue;
			drawnPer.set(row.project, n + 1);
			drawn.push(row);
		}
		for (const row of drawn) m.candidates.push(candidate(row, null));
		saveManifest(manifestFile(), m, locations);
		console.log(
			`drew ${drawn.length} candidates (seed ${m.seed}); screen each with: pilot screen <task> ok|reject "<reason>"`,
		);
		return 0;
	}

	const m = load();
	// Round 1's ledger and report are frozen: a report would write a schema-2 ledger over them. Refuse before reconciling,
	// which may save the manifest.
	if (cmd === "report" && m.round === 1)
		throw new Error(
			"round 1 is frozen: pilot report is not run on it again; pilot retrospective writes its separate report",
		);
	const rs = records(m);
	settle(m, rs, locations, cmd === "report");
	if (m.approvedAt && ["screen", "baseline"].includes(cmd)) throw new Error("approved selection is frozen");
	if (cmd === "screen") {
		const [id, verdict, reason] = rest;
		const c = m.candidates.find((x) => x.id === id && !x.excluded);
		if (!c || (verdict !== "ok" && verdict !== "reject") || !reason)
			throw new Error('usage: screen <task> ok|reject "<reason>"');
		c.screen = { ok: verdict === "ok", reason };
		saveManifest(manifestFile(), m, locations);
		return 0;
	}
	if (cmd === "baseline") {
		const policy = loadPolicy(policyPath);
		const ac = new AbortController();
		for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => ac.abort());
		const shimDir = join(stateDir, "shim");
		writeTasksShim(shimDir, tasksBin);
		const ghDir = join(stateDir, "gh-empty");
		mkdirSync(ghDir, { recursive: true });
		for (const c of m.candidates.filter((x) => x.screen?.ok && !x.baseline)) {
			if (ac.signal.aborted) break;
			const work = workEnv({
				base: process.env,
				shimDir,
				ghConfigDir: ghDir,
				passthrough: policy.tasks.projectEnv[c.project] ?? {},
			});
			c.baseline = await scratchBaseline(c.root, c.id, {
				run: runCommand(work, ac.signal),
				spawner: scopeSpawner,
				env: work,
				wallMs: policy.tasks.checksWallSeconds * 1000,
				logDir: join(stateDir, "baselines"),
				home: process.env.HOME ?? "",
				// The worktree rules: harvest test timings before a worktree is removed.
				harvest: async (worktree) => {
					const r = await run("tt-report", ["--project", c.project], worktree);
					return {
						ok: r.code === 0,
						detail: r.code === 0 ? "harvested" : `tt-report exited ${r.code}: ${r.err.trim()}`,
					};
				},
				signal: ac.signal,
			});
			saveManifest(manifestFile(), m, locations);
			console.log(
				`${c.id}: ${c.baseline.ok ? "baseline ok" : `baseline red: ${c.baseline.detail}`}${c.baseline.retained ? `; scratch worktree kept at ${c.baseline.retained}` : ""}`,
			);
		}
		return ac.signal.aborted ? 130 : 0;
	}
	if (cmd === "approve") {
		const drawn = m.candidates.filter((c) => !c.excluded);
		if (drawn.some((c) => !c.screen)) throw new Error("screen every drawn candidate before approval");
		const accepted = drawn.filter((c) => c.screen?.ok);
		if (accepted.some((c) => !c.baseline?.ok))
			throw new Error("every accepted candidate needs a passing baseline before approval");
		if (accepted.length !== SELECTED + RESERVES)
			throw new Error(
				`approval requires exactly ${SELECTED + RESERVES} accepted candidates (eight selected and four reserves); screen or reject extras first`,
			);
		if (accepted.some((c) => accepted.filter((other) => other.project === c.project).length > 2))
			throw new Error("approval requires at most two accepted candidates per project");
		if (!m.approvedAt) {
			if (m.keyUsageAtStart === null) m.keyUsageAtStart = await keyUsage(pilotKey());
			m.approvedAt = new Date().toISOString();
			saveManifest(manifestFile(), m, locations);
		}
		console.log(`approved; key usage at start US$${m.keyUsageAtStart}`);
		console.log(
			`selected: ${accepted
				.slice(0, SELECTED)
				.map((c) => c.id)
				.join(", ")}`,
		);
		console.log(
			`reserves: ${accepted
				.slice(SELECTED)
				.map((c) => c.id)
				.join(", ")}`,
		);
		return 0;
	}
	if (cmd === "include") {
		const [id, yes, reason] = rest;
		const n = m.attempts.find((a) => a.attemptId === id);
		if (!n || (yes !== "yes" && yes !== "no") || !reason) throw new Error('usage: include <attempt> yes|no "<reason>"');
		if (!n.audit || n.audit.verdictSeen.length + n.audit.namesSeen.length === 0)
			throw new Error(`${id} has no exposure flag to decide`);
		n.inclusion = { include: yes === "yes", reason };
		saveManifest(manifestFile(), m, locations);
		return 0;
	}

	if (cmd === "handback") {
		const t = m.tasks.find((t) => t.id === rest[0]);
		if (!t?.left || t.handbackAt) throw new Error(`${rest[0]} has no pending handback`);
		// Invoking this command confirms the printed manual disposition and cleanup are complete.
		t.handbackAt = new Date().toISOString();
		saveManifest(manifestFile(), m, locations);
		console.log(`${t.id}: completed manual handback acknowledged`);
		return 0;
	}
	if (cmd === "repair") {
		const r = rs.find((r) => r.id === rest[0]);
		const n = m.attempts.find((n) => n.attemptId === rest[0]);
		if (!r || !n || !repairNeeded(r)) throw new Error(`${rest[0]} has no repairable fault`);
		if (n.repair) throw new Error(`${rest[0]} repair already acknowledged`);
		n.repair = { at: new Date().toISOString(), reason: rest[1] };
		saveManifest(manifestFile(), m, locations);
		return 0;
	}

	const live = (id: string) => {
		const show = spawnSync(tasksBin, ["show", "--no-fetch", id], { env, encoding: "utf8" });
		if (show.status !== 0) throw new Error(`tasks show --no-fetch ${id}: ${show.stderr}`);
		const t = (JSON.parse(show.stdout) as { task: Omit<TaskText, "body"> & { body?: string } }).task;
		return {
			title: t.title,
			...(t.long_title !== undefined && { long_title: t.long_title }),
			...(t.tldr !== undefined && { tldr: t.tldr }),
			body: t.body ?? "",
		};
	};

	if (cmd === "next") {
		const doRun = rest.includes("--run");
		for (;;) {
			const rs = records(m);
			settle(m, rs, locations);
			const spent = spentFrom(catalog(rs), await keySinceStart(m));
			const step = planNext({ m, records: rs, spent, bandBin, live });
			console.log(JSON.stringify({ spent, step }));
			if (step.kind === "admit") {
				const c = m.candidates.find((x) => x.id === step.candidate);
				if (!c) throw new Error(`candidate ${step.candidate} vanished`);
				m.tasks.push({
					id: c.id,
					project: c.project,
					root: c.root,
					row: step.row,
					snapshot: live(c.id),
					admittedAt: new Date().toISOString(),
					base: null,
					labels: null,
					judgment: null,
					left: null,
					handbackAt: null,
					replaces: step.replaces,
				});
				saveManifest(manifestFile(), m, locations);
				continue;
			}
			if (step.kind === "handback") {
				console.log(
					[
						"hand back and discard:",
						...step.commands,
						`Only after completing manual disposition and cleanup, confirm with: pilot handback ${step.task}`,
					].join("\n  "),
				);
				return 1;
			}
			if (step.kind === "instructions-changed" || step.kind === "cut-short" || step.kind === "replace") {
				const t = m.tasks.find((x) => x.id === step.task);
				if (!t) throw new Error(`task ${step.task} vanished`);
				const reason =
					step.kind === "cut-short"
						? `cut short: ${step.detail}`
						: step.kind === "replace"
							? `replaced: ${step.detail}`
							: "instructions changed";
				t.left = { reason, at: new Date().toISOString() };
				saveManifest(manifestFile(), m, locations);
				console.log(
					[
						"hand back and discard:",
						...handback(t, rs),
						`Only after completing manual disposition and cleanup, confirm with: pilot handback ${t.id}`,
					].join("\n  "),
				);
				return 1;
			}
			if (step.kind !== "attempt") return step.kind === "refuse" ? 1 : 0;
			if (!doRun) return 0;
			const before = new Set(rs.map((r) => r.id));
			const band = spawnSync(step.argv[0], step.argv.slice(1), {
				env: process.env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
			});
			if (band.error) throw band.error;
			const printed = band.stdout.trim().split("\n").at(-1) ?? "";
			const after = records(m);
			const fresh = after.filter((r) => !before.has(r.id) && r.task === step.task);
			if (fresh.length !== 1)
				throw new Error(`expected one new attempt for ${step.task}, found ${fresh.length}; band printed ${printed}`);
			// The same reconcile a later invocation would run: base, audit and instructions all come from the records.
			settle(m, after, locations);
			console.log(
				JSON.stringify({ attempt: fresh[0].id, printed, note: m.attempts.find((a) => a.attemptId === fresh[0].id) }),
			);
			const t = m.tasks.find((x) => x.id === step.task);
			if (t?.left)
				console.log(
					[
						`set stopped: ${t.left.reason}`,
						"hand back and discard:",
						...handback(t, after),
						`Only after completing manual disposition and cleanup, confirm with: pilot handback ${t.id}`,
					].join("\n  "),
				);
			return 0;
		}
	}

	if (cmd === "report") {
		const rows = ledger(m, rs);
		const date = new Date().toISOString().slice(0, 10);
		const out = join(reportsDir(), `${date}-cheap-model-pilot-round-${m.round}.jsonl`);
		writeLedger(out, rows, locations);
		console.log(tables(rows, { catalog: catalog(rs), key: await keySinceStart(m) }));
		console.error(`ledger: ${out}`);
		return 0;
	}

	const t = m.tasks.find((x) => x.id === rest[0]);
	if (!t) throw new Error(`no pilot task ${rest[0]}`);
	const counted = [...countedFor(t.id, rs).values()];
	if (cmd === "review") {
		const preview = rest.includes("--preview");
		if (!preview) {
			const why = judgeable(t, counted, m.attempts);
			if (why) throw new Error(`${t.id}: ${why}`);
		}
		let labels = t.labels;
		if (!labels && preview) labels = Object.fromEntries(counted.map((r, i) => [String.fromCharCode(65 + i), r.id]));
		if (!labels) {
			labels = assignLabels(
				counted.map((r) => r.id),
				m.seed + t.row,
			);
			t.labels = labels;
			saveManifest(manifestFile(), m, locations);
		}
		for (const [label, id] of Object.entries(labels)) {
			const r = rs.find((x) => x.id === id);
			if (!r) throw new Error(`attempt ${id} not found`);
			const e = await packetEntry(label, r, run);
			console.log(
				`\n=== ${label}: ${e.branch} (${e.worktree})\nworker stopped: ${e.workerStop ?? "not recorded"}; checks: ${e.checks}; uncommitted work: ${e.uncommitted ? "yes (not mergeable as it stands)" : "no"}; matches what band reviewed: ${e.matchesReviewed}\n${e.diffStat}\n${e.diff}`,
			);
		}
		// Judged blind and not yet adjudicated: the model-blind findings view the person adjudicates against, again.
		if (!preview && m.scoring === "severity" && t.judgment && !settled(m, t)) printFindings(t, labels, rs);
		return 0;
	}
	// judge and adjudicate. A scored round (severity scoring design, "Order") judges blind, adjudicates, then records integration.
	const scored = m.scoring === "severity";
	const file = rest[1] === "--file" ? rest[2] : null;
	const mergedOnly = rest.length === 3 && rest[1] === "--merged" ? rest[2] : null;
	if (!scored && file !== null) throw new Error("this round is not scored; judge with A=yes|no");
	if (scored && file === null && mergedOnly === null) throw new Error("a scored round judges with --file");
	const why = judgeable(t, counted, m.attempts);
	if (why) throw new Error(`${t.id}: ${why}`);
	if (!t.labels) throw new Error(`${t.id}: run review on the complete set first`);
	const printHandback = (keep: string | null, lead: string) =>
		console.log(
			[
				"",
				lead,
				...handback(
					t,
					rs.filter((r) => r.id !== keep),
				).slice(2),
			].join("\n  "),
		);
	if (scored && cmd === "judge" && file !== null) {
		// Written once and bound to the tree band last recorded, which the reviewer read when there was a review.
		if (t.judgment) throw new Error(`${t.id}: already judged blind; later changes belong in adjudicate`);
		const now = await scoredInputs(t.labels, rs, run);
		const unrecorded = Object.keys(now.trees).find((label) => now.matches[label] !== true);
		if (unrecorded) throw new Error(`${unrecorded}: the worktree no longer matches band's last recorded change`);
		const b = parseBlind(readJson(file), now.facts, now.trees);
		const mergeable = Object.fromEntries(Object.entries(b.scores).map(([label, s]) => [label, s.mergeable]));
		const at = new Date().toISOString();
		t.judgment = { mergeable, merged: null, note: b.note, at, scores: b.scores, drafted: b.drafted };
		saveManifest(manifestFile(), m, locations);
		printFindings(t, t.labels, rs);
		return 0;
	}
	if (cmd === "adjudicate" && file !== null) {
		const blind = t.judgment?.scores;
		if (!blind) throw new Error(`${t.id}: judge blind with --file first`);
		if (t.adjudication) throw new Error(`${t.id}: already adjudicated`);
		const now = await scoredInputs(t.labels, rs, run);
		const moved = Object.entries(now.trees).find(([label, tree]) => {
			const was = blind[label]?.tree;
			return was?.head !== tree.head || was.uncommittedDigest !== tree.uncommittedDigest;
		});
		if (moved) throw new Error(`${moved[0]}: the tree moved since judge`);
		const input = readJson(file);
		t.adjudication = parseAdjudication(input, blind, now.facts, new Date().toISOString());
		saveManifest(manifestFile(), m, locations);
		console.log(reveal(t.labels, rs).join("\n"));
		printHandback(
			null,
			`adjudication recorded; integrate at most one final yes branch yourself, then record it with pilot judge ${t.id} --merged <label> before discarding it. If integrating none, hand the task back or close it yourself, then discard:`,
		);
		return 0;
	}
	if (scored && mergedOnly !== null) {
		if (!t.judgment || !t.adjudication) throw new Error(`${t.id}: adjudicate before recording integration`);
		if (t.adjudication.labels[mergedOnly]?.mergeable !== true)
			throw new Error(`--merged ${mergedOnly}: only a label whose final call is mergeable can be recorded as merged`);
		if (t.judgment.merged && t.judgment.merged !== mergedOnly)
			throw new Error("completed integration cannot be cleared or changed");
		await recordMerged(t, mergedOnly, rs);
		t.judgment.merged = mergedOnly;
		saveManifest(manifestFile(), m, locations);
		console.log(reveal(t.labels, rs).join("\n"));
		printHandback(
			t.labels[mergedOnly],
			`${mergedOnly}'s branch already integrated; close the task, then discard the rest:`,
		);
		return 0;
	}
	const j = parseJudgment(rest.slice(1), t.labels);
	if (j.merged) {
		if (!t.judgment || Object.entries(j.mergeable).some(([label, yes]) => t.judgment?.mergeable[label] !== yes))
			throw new Error("first judge without --merged; record completed integration with the same judgments");
		await recordMerged(t, j.merged, rs);
	}
	if (t.judgment?.merged && j.merged !== t.judgment.merged)
		throw new Error("completed integration cannot be cleared or changed");
	t.judgment = { ...j, at: new Date().toISOString() };
	saveManifest(manifestFile(), m, locations);
	console.log(reveal(t.labels, rs).join("\n"));
	printHandback(
		j.merged ? t.labels[j.merged] : null,
		j.merged
			? `${j.merged}'s branch already integrated; close the task, then discard the rest:`
			: "judgment recorded; integrate at most one yes branch yourself, then repeat judge with the same decisions and --merged <label> before discarding it. If integrating none, hand the task back or close it yourself, then discard:",
	);
	return 0;
}

/** The reviewer's findings without models, then the step that reads them (severity scoring design, "Order"). */
function printFindings(t: PilotTask, labels: Record<string, string>, rs: AttemptRecord[]): void {
	const scores = t.judgment?.scores;
	if (!scores) throw new Error(`${t.id}: judged without blind scores`);
	const person = Object.fromEntries(Object.entries(scores).map(([label, s]) => [label, s.verification]));
	console.log([...findingsView(labels, rs, person), "", `next: pilot adjudicate ${t.id} --file <adj.json>`].join("\n"));
}

/** The integration a merge claims: the label's branch still holds band's recorded head and is in the default branch. */
async function recordMerged(t: PilotTask, label: string, rs: AttemptRecord[]): Promise<void> {
	const mergedId = t.labels?.[label];
	const r = rs.find((r) => r.id === mergedId);
	const ws = r && summarize(r).workspace;
	if (!r || !ws) throw new Error("merged attempt has no workspace branch");
	const change =
		r.events.findLast((e) => e.type === "change-after-checks") ?? r.events.findLast((e) => e.type === "change");
	if (typeof change?.head !== "string" || !change.head) throw new Error("merged attempt has no recorded head");
	if (change.uncommittedDigest !== null)
		throw new Error("recorded change has uncommitted work or missing digest evidence; cannot record it as merged");
	const def = await defaultBranch(t.root, run);
	const head = await run("git", ["-C", t.root, "rev-parse", "--verify", `refs/heads/${ws.branch}^{commit}`], t.root);
	if (head.code !== 0) throw new Error(`cannot resolve attempt branch: ${head.err.trim()}`);
	const contains = await run(
		"git",
		["-C", t.root, "merge-base", "--is-ancestor", change.head, head.out.trim()],
		t.root,
	);
	if (contains.code !== 0) throw new Error("attempt branch no longer contains its recorded head");
	const integrated = await run(
		"git",
		["-C", t.root, "merge-base", "--is-ancestor", head.out.trim(), `refs/heads/${def}`],
		t.root,
	);
	// The recorded head is on this branch, so its ancestry into the default follows too.
	if (integrated.code !== 0)
		throw new Error(`${ws.branch} is not integrated into refs/heads/${def}: ${integrated.err.trim()}`);
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		console.error(`pilot: ${(error as Error).message}`);
		process.exit(1);
	},
);
