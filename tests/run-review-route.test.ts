import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as config from "../src/config.ts";
import type { RouteBinding } from "../src/config.ts";
import { recoverAll } from "../src/recovery.ts";
import { projectResolution } from "../src/resolution.ts";
import { readResolution } from "../src/resolve.ts";
import { bandRun } from "../src/run.ts";
import { productionReviewVerification } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { reviewCapacity } from "../src/sweep.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";
import { artifactContents as contents } from "./fixtures/review-card/artifact.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { authStatus, routeFixture, sha, writeBuildEvidence } from "./helpers/review-route.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, authorize, handback, hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

const ids = vi.hoisted(() => ({ fixed: null as string | null }));
vi.mock("../src/ids.ts", async (load) => {
	const actual = await load<typeof import("../src/ids.ts")>();
	return { ...actual, ulid: () => ids.fixed ?? actual.ulid() };
});
afterEach(() => {
	ids.fixed = null;
	vi.restoreAllMocks();
});

const fakeClaude = fileURLToPath(new URL("fixtures/fake-claude.ts", import.meta.url));
const fakePi = fileURLToPath(new URL("fixtures/fake-pi.ts", import.meta.url));
const extension = realpathSync(fileURLToPath(new URL("../src/runtime/snapshot-read.ts", import.meta.url)));
const date = "2026-11-20T01:02:03Z";
const readHashes = Object.fromEntries(Object.entries(contents).map(([path, text]) => [path, sha(text)]));
const fence = String.fromCharCode(96).repeat(3);
const reportBlock = (issues: boolean) =>
	`${fence}band-review\n${JSON.stringify({
		verdict: issues ? "revise" : "pass",
		findings: issues
			? [{ severity: "P2", file: "hello.txt", line: 1, summary: "Fixture saw output", fix: "Change output" }]
			: [],
		unverified: issues ? [{ requirement: "fixture boundary", evidence: "not observed" }] : [],
	})}\n${fence}`;

