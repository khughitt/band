import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConfig } from "../src/agent-dir.ts";
import { ALL_TOOLS, type FakeOllama, fakeOllama, localFixture } from "./helpers/local.ts";
import { type Def, validDefinition } from "./helpers/provider.ts";
import { events, clean, hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

const reviewerScript = { turns: [{ tokens: 5, cost: 0.01 }], finalText: clean };
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** A local2 definition for the reviewer: its own key and model, otherwise the valid hyper fixture. */
const local2Definition = (): Def => {
	const def = validDefinition();
	def.apiKey = "$LOCAL2_API_KEY";
	def.models[0].id = "r1";
	return def;
};

/**
 * setup's policy with the worker moved to the granted provider hyper (`hyper/m1`, family `zai/glm`) and, with
 * `local2Reviewer`, the reviewer to a second granted provider. Each role's pi records its own argv and env.
 */
async function granted(worker: object, o: { reviewer?: object; local2Reviewer?: boolean; hyperDefinition?: Def } = {}) {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const s = setup(p, worker, o.reviewer ?? reviewerScript);
	const workerModel = "hyper/m1";
	const reviewerModel = o.local2Reviewer ? "local2/r1" : "openrouter/fake-reviewer";
	const keyFile = (name: string, key: string) => {
		const file = join(s.dir, name);
		writeFileSync(file, `${key}\n`);
		return file;
	};
	const definition = (name: string, def: Def) => {
		const file = join(s.dir, `${name}.json`);
		const text = JSON.stringify(def);
		writeFileSync(file, text);
		return `[sources.tasks.providers.${name}]\nfile = "${file}"\nsha256 = "${sha256(text)}"\n`;
	};
	let policy = readFileSync(s.policyPath, "utf8").replace(
		/id = "openrouter\/fake-worker"\nfamily = "fake\/a"\ncredential = \{ env = "FAKE_KEY", file = "[^"]+" \}/,
		`id = "${workerModel}"\nfamily = "zai/glm"\ncredential = { env = "HYPER_API_KEY", file = "${keyFile("hyper-key", "hyper-test-key")}" }`,
	);
	if (o.local2Reviewer)
		policy = policy.replace(
			/id = "openrouter\/fake-reviewer"\nfamily = "fake\/b"\ncredential = \{ env = "FAKE_KEY", file = "[^"]+" \}/,
			`id = "${reviewerModel}"\nfamily = "local/x"\ncredential = { env = "LOCAL2_API_KEY", file = "${keyFile("local2-key", "local2-test-key")}" }`,
		);
	// project_env is the last table setup writes: this line joins it, before the provider tables follow.
	policy += "FAKE_PI_RECORD = true\n";
	policy += definition("hyper", o.hyperDefinition ?? validDefinition());
	if (o.local2Reviewer) policy += definition("local2", local2Definition());
	writeFileSync(s.policyPath, policy);
	const scripts = JSON.parse(s.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
	const records = { worker: join(s.dir, "worker-record.json"), reviewer: join(s.dir, "reviewer-record.json") };
	Object.assign(s.deps.env, {
		FAKE_PI_SCRIPTS: JSON.stringify({
			[workerModel]: scripts["openrouter/fake-worker"],
			[reviewerModel]: scripts["openrouter/fake-reviewer"],
		}),
		FAKE_PI_RECORD: JSON.stringify({ [workerModel]: records.worker, [reviewerModel]: records.reviewer }),
	});
	const attempt = () => run(id, s.policyPath, s.deps, undefined, { model: workerModel });
	const recorded = (role: "worker" | "reviewer") =>
		JSON.parse(readFileSync(records[role], "utf8")) as { env: Record<string, string> };
	return { p, id, ...s, attempt, recorded };
}

const modelsJson = (dir: string) => JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));

