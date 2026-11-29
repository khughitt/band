// Task selection (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md): the pool, mechanical exclusions, a seeded draw, and scratch baselines for screened candidates.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { activeTrial, checkTree } from "../../src/adapters/tasks/eligibility.ts";
import { defaultBranch } from "../../src/adapters/tasks/workspace.ts";
import { which } from "../../src/environment.ts";
import type { Exit, Spawner } from "../../src/scopes.ts";
import { type Run, type TasksCli, prefixOf } from "../../src/tasks-cli.ts";

export interface PoolRow {
	id: string;
	title: string;
	complexity: string;
	project: string;
	root: string;
	needs: string[];
}

export function parsePool(readyJson: string, roots: Record<string, string>): PoolRow[] {
	const rows = (
		JSON.parse(readyJson) as { tasks: { id: string; title: string; complexity: string; needs?: string[] }[] }
	).tasks;
	return rows.map((t) => {
		const project = prefixOf(t.id);
		const root = roots[project];
		if (!root) throw new Error(`no registered root for project ${project} (${t.id})`);
		return { id: t.id, title: t.title, complexity: t.complexity, project, root, needs: t.needs ?? [] };
	});
}

/** mulberry32: a small seeded generator, so a recorded seed reproduces the draw. */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffle<T>(items: T[], next: () => number): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
}

/** Mid tasks first, then the rest, each in seeded order; at most two per project. */
export function draw(rows: PoolRow[], seed: number, total: number): PoolRow[] {
	const next = rng(seed);
	const ordered = [
		...shuffle(
			rows.filter((r) => r.complexity === "mid"),
			next,
		),
		...shuffle(
			rows.filter((r) => r.complexity !== "mid"),
			next,
		),
	];
	const per = new Map<string, number>();
	const out: PoolRow[] = [];
	for (const r of ordered) {
		if (out.length === total) break;
		const n = per.get(r.project) ?? 0;
		if (n === 2) continue;
		per.set(r.project, n + 1);
		out.push(r);
	}
	return out;
}

export interface ExclusionDeps {
	run: Run;
	tasks: TasksCli;
	trialsDir: string | null;
	now: Date;
	profile: (root: string) => Promise<string>;
}

export async function exclusion(row: PoolRow, d: ExclusionDeps): Promise<string | null> {
	if (row.needs.length > 0) return "declares needs";
	if (row.project === "band" || row.project === "crew") return `${row.project} task`;
	const profile = await d.profile(row.root);
	if (profile !== "personal") return `profile ${profile}`;
	const tree = await checkTree(row.root, d.run);
	if (tree) return tree.check;
	if (d.trialsDir && (await activeTrial(d.trialsDir, row.project, d.now, d.tasks))) return "in flows trial";
	return null;
}

export interface BaselineDeps {
	run: Run;
	spawner: Spawner;
	env: Record<string, string>;
	wallMs: number;
	logDir: string;
	/** Where host pointers live (the user's home in the CLI). */
	home: string;
	/** Harvests the worktree's test timings before removal (`tt-report` in the CLI). */
	harvest: (worktree: string) => Promise<{ ok: boolean; detail: string }>;
	signal?: AbortSignal;
}

/** Host pointers a live test could have aimed at a worktree: launchers on PATH and user systemd units. */
export const POINTER_DIRS = ["bin", join(".local", "bin"), join(".config", "systemd", "user")] as const;

export function hostPointersInto(path: string, home: string): string[] {
	const inside = (p: string) => p === path || p.startsWith(`${path}/`);
	const out: string[] = [];
	for (const rel of POINTER_DIRS) {
		const dir = join(home, rel);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		for (const name of names) {
			const entry = join(dir, name);
			let real: string;
			try {
				real = realpathSync(entry);
			} catch (error) {
				// A dangling link resolves nowhere, so it points into no existing tree.
				if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
				throw error;
			}
			if (inside(real)) out.push(entry);
		}
	}
	return out;
}
export interface BaselineResult {
	ok: boolean;
	detail: string;
	retained: string | null;
}

const adverse = (e: Exit) => e.code !== 0 || e.timedOut || e.stopped || !!e.error || !!e.leftover || !!e.stopError;

/** One step in its own unit, as band runs setup and the baseline: a cancel or the ceiling stops the whole scope. */
async function step(
	d: BaselineDeps,
	taskId: string,
	name: string,
	argv: string[],
	cwd: string,
): Promise<{ exit: Exit; log: string; unit: string }> {
	mkdirSync(d.logDir, { recursive: true });
	const log = join(d.logDir, `${taskId}-${name}.log`);
	const unit = `band-pilot-${taskId}-${name}-${Date.now().toString(36)}`;
	const running = d.spawner({
		unit,
		argv,
		env: d.env,
		cwd,
		timeoutMs: d.wallMs,
		output: { logPath: log },
	});
	const onAbort = () => void running.stop();
	if (d.signal?.aborted) onAbort();
	else d.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return { exit: await running.done, log, unit };
	} finally {
		d.signal?.removeEventListener("abort", onAbort);
	}
}

const ignoredFiles = async (path: string, run: Run): Promise<string[] | null> => {
	const r = await run("git", ["-C", path, "status", "--ignored", "--porcelain"], path);
	if (r.code !== 0) return null;
	return r.out
		.split("\n")
		.filter((l) => l.startsWith("!! "))
		.map((l) => l.slice(3));
};