async function fixture(harness: "pi" | "claude-code", issues = false, allowDisclosure = true, packaged = false) {
	ids.fixed = "01K0000000000000000000000A";
	const project = await makeProject({ detachedRecords: true, gitDate: date, agents: `${contents["AGENTS.md"]}\n` });
	writeFileSync(join(project.root, "helper.ts"), `${contents["helper.ts"]}\n`);
	symlinkSync("helper.ts", join(project.root, "alias.ts"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: project.root, env: project.env, stdio: "pipe" });
	git("add", "-A");
	git("commit", "-qm", "fixture baseline");
	const id = await addTask(project, "Review identical artifact");
	const f = setup(project, { ...hello, edits: [{ path: "hello.txt", content: `${contents["hello.txt"]}\n` }] });
	const now = Date.now();
	const route = routeFixture({
		observedAt: new Date(now - 1_000).toISOString(),
		validUntil: new Date(now + 3_600_000).toISOString(),
	});
	const routeSelection = route.publish();
	const reads = { output: join(f.dir, "reads.json"), canary: join(f.dir, "outside.txt"), paths: readHashes };
	writeFileSync(reads.canary, "outside canary");
	const scriptPath = join(f.dir, "routed-pi.json");
	writeFileSync(
		scriptPath,
		JSON.stringify({ turns: [{ tokens: 10, cost: 0.01 }], finalText: reportBlock(issues), reads }),
	);
	writeFileSync(join(route.recipe.configDir, "reads"), JSON.stringify(reads));
	writeFileSync(join(route.recipe.configDir, "reply"), reportBlock(issues));
	const policy = readFileSync(f.policyPath, "utf8");
	let policyExtra = `GIT_AUTHOR_DATE = ${JSON.stringify(date)}\nGIT_COMMITTER_DATE = ${JSON.stringify(date)}\n`;
	let entry = { ...routeSelection.entry } as Record<string, string>;
	let packageFiles: { executable: string; sidecar: string; metadata: string } | undefined;
	if (harness === "pi") {
		const ref = writeProviderRef(f.dir, "hyper", validDefinition());
		policyExtra += `\n[[sources.tasks.reviewers]]\nid = \"hyper/m1\"\nfamily = \"hyper\"\ncredential = { env = \"HYPER_API_KEY\", file = ${JSON.stringify(join(f.dir, "key"))} }\n\n[sources.tasks.providers.hyper]\nfile = ${JSON.stringify(ref.file)}\nsha256 = ${JSON.stringify(ref.sha256)}\n`;
		const recipe = {
			schema: 1,
			harness: "pi",
			executable: route.recipe.executable,
			payload: [] as { path: string; sha256: string }[],
			version: "1.1.0",
			platform: route.recipe.platform,
			extension: { path: extension, sha256: sha(readFileSync(extension)) },
		};
		if (packaged) {
			const source = dirname(entry.recipe_file);
			packageFiles = {
				executable: join(source, "pi"),
				sidecar: join(source, "package.json"),
				metadata: '{"version":"1.1.0"}',
			};
			copyFileSync(recipe.executable.path, packageFiles.executable);
			writeFileSync(packageFiles.sidecar, packageFiles.metadata);
			recipe.executable = { ...recipe.executable, path: packageFiles.executable };
			recipe.payload.push({ path: packageFiles.sidecar, sha256: sha(packageFiles.metadata) });
		}
		const q = {
			...route.qualification,
			harness: "pi",
			funding: "metered",
			model: "hyper/m1",
			version: recipe.version,
			recipeSha256: sha(JSON.stringify(recipe)),
		};
		q.evidenceRef = writeBuildEvidence(
			dirname(entry.qualification_file),
			q,
			packageFiles ? { applicationPayload: "pi-package-json", packageJsonSha256: sha(packageFiles.metadata) } : {},
		);
		writeFileSync(entry.recipe_file, JSON.stringify(recipe));
		writeFileSync(entry.qualification_file, JSON.stringify(q));
		entry = {
			...entry,
			harness: "pi",
			funding: "metered",
			model: "hyper/m1",
			family: "hyper",
			recipe_sha256: q.recipeSha256,
			qualification_sha256: sha(JSON.stringify(q)),
		};
	}
	writeFileSync(
		f.policyPath,
		`${policy + policyExtra}\n[sources.tasks.review_routes.selected]\n${Object.entries(entry)
			.map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
			.join("\n")}\n`,
	);
	let launches = 0;
	let observedExecutable: string | undefined;
	f.deps.spawner = (spec) => {
		if (!spec.unit.includes("-review-")) return plainSpawner(spec);
		launches++;
		const [verifiedExe, ...args] = spec.argv;
		expect(verifiedExe).not.toBe(route.recipe.executable.path);
		expect(verifiedExe).toBe(observedExecutable);
		expect(sha(readFileSync(verifiedExe))).toBe(route.recipe.executable.sha256);
		if (harness === "pi") {
			const selectedExtension = args[args.indexOf("-e") + 1];
			expect(selectedExtension).not.toBe(extension);
			expect(readFileSync(selectedExtension)).toEqual(readFileSync(extension));
		}
		if (packageFiles) {
			const stage = dirname(verifiedExe);
			expect(statSync(stage).mode & 0o777).toBe(0o500);
			expect(readFileSync(join(stage, "package.json"), "utf8")).toBe(packageFiles.metadata);
		}
		expect(spec.env).not.toHaveProperty("ANTHROPIC_API_KEY");
		return plainSpawner({
			...spec,
			// band launches reviewers with PATH=/usr/bin:/bin, which need not hold node (hosted runners keep it elsewhere).
			argv: [process.execPath, harness === "pi" ? fakePi : fakeClaude, ...args],
			env: harness === "pi" ? { ...spec.env, FAKE_PI_SCRIPT: scriptPath } : spec.env,
		});
	};
	let expired = false;
	let authCalls = 0;
	let launchVariant: "expiry" | "wrong-account" | null = null;
	f.deps.reviewVerification = {
		...productionReviewVerification,
		now: () => (expired ? Date.parse(route.control.validUntil) : Date.now()),
		capture: async (exe, args) => {
			observedExecutable = exe;
			if (args[0] === "auth") authCalls++;
			if (authCalls === 4 && launchVariant === "expiry") expired = true;
			const out =
				args[0] === "--version"
					? harness === "pi"
						? "1.1.0"
						: "2.1.329 (Claude Code)"
					: JSON.stringify(launchVariant === "wrong-account" ? { ...authStatus, accountId: "other" } : authStatus);
			return { code: 0, rawOut: Buffer.from(out), out, err: "", timedOut: false };
		},
	};
	const effortArgv = join(f.dir, "effort-argv");
	writeFileSync(
		f.deps.reviewEffort,
		`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(effortArgv)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({status:"assigned", assigned:"medium", recorded:true, policy:"fixture-1", unit:process.argv[2], reason:null}));\n`,
	);
	if (issues)
		writeFileSync(
			f.deps.reviewEffort,
			readFileSync(f.deps.reviewEffort, "utf8").replace('assigned:"medium"', 'assigned:"high"'),
		);
	if (allowDisclosure)
		appendFileSync(
			f.policyPath,
			`\n[sources.tasks.review_disclosure]\nselected = [${JSON.stringify(project.prefix)}]\n`,
		);
	const go = () => run(id, f.policyPath, f.deps, undefined, { reviewRoute: "selected", review: "any-change" });
	return {
		...f,
		route,
		project,
		id,
		reads,
		go,
		effortArgv,
		packageFiles,
		observedExecutable: () => observedExecutable,
		launches: () => launches,
		setVariant: (variant: typeof launchVariant) => {
			launchVariant = variant;
		},
	};
}

