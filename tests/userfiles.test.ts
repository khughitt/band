import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changedFiles, digestFiles, watchedFiles } from "../src/userfiles.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("user files", () => {
	it("watches git, tasks, band and pi-home paths under the given env", () => {
		const w = watchedFiles({ HOME: "/h", XDG_CONFIG_HOME: "/c" });
		expect(w).toEqual([
			"/h/.gitconfig",
			"/c/git/config",
			"/c/tasks/projects.toml",
			"/c/tasks/config.toml",
			"/c/band/policy.toml",
			"/h/.pi/agent",
		]);
	});
	it("detects a changed file, a new file, and a changed directory entry", () => {
		const d = tmpDir();
		const f = join(d, "f");
		const dir = join(d, "dir");
		mkdirSync(dir);
		writeFileSync(f, "1");
		writeFileSync(join(d, "target"), "t1");
		symlinkSync(join(d, "target"), join(dir, "AGENTS.md"));
		const paths = [f, join(d, "absent"), dir];
		const before = digestFiles(paths);
		writeFileSync(f, "2");
		writeFileSync(join(d, "absent"), "now");
		writeFileSync(join(d, "target"), "t2");
		expect(changedFiles(before, digestFiles(paths)).sort()).toEqual([dir, join(d, "absent"), f].sort());
	});
	it("detects edits to an existing nested file", () => {
		const d = tmpDir();
		const agent = join(d, "agent");
		const extensions = join(agent, "extensions");
		mkdirSync(extensions, { recursive: true });
		const file = join(extensions, "example.ts");
		writeFileSync(file, "before");
		const before = digestFiles([agent]);
		writeFileSync(file, "after");
		expect(changedFiles(before, digestFiles([agent]))).toEqual([agent]);
	});
	it("excludes only the watched root sessions directory", () => {
		const d = tmpDir();
		const agent = join(d, "agent");
		const rootSession = join(agent, "sessions");
		const nestedSessions = join(agent, "extensions", "sessions");
		mkdirSync(rootSession, { recursive: true });
		mkdirSync(nestedSessions, { recursive: true });
		const rootFile = join(rootSession, "run.jsonl");
		const nestedFile = join(nestedSessions, "config.json");
		writeFileSync(rootFile, "before");
		writeFileSync(nestedFile, "before");
		const before = digestFiles([agent]);
		writeFileSync(rootFile, "ignored");
		expect(changedFiles(before, digestFiles([agent]))).toEqual([]);
		writeFileSync(nestedFile, "included");
		expect(changedFiles(before, digestFiles([agent]))).toEqual([agent]);
	});
	it("throws on ancestor directory symlink cycles", () => {
		const d = tmpDir();
		const agent = join(d, "agent");
		mkdirSync(agent);
		symlinkSync(agent, join(agent, "loop"), "dir");
		expect(() => digestFiles([agent])).toThrow(/cycle/i);
	});
	it("allows repeated links to a non-cyclic directory target", () => {
		const d = tmpDir();
		const agent = join(d, "agent");
		const target = join(d, "target");
		mkdirSync(agent);
		mkdirSync(target);
		writeFileSync(join(target, "config.json"), "config");
		symlinkSync(target, join(agent, "one"), "dir");
		symlinkSync(target, join(agent, "two"), "dir");
		expect(digestFiles([agent])[agent]).not.toBeNull();
	});
});
