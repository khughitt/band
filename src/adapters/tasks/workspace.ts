import { existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Attempt } from "../../attempts.ts";
import { which } from "../../environment.ts";
import { shortId } from "../../ids.ts";
import { canonicalJson } from "../../request.ts";
import type { Result } from "../../resolution-schema.ts";
import type { Decision } from "../../resolution.ts";
import { type Exit, type Spawner, startInScope } from "../../scopes.ts";
import type { Run } from "../../tasks-cli.ts";

export interface Workspace {
	path: string;
	name: string;
	branch: string;
	branchPoint: string;
	reviewBase: string;
	defaultBranch: string;
}

/** Establish the local default independently of the branch currently checked out. */
export async function defaultBranch(root: string, run: Run): Promise<string> {
	const head = await run("git", ["-C", root, "symbolic-ref", "--quiet", "HEAD"], root);
	if (head.code === 1) throw new Error(`${root}: the main checkout has a detached HEAD`);
	if (head.code !== 0) throw new Error(`git symbolic-ref HEAD: ${head.err.trim()}`);
	const origin = await run("git", ["-C", root, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], root);
	if (origin.code !== 0 && origin.code !== 1) throw new Error(`git symbolic-ref origin/HEAD: ${origin.err.trim()}`);
	const localExists = async (branch: string) => {
		const ref = await run("git", ["-C", root, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], root);
		if (ref.code !== 0 && ref.code !== 1) throw new Error(`git show-ref ${branch}: ${ref.err.trim()}`);
		return ref.code === 0;
	};
	if (origin.code === 0) {
		const target = origin.out.trim();
		const prefix = "refs/remotes/origin/";
		if (!target.startsWith(prefix) || target === prefix)
			throw new Error(`invalid origin/HEAD default branch: ${target}`);
		const branch = target.slice(prefix.length);
		if (!(await localExists(branch))) throw new Error(`default branch ${branch} from origin/HEAD is missing locally`);
		return branch;
	}
	const branches: string[] = [];
	for (const branch of ["main", "master"]) if (await localExists(branch)) branches.push(branch);
	if (branches.length !== 1) throw new Error(`${root}: cannot establish an unambiguous default branch (main/master)`);
	return branches[0];
}

export type AttemptBases = { startCommit: string; reviewBase: string };

