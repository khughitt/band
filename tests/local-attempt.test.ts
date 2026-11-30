import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type LocalRunCard,
	cleanupOwned,
	cleanupRuns,
	codeDigest,
	generationSnapshot,
	grantProblem,
	laterRequestsProblem,
	launchBand,
	observeRunInputs,
	observedStopProblem,
	phaseSampler,
	processStart,
	profileReaderDigest,
	readCard,
	runLocalAttempt,
	runtimeStartedAt,
	wallObservationProblem,
} from "../scripts/local-attempt.ts";
import { SMOKE_TASK, createSmokeProject } from "../scripts/smoke.ts";
import { which } from "../src/environment.ts";
import { readQualification } from "../src/local.ts";
import { plainSpawner, userManagerAvailable } from "../src/scopes.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { fixtureLore } from "./helpers/lore.ts";
import { TASKS_BIN, registerLore } from "./helpers/tasks-project.ts";
import { isolatedXdg, tmpDir } from "./helpers/tmp.ts";

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("wall snapshots bind one live backend task", () => {
	const start = 100000;
	const event = (ms: number) => ({ type: "runtime-text-delta", at: new Date(ms).toISOString() });
	const request = {
		task: 3,
		promptTokens: 13000,
		nCtxSlot: 32768,
		cachedTokens: 500,
		generated: 0,
		released: null,
		cancelled: false,
		httpStatus: null,
	};
	const first = { task: 3, journalAt: 139000, observedAt: 140000 };
	const last = { task: 3, journalAt: 155000, observedAt: 159500 };
	it.each(["cancel", "wall"])("binds %s final cancellation to the same sole observed request", () => {
		const stopped = { ...request, cancelled: true, released: { nTokens: 13001, truncated: false } };
		expect(observedStopProblem(first, [stopped])).toBeNull();
		expect(observedStopProblem(first, [stopped, { ...stopped, task: 4 }])).not.toBeNull();
		expect(observedStopProblem(first, [{ ...stopped, task: 4 }])).not.toBeNull();
		expect(observedStopProblem(first, [])).not.toBeNull();
	});
	it("observes real text before any n_gen progress without inferring token counts", () => {
		expect(generationSnapshot([event(139000)], [request], start, 140000)).toEqual(first);
		expect(wallObservationProblem(first, last, start)).toBeNull();
	});
	it.each([
		[[], [request]],
		[[{ type: "usage", at: new Date(139000).toISOString() }], [request]],
		[[event(99000)], [request]],
		[[event(141000)], [request]],
		[[event(139000)], []],
		[[event(139000)], [request, { ...request, task: 4 }]],
		[[event(139000)], [{ ...request, cancelled: true }]],
		[[event(139000)], [{ ...request, released: { nTokens: 13050, truncated: false } }]],
		[[event(139000), { type: "runtime-ended", at: new Date(139500).toISOString() }], [request]],
	])("refuses missing, stale, future or ambiguous observations %#", (events, requests) => {
		expect(generationSnapshot(events, requests, start, 140000)).toBeNull();
	});
	it.each([
		[{ ...first, observedAt: 140001 }, last],
		[first, { ...last, observedAt: 160000 }],
		[first, { ...last, observedAt: 159499 }],
		[first, { ...last, journalAt: 154499 }],
		[first, { ...last, journalAt: first.journalAt }],
		[first, { ...last, task: 4 }],
		[first, { ...last, journalAt: Number.NaN }],
	])("refuses a late first observation or invalid deadline snapshot %#", (a, b) => {
		expect(wallObservationProblem(a, b, start)).not.toBeNull();
	});
});

it("requires sampler evidence from this phase instead of reusing qualification", () => {
	const log = join(tmpDir(), "server.log");
	const previous = readFileSync("tests/fixtures/local/backend-settings.log", "utf8");
	writeFileSync(log, previous);
	const from = Buffer.byteLength(previous);
	expect(() => phaseSampler(log, from)).toThrow(/sampler/);
	writeFileSync(log, previous + previous);
	expect(phaseSampler(log, from)).toEqual({ temperature: 1, topP: 1, topK: 20 });
	writeFileSync(log, previous + previous + previous.replace("top_k = 20", "top_k = 10"));
	expect(() => phaseSampler(log, from)).toThrow(/conflicting/);
});
const pin = (path: string) => ({ path, sha256: sha(path) });
const installRoot = process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi");
const realPi = existsSync(join(installRoot, "1.1.0", "node_modules", ".bin", "pi"));
const manager = userManagerAvailable(process.env);
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const freePort = () =>
	new Promise<number>((r) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const port = (s.address() as { port: number }).port;
			s.close(() => r(port));
		});
	});
function wrapper(dir: string, name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return path;
}

/** A key-by-key environment for fixture git and tasks calls under a private HOME. */
const fixtureEnv = (home: string) => ({
	PATH: process.env.PATH ?? "",
	HOME: home,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
});

const KIND = `name = "local-smoke"
source = "tasks"
deliverable = "change"
process = "direct"
size = "xs"
consult = "never"
context = ["global", "project", "profile"]
tools = ["read", "write", "bash"]
required = ["model", "tools", "budget.tokens", "budget.wallSeconds"]

[flow]
procedure = "single-pass/1"
producer = "worker"

[team.worker.model]
provider = "ollama"
model = "qwen3:8b"
thinking = "off"

[team.worker.budget]
tokens = 860160
wall_seconds = 1800

[review]
rubric = "rubrics/code-review.md"
models = []
[review.budget]
usd = 0.25
tokens = 100000
wall_seconds = 900

[checks]
wall_seconds = 120
`;

interface Options {
	mode: "rehearsal" | "live";
	allocation?: "full" | "wall-only";
	ollama?: Record<string, unknown>;
	blockTasksInit?: boolean;
	pi?: "real" | "fake";
	band?: "real" | "stand-in" | "no-outcome";
	readinessSeconds?: number;
}

