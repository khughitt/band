/** Serial admission for the two local-context arms after measuring both real first requests. */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadKind, loadPolicy, producerOf } from "../src/config.ts";
import { sealFile } from "../src/document.ts";
import { tryLock } from "../src/lock.ts";
import { readProviderDefinition } from "../src/provider.ts";
import { type RunDeps, type RunOptions, bandRun } from "../src/run.ts";
import { type Spawner, plainSpawner } from "../src/scopes.ts";
import { LOOPBACK_TEST_KEY, reserveRehearsalSlot, scoreContextSlot } from "./context-comparison.ts";
import { type ActorRoute, type ActorRoutes, actorProxy, publishActorRoute } from "./context-comparison/socket.ts";
import {
	type BackendRequest,
	type MeasuredFit,
	PI_MARGIN,
	backendSampler,
	logSize,
	parseServerLog,
	projectedTokens,
	readLogFrom,
	startObservationRelay,
} from "./local-proof.ts";

export type LocalArm = "full" | "selected";
export type HoldFirstRequest = (fit: MeasuredFit, signal: AbortSignal) => Promise<void>;
const arms = ["full", "selected"] as const;
const digest = /^[a-f0-9]{64}$/;
const scoreWallMs = 120_000;
export const PAIR_WINDOW = 36864;
export const PAIR_CAP = 1024;
export const PAIR_MODEL = "qwen3:8b";
export const PAIR_BUDGET = projectedTokens(PAIR_WINDOW - PI_MARGIN - PAIR_CAP, PAIR_CAP);

