// Opt-in live smoke: one xs task with a real worker and reviewer; spends money.
// Usage: BAND_SMOKE_MODEL=provider/model just smoke (needs the user's policy).
// The scratch-project and source-protocol helpers are shared with the local proof driver (scripts/local-attempt.ts).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse, stringify } from "smol-toml";
import { verdictPrefix } from "../src/adapters/tasks/notes.ts";
import { initializeSupervised } from "../src/commands/admission.ts";
import { bandEnv, which } from "../src/environment.ts";
import { EventLog } from "../src/events.ts";
import { canonicalJson } from "../src/request.ts";
import { parseSubject } from "../src/resolution-schema.ts";
import type { RunOutcome } from "../src/run.ts";
import { type SpawnSpec, type Spawner, plainSpawner } from "../src/scopes.ts";
import { TasksCli, runCommand } from "../src/tasks-cli.ts";

export interface SmokeProject {
	base: string;
	root: string;
	config: string;
	state: string;
	env: Record<string, string>;
	tasksBin: string;
	id: string;
}

// Git and tasks preparation share one bound, as a phase does.
const PREPARE_MS = 120_000;

export const SMOKE_TASK = {
	title: "Normalize greeting.txt to exactly five bytes hello and commit it",
	body: "Done: remove greeting.txt's trailing newline, leaving exactly five bytes hello; just gate passes; commit the change and leave the workspace clean.",
};

export async function smokeCommand(spawner: Spawner, spec: SpawnSpec): Promise<Buffer> {
	if ((spec.timeoutMs ?? 0) <= 0) throw new Error("smoke command deadline exceeded");
	const r = spawner(spec);
	const chunks: Buffer[] = [];
	let size = 0;
	let excessive = false;
	let err = "";
	r.child.stdout?.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > 1024 * 1024) {
			if (!excessive) void r.stop().catch(() => {});
			excessive = true;
		} else chunks.push(chunk);
	});
	r.child.stderr?.setEncoding("utf8");
	r.child.stderr?.on("data", (chunk) => {
		err = (err + chunk).slice(-4000);
	});
	const closed = new Promise<void>((done) => r.child.once("close", () => done()));
	const exit = await r.done;
	await closed;
	if (excessive) throw new Error("smoke command output limit exceeded");
	if (exit.code !== 0 || exit.signal || exit.timedOut || exit.stopped || exit.error || exit.stopError || exit.leftover)
		throw new Error(`${spec.argv.join(" ")}: ${JSON.stringify(exit)}: ${err.trim()}`);
	return Buffer.concat(chunks);
}

/**
 * The scratch `smk` project: private config and state under `base`, a byte copy of the caller's registry (so profile
 * discovery sees registration metadata) that gains smk only privately. A seeded greeting passes the word gate;
 * the task normalizes it to exact committed bytes. Every git and tasks command runs through `spawner`.
 */
export async function createSmokeProject(i: {
	base: string;
	env: Record<string, string>;
	policyText: string;
	registryFile: string;
	task: { title: string; body: string };
	spawner: Spawner;
}): Promise<SmokeProject> {
	const config = join(i.base, "config");
	const state = join(i.base, "state");
	mkdirSync(join(config, "band"), { recursive: true });
	mkdirSync(join(config, "tasks"), { recursive: true });
	mkdirSync(state, { recursive: true });
	writeFileSync(join(config, "band", "policy.toml"), i.policyText);
	copyFileSync(i.registryFile, join(config, "tasks", "projects.toml"));
	const env: Record<string, string> = {
		...i.env,
		XDG_CONFIG_HOME: config,
		XDG_STATE_HOME: state,
		TASKS_FORMAT: "json",
	};
	const root = join(i.base, "smk");
	mkdirSync(root);
	const tasksBin = which("tasks", env.PATH ?? "");
	const deadline = Date.now() + PREPARE_MS;
	let n = 0;
	const sh = async (argv: string[]): Promise<string> => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error(`smoke preparation exceeded ${PREPARE_MS / 1000} s`);
		const out = await smokeCommand(i.spawner, {
			unit: `smoke-prepare-${basename(i.base)}-${++n}`,
			argv,
			env,
			cwd: root,
			output: "pipe",
			timeoutMs: remaining,
		});
		return out.toString("utf8");
	};
	await sh(["git", "init", "-q", "-b", "main"]);
	if (
		(await sh(["git", "rev-parse", "--show-toplevel"])).trim() !== root ||
		(await sh(["git", "rev-parse", "--absolute-git-dir"])).trim() !== join(root, ".git")
	)
		throw new Error("smoke project git escaped its directory");
	await sh(["git", "config", "agent.profile", "personal"]);
	// A private HOME has no identity; the scratch repository carries its own.
	await sh(["git", "config", "user.name", "band smoke"]);
	await sh(["git", "config", "user.email", "band-smoke@localhost.invalid"]);
	writeFileSync(join(root, "greeting.txt"), "hello\n");
	writeFileSync(
		join(root, "justfile"),
		'gate:\n\ttest -f greeting.txt && test ! -L greeting.txt && test "$(cat greeting.txt)" = hello\n',
	);
	writeFileSync(join(root, "AGENTS.md"), "# smoke\n\nA scratch project for band's live smoke.\n");
	await sh([tasksBin, "init", "--prefix", "smk"]);
	// band's fenced claim needs Tasks to publish each record through Git, which also keeps the checkout clean.
	appendFileSync(join(root, "tasks", ".config.toml"), "\n[git]\ncommit = true\n");
	await sh(["git", "add", "-A"]);
	await sh(["git", "commit", "-q", "-m", "chore: init"]);
	const { id } = JSON.parse(
		await sh([
			tasksBin,
			"add",
			i.task.title,
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			"--body",
			i.task.body,
		]),
	) as { id: string };
	if ((await sh(["git", "status", "--porcelain"])).trim())
		throw new Error("smoke project left uncommitted changes after tasks add");
	return { base: i.base, root, config, state, env, tasksBin, id };
}