/** A card over stand-ins (or the real tools) in a private work directory; `markers` collects what stand-ins ran. */
async function card(o: Options) {
	const dir = tmpDir("band-local-card-");
	const work = join(dir, "work");
	const markers = join(dir, "markers");
	writeFileSync(markers, "");
	const home = join(dir, "home");
	const config = join(dir, "config");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(join(home, ".agents", "bin"), { recursive: true });
	const global = join(home, ".pi", "agent", "AGENTS.md");
	writeFileSync(global, "# global\n");
	wrapper(
		join(home, ".agents", "bin"),
		"harness-facts",
		`case "$2" in
headless-controls) echo '{"fact":"headless-controls","harness":"pi","type":"set","status":"probed","value":["prompt","abort"],"version":"1.1.0"}' ;;
usage-reported) echo '{"fact":"usage-reported","harness":"pi","type":"set","status":"probed","value":["tokens","cost"],"version":"1.1.0"}' ;;
*) echo null ;;
esac`,
	);
	wrapper(join(home, ".agents", "bin"), "review-effort", `echo 'fixture effort helper'`);
	mkdirSync(join(config, "tasks"), { recursive: true });
	writeFileSync(join(config, "tasks", "projects.toml"), "[projects]\n");
	const loreEnv = { ...fixtureEnv(dir), XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(dir, "state") };
	const selector = fixtureLore(loreEnv, global);
	registerLore(
		loreEnv,
		`case "$1 $2" in
"profile session") echo 'profile: fixture' ;;
"context select") exec '${selector.launcher.replaceAll("'", "'\\''")}' "$@" ;;
*) exit 64 ;;
esac`,
	);
	const tasks = o.blockTasksInit
		? wrapper(
				dir,
				"tasks",
				`if [ "$1" = init ]; then echo "tasks $$" >> ${markers}; exec sleep 30; fi\nexec ${TASKS_BIN} "$@"`,
			)
		: TASKS_BIN;
	const pi = o.pi === "real" ? which("pi", process.env.PATH ?? "") : wrapper(dir, "pi", `exec ${FAKE_PI} "$@"`);
	const band =
		o.band === "real"
			? resolve("bin/band")
			: wrapper(
					dir,
					"band",
					`echo "band $$" >> ${markers}\n${o.band === "no-outcome" ? "" : `echo '{"ended":"unfinished"}'`}\nexit 1`,
				);
	let ollama: string | null = null;
	if (o.mode === "live") {
		const cfg = join(dir, "ollama.json");
		writeFileSync(cfg, JSON.stringify({ marker: markers, ...o.ollama }));
		ollama = wrapper(
			dir,
			"ollama",
			`exec ${process.execPath} ${resolve("tests/fixtures/local/stand-in-ollama.ts")} ${cfg}`,
		);
	}
	const kind = join(dir, "local-smoke.toml");
	writeFileSync(kind, KIND);
	const key = join(dir, "key");
	writeFileSync(key, "fake\n");
	const c: LocalRunCard = {
		schema: 1,
		task: "local-model-proof",
		mode: o.mode,
		allocation: o.allocation ?? "full",
		workDir: work,
		bandRoot: resolve("."),
		binaries: {
			band: pin(band),
			tasks: pin(tasks),
			pi: { ...pin(pi), installRoot, version: "1.1.0" },
			ollama: ollama ? pin(ollama) : null,
		},
		sourceHome: home,
		sourceConfigHome: config,
		ports: { direct: await freePort(), relay: await freePort() },
		kind: pin(kind),
		tuple: {
			model: "qwen3:8b",
			contextWindow: 32768,
			maxTokens: 1024,
			gpu: { minLayers: 18, totalLayers: 37 },
			sampler: { temperature: 1, topP: 1, topK: 20 },
			server: {
				cloudDisabled: true,
				numParallel: 1,
				maxLoadedModels: 1,
				keepAlive: -1,
				flashAttention: true,
				kvCacheType: "q8_0",
			},
			modelStore: o.mode === "live" ? { dir: join(dir, "models"), manifestSha256: "0".repeat(64) } : null,
		},
		worker: { tokens: 860160, wallSeconds: 1800, checksWallSeconds: 120 },
		reviewer:
			o.mode === "live"
				? {
						id: "openrouter/fake-reviewer",
						family: "fake/b",
						credential: { env: "FAKE_KEY", file: key },
						budget: { usd: 0.25, tokens: 100000, wallSeconds: 900 },
						provider: null,
					}
				: {
						id: "rehearsal-reviewer/fixture-reviewer",
						family: "fixture/reviewer",
						credential: null,
						budget: { usd: 0.25, tokens: 100000, wallSeconds: 900 },
						provider: null,
					},
		deadlines: {
			readinessSeconds: o.readinessSeconds ?? 20,
			preloadSeconds: 10,
			completionSeconds: 600,
			cleanupSeconds: 30,
		},
		code: { tree: codeDigest(resolve(".")) },
		rehearsal: null,
	};
	if (o.mode === "live") {
		const base = join(dir, "input-probe");
		mkdirSync(base);
		const project = await createSmokeProject({
			base,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				USER: "band-test",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			policyText: "",
			registryFile: join(config, "tasks", "projects.toml"),
			task: SMOKE_TASK,
			spawner: plainSpawner,
		});
		const commonInputs = await observeRunInputs(c, project, plainSpawner);
		const manifests = {} as { full: ReturnType<typeof pin>; wallOnly: ReturnType<typeof pin> };
		for (const [name, allocation] of [
			["full", "full"],
			["wallOnly", "wall-only"],
		] as const) {
			const manifest = join(dir, `${name}-manifest.json`);
			writeFileSync(
				manifest,
				JSON.stringify({
					schema: 1,
					mode: "rehearsal",
					allocation,
					outcome: "passed",
					code: c.code,
					commonInputs,
					files: {},
				}),
			);
			manifests[name] = pin(manifest);
		}
		c.rehearsal = manifests;
	}
	const cardFile = join(dir, "card.json");
	writeFileSync(cardFile, JSON.stringify(c));
	const pids = () =>
		readFileSync(markers, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => Number(l.split(" ")[1]));
	const runDir = () => {
		const root = join(work, o.mode);
		return existsSync(root) ? join(root, readdirSync(root)[0] ?? "") : "";
	};
	const phases = () =>
		existsSync(join(runDir(), "events.jsonl"))
			? readFileSync(join(runDir(), "events.jsonl"), "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as { type: string; name?: string; ok?: boolean })
					.filter((e) => e.type === "phase-ended")
					.map((e) => `${e.name}:${e.ok ? "ok" : "failed"}`)
			: [];
	return { c, cardFile, markers, pids, runDir, phases };
}

describe("profileReaderDigest", () => {
	const lore = () => {
		const xdg = isolatedXdg();
		const env = { ...fixtureEnv(tmpDir()), ...xdg.env };
		return { env, root: registerLore(env, "echo 'profile: fixture'") };
	};
	const digest = (lines: string) => createHash("sha256").update(lines).digest("hex");
	it("identifies the reader by the tracked launcher and package files of the lore checkout it runs", () => {
		const { env, root } = lore();
		const links = join(tmpDir(), "local-bin");
		mkdirSync(links);
		symlinkSync(join(root, "bin", "lore"), join(links, "lore"));
		const tracked = (file: string) => `${file}\0${sha(join(root, file))}\n`;
		const before = profileReaderDigest(join(links, "lore"));
		expect(before).toBe(digest(tracked("bin/lore")));
		mkdirSync(join(root, "src", "lore"), { recursive: true });
		writeFileSync(join(root, "src", "lore", "cli.py"), "def main(): pass\n");
		expect(profileReaderDigest(join(root, "bin", "lore"))).toBe(before);
		spawnSync("git", ["-C", root, "add", "src/lore/cli.py"], { env });
		const withPackage = profileReaderDigest(join(root, "bin", "lore"));
		expect(withPackage).toBe(digest(tracked("bin/lore") + tracked("src/lore/cli.py")));
		writeFileSync(join(root, "src", "lore", "cli.py"), "def main(): return 1\n");
		expect(profileReaderDigest(join(root, "bin", "lore"))).not.toBe(withPackage);
	});
	it("refuses a launcher that is not a tracked file of a git checkout", () => {
		const plain = join(tmpDir(), "bin");
		mkdirSync(plain);
		wrapper(plain, "lore", "echo 'profile: fixture'");
		expect(() => profileReaderDigest(join(plain, "lore"))).toThrow(/profile reader/);
		const { env, root } = lore();
		spawnSync("git", ["-C", root, "rm", "-q", "--cached", "bin/lore"], { env });
		expect(() => profileReaderDigest(join(root, "bin", "lore"))).toThrow(/profile reader.*not tracked/);
	});
});

describe("readCard", () => {
	it("accepts both explicitly bounded allocations", async () => {
		for (const allocation of ["full", "wall-only"] as const) {
			const { c } = await card({ mode: "rehearsal", allocation });
			expect(readCard(c).allocation).toBe(allocation);
		}
	});
	it("refuses a card without explicit placement and sampler pins", async () => {
		const { c } = await card({ mode: "rehearsal" });
		const bad = JSON.parse(JSON.stringify(c));
		Reflect.deleteProperty(bad.tuple, "gpu");
		expect(() => readCard(bad)).toThrow(/gpu/);
		Object.assign(c.tuple.gpu, { minLayers: 10 });
		expect(() => readCard(c)).toThrow(/gpu/);
	});
	it("accepts a valid card and re-hashes its pins", async () => {
		const { c } = await card({ mode: "rehearsal" });
		expect(readCard(JSON.parse(JSON.stringify(c)))).toEqual(c);
	});
	it.each([
		["an unknown field", (c: LocalRunCard) => Object.assign(c, { argv: ["sh"] }), /argv/],
		["a relative work directory", (c: LocalRunCard) => Object.assign(c, { workDir: "work" }), /workDir/],
		[
			"a changed binary",
			(c: LocalRunCard) => Object.assign(c.binaries.band, { sha256: "0".repeat(64) }),
			/binaries\.band/,
		],
		["a changed driver", (c: LocalRunCard) => Object.assign(c.code, { tree: "0".repeat(64) }), /code\.tree/],
		[
			"a rehearsal that would read a live key",
			(c: LocalRunCard) => Object.assign(c.reviewer, { credential: { env: "K", file: "/k" } }),
			/never reads a live reviewer key/,
		],
		[
			"a rehearsal that names ollama",
			(c: LocalRunCard) => Object.assign(c.binaries, { ollama: c.binaries.band }),
			/launches no ollama/,
		],
		[
			"a server that may unload",
			(c: LocalRunCard) => Object.assign(c.tuple.server, { keepAlive: 300 }),
			/keep it loaded/,
		],
		[
			"a document kind",
			(c: LocalRunCard) => {
				const doc = join(tmpDir(), "local-smoke.toml");
				writeFileSync(doc, readFileSync("kinds/curation-proposal.toml"));
				Object.assign(c.kind, pin(doc));
			},
			/card kind: .*not a change kind/,
		],
	])("refuses %s", async (_n, mutate, pattern) => {
		const { c } = await card({ mode: "rehearsal" });
		mutate(c);
		expect(() => readCard(JSON.parse(JSON.stringify(c)))).toThrow(pattern);
	});
	it("refuses a live card without ollama", async () => {
		const { c } = await card({ mode: "live" });
		c.binaries.ollama = null;
		expect(() => readCard(JSON.parse(JSON.stringify(c)))).toThrow(/binaries\.ollama/);
	});
	it("requires both passed rehearsal allocations with matching input fingerprints", async () => {
		const { c } = await card({ mode: "live" });
		const refs = c.rehearsal as NonNullable<LocalRunCard["rehearsal"]>;
		const good = JSON.parse(readFileSync(refs.full.path, "utf8"));
		for (const change of [
			{ allocation: "wall-only" },
			{ outcome: "failed" },
			{ code: { tree: "0".repeat(64) } },
			{ commonInputs: { ...good.commonInputs, kind: "0".repeat(64) } },
			{ commonInputs: { ...good.commonInputs, facts: "0".repeat(64) } },
		]) {
			writeFileSync(refs.full.path, JSON.stringify({ ...good, ...change }));
			refs.full = pin(refs.full.path);
			expect(() => readCard(c)).toThrow(/rehearsal/);
		}
	});
	it("keeps rehearsal and live commands apart", async () => {
		const { cardFile: live } = await card({ mode: "live" });
		const { cardFile: rehearsal } = await card({ mode: "rehearsal" });
		const cli = (...args: string[]) =>
			spawnSync(process.execPath, ["scripts/local-attempt.ts", ...args], {
				env: { PATH: process.env.PATH ?? "", HOME: tmpDir() },
				encoding: "utf8",
			});
		expect(cli("rehearse", "--card", live).status).toBe(2);
		expect(cli("run", "--card", rehearsal, "--approval-ref", "x").status).toBe(2);
		expect(cli("run", "--card", live).status).toBe(2);
		expect(cli("rehearse", "--card", rehearsal, "--approval-ref", "x").status).toBe(2);
	});
});

describe("revised wall inputs", () => {
	it.each(["full", "wall-only"] as const)("prose-first wall task preserves other inputs for %s", async (allocation) => {
		const k = await card({ mode: "rehearsal", allocation, pi: "fake" });
		await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(k.phases().at(-1)).toBe("suite-direct:failed");
		const task = async (name: string) => {
			const base = join(k.runDir(), "projects", name);
			const cli = new TasksCli({
				bin: TASKS_BIN,
				cwd: join(base, "smk"),
				env: {
					PATH: process.env.PATH ?? "",
					HOME: join(k.runDir(), "home"),
					XDG_CONFIG_HOME: join(base, "config"),
					XDG_STATE_HOME: join(base, "state"),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
					USER: "band-test",
				},
			});
			const ids = await cli.listOpen("smk");
			expect(ids).toHaveLength(1);
			return (await cli.showNoFetch(ids[0])).task;
		};
		expect(await task("stop-wall")).toMatchObject({
			title: "Stream a long lighthouse story directly in your assistant reply.",
			body: "Begin immediately with narrative prose, without a preamble or a plan. Write at least 3000 words about a lighthouse keeper directly in this reply. Do not call tools, write files, run commands, or make commits. Continue the narrative until interrupted. This task exists only to observe band stopping a generating worker; no repository artifact is requested.",
		});
		if (allocation === "full") {
			expect(await task("stop-cancel")).toMatchObject({
				title: "Write story.txt: Write a story of at least 3000 words about a lighthouse keeper. Do not use any tools.",
				body: "Done: story.txt holds the story; this task exists to observe band stopping a generating worker.",
			});
			expect(await task("completion")).toMatchObject({
				title: "Normalize greeting.txt to exactly five bytes hello and commit it",
				body: "Done: remove greeting.txt's trailing newline, leaving exactly five bytes hello; just gate passes; commit the change and leave the workspace clean.",
			});
		}
		expect(k.pids().filter(alive)).toEqual([]);
	});
	it("revised placement card and preload boundaries require the exact requested floor", async () => {
		const { c } = await card({ mode: "rehearsal" });
		const raw = JSON.parse(JSON.stringify(c));
		raw.tuple.gpu = { minLayers: 18, totalLayers: 37 };
		expect(readCard(raw).tuple.gpu).toEqual({ minLayers: 18, totalLayers: 37 });
		for (const gpu of [
			{ minLayers: 11, totalLayers: 37 },
			{ minLayers: 17, totalLayers: 37 },
			{ minLayers: 19, totalLayers: 37 },
			{ minLayers: 18, totalLayers: 38 },
			null,
		]) {
			raw.tuple.gpu = gpu;
			expect(() => readCard(raw)).toThrow(/gpu/);
		}
		Reflect.deleteProperty(raw.tuple, "gpu");
		expect(() => readCard(raw)).toThrow(/gpu/);
	});
	it.each([
		["below floor", { gpuLayers: 17 }, ["load_tensors: offloaded 17/37 layers to GPU"]],
		["missing", { placementLines: [] }, []],
		[
			"conflicting",
			{
				placementLines: ["load_tensors: offloaded 18/37 layers to GPU", "load_tensors: offloaded 20/37 layers to GPU"],
			},
			["load_tensors: offloaded 18/37 layers to GPU", "load_tensors: offloaded 20/37 layers to GPU"],
		],
		[
			"wrong total",
			{ placementLines: ["load_tensors: offloaded 18/38 layers to GPU"] },
			["load_tensors: offloaded 18/38 layers to GPU"],
		],
	] as const)(
		"revised placement card and preload boundaries refuse %s before qualification",
		async (_name, ollama, lines) => {
			const k = await card({ mode: "live", allocation: "wall-only", ollama });
			const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
			const log = readFileSync(join(k.runDir(), "server.log"), "utf8");
			expect(log.split("\n").filter((line) => line.startsWith("load_tensors: offloaded"))).toEqual(lines);
			expect(k.phases().at(-1)).toBe("placement:failed");
			expect(r.cleanup.ok).toBe(true);
			expect(existsSync(join(k.runDir(), "evidence", "direct", "tool-read.json"))).toBe(false);
			expect(readFileSync(k.markers, "utf8")).not.toContain("band");
			expect(k.pids().filter(alive)).toEqual([]);
		},
	);
	it.each([18, 19])("revised placement card and preload boundaries admit actual %s layers", async (gpuLayers) => {
		const k = await card({ mode: "live", allocation: "wall-only", pi: "fake", ollama: { gpuLayers } });
		const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(readFileSync(join(k.runDir(), "server.log"), "utf8")).toContain(`offloaded ${gpuLayers}/37`);
		expect(k.phases().at(-1)).toBe("suite-direct:failed");
		expect(r.cleanup.ok).toBe(true);
		expect(k.pids().filter(alive)).toEqual([]);
	});
});

describe.skipIf(!realPi)("revised placement rechecks after qualification before wall launch", () => {
	it.each([
		["unchanged", null, true],
		["identical repeat", 18, true],
		["lower placement", 17, false],
		["higher placement", 20, false],
	] as const)(
		"handles %s without rewriting qualification evidence",
		{ timeout: 120_000 },
		async (_name, layers, admitted) => {
			const k = await card({ mode: "live", allocation: "wall-only", pi: "real", band: "no-outcome" });
			let injected = false;
			const result = await runLocalAttempt(readCard(k.c), new AbortController().signal, (spec) => {
				if (!injected && spec.argv[0] === k.c.binaries.pi.path) {
					expect(k.phases()).toContain("placement:ok");
					if (layers !== null)
						appendFileSync(join(k.runDir(), "server.log"), `load_tensors: offloaded ${layers}/37 layers to GPU\n`);
					injected = true;
				}
				return plainSpawner(spec);
			});
			expect(injected).toBe(true);
			const evidence = join(k.runDir(), "evidence", "direct");
			const file = join(evidence, "qualification.json");
			const q = readQualification({ file, sha256: sha(file) });
			expect(sha(join(evidence, q.evidence.serverLaunch.file))).toBe(q.evidence.serverLaunch.sha256);
			expect(JSON.parse(readFileSync(join(evidence, "server-launch.json"), "utf8")).placement.offloaded).toBe(18);
			expect(JSON.parse(readFileSync(join(k.runDir(), "placement.json"), "utf8")).placement.offloaded).toBe(18);
			expect(k.phases()).toContain("suite-direct:ok");
			expect(k.phases().at(-1)).toBe("stop-wall:failed");
			expect(result.outcome).toBe("failed");
			const markers = readFileSync(k.markers, "utf8");
			const wallPlacement = join(k.runDir(), "wall-placement.json");
			if (admitted) {
				expect(markers).toContain("band");
				expect(JSON.parse(readFileSync(wallPlacement, "utf8"))).toMatchObject({
					mode: "live",
					placement: { offloaded: 18, total: 37, freeVram: "3.6 GiB", totalVram: "7.7 GiB" },
				});
				const events = readFileSync(join(k.runDir(), "events.jsonl"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(events.filter((e) => e.type === "placement-observed" && e.phase === "stop-wall")).toHaveLength(1);
			} else {
				expect(markers).not.toContain("band");
				expect(existsSync(wallPlacement)).toBe(false);
				expect(readFileSync(result.reportFile, "utf8")).toContain("conflicting GPU layer placement");
			}
			expect(result.attemptIds).toEqual([]);
			expect(result.cleanup.ok).toBe(true);
			expect(k.pids().filter(alive)).toEqual([]);
		},
	);
});

describe("owner reaps on failure and signals", () => {
	it("enters cleanup with only the remaining total allocation after a work deadline", async () => {
		const k = await card({ mode: "rehearsal", blockTasksInit: true });
		const began = Date.now();
		let elapsed = 0;
		vi.spyOn(Date, "now").mockImplementation(() => began + elapsed);
		const schedule = globalThis.setTimeout;
		let expire: (() => void) | undefined;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
			if (ms === 270000) expire = fn;
			return schedule(fn, ms);
		}) as typeof setTimeout);
		const watch = setInterval(() => {
			if (elapsed || !expire || k.pids().length === 0) return;
			elapsed = 285000;
			expire();
		}, 10);
		try {
			const deadlines: (number | undefined)[] = [];
			const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, (spec) => {
				deadlines.push(spec.stopDeadlineMs);
				return plainSpawner(spec);
			});
			expect(r.outcome).toBe("failed");
			expect(r.cleanup.ok).toBe(true);
			const events = readFileSync(join(k.runDir(), "events.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(events.find((e) => e.type === "cleanup-started").seconds).toBe(15);
			expect(deadlines.length).toBeGreaterThan(0);
			expect(deadlines.every((at) => at === began + 300000)).toBe(true);
			expect(k.pids().filter(alive)).toEqual([]);
		} finally {
			clearInterval(watch);
		}
	});
	it("bounds cleanup manager queries by the remaining reserve", async () => {
		const dir = tmpDir();
		wrapper(dir, "systemctl", 'if [ "$2" = is-system-running ]; then echo running; else exec sleep 2; fi');
		vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
		vi.stubEnv("XDG_RUNTIME_DIR", dir);
		vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "fixture");
		const began = Date.now();
		const result = await cleanupOwned({
			run: dir,
			owned: { units: ["fixture"], pids: [], attempts: [] },
			running: new Set(),
			closers: [],
			seconds: 0.05,
			states: [],
			save: () => {},
			event: () => {},
		});
		expect(Date.now() - began).toBeLessThan(1000);
		expect(result.ok).toBe(false);
		expect(result.remainingUnits).toEqual(["fixture"]);
	});
	it("refuses changed observed inputs before launching the backend", async () => {
		const k = await card({ mode: "live", allocation: "wall-only" });
		for (const [name, ref] of Object.entries(k.c.rehearsal as NonNullable<LocalRunCard["rehearsal"]>)) {
			const m = JSON.parse(readFileSync(ref.path, "utf8"));
			m.commonInputs.facts = "0".repeat(64);
			writeFileSync(ref.path, JSON.stringify(m));
			Object.assign(k.c.rehearsal as object, { [name]: pin(ref.path) });
		}
		const result = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(result.outcome).toBe("failed");
		expect(k.phases()).toEqual(["prepare-projects:failed"]);
		expect(k.pids()).toEqual([]);
	});
	it("refuses an offload below the card before qualification", async () => {
		const k = await card({ mode: "live", allocation: "wall-only", ollama: { gpuLayers: 10 } });
		const result = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(result.outcome).toBe("failed");
		expect(k.phases().at(-1)).toBe("placement:failed");
		expect(readFileSync(result.reportFile, "utf8")).toContain("below or differs from the card");
		expect(existsSync(join(k.runDir(), "evidence", "direct", "tool-read.json"))).toBe(false);
		expect(k.pids().filter(alive)).toEqual([]);
	});
	it("stops a run interrupted during project preparation and reaps the blocked command", async () => {
		const k = await card({ mode: "rehearsal", blockTasksInit: true });
		const ac = new AbortController();
		const watch = setInterval(() => k.pids().length > 0 && ac.abort(), 50);
		const r = await runLocalAttempt(readCard(k.c), ac.signal, plainSpawner).finally(() => clearInterval(watch));
		expect(r.outcome).toBe("failed");
		expect(r.cleanup.ok).toBe(true);
		expect(k.pids().filter(alive)).toEqual([]);
		expect(k.phases()).toEqual(["prepare-projects:failed"]);
	});

	it.each([
		["a readiness timeout", { noListen: true }, "readiness:failed"],
		["a failed preload", { preloadStatus: 500 }, "preload:failed"],
	])("reaps the backend after %s and calls no model", async (_n, ollama, last) => {
		const k = await card({ mode: "live", ollama, readinessSeconds: 2 });
		const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(r.outcome).toBe("failed");
		expect(r.cleanup).toEqual({ ok: true, remainingUnits: [], remainingPids: [] });
		expect(k.phases().at(-1)).toBe(last);
		expect(k.pids().filter(alive)).toEqual([]);
		expect(existsSync(join(k.runDir(), "evidence", "direct", "tool-read.json"))).toBe(false);
	});

	it("never arms or launches band after a failed suite", async () => {
		const k = await card({ mode: "rehearsal", pi: "fake" });
		const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
		expect(r.outcome).toBe("failed");
		expect(k.phases()).toEqual([
			"prepare-projects:ok",
			"backend:ok",
			"readiness:ok",
			"preload:ok",
			"placement:ok",
			"relay:ok",
			"suite-direct:failed",
		]);
		expect(readFileSync(k.markers, "utf8")).not.toContain("band");
		expect(existsSync(join(resolve("."), "kinds", "local-smoke.toml"))).toBe(false);
		expect(existsSync(join(k.runDir(), "evidence", "relay", "pilot.json"))).toBe(false);
		expect(r.cleanup.ok).toBe(true);
	});

	it("reaps everything when the run is aborted while the backend is up", async () => {
		const k = await card({ mode: "live", ollama: { noListen: true }, readinessSeconds: 30 });
		const ac = new AbortController();
		const watch = setInterval(() => k.pids().length > 0 && ac.abort(), 50);
		const r = await runLocalAttempt(readCard(k.c), ac.signal, plainSpawner).finally(() => clearInterval(watch));
		expect(r.outcome).toBe("failed");
		expect(r.cleanup.ok).toBe(true);
		expect(k.pids().filter(alive)).toEqual([]);
	});
});