export interface LocalPairInputs<T> {
	store: string;
	cardSha256: string;
	signal: AbortSignal;
	reset: (arm: LocalArm, signal: AbortSignal) => Promise<void>;
	start: (
		arm: LocalArm,
		hold: HoldFirstRequest,
		signal: AbortSignal,
		workerExited: () => void,
	) => Promise<{
		backendReleased: boolean;
		row: T;
	}>;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** Owns both starts, fit holds, durable slot debits and cancellation until both actors exit. */
export async function executePair<T>(i: LocalPairInputs<T>) {
	if (!digest.test(i.cardSha256)) throw Error("invalid frozen local pair digest");
	const lock = tryLock(join(i.store, "local-pair.lock"));
	if (!lock) throw Error("local pair controller is already running");
	const stop = new AbortController();
	const signal = AbortSignal.any([i.signal, stop.signal]);
	const fits: Partial<Record<LocalArm, MeasuredFit>> = {};
	const rows: Partial<Record<LocalArm, T>> = {};
	const started: Promise<unknown>[] = [];
	const permit = { full: Promise.withResolvers<void>(), selected: Promise.withResolvers<void>() };

	try {
		for (const arm of arms)
			if (existsSync(join(i.store, `${arm}.spent`))) throw Error(`local pair slot already spent: ${arm}`);
		const fitDeadline = AbortSignal.any([signal, AbortSignal.timeout(240_000)]);
		const launch = async (arm: LocalArm) => {
			fitDeadline.throwIfAborted();
			const ready = Promise.withResolvers<void>();
			const hold: HoldFirstRequest = async (fit, client) => {
				client.throwIfAborted();
				if (fits[arm]) throw Error(`${arm} offered a second first request`);
				const n = fit.promptTokens;
				if (
					!digest.test(fit.originalSha256) ||
					!Number.isSafeInteger(n) ||
					n <= 0 ||
					fit.contextWindow !== PAIR_WINDOW ||
					fit.maxTokens !== PAIR_CAP ||
					n + PI_MARGIN + fit.maxTokens > fit.contextWindow ||
					projectedTokens(n, fit.maxTokens) > PAIR_BUDGET
				)
					throw Error(`${arm} fit does not satisfy the frozen tuple`);
				fits[arm] = { ...fit };
				ready.resolve();
				const held = AbortSignal.any([signal, client]);
				try {
					await abortable(permit[arm].promise, held);
				} catch (error) {
					stop.abort(error);
					throw error;
				}
			};
			const workerExited = Promise.withResolvers<void>();
			const completed = i.start(arm, hold, signal, workerExited.resolve).then((result) => {
				rows[arm] = result.row;
				return result;
			});
			started.push(completed);
			await abortable(
				Promise.race([
					ready.promise,
					completed.then(() => {
						throw Error(`${arm} exited before its first request passed fit`);
					}),
				]),
				fitDeadline,
			);
			return { completed, workerExited: workerExited.promise };
		};
		const runFull = await launch("full");
		const runSelected = await launch("selected");

		for (const [arm, run] of [
			["full", runFull],
			["selected", runSelected],
		] as const) {
			signal.throwIfAborted();
			const resetDeadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
			await i.reset(arm, resetDeadline);
			resetDeadline.throwIfAborted();
			signal.throwIfAborted();
			reserveRehearsalSlot(i.store, arm, {
				arm,
				cardSha256: i.cardSha256,
				originalSha256: fits[arm]?.originalSha256,
			});
			const timer = setTimeout(() => stop.abort(Error(`${arm} scored wall limit reached`)), scoreWallMs);
			void run.workerExited.then(() => clearTimeout(timer));
			permit[arm].resolve();
			try {
				const result = await abortable(run.completed, signal);
				if (!result.backendReleased) throw Error(`${arm} backend release and request accounting were not verified`);
			} finally {
				clearTimeout(timer);
			}
		}
		const result = { complete: true as const, fits, rows };
		sealFile(i.store, "local-pair.json", Buffer.from(`${JSON.stringify(result, null, 2)}\n`));
		return result;
	} catch (error) {
		stop.abort(error);
		await Promise.allSettled(started);
		if (!started.length) throw error;
		const result = { complete: false as const, detail: (error as Error).message, fits, rows };
		sealFile(i.store, "local-pair.json", Buffer.from(`${JSON.stringify(result, null, 2)}\n`));
		return result;
	} finally {
		lock.release();
	}
}

const actorEnv = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"TZ",
	"TERM",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"GH_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_INSTALL_ROOT",
	"PI_OFFLINE",
	"PYTHONDONTWRITEBYTECODE",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"GIT_CONFIG_KEY_1",
	"GIT_CONFIG_VALUE_1",
];
/** Give each actor only its own mounts and, for model roles, one fixed network route. */
export function privateLocalSpawner(i: {
	writable: string[];
	readonly: string[];
	reviewerCert?: string;
	project?: string;
	actorHome?: string;
	attemptsRoot?: string;
	routes?: ActorRoutes;
	qualificationRoute?: ActorRoute;
}): Spawner {
	const mounts = [
		...i.writable.map((path) => ({ path, flag: "--bind" })),
		...i.readonly.map((path) => ({ path, flag: "--ro-bind" })),
	];
	if (mounts.some(({ path }) => !isAbsolute(path) || path === "/" || resolve(path) !== path))
		throw Error("local actor mounts must be explicit non-root paths");
	return (spec) => {
		const env: Record<string, string> = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		for (const name of actorEnv) if (spec.env[name] !== undefined) env[name] = spec.env[name];
		const review = spec.unit.includes("-review-");
		const worker = spec.unit.includes("-worker-");
		const route = review ? i.routes?.reviewer : worker ? i.routes?.worker : i.qualificationRoute;
		const runtime: string[] = [];
		if (i.actorHome) {
			const home = join(i.actorHome, review ? "review" : worker ? "worker" : "tools");
			mkdirSync(home, { mode: 0o700, recursive: true });
			env.HOME = home;
			for (const [name, location] of Object.entries({
				XDG_CONFIG_HOME: "config",
				XDG_DATA_HOME: "data",
				XDG_STATE_HOME: "state",
				XDG_CACHE_HOME: "cache",
				GH_CONFIG_DIR: "gh",
			}))
				env[name] = join(home, location);
			runtime.push("--bind", home, home);
		}
		if (i.attemptsRoot) {
			const isRuntimePath = (name: string, kind: string) =>
				resolve(name) === name && dirname(name).startsWith(`${i.attemptsRoot}/`) && name.endsWith(`/${kind}`);
			const shim = env.PATH?.split(":")[0];
			if (shim && isRuntimePath(shim, "shim")) runtime.push("--ro-bind", shim, shim);
			if (worker || review) {
				const agent = env.PI_CODING_AGENT_DIR;
				const sessions = spec.argv[spec.argv.indexOf("--session-dir") + 1];
				if (
					!agent ||
					!isRuntimePath(agent, review ? "review-agent" : "agent") ||
					!sessions ||
					!isRuntimePath(sessions, review ? "sessions/review" : "sessions/worker")
				)
					throw Error("actor runtime paths escape its attempt");
				runtime.push("--bind", agent, agent, "--bind", sessions, sessions);
			}
		}
		if (review) {
			if (spec.env.FAKE_KEY !== LOOPBACK_TEST_KEY || !i.reviewerCert)
				throw Error("local fixture reviewer requires its fake key");
			env.FAKE_KEY = LOOPBACK_TEST_KEY;
			env.NODE_EXTRA_CA_CERTS = i.reviewerCert;
		}
		const gitfile = i.project && dirname(spec.cwd) === join(i.project, ".worktrees") ? join(spec.cwd, ".git") : null;
		return plainSpawner({
			...spec,
			env,
			argv: [
				"/usr/bin/bwrap",
				"--unshare-user",
				"--unshare-pid",
				"--unshare-net",
				"--die-with-parent",
				"--dev",
				"/dev",
				"--tmpfs",
				"/tmp",
				"--ro-bind",
				"/usr",
				"/usr",
				"--symlink",
				"usr/bin",
				"/bin",
				"--symlink",
				"usr/lib",
				"/lib",
				"--symlink",
				"usr/lib",
				"/lib64",
				"--ro-bind-try",
				"/etc/ld.so.cache",
				"/etc/ld.so.cache",
				...mounts.flatMap(({ path, flag }) => [flag, path, path]),
				...(gitfile ? ["--ro-bind", gitfile, gitfile] : []),
				...runtime,
				...(route ? ["--ro-bind", route.path, "/pair-route.sock"] : []),
				"--chdir",
				spec.cwd,
				"--",
				...(route ? ["/usr/bin/node", "--input-type=module", "-e", actorProxy, "--", String(route.port)] : []),
				...spec.argv,
			],
		});
	};
}