it("uses the same sealed Pi pair for version and RPC after the source is removed", async () => {
	const f = await fixture("pi", false, true, true);
	const verifier = f.deps.reviewVerification;
	const sources = f.packageFiles;
	if (!verifier || !sources) throw new Error("missing packaged Pi fixture");
	const capture = verifier.capture;
	verifier.capture = async (...args) => {
		const stage = dirname(args[0]);
		if (basename(stage).startsWith("review-runtime-")) {
			expect(statSync(stage).mode & 0o777).toBe(0o500);
			expect(readFileSync(join(stage, "package.json"), "utf8")).toBe(sources.metadata);
			unlinkSync(sources.sidecar);
			unlinkSync(sources.executable);
		}
		return capture(...args);
	};
	const result = await f.go();
	expect(result, result.detail).toMatchObject({ ended: "completed" });
	expect(f.launches()).toBe(1);
	expect(existsSync(sources.executable)).toBe(false);
	expect(existsSync(sources.sidecar)).toBe(false);
	expect(existsSync(dirname(f.observedExecutable() as string))).toBe(false);
});

it.each(["unsealed", "extension", "sidecar"])(
	"refuses Pi staging changes before submission intent (%s)",
	async (change) => {
		const f = await fixture("pi", false, true, true);
		const verifier = f.deps.reviewVerification;
		if (!verifier) throw new Error("missing Pi verifier");
		const capture = verifier.capture;
		verifier.capture = async (...args) => {
			const result = await capture(...args);
			const stage = dirname(args[0]);
			if (basename(stage).startsWith("review-runtime-")) {
				chmodSync(stage, 0o700);
				if (change === "extension") {
					const file = join(stage, "snapshot-read.ts");
					unlinkSync(file);
					writeFileSync(file, "export default () => 3", { mode: 0o400 });
				}
				if (change === "sidecar") {
					const file = join(stage, "package.json");
					unlinkSync(file);
					writeFileSync(file, '{"version":"9.0.0"}', { mode: 0o400 });
				}
				if (change !== "unsealed") chmodSync(stage, 0o500);
			}
			return result;
		};
		const result = await f.go();
		const log = events(f.deps, result.attemptId);
		expect(log.find((event) => event.type === "review")).toMatchObject({
			ok: false,
			reason: expect.stringMatching(/staged Pi/i),
			sessionPossiblyConsumed: 0,
		});
		expect(log.some((event) => event.type === "review-submit-intent")).toBe(false);
		expect(log.some((event) => event.type === "scope" && event.role === "review")).toBe(false);
		expect(f.launches()).toBe(0);
		expect(existsSync(dirname(f.observedExecutable() as string))).toBe(false);
	},
);

