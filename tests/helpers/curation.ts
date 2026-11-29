import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Overrides } from "../../src/grant.ts";
import { type RunOutcome, bandRun } from "../../src/run.ts";
import { type LocalAttempt, type LocalFixture, type Q, localAttempt } from "./local.ts";
import type { Def } from "./provider.ts";
import { writeProviderRef } from "./provider.ts";
import { clean } from "./run.ts";
import { TASKS_BIN, addTask } from "./tasks-project.ts";

type Script = Record<string, unknown>;
const FLAGS = ["--process", "direct", "--size", "xs", "--complexity", "low"];

/** A worker reply ending in one band-proposal block. */
export const reply = (proposal: unknown) =>
	`I read the frozen records.\n\n\`\`\`band-proposal\n${JSON.stringify(proposal)}\n\`\`\``;

/** A proposal that keeps every target. */
export const keepAll = (ids: string[]) => ({
	schema: 1,
	summary: "Every target stays as it is.",
	records: ids.map((id) => ({
		id,
		verdict: "keep",
		reason: "It still describes open work.",
		evidence: [],
		operations: [],
	})),
});

/** The request body: a goal, a Done line and one band-curation block. */
export const requestBody = (targets: string[], context: string[]) =>
	`Decide for each target whether it should be kept, changed, dropped or is unclear.\n\nDone: every target has a verdict.\n\n\`\`\`band-curation\n${JSON.stringify({ schema: 1, targets, context })}\n\`\`\`\n`;

export interface CurationAttempt extends LocalAttempt {
	request: string;
	targets: string[];
	context: string[];
	trackerDir: string;
	/** Runs the request under curation-proposal with the granted worker model. */
	attempt(overrides?: Overrides, signal?: AbortSignal): Promise<RunOutcome>;
	/** The prompt the role's fake pi received in its last session. */
	prompt(role: "worker" | "reviewer"): string;
	/** Replaces the role's fake pi script. */
	script(role: "worker" | "reviewer", s: Script): void;
	/** Replaces the role's fake pi script with an ordered per-launch sequence and enables per-launch recording. */
	scriptSequence(role: "worker" | "reviewer", sequence: Script[]): void;
	/** Returns all recorded fake-pi launches in chronological order when scriptSequence is active. */
	launches(): { sessionId: string; roleModel: string; prompt: string; argv: string[] }[];
	/** Mutates a local role's qualification (and provider definition) and re-pins both in the policy. */
	requalify(role: "worker" | "reviewer", mutate: (q: Q, def: Def) => void): void;
	/** Runs the fixture tracker in the project. */
	tasks(...args: string[]): string;
}

/**
 * localAttempt's project with curation-proposal listed, both local roles qualified with no tools, a request over
 * `records` (two targets by default) plus `context`, and scripted roles: the worker keeps every target, the review is clean.
 */