export interface PreparedArm {
	options: RunOptions;
	deps: RunDeps;
	expectedGuide: Buffer;
	expectedProfile: string;
}

function verifyPrivatePolicy(arm: PreparedArm, endpoint: string, reviewerEndpoint: string) {
	const policy = loadPolicy(arm.options.policyPath).tasks;
	const [worker] = policy.workers;
	const [reviewer] = policy.reviewers;
	if (!arm.options.kind) throw Error("local pair needs its private kind");
	const kind = loadKind(join(arm.deps.bandRoot, "kinds", `${arm.options.kind}.toml`));
	const producer = producerOf(kind);
	if (
		policy.workers.length !== 1 ||
		policy.reviewers.length !== 1 ||
		policy.reviewRoutes.size ||
		!worker?.provider ||
		worker.id !== `ollama/${PAIR_MODEL}` ||
		!worker.local ||
		!reviewer?.provider ||
		!("mode" in worker.credential) ||
		"mode" in reviewer.credential ||
		reviewer.credential.env !== "FAKE_KEY" ||
		readProviderDefinition(worker.provider).baseUrl !== endpoint ||
		readProviderDefinition(reviewer.provider).baseUrl !== reviewerEndpoint ||
		readFileSync(reviewer.credential.file, "utf8").trim() !== LOOPBACK_TEST_KEY ||
		arm.options.retry ||
		arm.options.overrides.reviewRoute ||
		arm.options.overrides.model !== worker.id ||
		producer.model.thinking !== "off" ||
		producer.budget.tokens !== PAIR_BUDGET ||
		producer.budget.wallSeconds !== 840 ||
		kind.deliverable !== "change" ||
		[...kind.tools].sort().join(",") !== "bash,read,write"
	)
		throw Error("local pair policy must grant only the pinned Ollama worker and the fake reviewer");
}

export function reconcilePairUsage(i: {
	fitPrompt: number;
	firstNativePrompt: number | null;
	native: { input: number; output: number; cacheKnown: number; cacheMissing: number };
	pi: { status: string; totalInput: number; output: number; cacheRead: number; cacheWrite: number };
}) {
	const inputDelta = i.native.input - i.pi.totalInput;
	const outputDelta = i.native.output - i.pi.output;
	const cacheReadDelta = i.native.cacheMissing ? null : i.native.cacheKnown - i.pi.cacheRead;
	return {
		inputDelta,
		outputDelta,
		cacheReadDelta,
		cacheObservation: i.native.cacheMissing ? "native cache count incomplete" : "measured",
		nativeCacheKnown: i.native.cacheKnown,
		nativeCacheMissing: i.native.cacheMissing,
		matches:
			i.pi.status === "complete" &&
			i.fitPrompt === i.firstNativePrompt &&
			inputDelta === 0 &&
			outputDelta === 0 &&
			i.pi.cacheWrite === 0 &&
			(cacheReadDelta === 0 || (cacheReadDelta === null && i.pi.cacheRead === 0 && i.native.cacheKnown === 0)),
	};
}