/** Retry admission is the caller's responsibility; this verifies only the immutable Git bases. */
export async function resolveAttemptBases(
	root: string,
	retry: Decision | null,
	requestedBase: string | null,
	run: Run,
): Promise<Result<AttemptBases>> {
	const fail = (check: string, detail: string): Result<AttemptBases> => ({
		ok: false,
		issues: [{ check, detail, attempt: retry?.subject.attempt ?? null }],
	});
	const immutable = (id: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id);
	const flags = [
		"-C",
		root,
		"--no-lazy-fetch",
		"--no-optional-locks",
		"--no-replace-objects",
		"-c",
		"core.fsmonitor=false",
	];
	const read = (...args: string[]) => run("git", [...flags, ...args], root);
	const git = async (...args: string[]) => {
		const r = await read(...args);
		if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.err.trim() || `exit ${r.code}`}`);
		return r.out.trim();
	};
	try {
		if (requestedBase !== null && (!requestedBase || requestedBase.startsWith("-")))
			return fail("base-unresolved", `${requestedBase} is not a revision`);
		if (retry !== null && retry.action !== "authorize-retry")
			return fail("retry-action-invalid", "bases require an authorize-retry decision");
		if (retry !== null && !["fresh", "fix"].includes(retry.mode))
			return fail("retry-mode-invalid", "unknown retry mode");
		const def = await defaultBranch(root, run);
		if (retry !== null && (!immutable(retry.startCommit) || !immutable(retry.reviewBase)))
			return fail("retry-base-invalid", "retry bases must be immutable commit ids");
		const startCommit = await git(
			"rev-parse",
			"--verify",
			`${retry?.startCommit ?? requestedBase ?? `refs/heads/${def}`}^{commit}`,
		);
		const reviewBase = retry?.reviewBase ?? startCommit;
		if (!immutable(startCommit) || (retry && startCommit !== retry.startCommit))
			return fail("retry-base-invalid", "start commit identity changed");
		if (
			retry &&
			requestedBase !== null &&
			(await git("rev-parse", "--verify", `${requestedBase}^{commit}`)) !== startCommit
		)
			return fail("retry-base-mismatch", "requested base differs from the authorization");
		if ((await git("rev-parse", "--verify", `${reviewBase}^{commit}`)) !== reviewBase)
			return fail("retry-base-invalid", "review base identity changed");
		if (retry?.mode === "fix") {
			const s = retry.subject;
			if (
				s.kind !== "git" ||
				s.dirtyDigest !== null ||
				!retry.fix ||
				canonicalJson(retry.fix.predecessor) !== canonicalJson(s)
			)
				return fail("fix-predecessor-invalid", "fix requires the exact recorded clean Git predecessor");
			if (startCommit !== s.head || reviewBase !== s.reviewBase || !immutable(s.tree))
				return fail("fix-base-mismatch", "fix bases differ from predecessor HEAD or inherited review base");
			if ((await git("rev-parse", `${s.head}^{tree}`)) !== s.tree || (await git("cat-file", "-t", s.tree)) !== "tree")
				return fail("fix-tree-mismatch", "predecessor commit tree differs from the bound artifact");
		} else {
			if (retry && (retry.fix !== null || reviewBase !== startCommit))
				return fail("retry-base-mismatch", "fresh retries require equal bases and no fix metadata");
			const on = await read("merge-base", "--is-ancestor", startCommit, `refs/heads/${def}`);
			if (on.code === 1) return fail("base-not-on-default-branch", `${startCommit} is not on ${def}`);
			if (on.code !== 0) return fail("base-ancestry-failed", on.err.trim() || `git merge-base exited ${on.code}`);
		}
		return { ok: true, value: { startCommit, reviewBase } };
	} catch (error) {
		return fail("base-unresolved", String(error));
	}
}

export function workspaceIntent(root: string, taskId: string, attemptId: string, bases: AttemptBases) {
	const short = shortId(attemptId);
	const name = `band-${short}`;
	return { path: join(root, ".worktrees", name), name, branch: `band/${taskId}-${short}`, ...bases };
}

/** Create a separate locked worktree from previously resolved immutable bases. */
export async function createWorkspace(
	root: string,
	taskId: string,
	attemptId: string,
	run: Run,
	bases: AttemptBases,
): Promise<
	| { ok: true; ws: Workspace }
	| {
			ok: false;
			step: "worktree";
			submitted: boolean;
			detail: string;
			inventory: { pathExists: boolean; branchExists: boolean | null; created: boolean | null; locked: boolean | null };
	  }
> {
	const { path, name, branch } = workspaceIntent(root, taskId, attemptId, bases);
	let created: boolean | null = false;
	let locked: boolean | null = false;
	const fail = async (detail: string) => {
		let branchExists: boolean | null = null;
		try {
			const current = await run("git", ["-C", root, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], root);
			branchExists = current.code === 0 ? true : current.code === 1 ? false : null;
		} catch {
			branchExists = null;
		}
		return {
			ok: false as const,
			step: "worktree" as const,
			submitted: created !== false,
			detail,
			inventory: { pathExists: existsSync(path), branchExists, created, locked },
		};
	};
	try {
		if (![bases.startCommit, bases.reviewBase].every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
			return fail("workspace bases must be immutable commit ids");
		if (existsSync(path)) return fail(`${path} already exists`);
		const existing = await run("git", ["-C", root, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], root);
		if (existing.code === 0) return fail(`branch ${branch} already exists`);
		if (existing.code !== 1) return fail(`git show-ref ${branch}: ${existing.err.trim()}`);
		let hasWorkLink = true;
		try {
			which("work-link", process.env.PATH ?? "");
		} catch {
			hasWorkLink = false;
		}
		if (hasWorkLink) {
			const wl = await run("work-link", ["--ensure", ".worktrees"], root);
			if (wl.code !== 0) return fail(`work-link --ensure .worktrees: ${wl.err.trim()}`);
		}
		// Outside the shared tree work-link leaves `.worktrees` in-tree and creates nothing.
		mkdirSync(join(root, ".worktrees"), { recursive: true });
		const def = await defaultBranch(root, run);
		const point = bases.startCommit;
		created = null;
		const add = await run("git", ["-C", root, "worktree", "add", "-q", "-b", branch, path, point], root);
		if (add.code !== 0) return fail(`git worktree add: ${add.err.trim()}`);
		created = true;
		locked = null;
		const lock = await run(
			"git",
			["-C", root, "worktree", "lock", "--reason", `on WORK_ROOT storage (host: ${hostname()})`, path],
			root,
		);
		if (lock.code !== 0) return fail(`git worktree lock: ${lock.err.trim()}`);
		locked = true;
		return {
			ok: true,
			ws: { path, name, branch, branchPoint: point, reviewBase: bases.reviewBase, defaultBranch: def },
		};
	} catch (error) {
		return fail(String(error));
	}
}

/** Recipe discovery can execute project code: run must use the same work environment as env. */
export async function setupAndBaseline(
	a: Attempt,
	ws: Workspace,
	spawner: Spawner,
	env: Record<string, string>,
	wallMs: number,
	run: Run,
	signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; step: "setup" | "baseline"; logPath: string; exit: Exit }> {
	const logs = join(a.dir, "logs");
	mkdirSync(logs, { recursive: true });
	const summary = await run("just", ["--summary"], ws.path);
	if (summary.code !== 0) throw new Error(`just --summary: exit ${summary.code}: ${summary.err.trim()}`);
	const recipes = summary.out.split(/\s+/);
	const steps: ("setup" | "baseline")[] = recipes.includes("setup") ? ["setup", "baseline"] : ["baseline"];
	for (const step of steps) {
		const logPath = join(logs, `${step}.log`);
		if (signal?.aborted)
			return { ok: false, step, logPath, exit: { code: null, signal: null, timedOut: false, stopped: true } };
		const r = startInScope(a, spawner, step, {
			argv: ["just", step === "setup" ? "setup" : "gate"],
			env,
			cwd: ws.path,
			timeoutMs: wallMs,
			output: { logPath },
			signal,
		});
		const exit = await r.done;
		// A step that hit its ceiling, or left processes that could not be ended, failed whatever its exit code.
		if (
			exit.code !== 0 ||
			exit.timedOut ||
			exit.stopped ||
			exit.error ||
			exit.leftover ||
			exit.stopError ||
			signal?.aborted
		)
			return { ok: false, step, logPath, exit };
	}
	return { ok: true };
}