it("delivers queued cancellation before recording Pi submission intent", async () => {
	const f = await fixture("pi", false, true, true);
	const verifier = f.deps.reviewVerification;
	if (!verifier) throw new Error("missing Pi verifier");
	const capture = verifier.capture;
	let finalVersionObserved = false;
	verifier.capture = async (...args) => {
		const result = await capture(...args);
		finalVersionObserved = basename(dirname(args[0])).startsWith("review-runtime-");
		return result;
	};
	const controller = new AbortController();
	const loadPolicy = config.loadPolicy;
	vi.spyOn(config, "loadPolicy").mockImplementation((path) => {
		const policy = loadPolicy(path);
		if (finalVersionObserved && path === f.policyPath) {
			finalVersionObserved = false;
			setImmediate(() => setImmediate(() => controller.abort()));
		}
		return policy;
	});
	const result = await run(f.id, f.policyPath, f.deps, controller.signal, {
		reviewRoute: "selected",
		review: "any-change",
	});
	const log = events(f.deps, result.attemptId);
	expect(controller.signal.aborted).toBe(true);
	expect(log.find((event) => event.type === "review")).toMatchObject({
		ok: false,
		reason: expect.stringContaining("cancelled"),
		sessionPossiblyConsumed: 0,
	});
	expect(log.some((event) => event.type === "review-submit-intent")).toBe(false);
	expect(log.some((event) => event.type === "scope" && event.role === "review")).toBe(false);
	expect(f.launches()).toBe(0);
});

it.each([false, true])(
	"runs the same captured input and source verdict on both routes (findings=%s)",
	async (issues) => {
		const outputs = [];
		for (const harness of ["pi", "claude-code"] as const) {
			const f = await fixture(harness, issues);
			const result = await f.go();
			expect(result, result.detail).toMatchObject({ ended: "completed" });
			expect(f.launches()).toBe(1);
			const read = JSON.parse(readFileSync(f.reads.output, "utf8"));
			expect(read).toMatchObject({ observed: readHashes, denied: true });
			expect(read.bytes).toBeGreaterThan(128 * 1024);
			const attempt = events(f.deps, result.attemptId);
			const event = attempt.find((e) => e.type === "review");
			expect(event).toMatchObject({
				ok: true,
				reviewRoute: { harness },
				requestedEffort: issues ? "high" : "medium",
				observedEffort: issues ? "high" : "medium",
				nativeRef: expect.stringMatching(new RegExp(`^${harness}:`)),
				packet: { packetDigest: read.digest, profileDigest: null },
				sessionPossiblyConsumed: 1,
			});
			expect(attempt.findIndex((e) => e.type === "review-submit-intent")).toBeLessThan(
				attempt.findIndex((e) => e.type === "scope" && e.role === "review"),
			);
			expect(JSON.parse(readFileSync(f.effortArgv, "utf8"))).toEqual([
				f.id,
				"--harness",
				harness,
				"--model",
				harness === "pi" ? "hyper/m1" : "claude-sonnet-5-5",
			]);
			expect(readFileSync(result.reportPath as string, "utf8")).toContain(`reviewer harness: ${harness}`);
			expect(result.verdict?.outcome).toBe(issues ? "not-passed" : "passed");
			expect(event?.findingRefs).toHaveLength(issues ? 1 : 0);
			expect(event?.unverifiedRefs).toHaveLength(issues ? 1 : 0);
			outputs.push({
				read,
				subject: event?.subject,
				packet: event?.packet,
				outcome: result.verdict?.outcome,
				reasons: result.verdict?.reasons,
				findingRefs: event?.findingRefs,
				unverifiedRefs: event?.unverifiedRefs,
			});
		}
		expect(outputs[1]).toEqual(outputs[0]);
	},
	60_000,
);

