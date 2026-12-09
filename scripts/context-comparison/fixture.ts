/** Private registry, fossilized slug input and local-only grants for the comparison. */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initAdmission } from "../../src/admission/index.ts";
import { loadPolicy } from "../../src/config.ts";
import type { FactEntry } from "../../src/facts.ts";
import { type LoreSource, type SelectionPin, selectWorkerInstructions } from "../../src/lore.ts";
import type { ProviderRef } from "../../src/provider.ts";
import { relayLauncher } from "../../src/quiet-host.ts";
import {
	type LocalArm,
	PAIR_BUDGET,
	PAIR_CAP,
	PAIR_MODEL,
	PAIR_WINDOW,
	type PreparedArm,
	privateLocalSpawner,
} from "../context-comparison-local.ts";
import { LOOPBACK_TEST_KEY } from "../context-comparison.ts";
import { sha256 } from "../local-proof.ts";
import { slugCase, verifySlugSeed } from "./case.ts";
import type { ActorRoutes } from "./socket.ts";

const quote = JSON.stringify;

function writeProvider(dir: string, id: string, value: object): ProviderRef {
	const file = join(dir, `${id}.json`);
	const bytes = Buffer.from(JSON.stringify(value));
	writeFileSync(file, bytes, { flag: "wx" });
	return { id, file, sha256: sha256(bytes) };
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export async function prepareLocalPair(i: {
	store: string;
	lore: LoreSource;
	globalInstructions: string;
	bandRoot: string;
	pi: string;
	piRuntime: string;
	tasks: string;
	facts: Record<string, FactEntry>;
	endpoints: Record<LocalArm, string>;
	routes: Record<LocalArm, ActorRoutes>;
	reviewer: { url: string; cert: string };
	qualify: (worker: ProviderRef, arm: LocalArm) => Promise<{ file: string; sha256: string }>;
	signal: AbortSignal;
}): Promise<Record<LocalArm, PreparedArm>> {
	const globals = join(i.store, "AGENTS.md");
	writeFileSync(globals, readFileSync(i.globalInstructions), { flag: "wx" });
	const kind = "local-context-pair";
	const privateBand = join(i.store, "band-inputs");
	mkdirSync(join(privateBand, "kinds"), { recursive: true });
	mkdirSync(join(privateBand, "rubrics"));
	writeFileSync(
		join(privateBand, "kinds", `${kind}.toml`),
		`name = "${kind}"
source = "tasks"
deliverable = "change"
process = "direct"
size = "xs"
context = ["global", "project", "profile"]
tools = ["read", "write", "bash"]
consult = "never"
required = []
[flow]
procedure = "single-pass/1"
producer = "worker"
[team.worker.model]
provider = "ollama"
model = "${PAIR_MODEL}"
thinking = "off"
[team.worker.budget]
tokens = ${PAIR_BUDGET}
wall_seconds = 840
[review]
rubric = "rubrics/code-review.md"
models = []
[review.budget]
usd = 1.0
tokens = 500000
wall_seconds = 30
[checks]
wall_seconds = 30
`,
	);
	writeFileSync(join(privateBand, "rubrics/code-review.md"), readFileSync(join(i.bandRoot, "rubrics/code-review.md")));
	const reviewEffort = join(privateBand, "review-effort");
	writeFileSync(
		reviewEffort,
		'#!/usr/bin/node\nconsole.log(JSON.stringify({status:"inactive",assigned:null,recorded:false,policy:"fixture-1",unit:process.argv[2],reason:"scripted reviewer"}));\n',
		{ mode: 0o500 },
	);
	const synthetic = writeProvider(privateBand, "synthetic", {
		baseUrl: i.reviewer.url,
		api: "openai-completions",
		apiKey: "$FAKE_KEY",
		models: [{ id: "reviewer", reasoning: true, contextWindow: 131072, maxTokens: 1024, cost }],
	});
	const rootEnv = {
		PATH: "/usr/bin",
		HOME: privateBand,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const chosen = await selectWorkerInstructions({
		source: i.lore,
		globalPath: globals,
		context: { schema: 1, name: "local-pair-pin" },
		dir: privateBand,
		env: rootEnv,
		signal: i.signal,
	});
	const corpus = chosen.record.corpus as Record<string, string>;
	const pin: SelectionPin = {
		revision: i.lore.revision,
		selector: (chosen.record.selector as { sha256: string }).sha256,
		artifact: corpus.artifact_sha256,
		manifest: corpus.manifest_sha256,
		applicability: corpus.applicability_sha256,
	};
	const prepared = {} as Record<LocalArm, PreparedArm>;
	const commits: string[] = [];
	for (const arm of ["full", "selected"] as const) {
		i.signal.throwIfAborted();
		const base = join(i.store, `fixture-${arm}`);
		const root = join(base, "code");
		const records = join(base, "records");
		const home = join(base, "home");
		const state = join(base, "state");
		const attemptsRoot = join(state, "attempts");
		const env = {
			...rootEnv,
			HOME: home,
			XDG_CONFIG_HOME: join(home, "config"),
			XDG_STATE_HOME: join(home, "state"),
			USER: "band-fixture",
			PI_OFFLINE: "1",
			PYTHONDONTWRITEBYTECODE: "1",
		};
		const gitEnv = { ...env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
		for (const dir of [root, records, attemptsRoot, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME])
			mkdirSync(dir, { recursive: true });
		const command = (bin: string, args: string[], cwd = root) => {
			i.signal.throwIfAborted();
			return execFileSync(bin, args, { cwd, env: gitEnv, encoding: "utf8", timeout: 10_000 }).trim();
		};
		const git = (args: string[], cwd = root) => command("/usr/bin/git", args, cwd);
		for (const cwd of [root, records]) {
			git(["init", "-q", "-b", "main"], cwd);
			if (git(["rev-parse", "--show-toplevel", "--absolute-git-dir"], cwd) !== `${cwd}\n${join(cwd, ".git")}`)
				throw Error("fixture Git escaped its directory");
			git(["config", "core.hooksPath", "/dev/null"], cwd);
			git(["config", "user.name", "Band context fixture"], cwd);
			git(["config", "user.email", "comparison@localhost.invalid"], cwd);
		}
		appendFileSync(join(root, ".git/info/exclude"), "\n/.worktrees/\n");
		mkdirSync(join(root, "src"));
		mkdirSync(join(root, "tests"));
		for (const [file, data] of [
			["src/slug.py", slugCase.seed],
			["tests/test_slug.py", slugCase.tests],
			["AGENTS.md", slugCase.guide],
			["justfile", slugCase.justfile],
		])
			writeFileSync(join(root, file), data);
		git(["add", "-A"]);
		git(["commit", "-qm", "test: seed slug fixture"]);
		commits.push(git(["rev-parse", "HEAD"]));
		command(i.tasks, ["init", "--prefix", "pair", "--records", records]);
		const recordConfig = join(records, "pair", "tasks", ".config.toml");
		const defaults = readFileSync(recordConfig, "utf8");
		writeFileSync(
			recordConfig,
			defaults.includes("[git]")
				? defaults.replace("commit = false", "commit = true")
				: `${defaults}\n[git]\ncommit = true\n`,
		);
		git(["add", "-A"], records);
		git(["commit", "-qm", "test: register detached fixture records"], records);
		const { id } = JSON.parse(
			command(i.tasks, [
				"add",
				slugCase.title,
				"--process",
				"direct",
				"--size",
				"xs",
				"--complexity",
				"low",
				"--body",
				slugCase.body,
			]),
		) as { id: string };
		if (git(["status", "--porcelain"])) throw Error("fixture setup left a dirty seed");
		const spawner = privateLocalSpawner({
			writable: [root],
			actorHome: join(base, "actor-home"),
			attemptsRoot,
			routes: i.routes[arm],
			readonly: [i.piRuntime, i.reviewer.cert, ...["config", "hooks", "info"].map((name) => join(root, ".git", name))],
			reviewerCert: i.reviewer.cert,
			project: root,
		});
		await verifySlugSeed({ root, env, spawner });
		const worker = writeProvider(base, "ollama", {
			baseUrl: i.endpoints[arm],
			api: "openai-completions",
			apiKey: "ollama",
			compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
			models: [
				{
					id: PAIR_MODEL,
					reasoning: true,
					contextWindow: PAIR_WINDOW,
					maxTokens: PAIR_CAP,
					thinkingLevelMap: { off: "none" },
					samplingParams: { temperature: 1, top_p: 1 },
					cost,
				},
			],
		});
		const proof = await i.qualify(worker, arm);
		const key = join(base, "review-key");
		writeFileSync(key, LOOPBACK_TEST_KEY, { mode: 0o400 });
		const policyPath = join(base, "policy.toml");
		const policy = `[sources.tasks]
projects = ["pair"]
tools = ["read", "write", "bash", "grep", "find", "ls"]
unattended = false
[sources.tasks.ceilings]
tokens = ${PAIR_BUDGET}
wall_seconds = 840
[sources.tasks.review_ceilings]
usd = 1.0
tokens = 500000
wall_seconds = 30
[sources.tasks.checks]
wall_seconds = 30
[sources.tasks.project_env.pair]
PYTHONDONTWRITEBYTECODE = "1"
[[sources.tasks.workers]]
id = "ollama/${PAIR_MODEL}"
family = "qwen/qwen3"
credential = { mode = "none" }
local = { qualification_file = ${quote(proof.file)}, sha256 = "${proof.sha256}" }
[[sources.tasks.reviewers]]
id = "synthetic/reviewer"
family = "fixture/synthetic-review"
credential = { env = "FAKE_KEY", file = ${quote(key)} }
[sources.tasks.providers.ollama]
file = ${quote(worker.file)}
sha256 = "${worker.sha256}"
[sources.tasks.providers.synthetic]
file = ${quote(synthetic.file)}
sha256 = "${synthetic.sha256}"
[sources.tasks.dispatch]
review_cap = 1
[sources.tasks.dispatch.admission]
state_root = ${quote(state)}
execution_cap = 1
interactive_reserve = 0
`;
		writeFileSync(policyPath, policy);
		const config = loadPolicy(policyPath, { bootstrap: true }).tasks.admission;
		if (!config) throw Error("fixture admission missing");
		const init = initAdmission(config, policyPath, attemptsRoot, {
			attempts: [],
			history: { record: "empty private fixture", digest: "0".repeat(64) },
			reviewIds: [],
		});
		if (!init.ok) throw Error(init.detail);
		writeFileSync(policyPath, `${policy}namespace = "${init.value}"\n`);
		prepared[arm] = {
			options: { taskId: id, kind, policyPath, signal: i.signal, overrides: { model: `ollama/${PAIR_MODEL}` } },
			deps: {
				env,
				spawner,
				pi: i.pi,
				tasksBin: i.tasks,
				reviewEffort,
				attemptsRoot,
				graceMs: 10_000,
				trialsDir: null,
				launch: relayLauncher({ relayBin: null, env, pid: process.pid }),
				stopUnits: async () => [],
				profile: async () => slugCase.profile,
				readFact: async (name) => i.facts[name] ?? null,
				globalInstructions: globals,
				loreSource: i.lore,
				comparison: { taskId: id, arm, pin },
				bandRoot: privateBand,
			},
			expectedGuide: Buffer.from(slugCase.guide),
			expectedProfile: slugCase.profile,
		};
	}
	if (commits[0] !== commits[1]) throw Error("slug fixtures do not share the same frozen seed commit");
	return prepared;
}