/** The worktree rules' removal checks, in order; any that cannot establish safety keeps the tree locked. */
async function removeScratch(
	root: string,
	path: string,
	taskId: string,
	ignoredAtStart: string[] | null,
	d: BaselineDeps,
): Promise<{ ok: boolean; detail: string }> {
	const kept = (why: string) => ({ ok: false, detail: `scratch worktree ${path} kept: ${why}` });
	const status = await d.run("git", ["-C", path, "status", "--porcelain", "--untracked-files=all"], path);
	if (status.code !== 0) return kept(`git status: ${status.err.trim()}`);
	if (status.out.trim()) return kept(`uncommitted or untracked files:\n${status.out.trim()}`);
	const subs = await d.run("git", ["-C", path, "submodule", "status", "--recursive"], path);
	if (subs.code !== 0) return kept(`git submodule status: ${subs.err.trim()}`);
	if (subs.out.trim()) return kept("it holds submodules");
	// The inventory: a tree just added from a clean commit holds no ignored files, so all of these are this run's output.
	if (ignoredAtStart === null || ignoredAtStart.length > 0)
		return kept("ignored files existed before the run, or could not be listed then; inspect them");
	const ignored = await ignoredFiles(path, d.run);
	if (ignored === null) return kept("git status --ignored failed");
	mkdirSync(d.logDir, { recursive: true });
	writeFileSync(join(d.logDir, `${taskId}-ignored.txt`), ignored.map((f) => `${f}\n`).join(""));
	const harvested = await d.harvest(path);
	if (!harvested.ok) return kept(`test timings not harvested: ${harvested.detail}`);
	const pointers = hostPointersInto(realpathSync(path), d.home);
	if (pointers.length) return kept(`host pointer resolves into it: ${pointers.join(", ")}`);
	const unlock = await d.run("git", ["-C", root, "worktree", "unlock", path], root);
	if (unlock.code !== 0) return kept(`git worktree unlock: ${unlock.err.trim()}`);
	const remove = await d.run("git", ["-C", root, "worktree", "remove", path], root);
	if (remove.code !== 0) {
		const relock = await d.run(
			"git",
			["-C", root, "worktree", "lock", "--reason", `on WORK_ROOT storage (host: ${hostname()})`, path],
			root,
		);
		return kept(
			`git worktree remove: ${remove.err.trim()}${relock.code !== 0 ? `; relock failed: ${relock.err.trim()}` : ""}`,
		);
	}
	return { ok: true, detail: "removed" };
}

/** Setup and the gate on the default branch, in a locked, detached scratch worktree removed only when clean. */
export async function scratchBaseline(root: string, taskId: string, d: BaselineDeps): Promise<BaselineResult> {
	const path = join(root, ".worktrees", `pilot-baseline-${taskId}`);
	let hasWorkLink = true;
	try {
		which("work-link", d.env.PATH ?? "");
	} catch {
		hasWorkLink = false;
	}
	if (hasWorkLink) {
		const wl = await d.run("work-link", ["--ensure", ".worktrees"], root);
		if (wl.code !== 0) return { ok: false, detail: `work-link --ensure .worktrees: ${wl.err.trim()}`, retained: null };
	}
	mkdirSync(join(root, ".worktrees"), { recursive: true });
	const def = await defaultBranch(root, d.run);
	const add = await d.run("git", ["-C", root, "worktree", "add", "-q", "--detach", path, `refs/heads/${def}`], root);
	if (add.code !== 0)
		return { ok: false, detail: `git worktree add: ${add.err.trim()}`, retained: existsSync(path) ? path : null };
	const lock = await d.run(
		"git",
		["-C", root, "worktree", "lock", "--reason", `on WORK_ROOT storage (host: ${hostname()})`, path],
		root,
	);
	if (lock.code !== 0) return { ok: false, detail: `git worktree lock: ${lock.err.trim()}`, retained: path };
	const ignoredAtStart = await ignoredFiles(path, d.run);

	let result: { ok: boolean; detail: string } = { ok: true, detail: "gate passed" };
	const steps: [string, string[]][] = [["summary", ["just", "--summary"]]];
	for (let i = 0; i < steps.length; i++) {
		const [name, argv] = steps[i];
		const s = await step(d, taskId, name, argv, path);
		// Processes that outlived their unit may still write the tree: keep it locked until someone stops and verifies them.
		if (s.exit.leftover || s.exit.stopError)
			return {
				ok: false,
				detail: `${name}: unit ${s.unit} left processes that could not be ended (${s.exit.leftover ?? s.exit.stopError}); stop and verify the unit before removing the worktree`,
				retained: path,
			};
		if (adverse(s.exit)) {
			result = { ok: false, detail: `${name}: ${JSON.stringify(s.exit)}; log ${s.log}` };
			break;
		}
		if (name === "summary") {
			const recipes = readFileSync(s.log, "utf8").split(/\s+/);
			if (recipes.includes("setup")) steps.push(["setup", ["just", "setup"]]);
			steps.push(["gate", ["just", "gate"]]);
		}
	}
	const removal = await removeScratch(root, path, taskId, ignoredAtStart, d).catch((error) => ({
		ok: false,
		detail: `scratch worktree ${path} kept: ${String(error)}`,
	}));
	return removal.ok
		? { ...result, retained: null }
		: { ...result, detail: `${result.detail}; ${removal.detail}`, retained: path };
}