/**
 * Give the scratch project its own supervised admission, as `band admission init` would: point the policy's admission
 * table at the scratch state root (replacing any the caller's policy carried), bootstrap that empty store and pin the
 * namespace it returns. Run it once the project's policy holds its final sources; later rewrites must keep the table.
 */
export async function admitSmokeProject(p: SmokeProject): Promise<void> {
	const policyPath = join(p.config, "band", "policy.toml");
	type Table = Record<string, unknown>;
	const child = (t: Table, key: string): Table => {
		t[key] ??= {};
		return t[key] as Table;
	};
	const policy = parse(readFileSync(policyPath, "utf8")) as Table;
	const dispatch = child(child(child(policy, "sources"), "tasks"), "dispatch");
	dispatch.review_cap ??= 1;
	const admission = { state_root: join(p.state, "band"), execution_cap: 1, interactive_reserve: 0 };
	dispatch.admission = admission;
	writeFileSync(policyPath, stringify(policy));
	const env = bandEnv(p.env);
	const { namespace } = await initializeSupervised(policyPath, {
		attemptsRoot: join(p.state, "band", "attempts"),
		tasksBin: p.tasksBin,
		callerCwd: p.root,
		env,
		run: runCommand(env),
		action: null,
	});
	dispatch.admission = { ...admission, namespace };
	writeFileSync(policyPath, stringify(policy));
}

/**
 * A completed attempt with a passed or not-passed verdict and report, whose source holds the verdict note, a review
 * park on this attempt and no claim. Anything else throws.
 */
