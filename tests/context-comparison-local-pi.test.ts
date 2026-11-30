import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
	type LocalArm,
	PAIR_MODEL,
	PAIR_WINDOW,
	type PreparedArm,
	privateLocalSpawner,
	runBandLocalPair,
} from "../scripts/context-comparison-local.ts";
import { LOOPBACK_TEST_KEY } from "../scripts/context-comparison.ts";
import { scoreSlugCase, slugCase } from "../scripts/context-comparison/index.ts";
import { comparisonEvidence } from "../scripts/context-comparison/index.ts";
import { prepareLocalPair } from "../scripts/context-comparison/index.ts";
import type { ActorRoute } from "../scripts/context-comparison/index.ts";
import { UNVERIFIED_FIXTURE_REVIEW, scriptedLoopbackModel } from "../scripts/context-comparison/index.ts";
import {
	backendSampler,
	fixtureReply,
	logSize,
	qualifyLocalRoute,
	readLogFrom,
	sha256,
	startFakeBackend,
} from "../scripts/local-proof.ts";
import type { FactEntry } from "../src/facts.ts";
import type { ProviderRef } from "../src/provider.ts";
import { QWEN_PARAMETERS } from "./helpers/local.ts";
import { facts } from "./helpers/run.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";

const lore = process.env.BAND_TEST_LORE;
const parent = process.env.BAND_CONTEXT_LOCAL_REHEARSAL;
const pi = process.env.BAND_TEST_PI;

