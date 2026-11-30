import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecordsUnavailable, bandRecords, recordsPath } from "../src/records.ts";
import { TASKS_BIN } from "./helpers/tasks-project.ts";
import { isolatedXdg, tmpDir } from "./helpers/tmp.ts";

interface Fixture {
	env: Record<string, string>;
	checkout: string;
	recordsRoot: string;
	registry: string;
}

function fixture(): Fixture {
	const xdg = isolatedXdg();
	const home = tmpDir("band-records-home-");
	mkdirSync(join(xdg.config, "tasks"), { recursive: true });
	mkdirSync(xdg.state, { recursive: true });
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		USER: "band-test",
		XDG_CONFIG_HOME: xdg.config,
		XDG_STATE_HOME: xdg.state,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.invalid",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.invalid",
	};
	const checkout = join(tmpDir("band-records-co-"), "co");
	mkdirSync(checkout);
	execFileSync("git", ["-C", checkout, "init", "-q", "-b", "main"], { env, stdio: "pipe" });
	return {
		env,
		checkout,
		recordsRoot: tmpDir("band-records-root-"),
		registry: join(xdg.config, "tasks", "projects.toml"),
	};
}

function paired(): Fixture & { records: string } {
	const f = fixture();
	execFileSync(TASKS_BIN, ["init", "--prefix", "zz", "--records", f.recordsRoot], {
		cwd: f.checkout,
		env: f.env,
		stdio: "pipe",
	});
	return { ...f, records: join(f.recordsRoot, "zz") };
}

describe("bandRecords", () => {
	it("returns the paired records directory", () => {
		const f = paired();
		expect(bandRecords(f.checkout, f.env)).toBe(realpathSync(f.records));
	});
	it("returns the realpath when the registered directory is a symlink", () => {
		const f = paired();
		const link = join(tmpDir("band-records-link-"), "link");
		symlinkSync(f.records, link);
		writeFileSync(f.registry, `[projects]\nzz = "${f.checkout}"\n\n[records]\nzz = "${link}"\n`);
		expect(bandRecords(f.checkout, f.env)).toBe(realpathSync(f.records));
	});
	it("names an unregistered checkout", () => {
		const f = fixture();
		writeFileSync(f.registry, "");
		const err = catchErr(() => bandRecords(f.checkout, f.env));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).message).toContain("band's records are unavailable:");
		expect((err as RecordsUnavailable).reason).toContain("not registered");
	});
	it("names an unpaired checkout", () => {
		const f = fixture();
		writeFileSync(f.registry, `[projects]\nzz = "${f.checkout}"\n`);
		const err = catchErr(() => bandRecords(f.checkout, f.env));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).reason).toContain("records_unpaired");
	});
	it("names a registered project that tasks where reports without a records directory", () => {
		const f = fixture();
		const bin = tmpDir("band-records-stub-");
		writeFileSync(join(bin, "tasks"), `#!/bin/sh\nprintf '%s\\n' '{"project":{"prefix":"zz"}}'\n`);
		chmodSync(join(bin, "tasks"), 0o755);
		const err = catchErr(() => bandRecords(f.checkout, { ...f.env, PATH: `${bin}:${f.env.PATH}` }));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).reason).toBe(`records_unpaired: ${f.checkout} has no records directory`);
	});
	it("names a paired directory that is absent", () => {
		const f = fixture();
		const gone = join(f.recordsRoot, "zz");
		writeFileSync(f.registry, `[projects]\nzz = "${f.checkout}"\n\n[records]\nzz = "${gone}"\n`);
		const err = catchErr(() => bandRecords(f.checkout, f.env));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).reason).toContain("not on this machine");
	});
	it("names a missing tasks binary", () => {
		const f = paired();
		const empty = tmpDir("band-records-nopath-");
		const err = catchErr(() => bandRecords(f.checkout, { ...f.env, PATH: empty }));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).reason).toContain("tasks");
	});
	it("treats a corrupt registry as an error, not unavailability", () => {
		const f = fixture();
		writeFileSync(f.registry, "garbage [[");
		const err = catchErr(() => bandRecords(f.checkout, f.env));
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(RecordsUnavailable);
	});
	it("ignores an ambient pretty format", () => {
		const f = paired();
		expect(bandRecords(f.checkout, { ...f.env, TASKS_FORMAT: "pretty" })).toBe(realpathSync(f.records));
		writeFileSync(f.registry, "");
		expect(() => bandRecords(f.checkout, { ...f.env, TASKS_FORMAT: "pretty" })).toThrow(RecordsUnavailable);
	});
});

describe("recordsPath", () => {
	it("joins a subpath that exists", () => {
		const f = paired();
		mkdirSync(join(f.records, "docs", "reports"), { recursive: true });
		expect(recordsPath(f.checkout, "docs/reports", f.env)).toBe(join(realpathSync(f.records), "docs/reports"));
	});
	it("names a missing subpath", () => {
		const f = paired();
		const err = catchErr(() => recordsPath(f.checkout, "docs/reports", f.env));
		expect(err).toBeInstanceOf(RecordsUnavailable);
		expect((err as RecordsUnavailable).reason).toContain("docs/reports");
	});
});

function catchErr(fn: () => unknown): unknown {
	try {
		fn();
	} catch (e) {
		return e;
	}
	throw new Error("expected a throw");
}
