import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readCredentialEnv } from "../src/agent-dir.ts";
import { attemptsRoot } from "../src/attempts.ts";
import { type Policy, loadPolicy } from "../src/config.ts";
import { bandEnv, which, workEnv } from "../src/environment.ts";
import { EventLog } from "../src/events.ts";
import { tryLock } from "../src/lock.ts";
import { bandRecords } from "../src/records.ts";
import { type Spawner, scopeSpawner, stopAttemptUnits, userManagerAvailable } from "../src/scopes.ts";
import { type Run, runCommand } from "../src/tasks-cli.ts";
import { digestFiles } from "../src/userfiles.ts";
import { keyUsage } from "./pilot/openrouter.ts";
import { type Locations, parsePortableJson, pilotLocations, portableJson } from "./pilot/paths.ts";
import { fields, list, object, text } from "./pilot/scoring.ts";
import {
	type ConstructedControl,
	type ControlDeps,
	prepareControl,
	seedControl,
	verifyControl,
} from "./replay/calibration.ts";
import { type CorpusInputs, loadCorpusInputs, prepareFrozen, selectFrozen, verifyCorpus } from "./replay/corpus.ts";
import { type ReplayDefinition, loadReplayDefinition } from "./replay/definition.ts";
import {
	type Adjudications,
	type Corpus,
	LIMITS,
	MODEL,
	type Phase,
	SCHEDULE_SEED,
	atomicWrite,
	readCorpus,
	sha,
} from "./replay/model.ts";
import {
	type RunState,
	readAuthorization,
	readRunState,
	reviewerPolicy,
	runPhase,
	schedule,
} from "./replay/runtime.ts";
import { readAdjudications, renderReplay, replayDigest, scoreReplay } from "./replay/scoring.ts";
export interface PreparedReplay {
	corpus: Corpus;
	controls: ConstructedControl[];
}
export interface ReplayCliDeps {
	/** band's code checkout. */
	repo: string;
	/** band's records directory: round-1 inputs and the exported replay; read only after the arguments parse. */
	records: string;
	definition: ReplayDefinition;
	env: NodeJS.ProcessEnv;
	pi: string;
	run: Run;
	spawner: Spawner;
	signal?: AbortSignal;
	now(): Date;
	print(value: string): void;
	locations(): Promise<Locations>;
	prepare(directory: string, policy: Policy, locations: Locations): Promise<PreparedReplay>;
	verify(prepared: PreparedReplay, directory: string, locations: Locations): Promise<void>;
	ready(): boolean;
	usage(key: string): Promise<number>;
	reap(id: string, directory: string, corpus: Corpus): Promise<void>;
}
interface Metadata {
	schema: 1;
	policyPath: string;
	policyDigest: string;
	corpusDigest: string;
	locations: Locations;
	controls: string[];
}
/** The exported replay, under band's records directory, never the code tree. */
const EXPORT = "docs/reports/cheap-model-pilot/reviewer-replay";
const USAGE =
	"replay: prepare --run-dir DIR --policy FILE | run --run-dir DIR --authorization FILE --phase pilot|controls|full --max-pairs N | score --run-dir DIR --file FILE | report --run-dir DIR";