it("refuses pinned configuration drift after the claim and before the workspace", async () => {
	const f = await fixture("claude-code");
	const original = TasksCli.prototype.fencedStart;
	vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (this: TasksCli, id, ...binding) {
		const receipt = await original.call(this, id, ...binding);
		writeFileSync(f.route.entry.qualification_file, "{}");
		return receipt;
	});
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(result.detail).toContain("review-route-pin-changed");
	expect(log.some((e) => e.type === "claimed")).toBe(true);
	expect(log.some((e) => e.type === "workspace-intent" || e.type === "review-submit-intent")).toBe(false);
	expect(f.launches()).toBe(0);
});

it("refuses expired included control just before launching the reviewer", async () => {
	const f = await fixture("claude-code");
	f.setVariant("expiry");
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(log.find((e) => e.type === "review")).toMatchObject({
		ok: false,
		reason: expect.stringContaining("included-funding-unverified"),
	});
	expect(log.some((e) => e.type === "runtime-started")).toBe(true);
	expect(log.some((e) => e.type === "review-submit-intent")).toBe(false);
	expect(f.launches()).toBe(0);
});

it("refuses another native account before either claim or submission", async () => {
	const f = await fixture("claude-code");
	f.setVariant("wrong-account");
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(result.detail).toContain("included-funding-unverified");
	expect(log.some((e) => e.type === "claiming")).toBe(false);
	expect(existsSync(f.reads.output)).toBe(false);
	expect(f.launches()).toBe(0);
});

function restoreBeforeSettlement(dir: string) {
	const path = join(dir, "admission", "journal.jsonl");
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	expect(JSON.parse(lines[lines.length - 1]).event.type).toBe("settle");
	writeFileSync(path, `${lines.slice(0, -1).join("\n")}\n`);
}

it("accounts for one potentially consumed review across recovery without another launch", async () => {
	const f = await fixture("claude-code");
	setReviewCap(f.policyPath, 1);
	const result = await f.go();
	expect(result, result.detail).toMatchObject({ ended: "completed" });
	const id = result.attemptId as string;
	const log = events(f.deps, id);
	const intent = log.findIndex((event) => event.type === "review-submit-intent");
	expect(intent).toBeGreaterThan(0);
	// Replay the persisted prefix that was observable immediately after intent, before the child identity arrived.
	const logPath = join(f.deps.attemptsRoot, id, "events.jsonl");
	writeFileSync(
		logPath,
		`${log
			.slice(0, intent + 1)
			.map((event) => JSON.stringify(event))
			.join("\n")}\n`,
	);
	restoreBeforeSettlement(f.dir);
	const recovery = { tasksBin: f.deps.tasksBin, env: f.deps.env, stopUnits: f.deps.stopUnits };
	expect(await recoverAll(f.deps.attemptsRoot, recovery)).toMatchObject([{ ended: "interrupted" }]);
	expect(await recoverAll(f.deps.attemptsRoot, recovery)).toMatchObject([
		{ settlement: { executionHeld: true, reviewHeld: true } },
	]);
	const recovered = events(f.deps, id);
	expect(recovered.filter((event) => event.type === "review-submit-intent")).toHaveLength(1);
	expect(recovered.filter((event) => event.type === "review")).toMatchObject([
		{
			ok: false,
			nativeRef: null,
			usageComplete: false,
			sessionPossiblyConsumed: 1,
			packet: log[intent].packet,
			measures: { tokens: { value: null, completeness: "unknown" } },
		},
	]);
	expect(f.launches()).toBe(1);
	const capacity = async () => {
		const resolved = await readResolution(
			{ kind: "tasks", project: f.project.prefix, ref: f.id },
			{
				attemptsRoot: f.deps.attemptsRoot,
				tasksBin: f.deps.tasksBin,
				callerCwd: f.project.root,
				env: f.project.env,
				action: "code-xs",
				run: runCommand(f.project.env),
			},
		);
		return reviewCapacity({ resolutions: [projectResolution(resolved)], storeIssues: [], cap: 1 });
	};
	expect(await capacity()).toMatchObject({ outstanding: 1, headroom: 0 });
	handback(f.project, f.id);
	const stamp = log[intent].reviewRoute as RouteBinding & { model: string };
	const grant = await authorize(f.project, f.id, f.deps, id, {
		route: {
			reviewRoute: { name: stamp.name, digest: stamp.digest },
			reviewerModel: stamp.model,
			reviewBudget: { tokens: 1000, wallSeconds: 30 },
		},
	});
	expect(await capacity()).toMatchObject({ outstanding: 0, headroom: 1 });
	ids.fixed = "01K0000000000000000000000B";
	const retry = await bandRun(
		{
			taskId: f.id,
			retry: grant.id,
			policyPath: f.policyPath,
			overrides: {},
			signal: new AbortController().signal,
		},
		f.deps,
	);
	expect(retry, retry.detail).toMatchObject({ ended: "refused-at-start", attemptId: ids.fixed });
	expect(retry.detail).toContain("review-capacity");
	expect(f.launches()).toBe(1);
	expect(events(f.deps, retry.attemptId).some((e) => e.type === "claiming")).toBe(false);
}, 60_000);