describe("provider configuration in attempts", () => {
	it("delivers the granted provider and key to the worker", async () => {
		const g = await granted(hello);
		const r = await g.attempt();
		expect(r.verdict?.outcome, JSON.stringify(r.verdict)).toBe("passed");
		const env = g.recorded("worker").env;
		expect(env.HYPER_API_KEY).toBe("hyper-test-key");
		const agentDir = env.PI_CODING_AGENT_DIR;
		expect(modelsJson(agentDir)).toEqual({ providers: { hyper: validDefinition() } });
		const ev = events(g.deps, r.attemptId);
		const started = ev.find((e) => e.type === "runtime-started")?.providerConfig as ProviderConfig;
		expect(started).toMatchObject([
			{ name: "models.json", sha256: sha256(readFileSync(join(agentDir, "models.json"))) },
			{ name: "auth.json", sha256: sha256("{}") },
		]);
		expect(ev.find((e) => e.type === "runtime-ended")?.providerConfig).toEqual({ after: started, changes: [] });
	});

	it("gives the built-in reviewer empty provider configuration", async () => {
		const g = await granted(hello);
		const r = await g.attempt();
		const reviewDir = g.recorded("reviewer").env.PI_CODING_AGENT_DIR;
		expect(reviewDir).toBe(join(g.deps.attemptsRoot, r.attemptId as string, "review-agent"));
		expect(readFileSync(join(reviewDir, "models.json"), "utf8")).toBe('{"providers":{}}');
		expect(readFileSync(join(reviewDir, "auth.json"), "utf8")).toBe("{}");
		const ev = events(g.deps, r.attemptId);
		const started = ev.find((e) => e.type === "review-started")?.providerConfig;
		expect(started).toHaveLength(2);
		expect(ev.find((e) => e.type === "review")?.providerConfig).toEqual({
			before: started,
			after: started,
			changes: [],
		});
	});

	it("records the prepared reviewer configuration when the effort helper is missing", async () => {
		const g = await granted(hello, { local2Reviewer: true });
		g.deps.reviewEffort = join(g.dir, "missing-review-effort");
		const r = await g.attempt();
		const ev = events(g.deps, r.attemptId);
		expect(ev.some((e) => e.type === "review-started")).toBe(false);
		const review = ev.find((e) => e.type === "review");
		const snapshot = [
			{ name: "models.json", sha256: sha256(JSON.stringify({ providers: { local2: local2Definition() } })) },
			{ name: "auth.json", sha256: sha256("{}") },
		];
		expect(review).toMatchObject({
			ok: false,
			reason: expect.stringContaining("reviewer effort lookup"),
			effortLookup: { status: "lookup-failed" },
			providerConfig: { before: snapshot, after: snapshot, changes: [] },
		});
	});

	it("gives each role only its own provider", async () => {
		const g = await granted(hello, { local2Reviewer: true });
		const r = await g.attempt();
		expect(r.verdict?.outcome, JSON.stringify(r.verdict)).toBe("passed");
		expect(modelsJson(g.recorded("worker").env.PI_CODING_AGENT_DIR)).toEqual({
			providers: { hyper: validDefinition() },
		});
		const reviewer = g.recorded("reviewer").env;
		expect(modelsJson(reviewer.PI_CODING_AGENT_DIR)).toEqual({ providers: { local2: local2Definition() } });
		expect(reviewer.LOCAL2_API_KEY).toBe("local2-test-key");
		expect(reviewer.HYPER_API_KEY).toBeUndefined();
	});

	const ops = [
		"rewrite-models",
		"rewrite-restore-models",
		"replace-models",
		"delete-models",
		"override-models",
		"transient-auth",
	] as const;
	it.each(ops.flatMap((op) => (["worker", "reviewer"] as const).map((role) => ({ op, role }))))(
		"fails the verdict when the $role session changes provider configuration ($op)",
		async ({ op, role }) => {
			const g = await granted(
				role === "worker" ? { ...hello, configOps: [op] } : hello,
				role === "reviewer" ? { reviewer: { ...reviewerScript, configOps: [op] } } : {},
			);
			const r = await g.attempt();
			expect(r.verdict?.outcome).toBe("not-passed");
			const reason = r.verdict?.reasons.find((x) => x.startsWith("provider configuration changed:"));
			expect(reason, JSON.stringify(r.verdict)).toMatch(new RegExp(`: ${role} (models|auth)\\.json: `));
			const ev = events(g.deps, r.attemptId);
			const ended = ev.find((e) => e.type === (role === "worker" ? "runtime-ended" : "review"))?.providerConfig as {
				changes: string[];
			};
			expect(ended.changes.length).toBeGreaterThan(0);
		},
	);

	// A known gap (docs/attempts.md#failures): the check watches two files, not their path, so a directory swap that restores the
	// original files is invisible. A later boundary that closes this bypass must flip this test on purpose.
	it("does not detect a directory swap that restores the provider files (docs/attempts.md#failures)", async () => {
		const g = await granted({ ...hello, configOps: ["swap-dir"] });
		const r = await g.attempt();
		const ev = events(g.deps, r.attemptId);
		expect(ev.find((e) => e.type === "runtime-ended")?.providerConfig).toMatchObject({ changes: [] });
		expect(r.verdict?.outcome, JSON.stringify(r.verdict)).toBe("passed");
	});

	it("refuses an invalid definition before the claim", async () => {
		const def = validDefinition();
		def.models[0].samplingParams = { temperature: 0.2 };
		const g = await granted(hello, { hyperDefinition: def });
		const r = await g.attempt();
		expect(r.ended).toBe("refused-at-start");
		expect(r.detail).toMatch(/providers\.hyper.*samplingParams/);
		const shown = await g.p.tasks.showNoFetch(g.id);
		expect(shown.task.status).toBe("todo");
		expect(shown.claim).toBeNull();
	});
});