function relayObservation(dir: string, fit: MeasuredFit, offset: number, serverLog: string) {
	const server = parseServerLog(serverLog);
	type Row = {
		kind: string;
		at: string;
		startedAt?: string;
		status?: number;
		bodySha256?: string;
		logged?: BackendRequest;
	};
	const rows = readFileSync(join(dir, "relay.jsonl"))
		.subarray(offset)
		.toString()
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Row);
	const completed = rows.filter((r) => r.kind === "original" || r.kind === "forward");
	const original = completed.filter((r) => r.kind === "original");
	const backendReleased =
		original.length === 1 &&
		original[0].bodySha256 === fit.originalSha256 &&
		!rows.some((r) => r.kind === "fit-hold-refused" || r.kind === "refused") &&
		server.length === completed.length &&
		completed.every(
			(r, n) =>
				r.status === 200 &&
				r.logged?.released?.truncated === false &&
				r.logged.task === server[n].task &&
				r.logged.nCtxSlot === fit.contextWindow &&
				r.logged.generated <= fit.maxTokens &&
				server[n].httpStatus === 200,
		);
	const start = original[0]?.startedAt;
	const usage = server.reduce(
		(sum, req) => ({
			input: sum.input + req.promptTokens,
			cacheKnown: sum.cacheKnown + (req.cachedTokens ?? 0),
			cacheMissing: sum.cacheMissing + Number(req.cachedTokens === null),
			output: sum.output + req.generated,
		}),
		{ input: 0, cacheKnown: 0, cacheMissing: 0, output: 0 },
	);
	return {
		backendReleased,
		scoredMs: start ? Date.parse(completed.at(-1)?.at ?? start) - Date.parse(start) : null,
		requests: completed,
		firstNativePrompt: original[0]?.logged?.promptTokens ?? null,
		usage,
		sampler: server.length ? backendSampler(serverLog) : null,
	};
}