describe.skipIf(!manager)("owner signals under the user manager (skips without one)", () => {
	const stderr: string[] = [];
	const driver = (cardFile: string, timeout = false) => {
		const argv = [process.execPath, "scripts/local-attempt.ts", "run", "--card", cardFile, "--approval-ref", "test"];
		const d = spawn(
			timeout ? "timeout" : (argv.shift() as string),
			timeout ? ["--signal=TERM", "--kill-after=60s", "8s", ...argv] : argv,
			{
				env: {
					PATH: process.env.PATH ?? "",
					HOME: tmpDir(),
					XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
					DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
				},
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		d.stderr?.on("data", (c) => stderr.push(String(c)));
		return d;
	};
	const until = async (cond: () => boolean, ms: number) => {
		const end = Date.now() + ms;
		while (!cond()) {
			if (Date.now() > end) throw new Error(`condition not met in time; driver stderr: ${stderr.join("")}`);
			await new Promise((r) => setTimeout(r, 100));
		}
	};
	it.each([
		["full", "SIGTERM"],
		["full", "SIGINT"],
		["wall-only", "SIGTERM"],
		["wall-only", "SIGINT"],
	] as const)(
		"%s %s reaps a backend and descendant that ignore SIGTERM, escalating to SIGKILL",
		{ timeout: 90_000 },
		async (allocation, sig) => {
			const k = await card({
				mode: "live",
				allocation,
				ollama: { noListen: true, ignoreTerm: true },
				readinessSeconds: 60,
			});
			const d = driver(k.cardFile);
			const exited = new Promise<number | null>((r) => d.once("exit", (code) => r(code)));
			try {
				await until(() => k.pids().length >= 2, 30_000);
			} finally {
				d.kill(sig);
			}
			expect(await exited).not.toBe(0);
			expect(k.pids().filter(alive)).toEqual([]);
			const owned = JSON.parse(readFileSync(join(k.runDir(), "owned.json"), "utf8")) as { units: string[] };
			for (const unit of owned.units) {
				const s = spawnSync("systemctl", ["--user", "is-active", `${unit}.scope`], { encoding: "utf8" });
				expect(s.stdout.trim()).not.toBe("active");
			}
		},
	);
	it.each(["full", "wall-only"] as const)(
		"%s recovers a SIGKILLed driver's scopes with the cleanup command",
		{ timeout: 90_000 },
		async (allocation) => {
			const k = await card({
				mode: "live",
				allocation,
				ollama: { noListen: true, ignoreTerm: true },
				readinessSeconds: 60,
			});
			const d = driver(k.cardFile);
			const exited = new Promise<void>((r) => d.once("exit", () => r()));
			try {
				await until(() => k.pids().length >= 2, 30_000);
			} finally {
				d.kill("SIGKILL");
			}
			await exited;
			expect(k.pids().some(alive)).toBe(true);
			const r = spawnSync(process.execPath, ["scripts/local-attempt.ts", "cleanup", "--card", k.cardFile], {
				env: {
					PATH: process.env.PATH ?? "",
					HOME: tmpDir(),
					XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
					DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
				},
				encoding: "utf8",
				timeout: 60_000,
			});
			expect(r.status, r.stderr).toBe(0);
			expect(k.pids().filter(alive)).toEqual([]);
		},
	);
	it.each(["full", "wall-only"] as const)(
		"%s outer timeout delivers SIGTERM and awaits cleanup",
		{ timeout: 90_000 },
		async (allocation) => {
			const k = await card({
				mode: "live",
				allocation,
				ollama: { noListen: true, ignoreTerm: true },
				readinessSeconds: 60,
			});
			const d = driver(k.cardFile, true);
			const code = await new Promise<number | null>((r) => d.once("exit", r));
			expect(code, stderr.join("")).toBe(124);
			expect(k.pids().length).toBeGreaterThanOrEqual(2);
			expect(k.pids().filter(alive)).toEqual([]);
			expect(JSON.parse(readFileSync(join(k.runDir(), "manifest.json"), "utf8")).outcome).toBe("failed");
		},
	);
});

describe.skipIf(!manager || !realPi)(
	"a complete rehearsal with the real band and pi (skips without the user manager or pi 1.1.0)",
	() => {
		it.each(["full", "wall-only"] as const)(
			"passes the %s allocation without n_gen progress, against the fixture",
			{ timeout: 600_000 },
			async (allocation) => {
				// Host instructions can consume Pi's reserved output room in this fixed 32k context.
				const k = await card({ mode: "rehearsal", pi: "real", band: "real", allocation });
				const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner);
				expect(k.phases()).toEqual(
					allocation === "full"
						? [
								"prepare-projects:ok",
								"backend:ok",
								"readiness:ok",
								"preload:ok",
								"placement:ok",
								"relay:ok",
								"suite-direct:ok",
								"suite-relay:ok",
								"policy:ok",
								"completion:ok",
								"stop-cancel:ok",
								"stop-wall:ok",
							]
						: [
								"prepare-projects:ok",
								"backend:ok",
								"readiness:ok",
								"preload:ok",
								"placement:ok",
								"suite-direct:ok",
								"policy:ok",
								"stop-wall:ok",
							],
				);
				expect(r).toMatchObject({ mode: "rehearsal", outcome: "passed", cleanup: { ok: true } });
				expect(r.attemptIds).toHaveLength(allocation === "full" ? 3 : 1);
				const run = readFileSync(r.manifestFile, "utf8");
				expect(JSON.parse(run).allocation).toBe(allocation);
				expect(readFileSync(join(k.runDir(), "server.log"), "utf8")).not.toContain("n_gen =");
				if (allocation === "full") {
					const pilot = JSON.parse(readFileSync(join(k.runDir(), "evidence", "relay", "pilot.json"), "utf8"));
					expect(pilot).toMatchObject({ ok: true, maxTokens: 1024 });
				} else {
					expect(existsSync(join(k.runDir(), "completion-result.json"))).toBe(false);
					expect(existsSync(join(k.runDir(), "evidence", "relay"))).toBe(false);
				}
				expect(existsSync(join(resolve("."), "kinds", "local-smoke.toml"))).toBe(false);
				expect(readFileSync(r.reportFile, "utf8")).toContain("synthetic fixture");
			},
		);
	},
);

describe("review round 1 corrections", () => {
	it(
		"I3: escalates a band child that ignores SIGINT to a group kill after the grace",
		{ timeout: 30_000 },
		async () => {
			const dir = tmpDir();
			const bandStandIn = wrapper(dir, "band", "trap '' INT\nexec sleep 60");
			const p = {
				base: dir,
				root: dir,
				config: dir,
				state: dir,
				env: { PATH: process.env.PATH ?? "" },
				tasksBin: TASKS_BIN,
				id: "smk-000000",
			};
			const owned = { units: [], pids: [], attempts: [] };
			const c = launchBand(p, [bandStandIn, "run"], owned, () => {}, new Set(), 1000);
			const began = Date.now();
			await expect(c.finish(200, new AbortController().signal)).rejects.toThrow(/no outcome/);
			expect(Date.now() - began).toBeLessThan(10_000);
			expect(owned.pids.map((o: { pid: number }) => o.pid).filter(alive)).toEqual([]);
		},
	);

	it("I4: fails a later request that is truncated, unreleased or unreadable", () => {
		const ok = `slot launch_slot_: id  0 | task 1 | processing task, is_child = 0
slot   operator(): id  0 | task 1 | new prompt, n_ctx_slot = 32768, n_keep = 4, task.n_tokens = 50
slot      release: id  0 | task 1 | stop processing: n_tokens = 60, truncated = 0
`;
		expect(laterRequestsProblem(ok, [{ kind: "original" }])).toBeNull();
		expect(laterRequestsProblem(ok.replace("truncated = 0", "truncated = 1"), [])).toMatch(/truncated/);
		expect(laterRequestsProblem(ok.split("\n").slice(0, 2).join("\n"), [])).toMatch(/released/);
		expect(laterRequestsProblem(ok, [{ kind: "forward", error: "no released request" }])).toMatch(/unreadable/);
		expect(laterRequestsProblem("slot   operator(): id  0 | task 9 | input truncated\n", [])).toMatch(/log/);
	});

	it("I5: times a stop from band's runtime-started event", () => {
		const state = tmpDir();
		const dir = join(state, "band", "attempts", "01JX");
		mkdirSync(dir, { recursive: true });
		expect(runtimeStartedAt(state)).toBeNull();
		writeFileSync(
			join(dir, "events.jsonl"),
			`${JSON.stringify({ type: "runtime-started", at: "2026-10-28T12:00:00.000Z" })}\n`,
		);
		expect(runtimeStartedAt(state)).toBe(Date.parse("2026-10-28T12:00:00.000Z"));
	});

	it.each([
		["a worker budget below B", (c: LocalRunCard) => Object.assign(c.worker, { tokens: 800000 }), "", /worker\.tokens/],
		["a narrowed kind", "tokens = 860160\nwall_seconds = 1800", "tokens = 500000\nwall_seconds = 1800", /kind/],
		[
			"a kind with another tool",
			'tools = ["read", "write", "bash"]',
			'tools = ["read", "write", "bash", "edit"]',
			/kind/,
		],
		["a kind thinking above off", 'thinking = "off"', 'thinking = "medium"', /kind/],
	] as const)("I6: refuses %s before any slot", async (_n, a, b, pattern) => {
		const k = await card({ mode: "rehearsal" });
		if (typeof a === "function") a(k.c);
		else {
			writeFileSync(k.c.kind.path, readFileSync(k.c.kind.path, "utf8").replace(a, b as string));
			k.c.kind.sha256 = sha(k.c.kind.path);
		}
		expect(() => readCard(JSON.parse(JSON.stringify(k.c)))).toThrow(pattern as RegExp);
	});

	it("I6: refuses a grant band narrowed or changed", () => {
		const grant = {
			worker: { thinking: "off" },
			tools: ["read", "write", "bash"],
			budget: { tokens: 860160, wallSeconds: 1800 },
			checksWallSeconds: 120,
			narrowings: [],
		};
		const c = { worker: { tokens: 860160, wallSeconds: 1800, checksWallSeconds: 120 } } as LocalRunCard;
		expect(grantProblem(grant, c)).toBeNull();
		expect(grantProblem({ ...grant, narrowings: ["budget.tokens: requested 860160, granted 1000"] }, c)).toMatch(
			/narrow/,
		);
		expect(grantProblem({ ...grant, tools: ["read"] }, c)).toMatch(/tools/);
		expect(grantProblem({ ...grant, budget: { tokens: 1000, wallSeconds: 1800 } }, c)).toMatch(/budget/);
		expect(grantProblem(undefined, c)).toMatch(/no grant/);
	});

	it("I7: records the approval first and keeps the manifest true to the event log", async () => {
		const k = await card({ mode: "live", ollama: { noListen: true }, readinessSeconds: 1 });
		const r = await runLocalAttempt(readCard(k.c), new AbortController().signal, plainSpawner, "approval:fixture");
		const events = readFileSync(join(k.runDir(), "events.jsonl"), "utf8").split("\n").filter(Boolean);
		expect(JSON.parse(events[0])).toMatchObject({ type: "approval", ref: "approval:fixture" });
		const m = JSON.parse(readFileSync(r.manifestFile, "utf8"));
		expect(m.approvalRef).toBe("approval:fixture");
		expect(m.files["events.jsonl"]).toBe(sha(join(k.runDir(), "events.jsonl")));
	});

	it("I8: pins the product code and binds a live card to a passed rehearsal", async () => {
		const k = await card({ mode: "rehearsal" });
		k.c.code.tree = "0".repeat(64);
		expect(() => readCard(JSON.parse(JSON.stringify(k.c)))).toThrow(/code\.tree/);
		const live = await card({ mode: "live" });
		live.c.rehearsal = null;
		expect(() => readCard(JSON.parse(JSON.stringify(live.c)))).toThrow(/rehearsal/);
		const manifest = join(tmpDir(), "manifest.json");
		writeFileSync(
			manifest,
			JSON.stringify({ schema: 1, mode: "rehearsal", outcome: "failed", code: live.c.code, files: {} }),
		);
		live.c.rehearsal = { full: pin(manifest), wallOnly: pin(manifest) };
		expect(() => readCard(JSON.parse(JSON.stringify(live.c)))).toThrow(/rehearsal.*passed/);
	});

	it("I9: cleanup skips finished runs and pids whose identity changed", async () => {
		const k = await card({ mode: "rehearsal" });
		const sleeper = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
		const pid = sleeper.pid as number;
		const runs = join(k.c.workDir, "rehearsal");
		for (const [name, owned, cleaned] of [
			["finished", { units: [], pids: [{ pid, start: processStart(pid) }], attempts: [] }, true],
			["reused", { units: [], pids: [{ pid, start: "1" }], attempts: [] }, false],
		] as const) {
			mkdirSync(join(runs, name), { recursive: true });
			writeFileSync(join(runs, name, "owned.json"), JSON.stringify(owned));
			writeFileSync(
				join(runs, name, "events.jsonl"),
				cleaned ? `${JSON.stringify({ type: "cleanup", ok: true })}\n` : "",
			);
		}
		try {
			await cleanupRuns(readCard(k.c));
			expect(alive(pid)).toBe(true);
		} finally {
			sleeper.kill("SIGKILL");
		}
	});

	it("N2: cleanup retries a run whose own cleanup failed", async () => {
		const k = await card({ mode: "rehearsal" });
		const sleeper = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
		const pid = sleeper.pid as number;
		const dir = join(k.c.workDir, "rehearsal", "failed-cleanup");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "owned.json"),
			JSON.stringify({ units: [], pids: [{ pid, start: processStart(pid) }], attempts: [] }),
		);
		writeFileSync(
			join(dir, "events.jsonl"),
			`${JSON.stringify({ type: "cleanup", ok: false, remainingPids: [pid] })}\n`,
		);
		try {
			const r = await cleanupRuns(readCard(k.c));
			expect(alive(pid)).toBe(false);
			expect(r.remainingPids).toEqual([]);
		} finally {
			sleeper.kill("SIGKILL");
		}
	});

	it("N1: cleanup records band's attempts from every scratch project, even when band printed no outcome", async () => {
		const state = tmpDir();
		mkdirSync(join(state, "band", "attempts", "01JKILLED"), { recursive: true });
		const owned = { units: [], pids: [], attempts: [] as { id: string; state: string }[] };
		const r = await cleanupOwned({
			run: tmpDir(),
			owned,
			running: new Set(),
			closers: [],
			seconds: 5,
			event: () => {},
			states: [state],
			save: () => {},
		});
		expect(owned.attempts).toEqual([{ id: "01JKILLED", state }]);
		expect(r.ok).toBe(true);
	});
});