describe("local worker admission", () => {
	const open: FakeOllama[] = [];
	afterEach(async () => {
		for (const s of open.splice(0)) await s.close();
	});
	/** setup's policy with the worker moved to a qualified no-secret local model served by a fake Ollama. */
	async function local() {
		const server = await fakeOllama();
		open.push(server);
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const s = setup(p, hello, reviewerScript);
		const f = localFixture(server.url, { tools: ALL_TOOLS, thinking: ["off", "medium"], dir: join(s.dir, "local") });
		let policy = readFileSync(s.policyPath, "utf8").replace(
			/id = "openrouter\/fake-worker"\nfamily = "fake\/a"\ncredential = \{ env = "FAKE_KEY", file = "[^"]+" \}/,
			`id = "${f.model.id}"\nfamily = "qwen/qwen3"\ncredential = { mode = "none" }\n` +
				`local = { qualification_file = "${f.ref.file}", sha256 = "${f.ref.sha256}" }`,
		);
		policy += `[sources.tasks.providers.ollama]\nfile = "${f.provider.file}"\nsha256 = "${f.provider.sha256}"\n`;
		writeFileSync(s.policyPath, policy);
		const scripts = JSON.parse(s.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
		s.deps.env.FAKE_PI_SCRIPTS = JSON.stringify({
			[f.model.id]: scripts["openrouter/fake-worker"],
			"openrouter/fake-reviewer": scripts["openrouter/fake-reviewer"],
		});
		const attempt = () => run(id, s.policyPath, s.deps, undefined, { model: f.model.id });
		return { p, id, server, f, ...s, attempt };
	}

	it("admits a qualified local worker and records its observation before the claim", async () => {
		const g = await local();
		const r = await g.attempt();
		expect(r.verdict?.outcome, JSON.stringify(r.verdict)).toBe("passed");
		expect(events(g.deps, r.attemptId).find((e) => e.type === "preflight")).toMatchObject({
			ok: true,
			local: { worker: { ok: true, snapshot: { model: "ollama/qwen3:8b" } }, reviewer: null },
		});
	});

	it("refuses a loaded context smaller than the declared window before any claim", async () => {
		const g = await local();
		g.server.ps.models[0].context_length = 16384;
		const r = await g.attempt();
		expect(r.ended).toBe("refused-at-start");
		expect(r.detail).toMatch(/^local-context: /);
		const source = await g.p.tasks.showNoFetch(g.id);
		expect(source.claim).toBeNull();
		expect(source.task.status).toBe("todo");
		expect(g.server.requests.some((q) => !q.path.startsWith("/api/"))).toBe(false);
	});
});
