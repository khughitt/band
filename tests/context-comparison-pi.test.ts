import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LOOPBACK_TEST_KEY, rehearseContextSlot } from "../scripts/context-comparison.ts";
import { scriptedLoopbackModel } from "../scripts/context-comparison/index.ts";
import { initAdmission } from "../src/admission/index.ts";
import { loadPolicy } from "../src/config.ts";
import { type SelectionPin, selectWorkerInstructions } from "../src/lore.ts";
import { plainSpawner } from "../src/scopes.ts";
import { fixtureLore } from "./helpers/lore.ts";
import { writeProviderRef } from "./helpers/provider.ts";
import { clean, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const lore = process.env.BAND_TEST_LORE;
const evidenceParent = process.env.BAND_CONTEXT_REHEARSAL;
const guide = Buffer.from("# Context comparison fixture\n\nKeep hello.txt exact.\n");
const profile = "profile: context comparison fixture";

it.skipIf(!lore || !evidenceParent)(
	"rehearses both arms of production Band with pinned Pi and a loopback model",
	async () => {
		const candidate = realpathSync(lore as string);
		const pi = join(process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi"), "1.1.0/node_modules/.bin/pi");
		const store = mkdtempSync(join(realpathSync(evidenceParent as string), "loopback-"));
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: tmpDir(),
			PI_OFFLINE: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		};
		const version = spawnSync(pi, ["--version"], { env, encoding: "utf8", timeout: 10_000 });
		expect(version.stdout?.trim(), version.error?.message ?? version.stderr).toBe("1.1.0");
		const source = {
			launcher: join(candidate, "bin", "lore"),
			revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: candidate, env, encoding: "utf8" }).trim(),
		};
		const fullPath = join(candidate, "instructions/AGENTS.md");
		const globalPath = join(store, "AGENTS.md");
		writeFileSync(globalPath, readFileSync(fullPath), { flag: "wx" });
		const select = await selectWorkerInstructions({
			source,
			globalPath,
			context: { schema: 1, name: "loopback-pin" },
			dir: store,
			env,
		});
		const corpus = select.record.corpus as {
			artifact_sha256: string;
			manifest_sha256: string;
			applicability_sha256: string;
		};
		const pin: SelectionPin = {
			revision: source.revision,
			selector: (select.record.selector as { sha256: string }).sha256,
			artifact: corpus.artifact_sha256,
			manifest: corpus.manifest_sha256,
			applicability: corpus.applicability_sha256,
		};
		const scriptedWorker = [
			{
				tool: "bash",
				input: {
					command: "printf 'hello\\n' > hello.txt && git add -- hello.txt && git commit -qm 'feat: add greeting'",
				},
			},
			{ text: "Added and committed the greeting." },
		];
		const server = await scriptedLoopbackModel(store, env, [
			...scriptedWorker,
			{ text: clean },
			...scriptedWorker,
			{ text: clean },
		]);
		try {
			const rows = [];
			for (const arm of ["full", "selected", "refused"] as const) {
				const p = await makeProject({
					detachedRecords: true,
					gitDate: "2026-01-01T00:00:00Z",
					agents: guide.toString(),
					justfile: "gate:\n\ttest ! -f hello.txt || grep -qx hello hello.txt\n",
				});
				const id = await addTask(p, "Add hello.txt", [
					"--process",
					"direct",
					"--size",
					"xs",
					"--complexity",
					"low",
					"-b",
					"Done: commit hello.txt with one line reading hello and pass just gate.",
				]);
				const f = setup(p, {}, {});
				const state = join(store, arm);
				const roots = join(state, "attempts");
				mkdirSync(roots, { mode: 0o700, recursive: true });
				const key = join(p.env.HOME, "loopback-key");
				writeFileSync(key, LOOPBACK_TEST_KEY, { mode: 0o600 });
				const def = writeProviderRef(p.env.HOME, "ctxfixture", {
					api: "openai-completions",
					baseUrl: server.url,
					apiKey: "$FAKE_KEY",
					models: ["fake-worker", "fake-reviewer"].map((id) => ({
						id,
						reasoning: true,
						contextWindow: 131072,
						maxTokens: 8192,
						cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
					})),
				});
				const text = readFileSync(f.policyPath, "utf8")
					.replaceAll("openrouter/fake-", "ctxfixture/fake-")
					.replace(/file = "[^"]+" }/g, `file = ${JSON.stringify(key)} }`)
					.replace(/^namespace = "[^"]+"\n/m, "")
					.replace(/^state_root = "[^"]+"$/m, `state_root = ${JSON.stringify(state)}`);
				const policy = `${text}\n[sources.tasks.providers.ctxfixture]\nfile = ${JSON.stringify(def.file)}\nsha256 = "${def.sha256}"\n`;
				writeFileSync(f.policyPath, policy);
				const draft = loadPolicy(f.policyPath, { bootstrap: true }).tasks.admission;
				if (!draft) throw new Error("fixture policy has no admission namespace");
				const init = initAdmission(draft, f.policyPath, roots, {
					attempts: [],
					history: { record: "empty fixture", digest: "0".repeat(64) },
					reviewIds: [],
				});
				if (!init.ok) throw new Error(init.detail);
				writeFileSync(
					f.policyPath,
					policy.replace(
						"[sources.tasks.dispatch.admission]",
						`[sources.tasks.dispatch.admission]\nnamespace = "${init.value}"`,
					),
				);
				const comparison = arm === "refused" ? undefined : { taskId: id, arm, pin };
				const input = {
					store,
					slot: arm,
					endpoint: server.url,
					expectedGuide: guide,
					expectedProfile: profile,
					options: {
						taskId: id,
						kind: "code-xs",
						policyPath: f.policyPath,
						overrides: { model: "ctxfixture/fake-worker" },
						signal: new AbortController().signal,
					},
					deps: {
						...f.deps,
						env: p.env,
						pi,
						attemptsRoot: roots,
						globalInstructions: globalPath,
						loreSource: arm === "refused" ? fixtureLore(p.env, globalPath, "shadow") : source,
						comparison,
						profile: async () => profile,
						spawner: (spec: Parameters<typeof plainSpawner>[0]) =>
							plainSpawner(
								spec.argv[0] === pi
									? { ...spec, env: { ...spec.env, PI_OFFLINE: "1", NODE_EXTRA_CA_CERTS: server.cert } }
									: spec,
							),
					},
				};
				const count = server.calls.length;
				const result = await rehearseContextSlot(input);
				if (arm === "refused") {
					expect(result.selectionRefusal).toMatch(/live and replayable/);
					expect(result.worker.sessionId).toBeNull();
					expect(result.reviewer.sessionId).toBeNull();
					expect(server.calls).toHaveLength(count);
				} else {
					expect(result, JSON.stringify(result)).toMatchObject({
						ended: "completed",
						verdict: "passed",
						checksPassed: true,
						reviewVerdict: "fine",
						profileMatched: true,
						delivery: { receipt: { status: "matched" } },
						worker: { usage: { status: "complete" } },
						reviewer: { usage: { status: "complete" } },
					});
					expect(server.calls).toHaveLength(count + 3);
					rows.push(result);
				}
				await expect(rehearseContextSlot(input)).rejects.toThrow(/already spent/);
			}
			expect(server.keys).toEqual(Array(6).fill(LOOPBACK_TEST_KEY));
			expect(rows[0].delivery?.selected.bytes).toBe(readFileSync(fullPath).length);
			expect(rows[1].delivery?.selected.bytes).toBeLessThan(rows[0].delivery?.selected.bytes ?? 0);
			expect(rows[1].startCommit).toBe(rows[0].startCommit);
			expect(rows[1].startCommit).toMatch(/^[0-9a-f]{40}$/);
			expect(rows[1].delivery?.guideDigest).toBe(rows[0].delivery?.guideDigest);
			expect(rows[1].profileDigest).toBe(rows[0].profileDigest);
			const resumeProgram = `import { reserveRehearsalSlot } from "./scripts/context-comparison.ts";
				try { reserveRehearsalSlot(process.argv[1], "interrupted"); }
				catch (error) { console.error(error.message); process.exit(65); }
				process.kill(process.pid, "SIGINT");`;
			const invoke = () =>
				spawnSync(process.execPath, ["--input-type=module", "-e", resumeProgram, store], {
					env,
					encoding: "utf8",
					timeout: 10_000,
				});
			expect(invoke().signal).toBe("SIGINT");
			expect(invoke()).toMatchObject({ status: 65, stderr: expect.stringContaining("already spent") });
			expect(server.calls).toHaveLength(6);
		} finally {
			await server.close();
		}
	},
	60_000,
);
