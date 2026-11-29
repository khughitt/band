import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ReplayCliDeps, assertUnclaimed, replayMain } from "../scripts/replay.ts";
import type { ConstructedControl } from "../scripts/replay/calibration.ts";
import {
	type Adjudications,
	type Authorization,
	type Corpus,
	LIMITS,
	MODEL,
	type PreparedPacket,
	sha,
} from "../scripts/replay/model.ts";
import type { RunState } from "../scripts/replay/runtime.ts";
import { replayDigest } from "../scripts/replay/scoring.ts";
import { tryLock } from "../src/lock.ts";
import { plainSpawner } from "../src/scopes.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { TEST_DEFINITION } from "./helpers/replay-definition.ts";
import { ideal, syntheticCorpus } from "./helpers/replay-score.ts";
const temporary: string[] = [];
describe("replay source ownership", () => {
	it("rejects a live claim through either physical or logical worktree paths", async () => {
		const root = mkdtempSync(join(tmpdir(), "replay-ownership-"));
		temporary.push(root);
		mkdirSync(join(root, "actual"));
		symlinkSync(join(root, "actual"), join(root, "alias"));
		const run = async () => ({
			code: 0,
			out: JSON.stringify({ claims: [{ live: true, worktree: join(root, "alias"), id: "fixture-1" }] }),
			err: "",
		});
		await expect(assertUnclaimed(join(root, "actual"), run, root)).rejects.toThrow(/live.*claim/);
	});
	it("permits unrelated and stale claims but refuses unavailable ownership evidence", async () => {
		const run = async () => ({
			code: 0,
			out: JSON.stringify({
				claims: [
					{ live: false, worktree: "/fixture/source", id: "fixture-1" },
					{ live: true, worktree: "/fixture/other", id: "fixture-2" },
				],
			}),
			err: "",
		});
		await expect(assertUnclaimed("/fixture/source", run, "/fixture")).resolves.toBeUndefined();
		await expect(
			assertUnclaimed("/fixture/source", async () => ({ code: 1, out: "", err: "unavailable" }), "/fixture"),
		).rejects.toThrow(/ownership/);
		await expect(
			assertUnclaimed("/fixture/source", async () => ({ code: 0, out: "{}", err: "" }), "/fixture"),
		).rejects.toThrow();
	});
});
afterEach(() => {
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "replay-cli-"));
	temporary.push(root);
	const directory = join(root, "work", TEST_DEFINITION.runDirectories[0]);
	mkdirSync(directory, { recursive: true });
	const repo = join(root, "repo");
	mkdirSync(repo);
	// A scratch records root with no docs/ child: prepare and verify are stubbed, so only exports land here.
	const records = join(root, "records");
	mkdirSync(records);
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	const key = join(directory, "fake.key");
	writeFileSync(key, "fake-reviewer-key");
	// The operator cases run over the synthetic corpus shaped like round 1; its projects are the policy's.
	const corpus = syntheticCorpus();
	const truth = ideal(corpus);
	const projects = [...new Set(corpus.packets.map((p) => p.task.split("-")[0]))];
	const policyPath = join(root, "policy.toml");
	writeFileSync(
		policyPath,
		`[sources.tasks]\nprojects=${JSON.stringify(projects)}\ntools=["read","grep","find","ls"]\nunattended=false\n[sources.tasks.ceilings]\nusd=10\ntokens=300000\nwall_seconds=300\n[sources.tasks.review_ceilings]\nusd=0.4\ntokens=300000\nwall_seconds=300\n[sources.tasks.checks]\nwall_seconds=1\n[[sources.tasks.workers]]\nid="openrouter/fixture-unused"\nfamily="fixture"\n[sources.tasks.workers.credential]\nenv="UNUSED_FAKE_KEY"\nfile="${join(root, "must-not-read-worker-key")} "\n[[sources.tasks.reviewers]]\nid="${MODEL}"\nfamily="openai"\n[sources.tasks.reviewers.credential]\nenv="OPENROUTER_API_KEY"\nfile="${key}"\n`,
	);
	const source = join(repo, "frozen.json");
	writeFileSync(source, "immutable source\n");
	corpus.inputs = { [source]: sha(readFileSync(source)), [policyPath]: sha(readFileSync(policyPath)) };
	const outputs: string[] = [];
	let launches = 0;
	let badReply = false;
	let unavailable = false;
	let prepared = 0;
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: root,
		USER: "fixture",
		WORK_ROOT: join(root, "work"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const deps: ReplayCliDeps = {
		definition: TEST_DEFINITION,
		repo,
		records,
		env,
		pi: resolve("tests/fixtures/fake-pi"),
		run: runCommand(env),
		now: () => new Date("2026-10-22T00:00:00.000Z"),
		print: (v) => outputs.push(v),
		locations: async () => ({
			projects: { band: repo },
			storage: { band: join(root, "work", "band") },
			records,
			state: join(root, "state"),
			home: root,
		}),
		prepare: async () => {
			prepared++;
			for (const p of corpus.packets) {
				p.cwd = cwd;
				for (const arm of ["original", "revised"] as const) {
					const path = join(directory, "prompts", `${p.id}-${arm}.txt`);
					mkdirSync(join(directory, "prompts"), { recursive: true });
					const text = `synthetic immutable ${arm} packet`;
					writeFileSync(path, text);
					p.prompts[arm] = { path, sha256: sha(text) };
				}
			}
			const controls = corpus.packets
				.filter((p) => p.kind === "constructed-control")
				.map(
					(p, i): ConstructedControl => ({
						schema: 1,
						kind: "constructed-control",
						id: p.id as ConstructedControl["id"],
						drafted: "fixture",
						at: "2026-10-22T00:00:00.000Z",
						source: { task: p.task, attempt: p.attempt, branchPoint: p.branchPoint, tree: p.tree, digest: p.digest },
						sourceDefects: [],
						location: { repo: join(directory, "snapshots", String(i)), seedCwd: cwd, loadCwd: cwd, branch: "fixture" },
						seed: {
							patch: "fixture guard edit",
							sha256: sha("fixture guard edit"),
							head: p.tree.head,
							tree: p.tree.head,
							digest: p.digest,
						},
						checks: {
							kind: "not-run",
							statement: "No checks ran on this revision.",
							head: p.tree.head,
							digest: p.digest,
						},
						expected: p.expected[0],
						contradictions: [{ file: "retained-test.py", line: 1, expected: "refusal", sha256: sha("test refusal") }],
					}),
				);
			return { corpus, controls };
		},
		verify: async ({ corpus }) => {
			for (const [path, hash] of Object.entries(corpus.inputs))
				if (sha(readFileSync(path)) !== hash) throw new Error("frozen input drift");
			for (const p of corpus.packets)
				for (const arm of ["original", "revised"] as const)
					if (sha(readFileSync(p.prompts[arm].path)) !== p.prompts[arm].sha256) throw new Error("prompt drift");
		},
		ready: () => true,
		usage: async (key) => {
			expect(key).toBe("fake-reviewer-key");
			if (unavailable) throw new Error("usage unavailable");
			return launches * 0.001;
		},
		reap: async () => {},
		spawner: (spec) => {
			launches++;
			const state = JSON.parse(readFileSync(join(directory, "run.json"), "utf8")) as RunState;
			const call = state.calls.at(-1);
			if (!call) throw new Error("reservation missing");
			const slot = state.slots.find((s) => s.id === call.slot);
			const expected = truth.calls.find((c) => c.slot === slot?.id)?.reply;
			if (!slot || !expected?.ok) throw new Error("fixture truth");
			const old = { P1: "Critical", P2: "Important", P3: "Minor" };
			const reply =
				slot.arm === "original"
					? { findings: expected.findings.map((f) => ({ ...f, severity: old[f.severity] })), verdict: expected.verdict }
					: expected;
			const { ok: _ok, ...body } = reply as {
				ok?: boolean;
				findings: unknown[];
				verdict: string;
				unverified?: unknown[];
			};
			const fence = slot.arm === "original" ? "crew-review" : "band-review";
			const script = join(directory, `${call.id}.json`);
			writeFileSync(
				script,
				JSON.stringify({
					turns: [{ tokens: 10, cost: 0.001 }],
					finalText: badReply ? "bad JSON" : `\`\`\`${fence}\n${JSON.stringify(body)}\n\`\`\``,
					sessionEntries: [
						{
							type: "message",
							message: {
								role: "system",
								content: "",
								sections: { preamble: "synthetic reviewer", cwd: `<cwd>\n${cwd}\n</cwd>` },
								timestamp: 1,
							},
						},
					],
				}),
			);
			return plainSpawner({ ...spec, env: { ...spec.env, FAKE_PI_SCRIPT: script } });
		},
	};
	const args = (command: string, ...more: string[]) => [command, "--run-dir", directory, ...more];
	const invoke = (command: string, ...more: string[]) => replayMain(args(command, ...more), deps);
	const state = (): RunState => JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
	const approval = join(directory, "approval.json");
	function authorize(pilotUsd = 2) {
		const auth: Authorization = {
			schema: 1,
			planCommit: TEST_DEFINITION.planCommit,
			approvalRef: "synthetic plan acceptance",
			approvedAt: deps.now().toISOString(),
			corpusDigest: replayDigest(corpus),
			policyDigest: sha(readFileSync(policyPath)),
			pilotUsd,
			totalUsd: 10,
			perCall: { ...LIMITS.perCall },
			keyRef: "synthetic",
			keyCapUsd: 10,
			keyApprovalRef: "synthetic key approval",
			replacements: [],
		};
		writeFileSync(approval, JSON.stringify(auth));
	}
	const links = join(directory, "links.json");
	function adjudicate(inspect?: "pilot" | "controls") {
		const saved = state();
		const a: Adjudications = {
			schema: 1,
			corpusDigest: replayDigest(corpus),
			at: deps.now().toISOString(),
			drafted: "fixture semantic decisions",
			calls: Object.fromEntries(saved.calls.map((c) => [c.id, truth.adjudications.calls[`call-${c.slot}`]])),
			inspections: [],
		};
		const current = join(directory, "adjudications.json");
		try {
			a.inspections = JSON.parse(readFileSync(current, "utf8")).inspections;
		} catch {}
		if (inspect) {
			const report = JSON.parse(readFileSync(join(directory, "report.json"), "utf8"));
			a.inspections.push({
				phase: inspect,
				scoreDigest: report.phases[inspect].digest,
				reference: `fixture inspected ${inspect}`,
			});
		}
		writeFileSync(links, JSON.stringify(a));
	}
	return {
		root,
		directory,
		repo,
		records,
		policyPath,
		deps,
		corpus,
		outputs,
		invoke,
		args,
		authorize,
		approval,
		adjudicate,
		links,
		state,
		source,
		launches: () => launches,
		prepared: () => prepared,
		setBadReply: () => {
			badReply = true;
		},
		setUnavailable: () => {
			unavailable = true;
		},
	};
}
describe("replay operator", () => {
	it.each(
		[
			[],
			["unknown"],
			["run", "--run-dir", "/x", "--phase", "pilot", "--authorization", "/a"],
			["run", "--run-dir", "/x", "--phase", "pilot", "--authorization", "/a", "--max-pairs", "0"],
			["prepare", "--run-dir", "/x", "--policy", "/p", "--extra", "x"],
		].map((args) => ({ args })),
	)("refuses malformed args before IO %#", async ({ args }) => {
		const f = await fixture();
		f.deps.locations = async () => {
			throw new Error("unexpected IO");
		};
		Object.defineProperty(f.deps, "records", {
			get() {
				throw new Error("unexpected records resolution");
			},
		});
		expect(await replayMain(args, f.deps)).toBe(2);
		expect(f.prepared()).toBe(0);
		expect(f.launches()).toBe(0);
	});
	it("loads prepared metadata written without a records location", async () => {
		const f = await fixture();
		const controls = ["ena-short-list", "default-timeout"].map((id) => {
			const path = join(f.directory, "calibration", `${id}.json`);
			mkdirSync(join(f.directory, "calibration"), { recursive: true });
			writeFileSync(path, JSON.stringify({ id }));
			return path;
		});
		const policyDigest = sha(readFileSync(f.policyPath));
		// The smallest corpus readCorpus accepts: 26 frozen packets and both controls, none from round 1.
		const revision = { head: "a".repeat(40), branchPoint: "b".repeat(40) };
		for (const arm of ["original", "revised"]) writeFileSync(join(f.root, arm), `${arm} prompt`);
		const packet = (id: string, kind: PreparedPacket["kind"]): PreparedPacket => ({
			id,
			kind,
			task: "p0-000001",
			attempt: id,
			label: null,
			tree: { head: revision.head, uncommittedDigest: null },
			branchPoint: revision.branchPoint,
			sourceRevision: { recorded: revision, resolved: revision, remapped: { head: false, branchPoint: false } },
			digest: "c".repeat(64),
			cwd: f.root,
			readFiles: {},
			historicalReads: [],
			provenanceFiles: [],
			prompts: {
				original: { path: join(f.root, "original"), sha256: sha("original prompt") },
				revised: { path: join(f.root, "revised"), sha256: sha("revised prompt") },
			},
			mergeable: null,
			expected: [],
			required: {},
			verification: [],
			atomsCheck: null,
		});
		const corpus: Corpus = {
			schema: 1,
			id: "fixture",
			packets: [
				...Array.from({ length: 26 }, (_, i) => packet(`frozen-${i}`, "frozen")),
				packet("ena-short-list", "constructed-control"),
				packet("default-timeout", "constructed-control"),
			],
			inputs: {
				[f.policyPath]: policyDigest,
				...Object.fromEntries(controls.map((path) => [path, sha(readFileSync(path))])),
			},
			readFiles: {},
			code: {},
			runtime: { version: "fixture", files: {} },
		};
		writeFileSync(join(f.directory, "corpus.json"), JSON.stringify(corpus));
		writeFileSync(
			join(f.directory, "prepared.json"),
			JSON.stringify({
				schema: 1,
				policyPath: f.policyPath,
				policyDigest,
				corpusDigest: replayDigest(corpus),
				locations: { projects: { band: f.repo }, state: join(f.root, "state"), home: f.root },
				controls,
			}),
		);
		const code = await f.invoke("prepare", "--policy", f.policyPath);
		expect(f.outputs).toEqual([`already prepared: ${replayDigest(corpus)}`]);
		expect(code).toBe(0);
		expect(f.prepared()).toBe(0);
	});
});
describe("replay operator over the synthetic corpus", () => {
	it("refuses absent preparation and missing authority", async () => {
		const f = await fixture();
		expect(await f.invoke("report")).toBe(1);
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "pilot", "--max-pairs", "1")).toBe(1);
		expect(f.launches()).toBe(0);
	});
	it("locks prepare/report/score and refuses input drift", async () => {
		const f = await fixture();
		const lock = tryLock(join(f.directory, "replay.lock"));
		if (!lock) throw new Error("fixture lock");
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(1);
		lock.release();
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		writeFileSync(f.source, "changed");
		expect(await f.invoke("report")).toBe(1);
		expect(f.launches()).toBe(0);
	});
	it.each(["bad reply", "usage", "reserve", "wrong hashes", "denied tool", "wrong effective budget", "changed key"])(
		"keeps a stopped fake run honest: %s",
		async (kind) => {
			const f = await fixture();
			expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
			f.authorize(kind === "reserve" ? 0.5 : 2);
			if (kind === "bad reply") f.setBadReply();
			if (kind === "usage") f.setUnavailable();
			if (kind === "wrong hashes") {
				const a = JSON.parse(readFileSync(f.approval, "utf8"));
				a.corpusDigest = "0".repeat(64);
				writeFileSync(f.approval, JSON.stringify(a));
			}
			if (kind === "wrong effective budget") {
				const a = JSON.parse(readFileSync(f.approval, "utf8"));
				a.perCall.wallSeconds = 100;
				writeFileSync(f.approval, JSON.stringify(a));
			}
			if (kind === "changed key")
				f.deps.usage = async () => {
					writeFileSync(join(f.directory, "fake.key"), "different-fake-key");
					return 0;
				};
			if (kind === "denied tool")
				writeFileSync(
					join(f.root, "policy.toml"),
					readFileSync(join(f.root, "policy.toml"), "utf8").replace('"read","grep","find","ls"', '"read"'),
				);
			expect(await f.invoke("run", "--authorization", f.approval, "--phase", "pilot", "--max-pairs", "1")).toBe(1);
			expect(f.launches()).toBe(kind === "bad reply" ? 1 : 0);
		},
	);
	it("refuses a missing calibration binding in prepared state", async () => {
		const f = await fixture();
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		const path = join(f.directory, "prepared.json");
		const m = JSON.parse(readFileSync(path, "utf8"));
		m.controls = [];
		writeFileSync(path, JSON.stringify(m));
		expect(await f.invoke("report")).toBe(1);
	});
	it("reports delayed provider spending and the admission stop without another launch", async () => {
		const f = await fixture();
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		f.authorize();
		let usageReads = 0;
		f.deps.usage = async () => (++usageReads >= 7 ? 1.5 : 0);
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "pilot", "--max-pairs", "2")).toBe(1);
		expect(f.launches()).toBe(2);
		const report = JSON.parse(readFileSync(join(f.directory, "report.json"), "utf8"));
		expect(report.spend.providerIncrease).toBe(1.5);
		expect(report.spend.conservative).toBe(1.5);
		expect(report.lastStop).toMatch(/reserve|ceiling/);
		expect(readFileSync(join(f.directory, "report.md"), "utf8")).toContain(report.lastStop);
		const exported = readFileSync(join(f.records, "docs/reports/cheap-model-pilot/reviewer-replay/run.json"), "utf8");
		expect(exported).not.toContain("credentialDigest");
		expect(exported).not.toContain(replayDigest({ OPENROUTER_API_KEY: "fake-reviewer-key" }));
	});
	it("refuses export-directory symlinks before writing outside the report area", async () => {
		const f = await fixture();
		const outside = join(f.root, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(f.records, "docs"));
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(1);
		expect(readdirSync(outside)).toEqual([]);
	});
	it("exports under the records root, never the code tree", async () => {
		const f = await fixture();
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		expect(await f.invoke("report")).toBe(0);
		const exported = join(f.records, "docs/reports/cheap-model-pilot/reviewer-replay");
		expect(readdirSync(exported).sort()).toEqual([
			"adjudications.json",
			"calibration",
			"prepared.json",
			"report.json",
			"report.md",
			"run.json",
		]);
		expect(readdirSync(join(exported, "calibration")).sort()).toEqual(["default-timeout.json", "ena-short-list.json"]);
		expect(existsSync(join(f.repo, "docs/reports"))).toBe(false);
		const prepared = readFileSync(join(exported, "prepared.json"), "utf8");
		expect(prepared).not.toContain(f.root);
	});
	it("cannot overwrite a semantic input named report.md", async () => {
		const f = await fixture();
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		const path = join(f.records, "docs/reports/cheap-model-pilot/reviewer-replay/report.md");
		const source = JSON.stringify({
			schema: 1,
			corpusDigest: replayDigest(f.corpus),
			at: f.deps.now().toISOString(),
			drafted: "fixture",
			calls: {},
			inspections: [],
		});
		writeFileSync(path, source);
		expect(await f.invoke("score", "--file", path)).toBe(1);
		expect(readFileSync(path, "utf8")).toBe(source);
	});
	it("proves prepare, pilot, both inspected gates and the full fake verdict without touching frozen inputs", async () => {
		const f = await fixture();
		const before = sha(readFileSync(f.source));
		expect(await f.invoke("prepare", "--policy", join(f.root, "policy.toml"))).toBe(0);
		f.authorize();
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "pilot", "--max-pairs", "1")).toBe(0);
		expect(f.state().calls).toHaveLength(2);
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "pilot", "--max-pairs", "9")).toBe(0);
		expect(f.state().calls).toHaveLength(18);
		f.adjudicate();
		expect(await f.invoke("score", "--file", f.links)).toBe(0);
		f.adjudicate("pilot");
		expect(await f.invoke("score", "--file", f.links)).toBe(0);
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "controls", "--max-pairs", "2")).toBe(0);
		expect(f.state().calls).toHaveLength(22);
		f.adjudicate();
		expect(await f.invoke("score", "--file", f.links)).toBe(0);
		f.adjudicate("controls");
		expect(await f.invoke("score", "--file", f.links)).toBe(0);
		expect(await f.invoke("run", "--authorization", f.approval, "--phase", "full", "--max-pairs", "73")).toBe(0);
		expect(f.state().calls).toHaveLength(168);
		f.adjudicate();
		expect(await f.invoke("score", "--file", f.links)).toBe(0);
		expect(await f.invoke("report")).toBe(0);
		const report = JSON.parse(readFileSync(join(f.directory, "report.json"), "utf8"));
		expect(report.verdict).toBe("passed");
		expect(report.seeds).toHaveLength(4);
		expect(report.agreement.revised).toEqual({ numerator: 24, denominator: 24 });
		expect(f.state().slots).toHaveLength(168);
		expect(f.launches()).toBe(168);
		expect(sha(readFileSync(f.source))).toBe(before);
		const exported = readFileSync(
			join(f.records, "docs/reports/cheap-model-pilot/reviewer-replay/report.json"),
			"utf8",
		);
		expect(exported).toContain("pilot-paths-v1");
		expect(exported).not.toContain(f.root);
	}, 120000);
});