export async function verifySmokeOutcome(i: {
	project: SmokeProject;
	result: RunOutcome;
	workerModel: string;
	spawner: Spawner;
}): Promise<"passed" | "not-passed"> {
	const { result } = i;
	if (
		result.ended !== "completed" ||
		!result.attemptId ||
		!result.reportPath ||
		!result.verdict ||
		(result.verdict.outcome !== "passed" && result.verdict.outcome !== "not-passed")
	)
		throw new Error("expected a completed attempt with a passed or not-passed verdict and report");
	const source = await new TasksCli({ bin: i.project.tasksBin, cwd: i.project.root, env: i.project.env }).showNoFetch(
		i.project.id,
	);
	writeFileSync(join(i.project.base, "source.json"), `${JSON.stringify(source)}\n`);
	const noteStart = `${verdictPrefix(result.attemptId)} ${result.verdict.outcome} (worker ${i.workerModel}, reviewer `;
	if (
		!source.task.notes.some(
			(n) => n.text.startsWith(noteStart) && n.text.endsWith(`); report attempt:${result.attemptId}`),
		) ||
		source.park?.session !== `band:${result.attemptId}` ||
		source.park.waiting_on !== "user" ||
		source.park.reason !== "review" ||
		source.claim !== null
	)
		throw new Error("source did not confirm the verdict note, review park and released claim");
	if (result.verdict.outcome === "passed") {
		const { events, tornTail } = new EventLog(
			join(i.project.state, "band", "attempts", result.attemptId, "events.jsonl"),
		).read();
		const ws = events.find((e) => e.type === "workspace");
		const review = events.filter((e) => e.type === "review").at(-1);
		const artifact = events.filter((e) => e.type === "artifact").at(-1);
		const parsed = parseSubject(review?.subject);
		if (
			tornTail ||
			typeof ws?.path !== "string" ||
			!parsed.ok ||
			parsed.value.kind !== "git" ||
			parsed.value.attempt !== result.attemptId ||
			review?.ok !== true ||
			canonicalJson(artifact?.subject) !== canonicalJson(parsed.value)
		)
			throw new Error("smoke frozen delivery unavailable");
		const subject = parsed.value;
		if (subject.dirtyDigest !== null || subject.head === subject.startCommit || ws.branchPoint !== subject.startCommit)
			throw new Error("smoke delivery must be a new committed normalization");
		const path = join(ws.path, "greeting.txt");
		const file = lstatSync(path);
		if (!file.isFile() || file.size !== 5) throw new Error("smoke greeting must be a regular five-byte file");
		const bytes = readFileSync(path);
		if (!bytes.equals(Buffer.from("hello"))) throw new Error("smoke greeting must be exactly five bytes hello");
		let n = 0;
		const deadline = Date.now() + PREPARE_MS;
		const git = (args: string[]) =>
			smokeCommand(i.spawner, {
				unit: `smoke-verify-${result.attemptId}-${++n}`,
				argv: ["git", ...args],
				env: i.project.env,
				cwd: ws.path as string,
				output: "pipe",
				timeoutMs: deadline - Date.now(),
			});
		if (
			(await git(["rev-parse", "HEAD"])).toString().trim() !== subject.head ||
			(await git(["rev-parse", `${subject.head}^{tree}`])).toString().trim() !== subject.tree ||
			(await git(["status", "--porcelain"])).length !== 0
		)
			throw new Error("smoke delivery differs from its frozen committed tree");
		await git(["merge-base", "--is-ancestor", subject.startCommit, subject.head]);
		if (
			(await git(["cat-file", "-s", `${subject.tree}:greeting.txt`])).toString().trim() !== "5" ||
			!(await git(["show", `${subject.tree}:greeting.txt`])).equals(bytes)
		)
			throw new Error("smoke committed greeting differs from the deliverable");
		writeFileSync(
			join(i.project.base, "delivery.json"),
			`${JSON.stringify({ subject, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), clean: true })}\n`,
		);
	}
	return result.verdict.outcome;
}

async function main(): Promise<void> {
	const model = process.env.BAND_SMOKE_MODEL;
	if (!model) {
		console.error("smoke: set BAND_SMOKE_MODEL=provider/model (a worker the policy grants)");
		process.exitCode = 2;
		return;
	}
	const userConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const policy = parse(readFileSync(join(userConfig, "band", "policy.toml"), "utf8")) as {
		sources: { tasks: { projects: string[] } };
	};
	policy.sources.tasks.projects = ["smk"];
	const base = mkdtempSync(join(tmpdir(), "band-smoke-"));
	const project = await createSmokeProject({
		base,
		env: bandEnv(process.env),
		policyText: stringify(policy),
		registryFile: join(userConfig, "tasks", "projects.toml"),
		task: SMOKE_TASK,
		spawner: plainSpawner,
	});
	await admitSmokeProject(project);
	console.log(`smoke: scratch project ${project.root}, task ${project.id}`);
	let stdout: string;
	try {
		stdout = execFileSync(resolve("bin/band"), ["run", project.id, "--model", model], {
			env: project.env,
			encoding: "utf8",
		});
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string };
		writeFileSync(join(base, "band.stdout"), e.stdout ?? "");
		writeFileSync(join(base, "band.stderr"), e.stderr ?? "");
		throw error;
	}
	writeFileSync(join(base, "band.stdout"), stdout);
	console.log(stdout.trim());
	const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as RunOutcome;
	writeFileSync(join(base, "result.json"), `${JSON.stringify(result)}\n`);
	const outcome = await verifySmokeOutcome({ project, result, workerModel: model, spawner: plainSpawner });
	console.log(`smoke: verified ${outcome}; artifacts kept at ${base}`);
}

// Imported by the local proof driver and tests: only a direct invocation runs the opt-in smoke.
if (import.meta.main)
	main().catch((error) => {
		console.error(`smoke: ${(error as Error).message}`);
		process.exitCode = 1;
	});
