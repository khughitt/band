import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as changes from "../src/adapters/tasks/change.ts";
import { collectChange } from "../src/adapters/tasks/change.ts";
import { createWorkspace, resolveAttemptBases } from "../src/adapters/tasks/workspace.ts";
import { createAttempt } from "../src/attempts.ts";
import { canonicalJson } from "../src/request.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { addSubmodule, makeProject } from "./helpers/tasks-project.ts";

async function ws() {
	const p = await makeProject();
	const run = runCommand(p.env);
	const r = await createWorkspace(p.root, "tst-c", "01J000000000000000000000CC", run, await freshBases(p.root, run));
	if (!r.ok) throw new Error(r.detail);
	return {
		p,
		run,
		ws: r.ws,
		git: (...a: string[]) => execFileSync("git", ["-C", r.ws.path, ...a], { env: p.env, stdio: "pipe" }),
	};
}

describe("collectChange", () => {
	it.each(["file-to-link", "link-to-file"])("aggregates the paired patches for %s", async (direction) => {
		const { run, ws: w, git } = await ws();
		const path = join(w.path, "changed");
		if (direction === "file-to-link") writeFileSync(path, "target\n");
		else symlinkSync("target", path);
		git("add", "-A");
		git("commit", "-qm", "test: seed file type");
		const point = git("rev-parse", "HEAD").toString().trim();
		rmSync(path);
		if (direction === "file-to-link") symlinkSync("target", path);
		else writeFileSync(path, "target\n");
		const result = await collectChange(w.path, point, run);
		expect(result).toMatchObject({
			ok: true,
			change: {
				paths: ["changed"],
				diffShape: [
					{ path: "changed", added: 1, removed: 1, longestAddedLine: 6, finalNewline: "n/a", lockfile: false },
				],
			},
		});
	});
	it("keeps newline facts unchanged for top insertions with diff.context=0", async () => {
		const { run, ws: w, git } = await ws();
		writeFileSync(join(w.path, "file.txt"), "old\n");
		git("add", "-A");
		git("commit", "-qm", "test: seed context");
		const point = git("rev-parse", "HEAD").toString().trim();
		git("config", "diff.context", "0");
		writeFileSync(join(w.path, "file.txt"), "inserted\nold\n");
		const result = await collectChange(w.path, point, run);
		expect(result).toMatchObject({
			ok: true,
			change: {
				diffShape: [{ path: "file.txt", added: 1, removed: 0, longestAddedLine: 8, finalNewline: "unchanged" }],
			},
		});
	});
	it("measures the canonical patch even with custom git diff display settings", async () => {
		const { run, ws: w, git } = await ws();
		git("config", "color.ui", "always");
		git("config", "diff.outputIndicatorNew", ">");
		git("config", "diff.outputIndicatorOld", "<");
		writeFileSync(join(w.path, "file.txt"), "hi\n");
		const result = await collectChange(w.path, w.branchPoint, run);
		expect(result).toMatchObject({
			ok: true,
			change: { diffShape: [{ path: "file.txt", added: 1, removed: 0, longestAddedLine: 2 }] },
		});
	});
	it("counts empty-file newline transitions and Unicode content without CRLF terminators", async () => {
		const { run, ws: w, git } = await ws();
		writeFileSync(join(w.path, "empty.txt"), "");
		writeFileSync(join(w.path, "full.txt"), "old\n");
		git("add", "-A");
		git("commit", "-qm", "test: seed empty files");
		const point = git("rev-parse", "HEAD").toString().trim();
		writeFileSync(join(w.path, "empty.txt"), "\u{1D11E}é\r\n");
		writeFileSync(join(w.path, "full.txt"), "");
		const result = await collectChange(w.path, point, run);
		expect(result).toMatchObject({
			ok: true,
			change: {
				diffShape: [
					{ path: "empty.txt", added: 1, removed: 0, longestAddedLine: 2, finalNewline: "gained" },
					{ path: "full.txt", added: 0, removed: 1, longestAddedLine: 0, finalNewline: "lost" },
				],
			},
		});
	});
	it("measures text hunks, EOF transitions and binary paths from the snapshot", async () => {
		const { run, ws: w, git } = await ws();
		const base: Record<string, string | Buffer> = {
			"lost.txt": "old\n",
			"gained.txt": "old",
			"neither.txt": "old",
			"context.txt": "old\nlast",
			"deleted.txt": "old\n",
			"mode.txt": "old\n",
			"binary.bin": Buffer.from([0, 1, 2]),
		};
		for (const [path, content] of Object.entries(base)) writeFileSync(join(w.path, path), content);
		git("add", "-A");
		git("commit", "-qm", "test: seed shapes");
		const point = git("rev-parse", "HEAD").toString().trim();
		for (const [path, content] of Object.entries({
			"lost.txt": "new",
			"gained.txt": "new\n",
			"neither.txt": "new",
			"context.txt": "new\nlast",
			"binary.bin": Buffer.from([0, 3, 4]),
			"new.txt": "new",
			"uv.lock": "+++content\né\n",
			"odd|\nname.txt": "hi\n",
		}))
			writeFileSync(join(w.path, path), content);
		git("rm", "deleted.txt");
		chmodSync(join(w.path, "mode.txt"), 0o755);
		const result = await collectChange(w.path, point, run);
		if (!result.ok) throw new Error(result.detail);
		expect(result.change.diffShape).toEqual([
			{ path: "binary.bin", added: null, removed: null, longestAddedLine: null, finalNewline: "n/a", lockfile: false },
			{ path: "context.txt", added: 1, removed: 1, longestAddedLine: 3, finalNewline: "unchanged", lockfile: false },
			{ path: "deleted.txt", added: 0, removed: 1, longestAddedLine: 0, finalNewline: "n/a", lockfile: false },
			{ path: "gained.txt", added: 1, removed: 1, longestAddedLine: 3, finalNewline: "gained", lockfile: false },
			{ path: "lost.txt", added: 1, removed: 1, longestAddedLine: 3, finalNewline: "lost", lockfile: false },
			{ path: "mode.txt", added: 0, removed: 0, longestAddedLine: 0, finalNewline: "unchanged", lockfile: false },
			{ path: "neither.txt", added: 1, removed: 1, longestAddedLine: 3, finalNewline: "unchanged", lockfile: false },
			{ path: "new.txt", added: 1, removed: 0, longestAddedLine: 3, finalNewline: "n/a", lockfile: false },
			{ path: "odd|\nname.txt", added: 1, removed: 0, longestAddedLine: 2, finalNewline: "n/a", lockfile: false },
			{ path: "uv.lock", added: 2, removed: 0, longestAddedLine: 10, finalNewline: "n/a", lockfile: true },
		]);
	});
	it.each(["tracked", "untracked", "nested"])(
		"rejects dirty initialized submodule %s contents alongside parent change",
		async (dirt) => {
			const p = await makeProject();
			addSubmodule(p, dirt === "nested");
			const run = runCommand(p.env);
			const made = await createWorkspace(
				p.root,
				"tst-c",
				"01J000000000000000000000CD",
				run,
				await freshBases(p.root, run),
			);
			if (!made.ok) throw new Error(made.detail);
			const w = made.ws;
			execFileSync(
				"git",
				["-C", w.path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"],
				{ env: p.env, stdio: "pipe" },
			);
			execFileSync("git", ["-C", w.path, "config", "submodule.module.ignore", "all"], { env: p.env });
			writeFileSync(join(w.path, "parent.txt"), "parent\n");
			writeFileSync(
				join(
					w.path,
					"module",
					dirt === "nested" ? "nested/file.txt" : dirt === "untracked" ? "untracked.txt" : "file.txt",
				),
				"dirty\n",
			);
			const result = await collectChange(w.path, w.branchPoint, run);
			expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("dirty initialized submodule") });
		},
	);
	it("preserves clean gitlink changes", async () => {
		const p = await makeProject();
		const source = addSubmodule(p);
		const run = runCommand(p.env);
		const made = await createWorkspace(
			p.root,
			"tst-c",
			"01J000000000000000000000CE",
			run,
			await freshBases(p.root, run),
		);
		if (!made.ok) throw new Error(made.detail);
		const w = made.ws;
		writeFileSync(join(source, "file.txt"), "new commit\n");
		execFileSync("git", ["-C", source, "commit", "-qam", "feat: submodule change"], { env: p.env });
		const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
		execFileSync("git", ["-C", w.path, "-c", "protocol.file.allow=always", "submodule", "update", "--init"], {
			env: p.env,
			stdio: "pipe",
		});
		execFileSync("git", ["-C", join(w.path, "module"), "fetch", "-q"], { env: p.env });
		execFileSync("git", ["-C", join(w.path, "module"), "checkout", "-q", head], { env: p.env });
		const result = await collectChange(w.path, w.branchPoint, run);
		expect(result).toMatchObject({ ok: true, change: { paths: ["module"], hasChange: true } });
		expect(result.ok && result.change.diff).toContain(`+Subproject commit ${head}`);
	});
	it("reports no change on a fresh worktree", async () => {
		const { run, ws: w } = await ws();
		const c = await collectChange(w.path, w.branchPoint, run);
		expect(c).toMatchObject({
			ok: true,
			change: {
				hasChange: false,
				touchesTasks: false,
				uncommittedDigest: null,
			},
		});
	});
	it("includes commits, uncommitted edits and untracked files, without touching the index", async () => {
		const { run, ws: w, git } = await ws();
		writeFileSync(join(w.path, "a.txt"), "committed\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "feat: a");
		writeFileSync(join(w.path, "b.txt"), "untracked\n");
		const r = await collectChange(w.path, w.branchPoint, run);
		if (!r.ok) throw new Error(r.detail);
		const c = r.change;
		expect(c.hasChange).toBe(true);
		expect(c.paths.sort()).toEqual(["a.txt", "b.txt"]);
		expect(c.uncommittedDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(execFileSync("git", ["-C", w.path, "status", "--porcelain"]).toString()).toBe("?? b.txt\n");
	});
	it("captures the working bytes while preserving an already-staged index", async () => {
		const { run, ws: w, git } = await ws();
		writeFileSync(join(w.path, "a.txt"), "base\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "feat: base");
		const point = git("rev-parse", "HEAD").toString().trim();
		writeFileSync(join(w.path, "a.txt"), "staged\n");
		git("add", "a.txt");
		writeFileSync(join(w.path, "a.txt"), "working\n");
		writeFileSync(join(w.path, "new.txt"), "untracked\n");
		const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
		const index = readFileSync(indexPath);
		const status = git("status", "--porcelain");
		const result = await collectChange(w.path, point, run);
		if (!result.ok) throw new Error(result.detail);
		expect(result.change.paths.sort()).toEqual(["a.txt", "new.txt"]);
		expect(result.change.diff).toContain("-base\n+working\n");
		expect(result.change.diff).toContain("+untracked\n");
		expect(readFileSync(indexPath)).toEqual(index);
		expect(git("status", "--porcelain")).toEqual(status);
	});

	it("flags a change under tasks/ as a breach", async () => {
		const { run, ws: w } = await ws();
		mkdirSync(join(w.path, "tasks"), { recursive: true });
		writeFileSync(join(w.path, "tasks", "tst-c.md"), "edited");
		expect(await collectChange(w.path, w.branchPoint, run)).toMatchObject({
			ok: true,
			change: { touchesTasks: true },
		});
	});
	it("reads non-ASCII and newline-containing paths exactly, so a tasks/ change cannot hide behind quoting", async () => {
		const { run, ws: w } = await ws();
		mkdirSync(join(w.path, "tasks"), { recursive: true });
		writeFileSync(join(w.path, "tasks", "é.md"), "x");
		writeFileSync(join(w.path, "odd\nname.txt"), "y");
		const r = await collectChange(w.path, w.branchPoint, run);
		expect(r).toMatchObject({ ok: true, change: { touchesTasks: true } });
		expect(r.ok && r.change.paths.sort()).toEqual(["odd\nname.txt", "tasks/é.md"]);
	});
	it("sees both sides of a file moved out of tasks/", async () => {
		const { run, ws: w, git } = await ws();
		mkdirSync(join(w.path, "tasks"), { recursive: true });
		writeFileSync(join(w.path, "tasks", "t.md"), "record");
		git("add", "tasks/t.md");
		git("commit", "-q", "-m", "chore: seed");
		const point = execFileSync("git", ["-C", w.path, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim();
		mkdirSync(join(w.path, "notes"));
		git("mv", "tasks/t.md", "notes/t.md");
		const r = await collectChange(w.path, point, run);
		expect(r).toMatchObject({ ok: true, change: { touchesTasks: true } });
		expect(r.ok && r.change.paths.sort()).toEqual(["notes/t.md", "tasks/t.md"]);
	});
	it("reports a snapshot git cannot take instead of claiming no change", async () => {
		const { run, ws: w } = await ws();
		writeFileSync(join(w.path, "edited.txt"), "x");
		mkdirSync(join(w.path, "nested"));
		execFileSync("git", ["init", "-q", join(w.path, "nested")]);
		writeFileSync(join(w.path, "nested", "f"), "y");
		const r = await collectChange(w.path, w.branchPoint, run);
		expect(r.ok).toBe(false);
		expect(!r.ok && r.detail).toMatch(/^git add -A: exit/);
	});
	it("gives equal digests to equal trees and different digests after a change", async () => {
		const { run, ws: w } = await ws();
		writeFileSync(join(w.path, "a.txt"), "1");
		const one = await collectChange(w.path, w.branchPoint, run);
		const two = await collectChange(w.path, w.branchPoint, run);
		writeFileSync(join(w.path, "a.txt"), "2");
		const three = await collectChange(w.path, w.branchPoint, run);
		if (!one.ok || !two.ok || !three.ok) throw new Error("snapshot failed");
		expect(one.change.digest).toBe(two.change.digest);
		expect(three.change.digest).not.toBe(one.change.digest);
	});
});

describe("captureArtifact", () => {
	it.each(["matching symbolic", "dangling symbolic", "mismatched direct"])(
		"refuses a %s retention collision without changing its target or real index",
		async (collision) => {
			const { p, run, ws: w, git } = await ws();
			git("commit", "--allow-empty", "-qm", "test: distinct artifact head");
			const head = git("rev-parse", "HEAD").toString().trim();
			writeFileSync(join(w.path, "output.txt"), "staged\n");
			git("add", "output.txt");
			writeFileSync(join(w.path, "output.txt"), "working\n");
			const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
			const indexBefore = readFileSync(indexPath);
			const snapshot = await collectChange(w.path, w.branchPoint, run);
			if (!snapshot.ok) throw new Error(snapshot.detail);
			const a = createAttempt(join(p.env.HOME, "attempts"), {});
			const ref = `refs/band/artifacts/${a.id}/${snapshot.change.tree}/head-${head}`;
			const target = "refs/heads/outside-retention";
			if (collision === "mismatched direct") git("update-ref", ref, w.branchPoint);
			else {
				if (collision === "matching symbolic") git("update-ref", target, head);
				git("symbolic-ref", ref, target);
			}
			try {
				const result = await changes.captureArtifact({
					a,
					ws: w,
					source: { kind: "tasks", project: "tst", ref: "tst-c" },
					startCommit: w.branchPoint,
					reviewBase: w.branchPoint,
					run,
				});
				const external = await run("git", ["-C", w.path, "rev-parse", "--verify", "--quiet", target], w.path);
				if (collision === "matching symbolic") expect(external.out.trim()).toBe(head);
				else expect(external.code).toBe(1);
				expect(readFileSync(indexPath)).toEqual(indexBefore);
				expect(result).toMatchObject({
					ok: false,
					issues: [
						{
							check: "artifact-unavailable",
							detail: expect.stringContaining(collision === "mismatched direct" ? "target mismatch" : "symbolic"),
							attempt: a.id,
						},
					],
				});
				expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
				if (collision === "mismatched direct") expect(git("rev-parse", ref).toString().trim()).toBe(w.branchPoint);
				else expect(git("symbolic-ref", "--no-recurse", ref).toString().trim()).toBe(target);
			} finally {
				a.lock.release();
			}
		},
	);
	it("preserves a direct ref that appears during compare-and-swap creation", async () => {
		const { p, run, ws: w, git } = await ws();
		git("commit", "--allow-empty", "-qm", "test: distinct artifact head");
		const head = git("rev-parse", "HEAD").toString().trim();
		const tree = git("rev-parse", "HEAD^{tree}").toString().trim();
		const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
		const indexBefore = readFileSync(indexPath);
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		const ref = `refs/band/artifacts/${a.id}/${tree}/head-${head}`;
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: w.branchPoint,
				reviewBase: w.branchPoint,
				run: async (cmd, args, cwd) => {
					if (args.includes("update-ref") && args.includes(ref)) git("update-ref", ref, w.branchPoint);
					return run(cmd, args, cwd);
				},
			});
			expect(result.ok).toBe(false);
			expect(git("rev-parse", ref).toString().trim()).toBe(w.branchPoint);
			expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
			expect(readFileSync(indexPath)).toEqual(indexBefore);
		} finally {
			a.lock.release();
		}
	});
	it("does not dereference a dangling symbolic ref introduced at creation", async () => {
		const { p, run, ws: w, git } = await ws();
		const head = git("rev-parse", "HEAD").toString().trim();
		const tree = git("rev-parse", "HEAD^{tree}").toString().trim();
		const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
		const indexBefore = readFileSync(indexPath);
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		const ref = `refs/band/artifacts/${a.id}/${tree}/head-${head}`;
		const target = "refs/heads/outside-retention";
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: w.branchPoint,
				reviewBase: w.branchPoint,
				run: async (cmd, args, cwd) => {
					if (args.includes("update-ref") && args.includes(ref)) git("symbolic-ref", ref, target);
					return run(cmd, args, cwd);
				},
			});
			expect((await run("git", ["-C", w.path, "rev-parse", "--verify", "--quiet", target], w.path)).code).toBe(1);
			expect(readFileSync(indexPath)).toEqual(indexBefore);
			if (result.ok) {
				expect((await run("git", ["-C", w.path, "symbolic-ref", "--quiet", ref], w.path)).code).toBe(1);
				expect(git("rev-parse", ref).toString().trim()).toBe(head);
			} else expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
		} finally {
			a.lock.release();
		}
	});
	it("refuses an unreadable symbolic-ref check without publishing artifact evidence", async () => {
		const { p, run, ws: w, git } = await ws();
		const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
		const indexBefore = readFileSync(indexPath);
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: w.branchPoint,
				reviewBase: w.branchPoint,
				run: async (cmd, args, cwd) =>
					args.includes("symbolic-ref") ? { code: 128, out: "", err: "ref database unreadable" } : run(cmd, args, cwd),
			});
			expect(result).toMatchObject({
				ok: false,
				issues: [
					{ check: "artifact-unavailable", detail: expect.stringContaining("ref database unreadable"), attempt: a.id },
				],
			});
			expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
			expect(git("for-each-ref", "--format=%(refname)", `refs/band/artifacts/${a.id}`).toString()).toBe("");
			expect(readFileSync(indexPath)).toEqual(indexBefore);
		} finally {
			a.lock.release();
		}
	});

	it("refuses tag objects where an immutable commit identity is required", async () => {
		const { p, run, ws: w, git } = await ws();
		git("tag", "-a", "-m", "not a commit object", "input-tag");
		const tagObject = git("rev-parse", "input-tag").toString().trim();
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: tagObject,
				reviewBase: w.branchPoint,
				run,
			});
			expect(result.ok).toBe(false);
			expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
		} finally {
			a.lock.release();
		}
	});

	it("retains complete working bytes and portable manifest without changing the staged index", async () => {
		const { p, run, ws: w, git } = await ws();
		writeFileSync(join(w.path, ".gitignore"), ".env\n");
		writeFileSync(join(w.path, "tracked.txt"), "base\n");
		git("add", "-A");
		git("commit", "-qm", "test: seed artifact");
		const start = git("rev-parse", "HEAD").toString().trim();
		writeFileSync(join(w.path, "tracked.txt"), "staged\n");
		git("add", "tracked.txt");
		writeFileSync(join(w.path, "tracked.txt"), "working\n");
		writeFileSync(join(w.path, "odd\nname.bin"), Buffer.from([0, 5, 255]));
		writeFileSync(join(w.path, ".env"), "FAKE_KEY=fake-credential\n");
		const indexPath = git("rev-parse", "--git-path", "index").toString().trim();
		const indexBefore = readFileSync(indexPath);
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: start,
				reviewBase: start,
				run,
			});
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error(JSON.stringify(result.issues));
			const { subject, change } = result.value;
			expect(change.tree).toBe(subject.tree);
			expect(change.paths).toEqual(["odd\nname.bin", "tracked.txt"]);
			expect(git("show", `${subject.tree}:tracked.txt`).toString()).toBe("working\n");
			expect(git("show", `${subject.tree}:odd\nname.bin`)).toEqual(Buffer.from([0, 5, 255]));
			expect(readFileSync(indexPath)).toEqual(indexBefore);
			const event = a.log.read().events.findLast((e) => e.type === "artifact");
			expect(event?.subject).toEqual(subject);
			const manifestText = readFileSync(event?.manifestPath as string, "utf8");
			expect(manifestText).not.toContain(p.root);
			expect(manifestText).not.toContain("fake-credential");
			const manifest = JSON.parse(manifestText);
			expect(manifest.paths).toEqual(change.paths);
			expect(manifest.retainedRefs).toEqual(event?.retainedRefs);
			const { manifestDigest: _digest, ...fields } = manifest.subject;
			manifest.subject = fields;
			expect(createHash("sha256").update(canonicalJson(manifest)).digest("hex")).toBe(subject.manifestDigest);
			git("reset", "--hard", "-q", start);
			git("clean", "-fdq");
			git("reflog", "expire", "--expire=now", "--all");
			git("gc", "--prune=now");
			expect(git("cat-file", "-t", subject.tree).toString().trim()).toBe("tree");
			expect(git("show", `${subject.tree}:tracked.txt`).toString()).toBe("working\n");
		} finally {
			a.lock.release();
		}
	});
	it("reviews inherited defects and repair together and rebinds an unchanged tree at a new HEAD", async () => {
		const { p, run, ws: w, git } = await ws();
		const reviewBase = w.branchPoint;
		writeFileSync(join(w.path, "inherited.txt"), "defect\n");
		git("add", "-A");
		git("commit", "-qm", "test: inherited defect");
		const startCommit = git("rev-parse", "HEAD").toString().trim();
		writeFileSync(join(w.path, "repair.txt"), "repair\n");
		git("add", "-A");
		git("commit", "-qm", "test: repair");
		const expectedTree = git("write-tree").toString().trim();
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		try {
			const input = { a, ws: w, source: { kind: "tasks", project: "tst", ref: "tst-c" }, startCommit, reviewBase, run };
			const first = await changes.captureArtifact(input);
			git("commit", "--allow-empty", "-qm", "test: new head");
			const second = await changes.captureArtifact(input);
			if (!first.ok || !second.ok) throw new Error("capture failed");
			expect(first.value.change.tree).toBe(expectedTree);
			expect(first.value.change.paths).toEqual(["inherited.txt", "repair.txt"]);
			expect(first.value.change.diff).toContain("+defect");
			expect(second.value.subject.tree).toBe(first.value.subject.tree);
			expect(second.value.subject.head).not.toBe(first.value.subject.head);
			expect(second.value.subject.manifestDigest).not.toBe(first.value.subject.manifestDigest);
			git("switch", "--detach", reviewBase);
			git("branch", "-D", w.branch);
			git("reflog", "expire", "--expire=now", "--all");
			git("gc", "--prune=now");
			for (const object of [startCommit, first.value.subject.head, second.value.subject.head, expectedTree])
				expect(git("cat-file", "-e", object).length).toBe(0);
		} finally {
			a.lock.release();
		}
	});
	it("returns unavailable evidence when retention fails and publishes no artifact", async () => {
		const { p, run, ws: w } = await ws();
		writeFileSync(join(w.path, "new.txt"), "new\n");
		const a = createAttempt(join(p.env.HOME, "attempts"), {});
		try {
			const result = await changes.captureArtifact({
				a,
				ws: w,
				source: { kind: "tasks", project: "tst", ref: "tst-c" },
				startCommit: w.branchPoint,
				reviewBase: w.branchPoint,
				run: async (cmd, args, cwd) =>
					args.includes("update-ref") ? { code: 1, out: "", err: "retention refused" } : run(cmd, args, cwd),
			});
			expect(result).toMatchObject({
				ok: false,
				issues: [
					{ check: "artifact-unavailable", detail: expect.stringContaining("retention refused"), attempt: a.id },
				],
			});
			expect(a.log.read().events.some((e) => e.type === "artifact")).toBe(false);
		} finally {
			a.lock.release();
		}
	});
});

async function freshBases(root: string, run: import("../src/tasks-cli.ts").Run) {
	const r = await resolveAttemptBases(root, null, null, run);
	if (!r.ok) throw new Error(r.issues.map((i) => i.detail).join("; "));
	return r.value;
}
