import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Attempt } from "../../attempts.ts";
import { canonicalJson } from "../../request.ts";
import type { CodeSubject, Result } from "../../resolution-schema.ts";
import type { SourceId } from "../../resolution.ts";
import type { Run } from "../../tasks-cli.ts";
import type { Workspace } from "./workspace.ts";

export interface Change {
	hasChange: boolean;
	diff: string;
	diffStat: string;
	paths: string[];
	diffShape: DiffShape[];
	head: string;
	tree: string;
	uncommittedDigest: string | null;
	touchesTasks: boolean;
	/** Of the whole change against the branch point: two snapshots with equal digests saw the same tree. */
	digest: string;
}

export interface DiffShape {
	path: string;
	added: number | null;
	removed: number | null;
	longestAddedLine: number | null;
	finalNewline: "lost" | "gained" | "unchanged" | "n/a";
	lockfile: boolean;
}

const lockfiles = new Set([
	"uv.lock",
	"poetry.lock",
	"Pipfile.lock",
	"pdm.lock",
	"pixi.lock",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	"deno.lock",
	"Cargo.lock",
	"Gemfile.lock",
	"composer.lock",
	"go.sum",
	"mix.lock",
	"flake.lock",
	"Package.resolved",
	"packages.lock.json",
]);

/** Canonical --no-renames patches and their -z names share order; type changes have two sections per path. */
export function diffShape(diff: string, paths: string[]): DiffShape[] {
	const sections = diff.split(/^(diff --git .*)\n/m);
	const byHeader = new Map<string, string>();
	for (let i = 1; i < sections.length; i += 2) {
		const header = sections[i];
		byHeader.set(header, `${byHeader.get(header) ?? ""}${header}\n${sections[i + 1]}`);
	}
	const patches = [...byHeader.values()];
	if (patches.length !== paths.length) throw new Error("diff shape: patch and path counts differ");
	return patches.map((patch, index) => {
		let added = 0;
		let removed = 0;
		let longestAddedLine = 0;
		let hunk = false;
		let previous = "";
		// Empty sides have no content line to carry git's missing-newline marker.
		let oldMissing = /^@@ -0,0 /m.test(patch);
		let newMissing = /^@@ -\d+(?:,\d+)? \+0,0 @@/m.test(patch);
		const binary = /^(GIT binary patch|Binary files .* differ)$/m.test(patch);
		const createdOrDeleted = /^(new|deleted) file mode /m.test(patch);
		for (const line of patch.split("\n")) {
			if (line.startsWith("diff --git ")) hunk = false;
			else if (line.startsWith("@@ ")) hunk = true;
			else if (hunk) {
				if (line.startsWith("+")) {
					added++;
					longestAddedLine = Math.max(longestAddedLine, [...line.slice(1).replace(/\r$/, "")].length);
				} else if (line.startsWith("-")) removed++;
				else if (line === "\\ No newline at end of file") {
					if (previous === "-" || previous === " ") oldMissing = true;
					if (previous === "+" || previous === " ") newMissing = true;
				}
			}
			previous = line[0];
		}
		return {
			path: paths[index],
			added: binary ? null : added,
			removed: binary ? null : removed,
			longestAddedLine: binary ? null : longestAddedLine,
			finalNewline:
				binary || createdOrDeleted ? "n/a" : oldMissing === newMissing ? "unchanged" : newMissing ? "lost" : "gained",
			lockfile: lockfiles.has(basename(paths[index])),
		};
	});
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The working tree, commits and uncommitted changes alike, against the branch point; a private index leaves the
 * worktree's alone. Every git call must succeed: a snapshot git could not take is reported, never read as "no change".
 */
export async function collectChange(
	wsPath: string,
	branchPoint: string,
	run: Run,
): Promise<{ ok: true; change: Change } | { ok: false; detail: string }> {
	const tmp = mkdtempSync(join(tmpdir(), "band-index-"));
	const index = join(tmp, "index");
	const git = async (args: string[], useIndex = true): Promise<string> => {
		const r = useIndex
			? await run("env", [`GIT_INDEX_FILE=${index}`, "git", "-C", wsPath, ...args], wsPath)
			: await run("git", ["-C", wsPath, ...args], wsPath);
		if (r.code !== 0) throw new Error(`git ${args.join(" ")}: exit ${r.code}: ${r.err.trim()}`);
		return r.out;
	};
	try {
		// Parent gitlinks omit working bytes; inspect initialized submodules with their own real indexes.
		await git(
			[
				"submodule",
				"foreach",
				"--quiet",
				"--recursive",
				'status=$(git status --porcelain --untracked-files=all --ignore-submodules=none) || exit; test -z "$status" || { printf "dirty initialized submodule: %s\\n" "$displaypath" >&2; exit 1; }',
			],
			false,
		);
		const head = (await git(["rev-parse", "--verify", "HEAD^{commit}"], false)).trim();
		await git(["read-tree", head]);
		await git(["add", "-A"]);
		// --no-renames: a file moved out of tasks/ must still show its tasks/ side.
		const patchArgs = [
			"diff",
			"--cached",
			"--no-renames",
			"--binary",
			"--unified=3",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--submodule=short",
			"--output-indicator-new=+",
			"--output-indicator-old=-",
			"--output-indicator-context= ",
		];
		const diff = await git([...patchArgs, branchPoint]);
		const diffStat = await git(["diff", "--cached", "--no-renames", "--stat", branchPoint]);
		// -z: paths exactly as stored, never git's quoted display form (é, newlines).
		const paths = (await git(["diff", "--cached", "--no-renames", "--name-only", "-z", branchPoint]))
			.split("\0")
			.filter(Boolean);
		const tree = (await git(["write-tree"])).trim();
		if ((await git(["rev-parse", "HEAD"], false)).trim() !== head) throw new Error("HEAD changed during snapshot");
		const uncommitted = await git([...patchArgs, head]);
		return {
			ok: true,
			change: {
				hasChange: paths.length > 0,
				diff,
				diffStat,
				paths,
				diffShape: diffShape(diff, paths),
				head,
				tree,
				uncommittedDigest: uncommitted ? sha(uncommitted) : null,
				touchesTasks: paths.some((p) => p === "tasks" || p.startsWith("tasks/")),
				digest: sha(`${diff}\0${paths.join("\0")}`),
			},
		};
	} catch (e) {
		return { ok: false, detail: (e as Error).message };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** Retains the exact private-index tree and its commit bindings before publishing local evidence. */
export async function captureArtifact(i: {
	a: Attempt;
	ws: Workspace;
	source: SourceId;
	startCommit: string;
	reviewBase: string;
	run: Run;
}): Promise<Result<{ subject: CodeSubject; change: Change }>> {
	try {
		const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
		if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(i.a.id)) throw new Error("invalid artifact attempt id");
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(i.source.project)) throw new Error("invalid portable repository identity");
		if (!objectId.test(i.startCommit) || !objectId.test(i.reviewBase))
			throw new Error("artifact requires full commit ids");
		const git = async (...args: string[]) => {
			const r = await i.run("git", ["-C", i.ws.path, ...args], i.ws.path);
			if (r.code !== 0) throw new Error(`git ${args.join(" ")}: exit ${r.code}: ${r.err.trim()}`);
			return r.out.trim();
		};
		for (const commit of [i.startCommit, i.reviewBase])
			if ((await git("cat-file", "-t", commit)) !== "commit") throw new Error("artifact requires commit objects");
		const captured = await collectChange(i.ws.path, i.reviewBase, i.run);
		if (!captured.ok) throw new Error(captured.detail);
		const change = captured.change;
		if (!objectId.test(change.head) || !objectId.test(change.tree)) throw new Error("invalid captured Git object id");
		if (change.uncommittedDigest === null && (await git("rev-parse", `${change.head}^{tree}`)) !== change.tree)
			throw new Error("clean commit tree differs from snapshot");
		const retainedRefs: string[] = [];
		for (const [role, object] of [
			["tree", change.tree],
			["head", change.head],
			["start", i.startCommit],
			["review", i.reviewBase],
		]) {
			const ref = `refs/band/artifacts/${i.a.id}/${change.tree}/${role}-${object}`;
			await git("check-ref-format", ref);
			const symbolic = await i.run("git", ["-C", i.ws.path, "symbolic-ref", "--quiet", "--no-recurse", ref], i.ws.path);
			if (symbolic.code === 0) throw new Error(`retained ref is symbolic: ${ref}`);
			if (symbolic.code !== 1) throw new Error(`retained ref unreadable: ${ref}: ${symbolic.err.trim()}`);
			const existing = await i.run("git", ["-C", i.ws.path, "rev-parse", "--verify", "--quiet", ref], i.ws.path);
			if (existing.code === 0) {
				if (existing.out.trim() !== object) throw new Error(`retained ref target mismatch: ${ref}`);
			} else if (existing.code === 1) await git("update-ref", "--no-deref", ref, object, "0".repeat(object.length));
			else throw new Error(`retained ref unreadable: ${ref}: ${existing.err.trim()}`);
			retainedRefs.push(ref);
		}
		const fields = {
			kind: "git" as const,
			attempt: i.a.id,
			repository: i.source.project,
			startCommit: i.startCommit,
			reviewBase: i.reviewBase,
			head: change.head,
			tree: change.tree,
			patchDigest: change.digest,
			dirtyDigest: change.uncommittedDigest,
		};
		const unsigned = { schema: 1, subject: fields, paths: change.paths, retainedRefs };
		const subject: CodeSubject = { ...fields, manifestDigest: sha(canonicalJson(unsigned)) };
		const manifestPath = join(i.a.dir, `artifact-${randomUUID()}.json`);
		const fd = openSync(manifestPath, "wx", 0o600);
		try {
			writeFileSync(fd, `${canonicalJson({ ...unsigned, subject })}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		const dir = openSync(i.a.dir, "r");
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
		i.a.log.append("artifact", { subject, manifestPath, retainedRefs });
		return { ok: true, value: { subject, change } };
	} catch (error) {
		return {
			ok: false,
			issues: [{ check: "artifact-unavailable", detail: (error as Error).message, attempt: i.a.id }],
		};
	}
}