it.each(["missing-helper", "unsupported", "contradiction", "source-drift", "exhausted"] as const)(
	"handles %s through normal review dispatch",
	async (scenario) => {
		const f = await fixture("claude-code");
		if (scenario === "missing-helper") unlinkSync(f.deps.reviewEffort);
		if (scenario === "unsupported") {
			writeFileSync(
				f.deps.reviewEffort,
				`#!${process.execPath}\nconsole.log(JSON.stringify({status:"unsupported", assigned:null, recorded:false, policy:"fixture-1", unit:process.argv[2], reason:"unsupported"}));\n`,
			);
		}
		if (scenario === "contradiction" || scenario === "exhausted")
			writeFileSync(
				join(f.route.recipe.configDir, "scenario"),
				scenario === "contradiction" ? "wrong-effort" : "exhausted",
			);
		if (scenario === "source-drift") {
			const spawn = f.deps.spawner;
			f.deps.spawner = (spec) => {
				if (spec.unit.includes("-review-")) {
					const path = events(f.deps, ids.fixed).find((event) => event.type === "workspace")?.path;
					if (typeof path !== "string") throw new Error("fixture worktree is missing");
					writeFileSync(join(path, "hello.txt"), "changed during review");
				}
				return spawn(spec);
			};
		}
		const result = await f.go();
		const log = events(f.deps, result.attemptId);
		const review = log.find((event) => event.type === "review");
		if (scenario === "unsupported") {
			expect(review).toMatchObject({ ok: true, requestedEffort: "high", observedEffort: "high" });
			expect(result.verdict?.outcome).toBe("passed");
		} else {
			expect(result.verdict?.outcome).not.toBe("passed");
			if (scenario === "source-drift")
				expect(log.find((event) => event.type === "review-coverage")).toMatchObject({ stale: true });
			else expect(review).toMatchObject({ ok: false });
		}
		if (scenario === "exhausted") expect(review?.reason).toContain("review-allowance-exhausted");
		expect(f.launches()).toBe(scenario === "missing-helper" ? 0 : 1);
	},
	30_000,
);

it.each(["before", "during"])("refuses source claim loss %s final verification", async (when) => {
	const f = await fixture("claude-code");
	let lost = when === "before";
	if (when === "during") {
		const verifier = f.deps.reviewVerification;
		if (!verifier) throw new Error("fixture verifier missing");
		const capture = verifier.capture;
		let auth = 0;
		verifier.capture = async (...args) => {
			if (args[1][0] === "auth" && ++auth === 4) lost = true;
			return capture(...args);
		};
	}
	const show = TasksCli.prototype.showNoFetch;
	vi.spyOn(TasksCli.prototype, "showNoFetch").mockImplementation(async function (this: TasksCli, id) {
		const detail = await show.call(this, id);
		const attempt = ids.fixed;
		const log = join(f.deps.attemptsRoot, attempt ?? "", "events.jsonl");
		if (
			lost &&
			attempt &&
			id === f.id &&
			existsSync(log) &&
			events(f.deps, attempt).some((event) => event.type === "state" && event.state === "reviewing")
		)
			return { ...detail, claim: null };
		return detail;
	});
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(log.some((event) => event.type === "write-failed")).toBe(true);
	expect(log.some((event) => event.type === "review-submit-intent")).toBe(false);
	expect(result.verdict?.outcome).not.toBe("passed");
	expect(f.launches()).toBe(0);
});

