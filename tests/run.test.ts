import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRequest } from "../src/adapters/tasks/snapshot.ts";
import { plainSpawner } from "../src/scopes.ts";
import { fixtureLore } from "./helpers/lore.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, clean, handback, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";

describe("bandRun", () => {
	it("refuses cap zero before claiming while retaining its own ended preflight evidence", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		setReviewCap(policyPath, 0);
		const result = await run(id, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
		expect(result.detail).toContain("review-capacity");
		expect(events(deps, result.attemptId).some((e) => e.type === "claiming")).toBe(false);
		expect(events(deps, result.attemptId).some((e) => e.type === "ended")).toBe(true);
	});

	it("binds a preflight refusal to original execution bytes through the real ended event", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps, undefined, { model: "fake/not-granted" });
		const ev = events(deps, r.attemptId);
		const terminal = ev.find((e) => e.type === "terminal-subject");
		expect(terminal?.subject).toMatchObject({ kind: "no-artifact", attempt: r.attemptId });
		const raw = readFileSync(join(deps.attemptsRoot, r.attemptId as string, "events.jsonl"));
		const terminalOffset = raw.lastIndexOf(Buffer.from('{"type":"terminal-subject"'));
		expect((terminal?.subject as { terminalDigest: string }).terminalDigest).toBe(
			createHash("sha256").update(raw.subarray(0, terminalOffset)).digest("hex"),
		);
		expect(ev.findLast((e) => e.type === "ended")?.reason).toBe("refused-at-start");
		expect(ev.some((e) => e.type === "workspace")).toBe(false);
	});

	it("binds checks and review to retained artifacts and detects reviewer mutation", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0.01 }],
			finalText: clean,
			edits: [{ path: "hello.txt", content: "reviewer changed output\n" }],
		});
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("not-passed");
		expect(r.verdict?.reasons.join(" ")).toContain("review coverage stale");
		const ev = events(deps, r.attemptId);
		const artifacts = ev.filter((e) => e.type === "artifact");
		expect(artifacts).toHaveLength(3);
		expect(ev.find((e) => e.type === "checks")?.subject).toEqual(artifacts[0].subject);
		expect(ev.find((e) => e.type === "review")?.subject).toEqual(artifacts[1].subject);
		expect(ev.find((e) => e.type === "review-coverage")).toMatchObject({
			stale: true,
			reviewed: artifacts[1].subject,
			current: artifacts[2].subject,
		});
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("review coverage stale");
	});
	it("invalidates checks when HEAD changes but the complete tree stays equal", async () => {
		const p = await makeProject({
			justfile:
				'gate:\n\ttest ! -e hello.txt || git -c user.name=fixture -c user.email=fixture@example.invalid commit --allow-empty -qm "test: check head"\n',
		});
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("not-passed");
		const ev = events(deps, r.attemptId);
		expect(ev.some((e) => e.type === "review")).toBe(false);
		expect(ev.find((e) => e.type === "checks-coverage")).toMatchObject({ stale: true });
	});
	it("records stable review references for findings and unverified requirements", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello, {
			turns: [{ tokens: 5, cost: 0.01 }],
			finalText:
				'```band-review\n{"findings":[{"severity":"P2","file":"hello.txt","line":1,"summary":"bad","fix":"repair"}],"unverified":[{"requirement":"real usage","evidence":"not run"}],"verdict":"revise"}\n```',
		});
		const r = await run(id, policyPath, deps);
		const review = events(deps, r.attemptId).find((e) => e.type === "review");
		expect(review?.findingRefs).toEqual([expect.stringMatching(/^finding-[a-f0-9]{64}$/)]);
		expect(review?.unverifiedRefs).toEqual([expect.stringMatching(/^unverified-[a-f0-9]{64}$/)]);
		expect(review?.subject).toMatchObject({ kind: "git", repository: "tst" });
	});

	it("publishes the live selection and its read-back identity before a change worker starts", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		const ev = events(deps, r.attemptId);
		const publication = ev.findIndex((e) => e.type === "worker-context");
		expect(
			publication,
			JSON.stringify(ev.find((e) => e.type === "worker-context-failed") ?? r.detail),
		).toBeGreaterThanOrEqual(0);
		expect(publication).toBeLessThan(ev.findIndex((e) => e.type === "runtime-started"));
		const dir = join(deps.attemptsRoot, r.attemptId as string);
		const bytes = readFileSync(join(dir, "worker-context.json"));
		expect(ev[publication]).toMatchObject({
			path: "worker-context.json",
			sha256: createHash("sha256").update(bytes).digest("hex"),
		});
		expect(JSON.parse(bytes.toString())).toMatchObject({
			mode: "live",
			context: {
				schema: 1,
				facts: {
					"actor.harness": { value: "pi" },
					"actor.role": { value: "worker" },
					"actor.interactive": { value: false },
					"actor.model": { value: "openrouter/fake-worker" },
					"target.project": { value: p.prefix },
					moment: { value: "launch" },
				},
			},
			delivery: {
				path: "agent/AGENTS.md",
				bytes: Buffer.byteLength("# global\n"),
				sha256: "ae6a82886dab755fb121a42ddc90e134fd15a2bda3418dec6639eb49478ebf53",
			},
		});
	});

	it("keeps a selector refusal and parks the claim before either actor starts", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		deps.loreSource = fixtureLore(p.env, deps.globalInstructions as string, "shadow");
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "worker-context-failed")?.detail).toMatch(/live and replayable/);
		expect(
			ev.some((e) => ["worker-context", "runtime-started", "review-started", "runtime-context"].includes(e.type)),
		).toBe(false);
		expect((await p.tasks.showNoFetch(id)).park?.next_step).toMatch(/repair global context selection/);
		const attempt = join(deps.attemptsRoot, r.attemptId as string);
		expect(existsSync(join(attempt, "agent", "AGENTS.md"))).toBe(false);
	});

	it("releases the claim when Lore resolution fails while setting up the profiled worker", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		deps.profile = async () => {
			throw new Error("tasks resolve lore: unregistered");
		};
		const r = await run(id, policyPath, deps);
		expect(r, r.detail).toMatchObject({ ended: "workspace-failed", exitCode: 3 });
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "worker-context-failed")?.detail).toMatch(/unregistered/);
		expect(ev.some((e) => ["runtime-started", "review-started"].includes(e.type))).toBe(false);
		expect((await p.tasks.showNoFetch(id)).park?.next_step).toContain("repair worker profile");
	});

	it("records loaded context from the first persisted system message after the worker stops", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, {
			...hello,
			sessionEntries: [
				{
					type: "message",
					message: { role: "user", content: '<project_instructions path="/decoy">wrong</project_instructions>' },
				},
				{
					type: "message",
					message: {
						role: "system",
						// Captured from pinned pi 1.1.0 buildSystemPromptSections, without model calls.
						sections: JSON.parse(readFileSync("tests/fixtures/pi-project-context.json", "utf8")),
					},
				},
				{ type: "message", message: { role: "system", sections: { project_context: "later patch" } } },
			],
		});
		const r = await run(id, policyPath, deps);
		const ev = events(deps, r.attemptId);
		expect(r.verdict?.outcome).toBe("passed");
		expect(ev.find((e) => e.type === "runtime-context")).toMatchObject({
			status: "recorded",
			files: [
				{
					path: "/recorded/AGENTS.md",
					digest: "e90e320e590a06bf32d7759072cf802927fce78de08f3bfefc67c1aa8074fcda",
					source: "session",
				},
			],
		});
		expect(ev.findIndex((e) => e.type === "runtime-context")).toBeGreaterThan(
			ev.findIndex((e) => e.type === "runtime-ended"),
		);
		expect(ev.find((e) => e.type === "runtime-started")?.contextFiles).toEqual([
			{
				path: join(deps.attemptsRoot, r.attemptId as string, "agent", "AGENTS.md"),
				digest: "ae6a82886dab755fb121a42ddc90e134fd15a2bda3418dec6639eb49478ebf53",
				source: "copied",
			},
		]);
		const report = readFileSync(r.reportPath as string, "utf8");
		expect(report).toContain("/recorded/AGENTS.md");
		expect(report).not.toContain("/decoy");
	});
	it("records absent persisted system messages instead of guessing loaded context", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		expect(events(deps, r.attemptId).find((e) => e.type === "runtime-context")).toMatchObject({
			status: "no-system-message",
			files: [],
		});
		expect(readFileSync(r.reportPath as string, "utf8")).toContain("no persisted system message");
	});
	it.each(["unconfigured", "missing", "directory", "unreadable"])(
		"refuses %s requested global instructions before claiming or prompting",
		async (mode) => {
			const p = await makeProject();
			const id = await addTask(p, "Add hello.txt");
			const before = await p.tasks.showNoFetch(id);
			const taskFile = join(p.root, "tasks", `${id}.md`);
			const bytes = readFileSync(taskFile);
			const { deps, policyPath } = setup(p, hello);
			const instructions = deps.globalInstructions as string;
			if (mode === "unconfigured") deps.globalInstructions = null;
			if (mode === "missing" || mode === "directory") rmSync(instructions);
			if (mode === "directory") mkdirSync(instructions);
			if (mode === "unreadable") chmodSync(instructions, 0o000);
			const spawn = vi.fn(plainSpawner);
			deps.spawner = spawn;
			try {
				const r = await run(id, policyPath, deps);
				expect(r).toMatchObject({ ended: "refused-at-start", exitCode: 2, verdict: null, reportPath: null });
				expect(r.detail).toMatch(/^global-instructions:/);
				if (mode !== "unconfigured") expect(r.detail).toContain(instructions);
				expect(await p.tasks.showNoFetch(id)).toEqual(before);
				expect(readFileSync(taskFile)).toEqual(bytes);
				expect(spawn).not.toHaveBeenCalled();
				const ev = events(deps, r.attemptId);
				expect(ev.find((e) => e.type === "preflight")).toMatchObject({ ok: false, check: "global-instructions" });
				expect(ev.findLast((e) => e.type === "ended")).toMatchObject({
					type: "ended",
					reason: "refused-at-start",
					detail: r.detail,
				});
				expect(ev.some((e) => ["claiming", "claimed", "workspace", "runtime-started", "review"].includes(e.type))).toBe(
					false,
				);
			} finally {
				if (mode === "unreadable") chmodSync(instructions, 0o600);
			}
		},
	);

	it("runs without global instructions when the kind omits them", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath, dir } = setup(p, hello);
		rmSync(deps.globalInstructions as string);
		const bandRoot = join(dir, "band");
		mkdirSync(join(bandRoot, "kinds"), { recursive: true });
		mkdirSync(join(bandRoot, "rubrics"));
		writeFileSync(join(bandRoot, "rubrics/code-review.md"), "review");
		writeFileSync(
			join(bandRoot, "kinds/code-xs.toml"),
			readFileSync("kinds/code-xs.toml", "utf8").replace('"global", ', ""),
		);
		deps.bandRoot = bandRoot;
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("passed");
		const attemptDir = join(deps.attemptsRoot, r.attemptId as string);
		expect(existsSync(join(attemptDir, "agent", "AGENTS.md"))).toBe(false);
		expect(existsSync(join(attemptDir, "review-agent", "AGENTS.md"))).toBe(false);
	});

	it("runs first external input without fetching and refuses its unbound retry", async () => {
		const p = await makeProject();
		const { flags, sentinel } = externalPlan(p);
		const options = ["--process", "direct", "--size", "xs", "--complexity", "low", ...flags];
		const dep = await addTask(p, "completed dependency", options);
		execFileSync(TASKS_BIN, ["done", dep, "fixture complete"], { cwd: p.root, env: p.env });
		const id = await addTask(p, "Add hello.txt", [...options, "--depends", dep]);
		resetProvider(sentinel);
		const { deps, policyPath } = setup(p, hello);
		const first = await run(id, policyPath, deps);
		expect(first, first.detail).toMatchObject({ ended: "completed", verdict: { outcome: "passed" } });
		handback(p, id);
		const retry = await run(id, policyPath, deps);
		expect(retry.detail).toContain("retry-request-unbound");
		expect(events(deps, first.attemptId).find((e) => e.type === "created")?.request).toMatchObject({
			id: null,
			idReason: "request-input-external",
		});
		expect(existsSync(sentinel)).toBe(false);
	});

	it("records the same request id the sweep computes", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		const created = events(deps, r.attemptId).find((e) => e.type === "created") as unknown as {
			request: { id: string };
		};
		const expected = await readRequest(p.tasks, await p.tasks.showNoFetch(id), "code-xs");
		expect(expected.ok && created.request.id).toBe(expected.ok && expected.id);
	});
	it("refuses a task whose local linked document cannot be read, creating no attempt", async () => {
		const p = await makeProject();
		mkdirSync(join(p.root, "docs", "specs"), { recursive: true });
		writeFileSync(join(p.root, "docs", "specs", "s.md"), "# S\n");
		const id = await addTask(p, "Add hello.txt", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--spec",
			"docs/specs/s.md",
		]);
		rmSync(join(p.root, "docs", "specs", "s.md"));
		const { deps, policyPath } = setup(p, hello);
		const r = await run(id, policyPath, deps);
		expect(r).toMatchObject({ attemptId: null, ended: "refused-at-start", exitCode: 2 });
		expect(r.detail).toMatch(/^preparation: request-input-unreadable|^request-input-unreadable/);
	});
	it("rejects unsuccessful worker state before prompt even with a matching model", async () => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath } = setup(p, { ...hello, stateError: "state denied" });
		const r = await run(id, policyPath, deps);
		expect(r.ended).toBe("runtime-failed");
		const ev = events(deps, r.attemptId);
		expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({
			stop: "errored",
			detail: expect.stringContaining("state denied"),
			exit: { stopped: true },
		});
		const ws = ev.find((e) => e.type === "workspace") as { path?: string } | undefined;
		if (!ws?.path) throw new Error("missing workspace");
		expect(existsSync(join(ws.path, "hello.txt"))).toBe(false);
	});
	it.each(["startup", "prompt"])(
		"retains protocol failure and owned cleanup for worker frame at %s",
		async (protocolAt) => {
			const p = await makeProject();
			const id = await addTask(p, "x");
			const { deps, policyPath } = setup(p, { ...hello, protocolFrame: "null", protocolAt });
			const r = await run(id, policyPath, deps);
			expect(r.ended).toBe("runtime-failed");
			const ev = events(deps, r.attemptId);
			expect(ev.find((e) => e.type === "runtime-ended")).toMatchObject({
				stop: "errored",
				detail: expect.stringContaining("pi protocol failed"),
				exit: { stopped: true },
			});
			expect(ev.at(-1)?.type).toBe("ended");
			expect(ev.some((e) => e.type === "scope" && e.role === "review")).toBe(false);
		},
	);
	it.each(["zero", "subscription", "no-dollar"])("preserves worker pricing exemption %s", async (exemption) => {
		const p = await makeProject();
		const id = await addTask(p, "x");
		const { deps, policyPath, dir } = setup(p, {
			...hello,
			turns: [{ tokens: 1, cost: 3 }],
			modelCost: exemption === "zero" ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : null,
		});
		if (exemption === "subscription")
			writeFileSync(
				policyPath,
				readFileSync(policyPath, "utf8").replace('family = "fake/a"', 'family = "fake/a"\nsubscription = true'),
			);
		if (exemption === "no-dollar") {
			const bandRoot = join(dir, "band");
			mkdirSync(join(bandRoot, "kinds"), { recursive: true });
			mkdirSync(join(bandRoot, "rubrics"));
			writeFileSync(join(bandRoot, "rubrics/code-review.md"), "review");
			writeFileSync(
				join(bandRoot, "kinds/code-xs.toml"),
				readFileSync("kinds/code-xs.toml", "utf8").replace(
					'consult = "never"',
					'consult = "never"\nrequired = ["model", "tools", "budget.tokens", "budget.wallSeconds"]',
				),
			);
			deps.bandRoot = bandRoot;
			writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace("usd = 5.0\n", ""));
		}
		const r = await run(id, policyPath, deps);
		expect(r.verdict?.outcome).toBe("passed");
		expect(events(deps, r.attemptId).find((e) => e.type === "runtime-started")).toMatchObject({ usdEnforced: false });
	});
});