export async function curationAttempt(
	o: {
		records?: { title: string; body?: string; flags?: string[] }[];
		context?: { title: string; body: string }[];
		body?: (targets: string[], context: string[]) => string;
		worker?: (ids: string[]) => Script;
		reviewer?: Script;
		hosted?: "worker" | "reviewer" | "both";
	} = {},
): Promise<CurationAttempt> {
	const g = await localAttempt({
		localWorker: o.hosted !== "worker" && o.hosted !== "both",
		localReviewer: o.hosted !== "reviewer" && o.hosted !== "both",
	});
	const workerModel = g.worker?.f.model.id ?? "openrouter/fake-worker";
	const reviewerModel = g.reviewer?.f.model.id ?? "openrouter/fake-reviewer";
	const repin = (from: string, to: string) =>
		writeFileSync(g.policyPath, readFileSync(g.policyPath, "utf8").replaceAll(from, to));
	writeFileSync(
		g.policyPath,
		readFileSync(g.policyPath, "utf8").replace(
			"unattended = false",
			'unattended = false\ndocument_kinds = ["curation-proposal"]',
		),
	);
	const fixture = (role: "worker" | "reviewer"): LocalFixture => {
		const f = g[role]?.f;
		if (!f) throw new Error(`the ${role} is not local`);
		return f;
	};
	const requalify = (role: "worker" | "reviewer", mutate: (q: Q, def: Def) => void) => {
		const f = fixture(role);
		const oldQ = f.ref.sha256;
		const oldP = f.provider.sha256;
		mutate(f.q, f.def);
		const provider = writeProviderRef(f.dir, f.provider.id, f.def);
		f.provider.sha256 = provider.sha256;
		f.q.providerSha256 = provider.sha256;
		f.write();
		repin(oldQ, f.ref.sha256);
		repin(oldP, provider.sha256);
	};
	for (const role of ["worker", "reviewer"] as const) {
		if (!g[role]) continue;
		requalify(role, (q) => {
			q.tools = [];
			q.evidence.tools = {};
		});
	}
	// Neither role asks for tools; the reviewer's high thinking still needs the capability.
	if (g.worker) g.worker.server.show.capabilities = ["completion"];
	if (g.reviewer) g.reviewer.server.show.capabilities = ["completion", "thinking"];

	const targets: string[] = [];
	for (const r of o.records ?? [{ title: "Write the first guide" }, { title: "Retire the old importer" }])
		targets.push(await addTask(g.p, r.title, [...FLAGS, ...(r.flags ?? []), "--body", r.body ?? `${r.title}.`]));
	const context: string[] = [];
	for (const c of o.context ?? []) context.push(await addTask(g.p, c.title, [...FLAGS, "--body", c.body]));
	const request = await addTask(g.p, "Curate the guide records", [
		...FLAGS,
		"--body",
		(o.body ?? requestBody)(targets, context),
	]);

	const scripts = JSON.parse(g.deps.env.FAKE_PI_SCRIPTS as string) as Record<string, string>;
	const prompts = { worker: join(g.dir, "worker-prompt.txt"), reviewer: join(g.dir, "reviewer-prompt.txt") };
	const launchLog = join(g.dir, "launches.jsonl");
	const script = (role: "worker" | "reviewer", s: Script) => {
		const path = scripts[role === "worker" ? workerModel : reviewerModel];
		rmSync(`${path}.index`, { force: true });
		writeFileSync(path, JSON.stringify({ promptRecord: prompts[role], ...s }));
	};
	const scriptSequence = (role: "worker" | "reviewer", sequence: Script[]) => {
		g.deps.env.FAKE_PI_RECORD = launchLog;
		const path = scripts[role === "worker" ? workerModel : reviewerModel];
		rmSync(`${path}.index`, { force: true });
		writeFileSync(path, JSON.stringify({ sequence }));
	};
	const launches = (): { sessionId: string; roleModel: string; prompt: string; argv: string[] }[] => {
		if (!existsSync(launchLog)) return [];
		return readFileSync(launchLog, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	};
	script("worker", o.worker?.(targets) ?? { turns: [{ tokens: 10, cost: 0 }], finalText: reply(keepAll(targets)) });
	script("reviewer", o.reviewer ?? { turns: [{ tokens: 5, cost: 0 }], finalText: clean });
	return {
		...g,
		id: request,
		request,
		targets,
		context,
		trackerDir: join(g.p.records, "tasks"),
		attempt: (overrides = {}, signal = new AbortController().signal) =>
			bandRun(
				{
					taskId: request,
					kind: "curation-proposal",
					policyPath: g.policyPath,
					overrides: { model: workerModel, ...overrides },
					signal,
				},
				g.deps,
			),
		prompt: (role) => readFileSync(prompts[role], "utf8"),
		script,
		scriptSequence,
		launches,
		requalify,
		tasks: (...args) => execFileSync(TASKS_BIN, args, { cwd: g.p.root, env: g.p.env, encoding: "utf8" }),
	};
}