function argumentsFor(args: string[]): { command: string; values: Record<string, string> } {
	const command = args[0];
	const required: Record<string, string[]> = {
		prepare: ["run-dir", "policy"],
		run: ["run-dir", "authorization", "phase", "max-pairs"],
		score: ["run-dir", "file"],
		report: ["run-dir"],
	};
	if (!Object.hasOwn(required, command) || args.length !== 1 + 2 * required[command].length) throw new Error(USAGE);
	const values: Record<string, string> = {};
	for (let i = 1; i < args.length; i += 2) {
		const key = args[i].slice(2);
		if (
			!args[i].startsWith("--") ||
			!required[command].includes(key) ||
			Object.hasOwn(values, key) ||
			!args[i + 1] ||
			args[i + 1].startsWith("--")
		)
			throw new Error(USAGE);
		values[key] = args[i + 1];
	}
	if (
		command === "run" &&
		(!["pilot", "controls", "full"].includes(values.phase) ||
			!/^[1-9][0-9]*$/.test(values["max-pairs"]) ||
			!Number.isSafeInteger(Number(values["max-pairs"])))
	)
		throw new Error(USAGE);
	return { command, values };
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
function load(directory: string): { prepared: PreparedReplay; metadata: Metadata; policy: Policy } {
	const m = fields(readJson(join(directory, "prepared.json")), "prepared metadata", [
		"schema",
		"policyPath",
		"policyDigest",
		"corpusDigest",
		"locations",
		"controls",
	]);
	if (m.schema !== 1) throw new Error("unsupported prepared metadata");
	const locations = fields(
		m.locations,
		"locations",
		["projects", "state", "home"],
		["worktrees", "storage", "records"],
	);
	for (const key of ["state", "home", ...(locations.records === undefined ? [] : ["records"])])
		if (!isAbsolute(text(locations[key], key))) throw new Error("invalid location root");
	for (const name of ["projects", "worktrees", "storage"])
		if (locations[name] !== undefined)
			for (const path of Object.values(object(locations[name], name)))
				if (!isAbsolute(text(path, "location path"))) throw new Error("invalid location path");
	const policyPath = text(m.policyPath, "policy path");
	const policy = loadPolicy(policyPath);
	const corpus = readCorpus(readJson(join(directory, "corpus.json")));
	if (
		m.policyDigest !== policy.digest ||
		m.corpusDigest !== replayDigest(corpus) ||
		corpus.inputs[policyPath] !== policy.digest
	)
		throw new Error("prepared policy/corpus identity drift");
	const controlPaths = list(m.controls, "controls");
	if (controlPaths.length !== 2 || new Set(controlPaths).size !== 2)
		throw new Error("both calibration bindings are required");
	const controls = controlPaths.map((p) => {
		const path = text(p, "control path");
		if (!["ena-short-list", "default-timeout"].some((id) => path === join(directory, "calibration", `${id}.json`)))
			throw new Error("control path escaped private directory");
		if (corpus.inputs[path] !== sha(readFileSync(path))) throw new Error("calibration record identity drift");
		return readJson(path) as ConstructedControl;
	});
	return { prepared: { corpus, controls }, metadata: m as unknown as Metadata, policy };
}
function links(directory: string, corpus: Corpus, calls: RunState["calls"], now: Date): Adjudications {
	const path = join(directory, "adjudications.json");
	return readAdjudications(
		existsSync(path)
			? readJson(path)
			: {
					schema: 1,
					corpusDigest: replayDigest(corpus),
					at: now.toISOString(),
					drafted: "band/replay (unadjudicated)",
					calls: {},
					inspections: [],
				},
		corpus,
		calls,
	);
}
function publicInventory(corpus: Corpus): object {
	const refs = (values: Record<string, string | null>) =>
		Object.entries(values)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, sha256], i) => ({ ref: `file-${i + 1}`, path, sha256 }));
	return {
		...corpus,
		inputs: refs(corpus.inputs),
		readFiles: refs(corpus.readFiles),
		runtime: { ...corpus.runtime, files: refs(corpus.runtime.files) },
		packets: corpus.packets.map((p) => ({ ...p, readFiles: refs(p.readFiles) })),
	};
}
function exportData(
	deps: ReplayCliDeps,
	directory: string,
	prepared: PreparedReplay,
	metadata: Metadata,
	state: RunState | null,
	adjudications: Adjudications,
	inputs: string[] = [],
): void {
	const { definition } = deps;
	const slots = state?.slots ?? schedule(prepared.corpus, SCHEDULE_SEED, definition.pilot);
	const report = scoreReplay(prepared.corpus, slots, state?.calls ?? [], adjudications, definition);
	if (state) {
		report.spend.providerIncrease =
			state.baseline === null ? 0 : (state.providerHighWater ?? state.baseline) - state.baseline;
		report.spend.conservative = Math.max(report.spend.catalog, report.spend.providerIncrease);
		report.lastStop = state.lastStop;
	}
	const files: Record<string, object> = {
		"prepared.json": {
			schema: 1,
			corpusDigest: replayDigest(prepared.corpus),
			policyDigest: metadata.policyDigest,
			corpus: publicInventory(prepared.corpus),
			slots,
		},
		"run.json": state ?? { schema: 1, started: false, slots, calls: [] },
		"adjudications.json": adjudications,
		"report.json": report,
	};
	for (const c of prepared.controls) files[`calibration/${c.id}.json`] = c;
	const records = deps.records;
	const destination = join(records, EXPORT);
	const root = realpathSync(records);
	const sourcePaths = [...Object.keys(prepared.corpus.inputs), ...inputs].map((p) => resolve(p));
	for (const path of [
		join(directory, "report.json"),
		join(directory, "report.md"),
		...Object.keys(files).map((name) => join(destination, name)),
		join(destination, "report.md"),
	]) {
		if (sourcePaths.includes(path)) throw new Error("report/export would overwrite an input");
		if (!path.startsWith(`${directory}/`)) {
			if (!path.startsWith(`${destination}/`)) throw new Error("export escaped report directory");
			let ancestor = dirname(path);
			while (!existsSync(ancestor)) ancestor = dirname(ancestor);
			if (
				realpathSync(ancestor) !== join(root, relative(records, ancestor)) ||
				(existsSync(path) && realpathSync(path) !== join(root, relative(records, path)))
			)
				throw new Error("export directory/file is a symlink outside the report area");
		}
	}
	atomicWrite(join(directory, "report.json"), json(report));
	atomicWrite(join(directory, "report.md"), renderReplay(report));
	mkdirSync(destination, { recursive: true });
	for (const [name, value] of Object.entries(files))
		atomicWrite(join(destination, name), json(JSON.parse(portableJson(value, metadata.locations))));
	const portable = JSON.parse(portableJson(report, metadata.locations));
	atomicWrite(join(destination, "report.md"), renderReplay(portable));
	deps.print(
		`calibration ${report.verdict}; calls ${state?.calls.length ?? 0}; pilot score ${report.phases.pilot.digest}; controls score ${report.phases.controls.digest}`,
	);
}
export async function replayMain(args: string[], deps: ReplayCliDeps): Promise<number> {
	let parsed: ReturnType<typeof argumentsFor>;
	try {
		parsed = argumentsFor(args);
	} catch (error) {
		deps.print((error as Error).message);
		return 2;
	}
	const { command, values } = parsed;
	let lock: ReturnType<typeof tryLock> = null;
	try {
		if (!deps.env.WORK_ROOT || !isAbsolute(deps.env.WORK_ROOT))
			throw new Error("WORK_ROOT must name persistent task storage");
		const workRoot = realpathSync(deps.env.WORK_ROOT);
		const { definition } = deps;
		const expectedDirs = definition.runDirectories.map((path) => join(workRoot, path));
		const directory = resolve(values["run-dir"]);
		if (!expectedDirs.includes(directory))
			throw new Error(
				"run-dir must be a canonical directory named by the frozen replay definition; keep the original spending ledger",
			);
		if (command === "prepare") mkdirSync(directory, { recursive: true, mode: 0o700 });
		else if (!existsSync(join(directory, "prepared.json"))) throw new Error("replay is not prepared");
		lock = tryLock(join(directory, "replay.lock"));
		if (!lock) throw new Error("replay state lock is held");
		if (command === "prepare") {
			if (existsSync(join(directory, "prepared.json"))) {
				const loaded = load(directory);
				await deps.verify(loaded.prepared, directory, loaded.metadata.locations);
				deps.print(`already prepared: ${loaded.metadata.corpusDigest}`);
				return 0;
			}
			const policyPath = resolve(values.policy);
			const policy = loadPolicy(policyPath);
			const locations = await deps.locations();
			const prepared = await deps.prepare(directory, policy, locations);
			prepared.corpus.inputs[policyPath] = policy.digest;
			readCorpus(prepared.corpus);
			const admission = reviewerPolicy(policy, prepared.corpus, LIMITS.perCall);
			const config = join(directory, "runtime-config.json");
			const existing = existsSync(config) ? object(readJson(config), "runtime configuration") : {};
			atomicWrite(
				config,
				json({
					...existing,
					model: MODEL,
					thinking: "high",
					tools: ["read", "grep", "find", "ls"],
					budget: admission.budget,
					policyDigest: policy.digest,
				}),
			);
			prepared.corpus.inputs[config] = sha(readFileSync(config));
			if (
				prepared.controls.length !== 2 ||
				new Set(prepared.controls.map((c) => c.id)).size !== 2 ||
				prepared.controls.some((c) => !["ena-short-list", "default-timeout"].includes(c.id))
			)
				throw new Error("both calibration records are required");
			const controls = prepared.controls.map((c) => {
				const path = join(directory, "calibration", `${c.id}.json`);
				atomicWrite(path, json(c));
				prepared.corpus.inputs[path] = sha(readFileSync(path));
				return path;
			});
			const metadata: Metadata = {
				schema: 1,
				policyPath,
				policyDigest: policy.digest,
				corpusDigest: replayDigest(prepared.corpus),
				locations,
				controls,
			};
			atomicWrite(join(directory, "corpus.json"), json(prepared.corpus));
			atomicWrite(join(directory, "prepared.json"), json(metadata));
			await deps.verify(prepared, directory, locations);
			exportData(deps, directory, prepared, metadata, null, links(directory, prepared.corpus, [], deps.now()));
			return 0;
		}
		const { prepared, metadata, policy } = load(directory);
		const corpus = prepared.corpus;
		if (command === "run") {
			const authorization = readAuthorization(
				readJson(resolve(values.authorization)),
				corpus,
				policy,
				definition.planCommit,
			);
			const config = fields(
				readJson(join(directory, "runtime-config.json")),
				"frozen runtime configuration",
				["model", "thinking", "tools", "budget", "policyDigest"],
				["oldRubricSha256", "cwdMetadata"],
			);
			if (
				replayDigest(config.budget) !== replayDigest(authorization.perCall) ||
				config.model !== MODEL ||
				config.thinking !== "high" ||
				config.policyDigest !== policy.digest ||
				replayDigest(config.tools) !== replayDigest(["read", "grep", "find", "ls"])
			)
				throw new Error("authorization differs from frozen effective runtime configuration");
			if (!deps.ready()) throw new Error("user systemd manager is unavailable; no plain-spawner fallback");
			const { reviewer } = reviewerPolicy(policy, corpus, authorization.perCall);
			const credentialEnv = readCredentialEnv(reviewer.credential);
			const key = credentialEnv[reviewer.credential.env];
			const environment = workEnv({
				base: deps.env,
				shimDir: join(directory, "shims"),
				ghConfigDir: join(directory, "gh"),
				passthrough: {},
			});
			const state = await runPhase(values.phase as Phase, Number(values["max-pairs"]), {
				definition,
				directory,
				corpus,
				authorization,
				policy,
				lock,
				spawner: deps.spawner,
				pi: deps.pi,
				env: environment,
				privatePaths: [join(deps.records, EXPORT)],
				credentialEnv,
				signal: deps.signal,
				verifyCorpus: () => deps.verify(prepared, directory, metadata.locations),
				usage: () => deps.usage(key),
				reap: (id) => deps.reap(id, directory, corpus),
				now: deps.now,
				adjudications: () =>
					links(
						directory,
						corpus,
						existsSync(join(directory, "run.json")) ? (readJson(join(directory, "run.json")) as RunState).calls : [],
						deps.now(),
					),
				onReport: async (state) =>
					exportData(deps, directory, prepared, metadata, state, links(directory, corpus, state.calls, deps.now()), [
						resolve(values.authorization),
					]),
			});
			return state.lastStop ? 1 : 0;
		}
		await deps.verify(prepared, directory, metadata.locations);
		const saved = join(directory, "run.json");
		const raw = existsSync(saved) ? (readJson(saved) as RunState) : null;
		const state = raw
			? readRunState(raw, { definition, directory, corpus, policy, authorization: raw.authorization })
			: null;
		let adjudications: Adjudications;
		if (command === "score") {
			const path = resolve(values.file);
			const bytes = readFileSync(path, "utf8");
			const value = JSON.parse(bytes);
			adjudications = readAdjudications(
				value?.pathFormat ? parsePortableJson(bytes, metadata.locations) : value,
				corpus,
				state?.calls ?? [],
			);
			scoreReplay(
				corpus,
				state?.slots ?? schedule(corpus, SCHEDULE_SEED, definition.pilot),
				state?.calls ?? [],
				adjudications,
				definition,
			);
		} else adjudications = links(directory, corpus, state?.calls ?? [], deps.now());
		exportData(
			deps,
			directory,
			prepared,
			metadata,
			state,
			adjudications,
			command === "score" ? [resolve(values.file)] : [],
		);
		if (command === "score" && resolve(values.file) !== join(directory, "adjudications.json"))
			atomicWrite(join(directory, "adjudications.json"), json(adjudications));
		return 0;
	} catch (error) {
		deps.print(`replay: ${(error as Error).message}`);
		return 1;
	} finally {
		lock?.release();
	}
}
export async function assertUnclaimed(path: string, run: Run, repo: string): Promise<void> {
	const target = existsSync(path) ? realpathSync(path) : resolve(path);
	const result = await run("tasks", ["claims"], repo);
	if (result.code !== 0) throw new Error("cannot establish source ownership from tasks claims");
	for (const value of list(object(JSON.parse(result.out), "ownership").claims, "claims")) {
		const claim = object(value, "claim");
		if (typeof claim.live !== "boolean") throw new Error("claim lacks liveness");
		const worktree = text(claim.worktree, "claim worktree");
		if (!isAbsolute(worktree)) throw new Error("claim worktree is not absolute");
		const ownerPath = existsSync(worktree) ? realpathSync(worktree) : resolve(worktree);
		if (claim.live && (ownerPath === target || ownerPath.startsWith(`${target}${sep}`)))
			throw new Error(`workspace has a live ownership claim: ${text(claim.id, "claim id")}`);
	}
}
function codeIdentity(repo: string): Record<string, string> {
	const files: Record<string, string> = {};
	const visit = (path: string) => {
		for (const entry of readdirSync(join(repo, path), { withFileTypes: true })) {
			const name = join(path, entry.name);
			if (entry.isDirectory()) visit(name);
			else if (entry.isFile()) files[name] = sha(readFileSync(join(repo, name)));
			else throw new Error("ambiguous code inventory entry");
		}
	};
	for (const path of ["src", "scripts/replay", "scripts/pilot"]) visit(path);
	for (const path of ["scripts/replay.ts", "package.json", "package-lock.json"])
		files[path] = sha(readFileSync(join(repo, path)));
	return files;
}
async function runtimeIdentity(deps: ReplayCliDeps): Promise<Corpus["runtime"]> {
	const pi = realpathSync(deps.pi);
	let packagePath = dirname(pi);
	let implementation: string | undefined;
	const extra: string[] = [];
	while (packagePath !== dirname(packagePath)) {
		const path = join(packagePath, "package.json");
		if (existsSync(path)) {
			const data = object(readJson(path), "pi installation");
			if (data.name === "hq-pi-pin") {
				const version = object(data.dependencies, "pi dependencies")["@earendil-works/pi-coding-agent"];
				if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
					throw new Error("ambiguous pinned pi version");
				implementation = join(
					deps.env.PI_INSTALL_ROOT ?? join(deps.env.HOME ?? "", ".local/share/pi"),
					version,
					"node_modules",
				);
				extra.push(path, join(packagePath, "package-lock.json"));
				break;
			}
			if (data.name === "@earendil-works/pi-coding-agent") {
				implementation = dirname(dirname(packagePath));
				break;
			}
		}
		packagePath = dirname(packagePath);
	}
	if (!implementation || !existsSync(implementation)) throw new Error("pi implementation identity is unavailable");
	const version = await deps.run(deps.pi, ["--version"], deps.repo);
	if (version.code !== 0 || !version.out.trim()) throw new Error("pi version unavailable");
	const hashes = digestFiles([realpathSync(process.execPath), pi, realpathSync(implementation), ...extra]);
	if (Object.values(hashes).some((v) => v === null)) throw new Error("runtime identity is incomplete");
	return { version: version.out.trim(), files: hashes as Record<string, string> };
}
function preparationDeps(
	deps: ReplayCliDeps,
	directory: string,
	locations: Locations,
	inputs: CorpusInputs,
): ControlDeps {
	return {
		run: deps.run,
		repo: deps.repo,
		records: deps.records,
		locations,
		attemptRoot: attemptsRoot(deps.env),
		outputDir: directory,
		oldRubric: inputs.definition.oldRubric,
		controls: inputs.definition.controls,
		rubric: readFileSync(join(deps.repo, "rubrics/code-review.md"), "utf8"),
		now: deps.now(),
		drafted: "band/replay",
		assertOwnership: (path) => assertUnclaimed(path, deps.run, deps.repo),
		frozen: () => selectFrozen(loadCorpusInputs(deps.records, locations)),
	};
}
export function productionDeps(): ReplayCliDeps {
	const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const env = process.env;
	const commandEnv = bandEnv(env);
	for (const key of ["WORK_ROOT", "PI_INSTALL_ROOT"]) if (env[key]) commandEnv[key] = env[key] as string;
	const run = runCommand(commandEnv, undefined, 600000);
	let records: string | undefined;
	const deps: ReplayCliDeps = {
		repo,
		get records() {
			records ??= bandRecords(repo);
			return records;
		},
		get definition() {
			return loadReplayDefinition(deps.records);
		},
		env,
		get pi() {
			return which("pi", env.PATH ?? "");
		},
		run,
		spawner: scopeSpawner,
		now: () => new Date(),
		print: (v) => process.stdout.write(`${v}\n`),
		ready: () => userManagerAvailable(env),
		usage: keyUsage,
		locations: async () => {
			const result = await run("tasks", ["projects"], repo);
			if (result.code !== 0) throw new Error(`tasks projects: ${result.err}`);
			const rows = list(object(JSON.parse(result.out), "projects").projects, "project rows");
			return {
				...pilotLocations(
					Object.fromEntries(
						rows.map((value) => {
							const p = object(value, "project");
							return [text(p.prefix, "prefix"), text(p.root, "registered root")];
						}),
					),
					env,
				),
				records: deps.records,
			};
		},
		prepare: async (directory, policy, locations) => {
			const inputs = loadCorpusInputs(deps.records, locations);
			const p = preparationDeps(deps, directory, locations, inputs);
			const sources = selectFrozen(inputs);
			const packets = [];
			for (const source of sources) packets.push(await prepareFrozen(source, p));
			const controls: ConstructedControl[] = [];
			for (const id of ["ena-short-list", "default-timeout"] as const) {
				const source = sources.find((s) => s.attempt === p.controls[id].attempt);
				if (!source) throw new Error("missing calibration source");
				const path = join(directory, "calibration", `${id}.json`);
				const control = existsSync(path) ? (readJson(path) as ConstructedControl) : await seedControl(id, source, p);
				await verifyControl(control, p);
				atomicWrite(path, json(control));
				controls.push(control);
				packets.push(await prepareControl(control, p));
			}
			const provisional: Corpus = {
				schema: 1,
				id: "preparing",
				packets,
				inputs: { ...inputs.hashes, [join(repo, "rubrics/code-review.md")]: sha(p.rubric) },
				readFiles: {},
				code: codeIdentity(repo),
				runtime: await runtimeIdentity(deps),
			};
			const admission = reviewerPolicy(policy, provisional, LIMITS.perCall);
			const config = join(directory, "runtime-config.json");
			atomicWrite(
				config,
				json({
					model: MODEL,
					thinking: "high",
					tools: ["read", "grep", "find", "ls"],
					budget: admission.budget,
					policyDigest: policy.digest,
					oldRubricSha256: sha(p.oldRubric),
					cwdMetadata: "recorded separately in the persisted system context",
				}),
			);
			provisional.inputs[config] = sha(readFileSync(config));
			for (const packet of packets) {
				const after = digestFiles(Object.keys(packet.readFiles));
				for (const [path, hash] of Object.entries(packet.readFiles))
					if (hash !== null && after[path] !== hash)
						throw new Error(`read identity changed during preparation: ${path}`);
				packet.readFiles = after;
				for (const [path, hash] of Object.entries(after)) {
					if (Object.hasOwn(provisional.readFiles, path) && provisional.readFiles[path] !== hash)
						throw new Error("conflicting prepared read inventories");
					provisional.readFiles[path] = hash;
				}
			}
			provisional.id = `replay-${replayDigest(provisional)}`;
			return { corpus: provisional, controls };
		},
		verify: async (prepared, directory, locations) => {
			const p = preparationDeps(deps, directory, locations, loadCorpusInputs(deps.records, locations));
			await verifyCorpus(prepared.corpus, p);
			for (const control of prepared.controls) await verifyControl(control, p);
		},
		reap: async (id, directory, corpus) => {
			const log = new EventLog(join(directory, "calls", id, "events.jsonl")).read();
			if (log.tornTail) throw new Error("call scope journal is torn; establish ownership before recovery");
			const scopes = log.events.filter((e) => e.type === "scope");
			for (const e of scopes)
				if (
					typeof e.unit !== "string" ||
					!e.unit.startsWith(`band-${id}-review-`) ||
					!corpus.packets.some((p) => p.cwd === e.cwd) ||
					!Array.isArray(e.argv) ||
					!e.argv.includes(join(directory, "calls", id, "sessions"))
				)
					throw new Error("cannot establish replay scope ownership");
			const units = await run(
				"systemctl",
				["--user", "list-units", "--all", "--plain", "--no-legend", `band-${id}-*`],
				repo,
			);
			if (units.code !== 0) throw new Error("cannot list replay scope ownership");
			for (const row of units.out.split("\n")) {
				const unit = row.trim().split(/\s+/)[0];
				if (unit?.endsWith(".scope") && !scopes.some((e) => `${e.unit}.scope` === unit))
					throw new Error("unrecorded replay scope; refuse cleanup");
			}
			await stopAttemptUnits(id, bandEnv(env));
		},
	};
	return deps;
}
if (import.meta.main) {
	const deps = productionDeps();
	const controller = new AbortController();
	deps.signal = controller.signal;
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	replayMain(process.argv.slice(2), deps)
		.then((code) => {
			process.exitCode = code;
		})
		.finally(() => {
			process.off("SIGINT", cancel);
			process.off("SIGTERM", cancel);
		});
}
