import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { tryLock } from "../src/lock.ts";
import { tryItemLock } from "../src/resolution-store.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("tryLock", () => {
	it("does not pass parent variables to flock", () => {
		const dir = tmpDir();
		const capture = join(dir, "captured-env");
		const wrapper = join(dir, "flock");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nprintf '%s' "\${BAND_TEST_SECRET-unset}" > '${capture}'\nexec /usr/bin/flock "$@"\n`,
		);
		chmodSync(wrapper, 0o755);
		vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
		vi.stubEnv("BAND_TEST_SECRET", "must-not-reach-flock");
		try {
			const lock = tryLock(join(dir, "lock"));
			lock?.release();
			expect(readFileSync(capture, "utf8")).toBe("unset");
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("is exclusive while held and free after release", () => {
		const path = join(tmpDir(), "lock");
		const a = tryLock(path);
		expect(a).not.toBeNull();
		expect(tryLock(path)).toBeNull();
		a?.release();
		const b = tryLock(path);
		expect(b).not.toBeNull();
		b?.release();
	});
	it("excludes other processes while held, and a child started meanwhile does not keep it", async () => {
		const path = join(tmpDir(), "lock");
		const a = tryLock(path);
		let child: ReturnType<typeof spawn> | undefined;
		try {
			const held = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "75", path, "true"]);
			expect(held.status).toBe(75);
			child = spawn("sleep", ["30"], { stdio: "inherit" });
			a?.release();
			const free = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "75", path, "true"]);
			expect(free.status).toBe(0);
		} finally {
			a?.release();
			if (child && child.exitCode === null) {
				child.kill();
				await once(child, "close");
			}
		}
	});
});

const syncs = vi.hoisted(() => [] as string[]);
const syncFailure = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		fsyncSync(fd: number) {
			const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
			syncs.push(path);
			if (path === syncFailure.path) throw new Error("directory fsync failed");
			fs.fsyncSync(fd);
		},
	};
});

describe("durable attempt creation", () => {
	it("persists the created log before directory entries all the way to the existing parent", () => {
		const parent = tmpDir();
		const root = join(parent, "nested", "attempts");
		syncs.length = 0;
		const a = createAttempt(root, {});
		try {
			expect(syncs.slice(0, 6)).toEqual([a.log.path, a.log.path, a.dir, root, join(parent, "nested"), parent]);
			expect(syncs.at(-1)).toBe("/");
		} finally {
			a.lock.release();
		}
	});
});

describe("durable item-first store bootstrap", () => {
	it("syncs new item-lock ancestors through their existing container before creating the replacement", () => {
		const existing = tmpDir();
		const root = join(existing, "nested", "band", "attempts");
		const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
		syncs.length = 0;
		const item = tryItemLock(root, source);
		if (!item) throw new Error("fixture item lock unavailable");
		try {
			const attempt = createAttempt(root, { project: source.project, item: { source: source.kind, ref: source.ref } });
			try {
				expect(syncs.slice(0, 4)).toEqual([
					join(existing, "nested", "band", "item-locks"),
					join(existing, "nested", "band"),
					join(existing, "nested"),
					existing,
				]);
				expect(syncs.indexOf(attempt.log.path)).toBeGreaterThan(syncs.indexOf(existing));
				expect(syncs.at(-1)).toBe("/");
			} finally {
				attempt.lock.release();
			}
		} finally {
			item.release();
		}
	});
	it("refuses item-first bootstrap when syncing the containing existing directory fails", () => {
		const existing = tmpDir();
		const root = join(existing, "nested", "band", "attempts");
		syncFailure.path = existing;
		const held: { item: ReturnType<typeof tryItemLock> } = { item: null };
		try {
			expect(() => {
				held.item = tryItemLock(root, { kind: "tasks", project: "tst", ref: "tst-abcdef" });
			}).toThrow("directory fsync failed");
		} finally {
			syncFailure.path = null;
			held.item?.release();
		}
	});
});

describe("durable bootstrap after another initializer", () => {
	it("retries the ancestor barrier after fsync failure even though the hierarchy is visible", () => {
		const existing = tmpDir();
		const root = join(existing, "nested", "band", "attempts");
		const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
		const held: { item: ReturnType<typeof tryItemLock> } = { item: null };
		try {
			syncFailure.path = existing;
			expect(() => {
				held.item = tryItemLock(root, source);
			}).toThrow("directory fsync failed");
			syncFailure.path = null;
			syncs.length = 0;
			held.item = tryItemLock(root, source);
			expect(held.item).not.toBeNull();
			const attempt = createAttempt(root, {});
			try {
				expect(syncs).toContain(existing);
				expect(syncs.indexOf(existing)).toBeLessThan(syncs.indexOf(attempt.log.path));
			} finally {
				attempt.lock.release();
			}
		} finally {
			syncFailure.path = null;
			held.item?.release();
		}
	});
	it("establishes its own ancestor barrier while a concurrent creator is paused before that sync", async () => {
		const existing = tmpDir();
		const root = join(existing, "nested", "band", "attempts");
		const source = { kind: "tasks", project: "tst", ref: "tst-abcdef" };
		const home = tmpDir();
		const child = spawn(
			process.execPath,
			[
				fileURLToPath(new URL("./fixtures/item-lock-bootstrap.ts", import.meta.url)),
				root,
				JSON.stringify(source),
				existing,
			],
			{
				env: {
					PATH: process.env.PATH ?? "",
					HOME: home,
					USER: "fixture",
					XDG_CONFIG_HOME: join(home, "config"),
					XDG_STATE_HOME: join(home, "state"),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
				stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
			},
		);
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		const barrier = child.stdio[3] as Readable;
		const control = child.stdio[4] as Writable;
		let output = "";
		let error = "";
		child.stdout?.on("data", (b) => {
			output += b;
		});
		child.stderr?.on("data", (b) => {
			error += b;
		});
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const ready = new Promise<string>((resolve, reject) => {
			deadline = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`bootstrap barrier timeout: ${error}`));
			}, 10000);
			barrier.once("data", (b) => {
				clearTimeout(deadline);
				resolve(b.toString());
			});
			child.once("error", reject);
		});
		const terminate = () => {
			child.kill("SIGTERM");
			void closed.then(() => process.kill(process.pid, "SIGTERM"));
		};
		const interrupt = () => {
			child.kill("SIGTERM");
			void closed.then(() => process.kill(process.pid, "SIGINT"));
		};
		process.once("SIGTERM", terminate);
		process.once("SIGINT", interrupt);
		let item: ReturnType<typeof tryItemLock> = null;
		try {
			expect(await ready).toBe("before-container-sync\n");
			syncs.length = 0;
			item = tryItemLock(root, source);
			expect(item).not.toBeNull();
			expect(syncs).toContain(existing);
			control.write("x");
			await closed;
			expect(child.exitCode).toBe(0);
			expect(error).toBe("");
			expect(JSON.parse(output)).toEqual({ locked: false });
		} finally {
			clearTimeout(deadline);
			control.end();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			await closed;
			item?.release();
			process.off("SIGTERM", terminate);
			process.off("SIGINT", interrupt);
		}
	});
});