it("refuses a configured destination without a whole-project disclosure grant", async () => {
	const f = await fixture("claude-code", false, false);
	const result = await f.go();
	expect(result.detail).toContain("disclosure");
	const log = events(f.deps, result.attemptId);
	expect(log.some((event) => event.type === "claiming" || event.type === "review-submit-intent")).toBe(false);
	expect(f.launches()).toBe(0);
});

it("refuses policy withdrawal during the final native authorization observation", async () => {
	const f = await fixture("claude-code");
	const verifier = f.deps.reviewVerification;
	if (!verifier) throw new Error("fixture verifier missing");
	const capture = verifier.capture;
	let auth = 0;
	verifier.capture = async (...args) => {
		if (args[1][0] === "auth" && ++auth === 4)
			appendFileSync(f.policyPath, "\n# operator withdrew the original policy revision\n");
		return capture(...args);
	};
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(log.find((event) => event.type === "review")).toMatchObject({
		ok: false,
		reason: expect.stringContaining("policy-changed"),
	});
	expect(log.some((event) => event.type === "review-submit-intent")).toBe(false);
	expect(f.launches()).toBe(0);
});

it("retains corroborated model and effort and recorded scope exit when recovering a settled Pi process", async () => {
	const f = await fixture("pi");
	const result = await f.go();
	expect(result, result.detail).toMatchObject({ ended: "completed" });
	const id = result.attemptId as string;
	const original = events(f.deps, id);
	restoreBeforeSettlement(f.dir);
	const recorded = original.findIndex((event) => event.type === "review");
	writeFileSync(
		join(f.deps.attemptsRoot, id, "events.jsonl"),
		`${original
			.slice(0, recorded)
			.map((event) => JSON.stringify(event))
			.join("\n")}\n`,
	);
	expect(
		await recoverAll(f.deps.attemptsRoot, {
			tasksBin: f.deps.tasksBin,
			env: f.deps.env,
			stopUnits: f.deps.stopUnits,
		}),
	).toMatchObject([{ ended: "interrupted" }]);
	expect(events(f.deps, id).find((event) => event.type === "review")).toMatchObject({
		observedModel: "hyper/m1",
		observedEffort: "medium",
		nativeRef: "pi:fake-session",
		exit: { code: 0, stopped: false },
		sessionPossiblyConsumed: 1,
		usageComplete: false,
	});
});

it("refuses a known login expiry that passes during the final source claim read", async () => {
	const f = await fixture("claude-code");
	const verifier = f.deps.reviewVerification;
	if (!verifier) throw new Error("fixture verifier missing");
	const capture = verifier.capture;
	let auth = 0;
	let expires = 0;
	verifier.capture = async (...args) => {
		const result = await capture(...args);
		if (args[1][0] !== "auth" || ++auth !== 4) return result;
		expires = Date.now() + 750;
		const out = JSON.stringify({ ...authStatus, expiresAt: new Date(expires).toISOString() });
		return { ...result, out, rawOut: Buffer.from(out) };
	};
	const show = TasksCli.prototype.showNoFetch;
	vi.spyOn(TasksCli.prototype, "showNoFetch").mockImplementation(async function (this: TasksCli, id) {
		if (expires && id === f.id)
			await new Promise((resolve) => setTimeout(resolve, Math.max(0, expires - Date.now() + 5)));
		return show.call(this, id);
	});
	const result = await f.go();
	const log = events(f.deps, result.attemptId);
	expect(log.find((event) => event.type === "review")).toMatchObject({
		ok: false,
		reason: expect.stringContaining("review-auth-mismatch"),
	});
	expect(log.some((event) => event.type === "review-submit-intent")).toBe(false);
	expect(f.launches()).toBe(0);
});