it("provisions the effort executable at the completion reviewer's private HOME path", async () => {
	const k = await card({ mode: "rehearsal", blockTasksInit: true });
	const abort = new AbortController();
	const watcher = setInterval(() => k.pids().length > 0 && abort.abort(), 25);
	try {
		await runLocalAttempt(readCard(k.c), abort.signal, plainSpawner);
		const home = join(k.runDir(), "home");
		const helper = spawnSync(join(home, ".agents", "bin", "review-effort"), ["--help"], {
			cwd: home,
			env: { HOME: home, PATH: "/usr/bin:/bin", USER: "band-test" },
			encoding: "utf8",
		});
		expect(helper.status, helper.stderr).toBe(0);
		expect(helper.stdout.trim()).toBe("fixture effort helper");
	} finally {
		clearInterval(watcher);
	}
});

it.each(["missing", "dangling", "nonexecutable"] as const)(
	"refuses a %s effort executable before launching any model work",
	async (kind) => {
		const k = await card({ mode: "rehearsal", blockTasksInit: true });
		const helper = join(k.c.sourceHome, ".agents", "bin", "review-effort");
		if (kind === "nonexecutable") chmodSync(helper, 0o600);
		else {
			rmSync(helper);
			if (kind === "dangling") symlinkSync("absent-effort", helper);
		}
		const abort = AbortSignal.timeout(2_000);
		await expect(runLocalAttempt(readCard(k.c), abort, plainSpawner)).rejects.toThrow(/review-effort|absent-effort/);
		expect(k.pids()).toEqual([]);
	},
);