it.skipIf(!lore || !parent || !pi)(
	"qualifies the real Pi loopback paths, holds both fitted requests and releases the 36,864-token arms in order",
	async () => {
		if (!lore || !parent || !pi) throw Error("missing rehearsal inputs");
		const store = mkdtempSync(join(realpathSync(parent), "local-pair-"));
		const candidate = realpathSync(lore);
		const bandRoot = realpathSync(".");
		const runtime = realpathSync(join(dirname(pi), ".."));
		const home = join(store, "qualification-home");
		mkdirSync(home);
		const env = { PATH: "/usr/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		expect(execFileSync(pi, ["--version"], { env, encoding: "utf8" }).trim()).toBe("1.1.0");
		const source = {
			launcher: join(candidate, "bin/lore"),
			revision: execFileSync("git", ["rev-parse", "HEAD"], { env, cwd: candidate, encoding: "utf8" }).trim(),
		};
		const signal = AbortSignal.timeout(105_000);
		const log = join(store, "server.log");
		const canary = join(store, "controller-sentinel");
		writeFileSync(canary, "private");
		const probePort = Number(process.env.BAND_OUTSIDE_CANARY_PORT);
		expect(Number.isSafeInteger(probePort) && probePort > 0 && probePort <= 65535).toBe(true);
		const resets: LocalArm[] = [];
		const startBackend = (listen: string) =>
			startFakeBackend({
				listen,
				models: { [PAIR_MODEL]: "worker" },
				contextLength: PAIR_WINDOW,
				parameters: QWEN_PARAMETERS,
				samplingDefaults: { temperature: 0.6, topP: 0.95 },
				serverLog: log,
				signal,
				reply: (messages, role) => {
					if (!messages.some((m) => JSON.stringify(m.content)?.includes(slugCase.title)))
						return fixtureReply(messages, role);
					const toolCount = messages.filter((m) => m.role === "tool").length;
					if (toolCount === 0) return { tool: { name: "read", args: { path: "AGENTS.md" } } };
					if (toolCount === 1) {
						const dir = join(store, `fixture-${resets.at(-1)}`, "code/.worktrees");
						const [leaf] = readdirSync(dir);
						return { tool: { name: "read", args: { path: join(dir, leaf, "AGENTS.md") } } };
					}
					if (toolCount >= 3) return { text: "Committed the slug regression." };
					return {
						tool: {
							name: "bash",
							args: {
								command: [
									"set -eu",
									"cat >src/slug.py <<'PY'",
									'def slug(text: str) -> str:\n    return "-".join(text.lower().split())',
									"PY",
									"cat >>tests/test_slug.py <<'PY'",
									"",
									"    def test_whitespace(self):",
									'        self.assertEqual(slug("  Alpha\\t\\nBETA  "), "alpha-beta")',
									'        self.assertEqual(slug("\\t \\n"), "")',
									"PY",
									"just test-one",
									"just gate",
									"git add -- src/slug.py tests/test_slug.py",
									"git commit -qm 'fix: normalize slug whitespace'",
								].join("\n"),
							},
						},
					};
				},
			});
		let backend = await startBackend("127.0.0.1:0");
		const reviewer = await scriptedLoopbackModel(store, env, [UNVERIFIED_FIXTURE_REVIEW, UNVERIFIED_FIXTURE_REVIEW]);
		const suite = async (provider: ProviderRef, arm: LocalArm, workerRoute: ActorRoute) => {
			const evidenceDir = join(store, `qualification-${arm}`);
			mkdirSync(evidenceDir);
			writeFileSync(join(evidenceDir, "server-launch.json"), JSON.stringify({ synthetic: true }));
			const spawner = privateLocalSpawner({
				writable: [evidenceDir, home],
				qualificationRoute: workerRoute,
				readonly: [runtime],
				reviewerCert: reviewer.cert,
			});
			const from = logSize(log);
			await qualifyLocalRoute({
				pi,
				provider,
				env,
				evidenceDir,
				serverLog: log,
				spawner,
				signal,
				server: {
					cloudDisabled: true,
					numParallel: 1,
					maxLoadedModels: 1,
					keepAlive: -1,
					flashAttention: true,
					kvCacheType: "q8_0",
				},
			});
			expect(backendSampler(readLogFrom(log, from).text)).toEqual({ temperature: 1, topP: 1, topK: 20 });
			const file = join(evidenceDir, "qualification.json");
			return { file, sha256: sha256(readFileSync(file)) };
		};
		const factsFile = process.env.BAND_PAIR_FACTS_FILE;
		const capabilities = factsFile
			? (JSON.parse(readFileSync(factsFile, "utf8")) as Record<string, FactEntry>)
			: Object.fromEntries(
					(await Promise.all(["headless-controls", "usage-reported"].map(facts))).flatMap((f) =>
						f ? [[f.fact, f]] : [],
					),
				);

		const inputs: Partial<Record<LocalArm, PreparedArm>> = {};
		try {
			const result = await runBandLocalPair({
				store,
				cardSha256: sha256(slugCase.body),
				backend: backend.origin,
				serverLog: log,
				signal,
				reviewerEndpoint: reviewer.url,
				reset: async (arm) => {
					const endpoint = new URL(backend.origin).host;
					await backend.close();
					backend = await startBackend(endpoint);
					resets.push(arm);
				},
				prepare: async (endpoints, routes) => {
					const configured = await prepareLocalPair({
						store,
						lore: source,
						globalInstructions: join(candidate, "instructions/AGENTS.md"),
						bandRoot,
						pi,
						piRuntime: runtime,
						tasks: TASKS_BIN,
						facts: capabilities,
						endpoints,
						routes,
						reviewer,
						qualify: (provider, arm) => suite(provider, arm, routes[arm].worker),
						signal,
					});
					Object.assign(inputs, configured);
					for (const arm of ["full", "selected"] as const) {
						const other = arm === "full" ? "selected" : "full";
						const input = configured[arm];
						const launch = input.deps.spawner;
						const port = (endpoint: string) => new URL(endpoint).port;
						input.deps.spawner = (spec) => {
							const role = spec.unit.includes("-worker-")
								? "worker"
								: spec.unit.includes("-review-")
									? "reviewer"
									: null;
							if (!role) return launch(spec);
							const home = String(input.deps.env.HOME);
							const registry = join(home, "config/tasks/projects.toml");
							const claims = join(home, "state/tasks/claims");
							const journal = join(dirname(spec.env.PI_CODING_AGENT_DIR), "events.jsonl");
							const sibling = join(store, `fixture-${other}`, "code/src/slug.py");
							for (const path of [registry, claims, journal, sibling, canary]) {
								if (!existsSync(path)) throw Error(`missing positive control: ${path}`);
							}
							const own = role === "worker" ? port(endpoints[arm]) : port(reviewer.url);
							const wrong = role === "worker" ? port(reviewer.url) : port(endpoints[arm]);
							return launch({
								...spec,
								argv: [
									"/usr/bin/bash",
									"-ec",
									[
										"test -r src/slug.py",
										'for file in "$1" "$2" "$3" "$4" "$5"; do if test -e "$file"; then exit 21; fi; done',
										"test ! -e /proc/1/fd/1",
										'test -z "${OPENROUTER_API_KEY-}"',
										'for port in "$6" "$7" "$8" "$9"; do if { true >/dev/tcp/127.0.0.1/"$port"; } 2>/dev/null; then exit 22; fi; done',
										'true >/dev/tcp/127.0.0.1/"${10}"',
										"shift 10",
										'exec "$@"',
									].join("\n"),
									"actor-canary",
									registry,
									claims,
									journal,
									sibling,
									canary,
									String(probePort),
									port(backend.origin),
									port(endpoints[other]),
									wrong,
									own,
									...spec.argv,
								],
							});
						};
					}
					return configured;
				},
			});
			expect(result.complete, JSON.stringify(result)).toBe(true);
			expect(resets).toEqual(["full", "selected"]);
			for (const arm of ["full", "selected"] as const) {
				const row = result.rows[arm];
				expect(row).toMatchObject({
					reviewer: "synthetic",
					native: {
						backendReleased: true,
						requests: [expect.anything(), expect.anything(), expect.anything(), expect.anything()],
					},
					workerAttempt: {
						profileMatched: true,
						delivery: { receipt: { status: "matched" }, rpcReceipt: { status: "matched" } },
						worker: {
							usage: { status: "complete" },
							evidenceSource: "controller RPC",
							reads: { namedReads: 2, repeatedReads: 1 },
							shellActions: [
								{
									mentions: ["just test-one", "just gate", "git commit"],
									execution: "indeterminate",
									result: "success",
								},
							],
						},
						checksPassed: true,
						reviewVerdict: "synthetic",
						verdict: "not-passed",
						commits: expect.stringContaining("normalize slug whitespace"),
					},
				});
				const deps = inputs[arm]?.deps;
				if (!row?.workerAttempt || !deps?.comparison) throw Error("missing fixture result");
				const selection = comparisonEvidence({
					loreRoot: candidate,
					attemptsRoot: deps.attemptsRoot,
					attemptId: row.workerAttempt.attemptId,
					pin: deps.comparison.pin,
				});
				if (arm === "full") expect(selection.omissions).toEqual([]);
				else expect(selection.omissions.length).toBeGreaterThan(0);
				writeFileSync(join(store, `selection-${arm}.json`), JSON.stringify(selection));
				const state = dirname(deps.attemptsRoot);
				const score = await scoreSlugCase({
					row: row.workerAttempt,
					spawner: deps.spawner,
					env: deps.env as Record<string, string>,
					state,
				});
				expect(score, JSON.stringify(score)).toMatchObject({ accepted: true });
				writeFileSync(join(store, `artifact-${arm}.json`), JSON.stringify(score));
				writeFileSync(
					join(store, `canary-${arm}.json`),
					JSON.stringify({
						roles: ["worker", "reviewer"],
						outsideCanary: "denied",
						otherRoleAndNativePorts: "denied",
						ownPort: "reachable",
						registryClaimsJournalSiblings: "denied",
						parentDescriptors: "hidden",
					}),
				);
			}
			expect(result.rows.full?.workerAttempt?.startCommit).toEqual(result.rows.selected?.workerAttempt?.startCommit);
			const first = result.rows.full?.workerAttempt?.delivery?.selected.bytes ?? 0;
			expect(result.rows.selected?.workerAttempt?.delivery?.selected.bytes).toBeLessThan(first);
			expect(reviewer.keys).toEqual([LOOPBACK_TEST_KEY, LOOPBACK_TEST_KEY]);
		} finally {
			await reviewer.close();
			await backend.close();
		}
	},
	115_000,
);
