import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectChange } from "../src/adapters/tasks/change.ts";
import * as captures from "../src/capture.ts";
import { sealReviewPacket } from "../src/review.ts";
import { prepareReviewSnapshot } from "../src/runtime/index.ts";
import snapshotRead from "../src/runtime/snapshot-read.ts";
import { runCommand } from "../src/tasks-cli.ts";
import { sha } from "./helpers/review-route.ts";
import { makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const signal = new AbortController().signal;
const prompt = {
	agentsMd: "# inert guide",
	goal: "fixture",
	acceptance: ["read unchanged helper"],
	diff: "deleted old.txt",
	diffShape: [],
	checkLog: "",
	rubric: "# review",
	status: { worker: "completed", checks: "passed", uncommitted: true } as const,
};

async function fixture() {
	const project = await makeProject();
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: project.root, env: project.env, encoding: "utf8" }).trim();
	const path = (...parts: string[]) => join(project.root, ...parts);
	const write = (name: string, content: string | Buffer) => writeFileSync(path(name), content);
	const out = tmpDir("band-read-snapshot-");
	const snapshot = (tree: string) => prepareReviewSnapshot(project.root, tree, out, signal);
	return { project, git, path, write, out, snapshot };
}

describe("pinned readable review snapshot", () => {
	it("exports the captured tree, alias bytes, and inert executable and binary files", async () => {
		const f = await fixture();
		mkdirSync(f.path("opaque"));
		f.write(".gitmodules", '[submodule "opaque"]\n\tpath = opaque\n\turl = ./opaque.git\n');
		const subCommit = f.git("rev-parse", "HEAD");
		f.git("update-index", "--add", "--cacheinfo", `160000,${subCommit},opaque`);
		f.write("old.txt", "removed\n");
		f.write("helper.ts", "export const answer = 42;\n");
		f.write("copy.ts", "export const answer = 42;\n");
		f.write("line\nbreak.txt", "two names across output lines\n");
		f.write("data.bin", Buffer.from([0, 0xff, 42]));
		mkdirSync(f.path("nested"));
		symlinkSync("../helper.ts", f.path("nested", "alias"));
		symlinkSync("nested/alias", f.path("link"));
		f.write("execute", "#!/bin/false\n");
		chmodSync(f.path("execute"), 0o755);
		f.git("add", "-A");
		f.git("commit", "-qm", "fixture tree");
		const base = f.git("rev-parse", "HEAD");
		unlinkSync(f.path("old.txt"));
		f.write("staged.txt", "staged\n");
		f.git("add", "staged.txt");
		f.write("dirty.txt", "captured workspace bytes\n");
		const captured = await collectChange(f.project.root, base, runCommand(f.project.env));
		if (!captured.ok) throw new Error(captured.detail);
		f.write("dirty.txt", "later mutation\n");
		const snapshot = await f.snapshot(captured.change.tree);
		if (!snapshot.ok) throw new Error(snapshot.detail);
		const { root, manifestPath, digest, indexText } = snapshot.value;
		expect(sha(indexText)).toBe(digest);
		expect(readFileSync(manifestPath, "utf8")).toBe(indexText);
		const index = JSON.parse(indexText);
		expect(index).toMatchObject({ schema: 1, tree: captured.change.tree });
		const entries = new Map<
			string,
			{ path: string; mode: string; readPath?: string; sha256?: string; target?: string; commit?: string }
		>(index.entries.map((entry: { path: string }) => [entry.path, entry]));
		expect([...entries.keys()]).toEqual(
			[...entries.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
		);
		expect(entries.has("old.txt")).toBe(false);
		expect(entries.has("line\nbreak.txt")).toBe(true);
		expect(entries.get("opaque")).toEqual({ path: "opaque", mode: "160000", commit: subCommit });
		const helper = entries.get("helper.ts")?.readPath;
		expect(helper).toMatch(/^files\/[a-f0-9]+\.txt$/);
		expect(entries.get("copy.ts")?.readPath).toBe(helper);
		expect(entries.get("link")).toMatchObject({ mode: "120000", target: "nested/alias", readPath: helper });
		expect(entries.get("nested/alias")).toMatchObject({ target: "../helper.ts", readPath: helper });
		const read = (logical: string) => readFileSync(join(root, entries.get(logical)?.readPath ?? ""));
		expect(read("dirty.txt").toString()).toBe("captured workspace bytes\n");
		expect(read("staged.txt").toString()).toBe("staged\n");
		expect(read("data.bin")).toEqual(Buffer.from([0, 0xff, 42]));
		expect(entries.get("data.bin")?.sha256).toBe(sha(read("data.bin")));
		expect(read("link").toString()).toBe("export const answer = 42;\n");
		expect(entries.get("execute")?.mode).toBe("100755");
		expect(lstatSync(join(root, entries.get("execute")?.readPath ?? "")).mode & 0o333).toBe(0);
		expect(readdirSync(root)).toEqual(["files"]);
		for (const file of readdirSync(join(root, "files")))
			expect(lstatSync(join(root, "files", file)).isFile()).toBe(true);
		const sealed = sealReviewPacket(prompt, snapshot.value, Buffer.from("# review"), null, 100_000);
		expect(sealed.ok).toBe(true);
		if (sealed.ok) {
			expect(sealed.value.digest).toBe(sha(sealed.value.bytes));
			expect(sealed.value.rubricDigest).toBe(sha("# review"));
			expect(sealed.value.profileDigest).toBeNull();
			expect(sealed.value.bytes.toString()).toContain("Pass the indexed read path to your file-read tool.");
			expect(sealed.value.bytes.toString()).toContain("# test project");
			expect(sealed.value.bytes.toString()).not.toContain("# inert guide");
			expect(sealed.value.bytes.toString()).not.toContain(root);
		}
		expect(sealReviewPacket(prompt, snapshot.value, Buffer.from("# review"), null, 10)).toMatchObject({
			ok: false,
			check: "review-snapshot-refused",
		});
		expect(sealReviewPacket(prompt, snapshot.value, Buffer.from("mismatch"), null, 100_000).ok).toBe(false);
	});
	it.each(["/absolute", "../../outside", "missing", "cycle", "AGENTS.md/../justfile", "."])(
		"refuses link target %s without publishing a partial snapshot",
		async (target) => {
			const f = await fixture();
			symlinkSync(target, f.path("cycle"));
			f.git("add", "cycle");
			expect(await f.snapshot(f.git("write-tree"))).toMatchObject({ ok: false, check: "review-snapshot-refused" });
			expect(readdirSync(f.out)).toEqual([]);
		},
	);
	it("refuses malformed Git names, absent trees and output inside the source", async () => {
		const f = await fixture();
		const tree = f.git("rev-parse", "HEAD^{tree}");
		expect(await prepareReviewSnapshot(f.project.root, tree, f.project.root, signal)).toMatchObject({ ok: false });
		expect(await f.snapshot("a".repeat(tree.length))).toMatchObject({ ok: false });
		f.write("ambiguous\\path", "file");
		f.git("add", "-A");
		expect(await f.snapshot(f.git("write-tree"))).toMatchObject({ ok: false });
		expect(existsSync(join(f.out, "review-snapshot.json"))).toBe(false);
	});
});

describe("the indexed read extension", () => {
	it("reads exact relative text paths and refuses binary, modified and out-of-snapshot targets", async () => {
		const f = await fixture();
		f.write("text.txt", "a\n\nc\n");
		f.write("binary.dat", Buffer.from([0xff, 0]));
		f.git("add", "-A");
		const result = await f.snapshot(f.git("write-tree"));
		if (!result.ok) throw new Error(result.detail);
		const { root, manifestPath, indexText } = result.value;
		const entries = JSON.parse(indexText).entries;
		const text = entries.find((entry: { path: string }) => entry.path === "text.txt").readPath as string;
		const binary = entries.find((entry: { path: string }) => entry.path === "binary.dat").readPath as string;
		const actions: Parameters<Parameters<typeof snapshotRead>[0]["registerTool"]>[0][] = [];
		const prior = process.cwd();
		const priorRoot = process.env.BAND_REVIEW_SNAPSHOT_ROOT;
		const priorManifest = process.env.BAND_REVIEW_SNAPSHOT_MANIFEST;
		try {
			process.chdir(root);
			process.env.BAND_REVIEW_SNAPSHOT_ROOT = root;
			process.env.BAND_REVIEW_SNAPSHOT_MANIFEST = manifestPath;
			snapshotRead({
				registerTool: (action) => actions.push(action),
				on: () => {},
				getActiveTools: () => ["snapshot_read"],
			});
		} finally {
			process.chdir(prior);
			if (priorRoot === undefined) Reflect.deleteProperty(process.env, "BAND_REVIEW_SNAPSHOT_ROOT");
			else process.env.BAND_REVIEW_SNAPSHOT_ROOT = priorRoot;
			if (priorManifest === undefined) Reflect.deleteProperty(process.env, "BAND_REVIEW_SNAPSHOT_MANIFEST");
			else process.env.BAND_REVIEW_SNAPSHOT_MANIFEST = priorManifest;
		}
		expect(actions.map((action) => action.name)).toEqual(["snapshot_read"]);
		const read = async (params: object) =>
			(await actions[0].execute("call", params, signal, undefined, undefined)).content[0].text;
		expect(await read({ file_path: text, offset: 2, limit: 2 })).toBe("\nc");
		expect(await read({ file_path: text, offset: 4 })).toBe("");
		await expect(read({ file_path: binary })).rejects.toThrow(/unsupported text/i);
		for (const file_path of ["/tmp/canary", "../canary", `./${text}`, "files/elsewhere.data", "files/elsewhere.txt"])
			await expect(read({ file_path })).rejects.toThrow(/indexed/i);
		await expect(read({ file_path: text, offset: 0 })).rejects.toThrow(/offset/i);
		chmodSync(join(root, "files"), 0o700);
		unlinkSync(join(root, text));
		symlinkSync(f.path("text.txt"), join(root, text));
		chmodSync(join(root, "files"), 0o500);
		await expect(read({ file_path: text })).rejects.toThrow(/snapshot/i);
	});
});

it("refuses snapshot publication under a replaceable output directory", async () => {
	const f = await fixture();
	chmodSync(f.out, 0o777);
	try {
		expect(await f.snapshot(f.git("rev-parse", "HEAD^{tree}"))).toMatchObject({
			ok: false,
			check: "review-snapshot-refused",
		});
	} finally {
		chmodSync(f.out, 0o700);
	}
});

it("streams ordinary binary objects without buffering them through the text capture helper", async () => {
	const f = await fixture();
	const bytes = Buffer.alloc(6 * 1024 * 1024, 0xff);
	f.write("large.bin", bytes);
	f.git("add", "-A");
	const capture = captures.captureCommand;
	const spy = vi.spyOn(captures, "captureCommand").mockImplementation((...args) => {
		if (args[1].includes("blob")) throw new Error("binary data must not be buffered and decoded as command text");
		return capture(...args);
	});
	try {
		const result = await f.snapshot(f.git("write-tree"));
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) throw new Error(result.detail);
		const entry = JSON.parse(result.value.indexText).entries.find((e: { path: string }) => e.path === "large.bin");
		expect(readFileSync(join(result.value.root, entry.readPath))).toEqual(bytes);
	} finally {
		spy.mockRestore();
	}
});