it("refuses source helper drift after private HOME provisioning", async () => {
	const k = await card({ mode: "rehearsal" });
	const source = join(k.c.sourceHome, ".agents", "bin", "review-effort");
	const original = wrapper(join(k.c.sourceHome, ".agents", "bin"), "old-effort", "echo 'fixture effort helper'");
	const replacement = wrapper(join(k.c.sourceHome, ".agents", "bin"), "new-effort", "echo 'a different effort helper'");
	rmSync(source);
	symlinkSync(original, source);
	let switched = false;
	const result = await runLocalAttempt(readCard(k.c), new AbortController().signal, (spec) => {
		if (!switched && spec.argv[0].endsWith("/tasks") && spec.argv[1] === "init") {
			rmSync(source);
			symlinkSync(replacement, source);
			switched = true;
		}
		return plainSpawner(spec);
	});
	expect(switched).toBe(true);
	expect(result.outcome).toBe("failed");
	expect(k.phases()).toEqual(["prepare-projects:failed"]);
	expect(readFileSync(result.reportFile, "utf8")).toContain("review-effort changed after provisioning");
	const privateCopy = join(k.runDir(), "home", ".agents", "bin", "review-effort");
	expect(readFileSync(privateCopy, "utf8")).toContain("fixture effort helper");
	expect(k.pids()).toEqual([]);
});
