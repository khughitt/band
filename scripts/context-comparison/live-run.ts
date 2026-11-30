/** Operator entry point for the separately authorized, one-use Ollama run. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sealFile } from "../../src/document.ts";
import type { FactEntry } from "../../src/facts.ts";
import { type Running, plainSpawner } from "../../src/scopes.ts";
import { TasksCli } from "../../src/tasks-cli.ts";
import {
	type LocalArm,
	PAIR_MODEL,
	PAIR_WINDOW,
	type PreparedArm,
	privateLocalSpawner,
	runBandLocalPair,
} from "../context-comparison-local.ts";
import { backendPlacement, backendSampler, logSize, qualifyLocalRoute, readLogFrom, sha256 } from "../local-proof.ts";
import { scoreSlugCase, slugCase } from "./case.ts";
import { comparisonEvidence } from "./evidence.ts";
import { prepareLocalPair } from "./fixture.ts";
import { UNVERIFIED_FIXTURE_REVIEW, scriptedLoopbackModel } from "./synthetic-review.ts";

const modelSha256 = "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41";
const ollamaSha256 = "8d1bf2a02560d3f67983cabec896a92089973d2bd50112e6a45b1e0934798e8b";
const corpusSha256 = "cc2224999b1720b575cff14d25f01bba8c0852a6767f0c2f175ace609844dc24";
const server = {
	cloudDisabled: true,
	numParallel: 1,
	maxLoadedModels: 1,
	keepAlive: -1,
	flashAttention: true,
	kvCacheType: "q8_0",
} as const;
const origin = "http://127.0.0.1:37241";

interface Pin {
	path: string;
	sha256: string;
}
interface LocalCard {
	band: { root: string; revision: string };
	lore: { root: string; revision: string };
	pi: Pin;
	piRuntime: string;
	tasks: Pin;
	ollama: Pin;
	facts: Pin;
	modelView: string;
	store: string;
	outsideCanaryPort: number;
}

async function fileHash(path: string, signal?: AbortSignal) {
	if (!isAbsolute(path) || !statSync(path).isFile()) throw Error("card expects an absolute file path");
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
	return hash.digest("hex");
}

async function verifyCard(card: LocalCard, env: Record<string, string>, signal: AbortSignal) {
	if (card.ollama.sha256 !== ollamaSha256 || !isAbsolute(card.store) || realpathSync(card.piRuntime) !== card.piRuntime)
		throw Error("unexpected executable or private path in card");
	for (const pin of [card.pi, card.tasks, card.ollama, card.facts]) {
		if ((await fileHash(pin.path, signal)) !== pin.sha256) throw Error(`input digest changed: ${pin.path}`);
	}
	for (const candidate of [card.band, card.lore]) {
		const git = (argv: string[]) =>
			execFileSync("/usr/bin/git", argv, { env, cwd: candidate.root, encoding: "utf8", timeout: 10_000 }).trim();
		if (git(["rev-parse", "HEAD"]) !== candidate.revision || git(["status", "--porcelain"]) !== "")
			throw Error("candidate revision or working tree differs from the card");
	}
	const corpus = join(card.lore.root, "instructions/AGENTS.md");
	if ((await fileHash(corpus, signal)) !== corpusSha256)
		throw Error("full instructions differ from the approved corpus");
	const tag = join(card.modelView, "manifests/registry.ollama.ai/library/qwen3/8b");
	if ((await fileHash(tag, signal)) !== modelSha256)
		throw Error("the private qwen3:8b tag differs from its approved manifest");
	const manifest = JSON.parse(readFileSync(tag, "utf8")) as {
		config: { digest: string; size: number };
		layers: { digest: string; size: number }[];
	};
	const blobs = [manifest.config, ...manifest.layers];
	if (blobs.length !== 5) throw Error("the approved model has five blob references");
	for (const { digest, size } of blobs) {
		if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error("invalid manifest digest");
		const blob = join(card.modelView, "blobs", digest.replace(":", "-"));
		if (statSync(blob).size !== size || (await fileHash(blob, signal)) !== digest.slice(7))
			throw Error(`model blob differs: ${digest}`);
	}
	if (execFileSync(card.pi.path, ["--version"], { env, encoding: "utf8", timeout: 10_000 }).trim() !== "1.1.0")
		throw Error("card requires Pi 1.1.0");
	return { corpus, blobs };
}

async function loopback<T>(path: string, signal: AbortSignal, body?: object) {
	const res = await fetch(`${origin}${path}`, {
		signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 60_000 : 3000)]),
		redirect: "error",
		...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
	});
	if (!res.ok) throw Error(`${path} answered HTTP ${res.status}`);
	return (await res.json()) as T;
}

async function verifyConfinement(card: LocalCard) {
	const links = readFileSync("/proc/net/dev", "utf8")
		.split("\n")
		.slice(2)
		.flatMap((line) => (line.includes(":") ? [line.split(":")[0].trim()] : []));
	if (links.length !== 1 || links[0] !== "lo") throw Error("run requires a private, loopback-only network namespace");
	if (!Number.isInteger(card.outsideCanaryPort) || card.outsideCanaryPort < 1 || card.outsideCanaryPort > 65535)
		throw Error("run requires a port for the owned outside canary");
	try {
		await fetch(`http://127.0.0.1:${card.outsideCanaryPort}/`, {
			signal: AbortSignal.timeout(1000),
			redirect: "error",
		});
	} catch {
		return;
	}
	throw Error("namespace could reach the outside canary");
}

async function main(cardPath: string, expected: string, approval: string) {
	const input = readFileSync(cardPath);
	if (sha256(input) !== expected || !/^[a-f0-9-]{36}$/.test(approval))
		throw Error("the run requires a pinned card and authorization receipt");
	const card = JSON.parse(input.toString()) as LocalCard;
	await verifyConfinement(card);
	const runnerStop = new AbortController();
	const signal = AbortSignal.any([runnerStop.signal, AbortSignal.timeout(1_020_000)]);
	for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => runnerStop.abort(Error(name)));
	const home = join(card.store, "home");
	const env = {
		PATH: "/usr/bin",
		HOME: home,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		PI_OFFLINE: "1",
	};
	const pinned = await verifyCard(card, env, signal);
	mkdirSync(card.store, { mode: 0o700 });
	mkdirSync(home);
	sealFile(card.store, "grant.json", Buffer.from(JSON.stringify({ cardSha256: expected, approval, pinned })));
	const serverLog = join(card.store, "server.log");
	writeFileSync(serverLog, "");
	let child: Running | undefined;
	const closeServer = async () => {
		const current = child;
		child = undefined;
		if (!current) return;
		await current.stop();
		const exited = await current.done;
		if (exited.error || exited.leftover || exited.stopError) throw Error("Ollama cleanup unverified");
		const pid = current.child.pid;
		if (pid === undefined) throw Error("Ollama's owned process group was never observed");
		const released = async () => {
			try {
				process.kill(-pid, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
			return new Promise<boolean>((resolve, reject) => {
				const connection = createConnection({ host: "127.0.0.1", port: Number(new URL(origin).port) });
				connection.setTimeout(1000, () => connection.destroy(Error("exit endpoint probe timed out")));
				connection.once("connect", () => {
					connection.destroy();
					resolve(false);
				});
				connection.once("error", (error) => {
					if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") resolve(true);
					else reject(error);
				});
			});
		};
		const stop = AbortSignal.timeout(10_000);
		while (!(await released())) await delay(100, undefined, { signal: stop });
		sealFile(card.store, `stop-${pid}.json`, Buffer.from(JSON.stringify({ pid, group: "absent", port: "refused" })));
	};
	const preload = async (name: string, bound: AbortSignal) => {
		const from = logSize(serverLog);
		const active = plainSpawner({
			unit: "private-local-pair-ollama",
			argv: [card.ollama.path, "serve"],
			cwd: card.store,
			env: {
				PATH: "/usr/bin",
				HOME: home,
				OLLAMA_HOST: new URL(origin).host,
				OLLAMA_MODELS: card.modelView,
				OLLAMA_NO_CLOUD: "1",
				OLLAMA_NUM_PARALLEL: "1",
				OLLAMA_MAX_LOADED_MODELS: "1",
				OLLAMA_CONTEXT_LENGTH: String(PAIR_WINDOW),
				OLLAMA_FLASH_ATTENTION: "1",
				OLLAMA_KV_CACHE_TYPE: "q8_0",
				OLLAMA_KEEP_ALIVE: "-1",
				OLLAMA_DEBUG: "1",
			},
			output: { logPath: serverLog },
		});
		child = active;
		const exited = active.done.then(() => {
			throw Error("Ollama exited during preload");
		});
		const ready = async () => {
			for (;;) {
				bound.throwIfAborted();
				try {
					return await loopback<{ version?: string }>("/api/version", bound);
				} catch {
					await delay(250, undefined, { signal: bound });
				}
			}
		};
		try {
			const version = await Promise.race([ready(), exited]);
			if (version.version !== "0.40.18") throw Error("owned Ollama server version differs");
			const loaded = await Promise.race([
				(async () => {
					await loopback("/api/generate", bound, {
						model: PAIR_MODEL,
						keep_alive: -1,
						options: { num_ctx: PAIR_WINDOW },
					});
					return (
						await loopback<{ models?: { name: string; digest: string; context_length: number }[] }>("/api/ps", bound)
					).models;
				})(),
				exited,
			]);
			if (
				loaded?.length !== 1 ||
				loaded[0].name !== PAIR_MODEL ||
				loaded[0].digest?.replace(/^sha256:/, "") !== modelSha256 ||
				loaded[0].context_length !== PAIR_WINDOW
			)
				throw Error("effective loaded model identity or context differs");
			const placement = backendPlacement(readLogFrom(serverLog, from).text);
			if (placement.total !== 37 || placement.offloaded < 18) throw Error("backend is below the 18/37 GPU layer floor");
			const status = { version, loaded, placement, from, pid: active.child.pid };
			sealFile(card.store, `preload-${name}.json`, Buffer.from(JSON.stringify(status)));
			return status;
		} catch (error) {
			await closeServer();
			throw error;
		}
	};
	let reviewer: Awaited<ReturnType<typeof scriptedLoopbackModel>> | undefined;
	const inputs: Partial<Record<LocalArm, PreparedArm>> = {};
	try {
		const launch = await preload("initial", AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
		reviewer = await scriptedLoopbackModel(card.store, env, [UNVERIFIED_FIXTURE_REVIEW, UNVERIFIED_FIXTURE_REVIEW]);
		const synthetic = reviewer;
		const facts = JSON.parse(readFileSync(card.facts.path, "utf8")) as Record<string, FactEntry>;
		const result = await runBandLocalPair({
			store: card.store,
			cardSha256: expected,
			signal,
			backend: origin,
			serverLog,
			reviewerEndpoint: reviewer.url,
			reset: async (arm, resetSignal) => {
				await closeServer();
				await preload(arm, resetSignal);
			},
			prepare: async (endpoints, routes) => {
				const qualification = AbortSignal.any([signal, AbortSignal.timeout(240_000)]);
				const configured = await prepareLocalPair({
					store: card.store,
					lore: { launcher: join(card.lore.root, "bin/lore"), revision: card.lore.revision },
					globalInstructions: pinned.corpus,
					bandRoot: card.band.root,
					pi: card.pi.path,
					piRuntime: card.piRuntime,
					tasks: card.tasks.path,
					facts,
					endpoints,
					routes,
					reviewer: synthetic,
					signal,
					qualify: async (provider, arm) => {
						const from = logSize(serverLog);
						const evidenceDir = join(card.store, `qualification-${arm}`);
						mkdirSync(evidenceDir);
						writeFileSync(join(evidenceDir, "server-launch.json"), JSON.stringify({ server, launch }));
						const spawner = privateLocalSpawner({
							writable: [evidenceDir, home],
							qualificationRoute: routes[arm].worker,
							readonly: [card.piRuntime],
							reviewerCert: synthetic.cert,
						});
						const checked = await qualifyLocalRoute({
							pi: card.pi.path,
							provider,
							env,
							evidenceDir,
							serverLog,
							server,
							spawner,
							signal: qualification,
						});
						const observed = backendSampler(readLogFrom(serverLog, from).text);
						if (
							checked.contextWindow !== PAIR_WINDOW ||
							checked.effectiveContext !== PAIR_WINDOW ||
							observed.temperature !== 1 ||
							observed.topP !== 1 ||
							observed.topK !== 20
						)
							throw Error("native qualification does not match the frozen context and sampler");
						const file = join(evidenceDir, "qualification.json");
						return { file, sha256: await fileHash(file, signal) };
					},
				});
				Object.assign(inputs, configured);
				return configured;
			},
		});
		await closeServer();
		await reviewer.close();
		reviewer = undefined;
		for (const arm of ["full", "selected"] as const) {
			const input = inputs[arm];
			const row = result.rows[arm]?.workerAttempt;
			if (!input) continue;
			const env = input.deps.env as Record<string, string>;
			const base = join(card.store, `fixture-${arm}`);
			const source = await new TasksCli({ bin: input.deps.tasksBin, cwd: join(base, "code"), env }).showNoFetch(
				input.options.taskId,
			);
			if (source.claim !== null) throw Error(`${arm} fixture retained a claim`);
			const score = row
				? await scoreSlugCase({ row, spawner: input.deps.spawner, env, state: dirname(input.deps.attemptsRoot) })
				: null;
			sealFile(
				card.store,
				`result-${arm}.json`,
				Buffer.from(
					JSON.stringify({
						score,
						selection:
							row?.delivery && input.deps.comparison
								? comparisonEvidence({
										loreRoot: card.lore.root,
										attemptsRoot: input.deps.attemptsRoot,
										attemptId: row.attemptId,
										pin: input.deps.comparison.pin,
									})
								: null,
						claim: source.claim,
						park: source.park,
					}),
				),
			);
		}
		if (!result.complete) throw Error(`local pair incomplete: ${result.detail}`);
	} finally {
		await Promise.all([closeServer(), reviewer?.close()]);
	}
}

const [cardPath, expected, approval] = process.argv.slice(2);
if (!cardPath || !expected || !approval || process.argv.length !== 5)
	throw Error("usage: node scripts/context-comparison/live-run.ts CARD SHA256 APPROVAL_RECEIPT");
await main(cardPath, expected, approval);