/** Run the real Band entry point inside a namespace already proven to contain loopback only. */
export async function runBandLocalPair(i: {
	store: string;
	cardSha256: string;
	signal: AbortSignal;
	backend: string;
	serverLog: string;
	reviewerEndpoint: string;
	prepare: (
		endpoints: Record<LocalArm, string>,
		routes: Record<LocalArm, ActorRoutes>,
	) => Promise<Record<LocalArm, PreparedArm>>;
	reset: LocalPairInputs<never>["reset"];
}) {
	const interfaces = readFileSync("/proc/net/dev", "utf8")
		.split("\n")
		.slice(2)
		.filter((line) => line.includes(":"))
		.map((line) => line.split(":")[0].trim());
	if (interfaces.length !== 1 || interfaces[0] !== "lo")
		throw Error("local pair controller needs its own loopback-only network namespace");
	const reviewer = new URL(i.reviewerEndpoint);
	if (
		reviewer.protocol !== "https:" ||
		reviewer.hostname !== "127.0.0.1" ||
		!reviewer.port ||
		reviewer.username ||
		reviewer.password ||
		reviewer.search ||
		reviewer.hash
	)
		throw Error("local pair reviewer must be an owned HTTPS loopback endpoint");
	const controllers: Awaited<ReturnType<typeof startObservationRelay>>[] = [];
	const holds: Partial<Record<LocalArm, HoldFirstRequest>> = {};
	const bridgeClosers: (() => Promise<void>)[] = [];
	const expose = async (leaf: string, endpoint: string) => {
		const bridge = await publishActorRoute(join(i.store, leaf), endpoint);
		bridgeClosers.push(bridge.close);
		return bridge.route;
	};
	const dirs: Partial<Record<LocalArm, string>> = {};
	const scoreOffsets: Partial<Record<LocalArm, number>> = {};
	try {
		for (const arm of arms) {
			const evidenceDir = join(i.store, `relay-${arm}`);
			mkdirSync(evidenceDir);
			dirs[arm] = evidenceDir;
			controllers.push(
				await startObservationRelay({
					backend: i.backend,
					listen: "127.0.0.1:0",
					model: PAIR_MODEL,
					contextWindow: PAIR_WINDOW,
					maxTokens: PAIR_CAP,
					budgetTokens: PAIR_BUDGET,
					evidenceDir,
					serverLog: i.serverLog,
					signal: i.signal,
					pilotWallMs: 110_000,
					beforeOriginal: async (fit, signal) => {
						const hold = holds[arm];
						if (!hold) throw Error(`${arm} fixture is not prepared`);
						await hold(fit, signal);
					},
				}),
			);
		}
		const endpoints = { full: controllers[0].url, selected: controllers[1].url };
		const reviewRoute = await expose("review.sock", i.reviewerEndpoint);
		const configured = await i.prepare(endpoints, {
			full: { reviewer: reviewRoute, worker: await expose("full.sock", endpoints.full) },
			selected: { reviewer: reviewRoute, worker: await expose("selected.sock", endpoints.selected) },
		});
		for (const arm of arms) verifyPrivatePolicy(configured[arm], endpoints[arm], i.reviewerEndpoint);
		if (
			configured.full.options.taskId === configured.selected.options.taskId ||
			configured.full.deps.attemptsRoot === configured.selected.deps.attemptsRoot ||
			!configured.full.expectedGuide.equals(configured.selected.expectedGuide) ||
			configured.full.expectedProfile !== configured.selected.expectedProfile ||
			configured.full.deps.globalInstructions !== configured.selected.deps.globalInstructions ||
			JSON.stringify(configured.full.deps.comparison?.pin) !==
				JSON.stringify(configured.selected.deps.comparison?.pin) ||
			arms.some(
				(arm) =>
					configured[arm].deps.comparison?.arm !== arm ||
					configured[arm].deps.comparison?.taskId !== configured[arm].options.taskId,
			)
		)
			throw Error("local pair requires distinct pinned fixture tasks and attempt stores");
		return await executePair({
			store: i.store,
			cardSha256: i.cardSha256,
			signal: i.signal,
			reset: async (arm, signal) => {
				await i.reset(arm, signal);
				scoreOffsets[arm] = logSize(i.serverLog);
			},
			start: async (arm, hold, signal, workerExited) => {
				const input = configured[arm];
				const relay = controllers[arm === "full" ? 0 : 1];
				const dir = dirs[arm] as string;
				let fitted: { fit: MeasuredFit; offset: number } | null = null;
				const started = performance.now();
				const rpcEntries: Record<string, unknown>[] = [];
				let observedBytes = 0;
				const maxObservedBytes = 16 * 1024 * 1024;
				holds[arm] = async (fit, client) => {
					fitted = { fit, offset: readFileSync(join(dir, "relay.jsonl")).length };
					await hold(fit, client);
				};
				relay.armFit();
				const outcome = await bandRun(
					{ ...input.options, signal },
					{
						...input.deps,
						observeWorkerEvent: (event) => {
							if (event.type !== "message_end" || observedBytes > maxObservedBytes) return;
							const bytes = Buffer.byteLength(JSON.stringify(event.message ?? null));
							observedBytes += bytes;
							if (observedBytes <= maxObservedBytes)
								rpcEntries.push({ type: "message", message: event.message, id: `rpc-${rpcEntries.length}` });
						},
						spawner: (spec) => {
							const actor = input.deps.spawner(spec);
							if (spec.unit.includes("-worker-")) void actor.done.then(workerExited);
							return actor;
						},
					},
				);
				await relay.drain();
				const workerRpc = {
					entries: rpcEntries,
					problem: observedBytes > maxObservedBytes ? "RPC evidence exceeded its bound" : undefined,
				};
				sealFile(i.store, `rpc-${arm}.json`, Buffer.from(JSON.stringify(workerRpc)));
				const haveFit = fitted as { fit: MeasuredFit; offset: number } | null;
				const offset = scoreOffsets[arm];
				const native =
					haveFit && offset !== undefined
						? relayObservation(dir, haveFit.fit, haveFit.offset, readLogFrom(i.serverLog, offset).text)
						: null;
				const row = outcome.attemptId
					? scoreContextSlot({
							...input,
							outcome,
							wallMs: Math.round(performance.now() - started),
							store: i.store,
							slot: arm,
							allowPartial: true,
							workerRpc,
						})
					: null;
				const usage = row?.worker.usage;
				const accounting =
					haveFit && native && usage
						? reconcilePairUsage({
								fitPrompt: haveFit.fit.promptTokens,
								firstNativePrompt: native.firstNativePrompt,
								native: native.usage,
								pi: usage,
							})
						: null;
				return {
					backendReleased:
						native?.backendReleased === true &&
						native.sampler?.temperature === 1 &&
						native.sampler.topP === 1 &&
						native.sampler.topK === 20 &&
						row?.delivery?.receipt.status === "matched" &&
						row.profileMatched &&
						accounting?.matches === true,
					row: {
						native,
						workerAttempt: row,
						accounting,
						disposition: outcome.ended,
						detail: outcome.detail ?? null,
						reviewer: "synthetic",
					},
				};
			},
		});
	} finally {
		await Promise.all([...controllers.map((relay) => relay.close()), ...bridgeClosers.map((close) => close())]);
	}
}
