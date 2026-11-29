import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bandRun } from "../src/run.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { events, authorize, facts, handback, hello, run, setup } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it.each([false, true])(
	"a retry preflight refusal preserves its grant with cleanup failure=%s",
	async (failCleanup) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath, dir } = setup(p, hello);
		const first = await run(id, policyPath, deps);
		expect(first.ended, first.detail).toBe("completed");
		handback(p, id);
		const grant = await authorize(p, id, deps, first.attemptId as string);
		rmSync(join(dir, "key"));
		const normalStop = deps.stopUnits;
		if (failCleanup)
			deps.stopUnits = async () => {
				throw new Error("cleanup unconfirmed");
			};
		const refused = await bandRun(
			{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(refused.detail).toContain("credential");
		expect(events(deps, refused.attemptId).some((e) => e.type === "ended")).toBe(!failCleanup);
		expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
		deps.stopUnits = normalStop;
		writeFileSync(join(dir, "key"), "fake-key\n");
		const result = await bandRun(
			{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(result.ended, result.detail).toBe("completed");
		expect(result.attemptId).not.toBe(refused.attemptId);
		expect(events(deps, first.attemptId).find((e) => e.type === "retry-consumed")?.replacement).toBe(result.attemptId);
	},
	30_000,
);

it("a refused claim keeps consumption and ends its own untouched replacement", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath, dir } = setup(p, hello);
	const first = await run(id, policyPath, deps);
	expect(first.ended, first.detail).toBe("completed");
	handback(p, id);
	const grant = await authorize(p, id, deps, first.attemptId as string);
	const before = await p.tasks.showNoFetch(id);
	const oldWriter = process.env.BAND_FIXTURE_OLD_TASKS_BIN;
	if (process.env.GITHUB_ACTIONS === "true" && !oldWriter)
		throw new Error("hosted verification requires BAND_FIXTURE_OLD_TASKS_BIN to exercise the old-writer refusal");
	if (oldWriter) {
		// Keep the current reader for format-2 records while probing the actual old executable.
		const oldTasks = new TasksCli({ bin: oldWriter, cwd: p.root, env: p.env });
		const qualify = TasksCli.prototype.qualifyClaimWriter;
		const probe = vi
			.spyOn(TasksCli.prototype, "qualifyClaimWriter")
			.mockImplementationOnce(() => qualify.call(oldTasks));
		try {
			const refused = await bandRun(
				{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
				deps,
			);
			expect(refused.detail).toContain("does not advertise");
			expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
			expect(await p.tasks.showNoFetch(id)).toEqual(before);
		} finally {
			probe.mockRestore();
		}
	}
	const fenced = TasksCli.prototype.fencedStart;
	const refusal = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementationOnce(function (
		this: TasksCli,
		task,
		lock,
		basis,
		writer,
	) {
		return fenced.call(this, task, lock, { ...basis, digest: "0".repeat(64) }, writer);
	});
	const result = await bandRun(
		{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
		deps,
	);
	expect(result).toMatchObject({
		ended: "refused-at-start",
		exitCode: 2,
		detail: expect.stringContaining("preimage mismatch"),
	});
	expect(events(deps, result.attemptId).some((e) => e.type === "claim-refused")).toBe(true);
	expect(events(deps, first.attemptId).find((e) => e.type === "retry-consumed")?.replacement).toBe(result.attemptId);
	expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
	refusal.mockRestore();
}, 30_000);

it.each(["code", "control"])("stops a fresh first run when uncommitted %s appears after its claim", async (change) => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath } = setup(p, hello);
	const original = TasksCli.prototype.fencedStart;
	const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (
		this: TasksCli,
		taskId,
		...binding
	) {
		const receipt = await original.call(this, taskId, ...binding);
		if (change === "code") writeFileSync(join(p.root, "uncommitted-code.txt"), "substantive\n");
		else appendFileSync(join(p.root, "tasks/.config.toml"), "\n# changed admission control\n");
		return receipt;
	});
	try {
		const result = await run(id, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "interrupted", exitCode: 2 });
		expect(events(deps, result.attemptId).some((e) => e.type === "workspace-intent")).toBe(false);
		expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
	} finally {
		spy.mockRestore();
	}
});

it.each([
	["preflight", "binary"],
	["claim", "binary"],
	["claim", "raw-name"],
	["claim", "tracked-binary"],
	["claim", "symlink"],
	["unchanged", "binary"],
	["unchanged", "raw-name"],
	["unchanged", "symlink"],
	["tracker", "binary"],
] as const)(
	"observes existing dirty content at %s for %s",
	async (phase, kind) => {
		const p = await makeProject({ detachedRecords: true });
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const name =
			kind === "raw-name"
				? Buffer.from([0x73, 0xff, 0x0a])
				: Buffer.from(phase === "tracker" ? "tasks/untracked-evidence" : 'scratch-\n\t"é.bin');
		const path = Buffer.concat([Buffer.from(`${phase === "tracker" ? p.records : p.root}/`), name]);
		if (kind === "raw-name") writeFileSync(join(p.root, "s\ufffd\n"), "a different UTF-8 pathname");
		if (kind === "tracked-binary") {
			writeFileSync(path, Buffer.from([0, 1, 2, 3]));
			for (const args of [
				["add", "--", name.toString()],
				["commit", "-qm", "test: tracked binary seed"],
			])
				execFileSync("git", ["-C", p.root, ...args], { env: p.env });
		}
		const bytes = Buffer.from([0, 255, 1, 128]);
		const target = Buffer.from([0x6d, 0xff]);
		if (kind === "symlink") symlinkSync(target, path);
		else writeFileSync(path, bytes);
		const diff = () =>
			execFileSync("git", ["--no-optional-locks", "-C", p.root, "diff", "HEAD", "--", name.toString()], {
				env: p.env,
				encoding: "utf8",
			});
		const originalDiff = kind === "tracked-binary" ? diff() : null;
		const mutate = () => {
			if (kind === "symlink") {
				rmSync(path);
				symlinkSync(Buffer.from([0x6d, 0xfe]), path);
			} else writeFileSync(path, Buffer.from([0, 254, 1, 128]));
			if (originalDiff !== null) {
				expect(originalDiff).toContain("Binary files");
				expect(diff()).not.toBe(originalDiff);
			}
		};
		let changed = false;
		deps.readFact = async (fact) => {
			if (phase === "preflight" && !changed) {
				changed = true;
				mutate();
			}
			return facts(fact);
		};
		const original = TasksCli.prototype.fencedStart;
		const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (
			this: TasksCli,
			taskId,
			...binding
		) {
			const receipt = await original.call(this, taskId, ...binding);
			if (phase === "claim" || phase === "tracker") mutate();
			return receipt;
		});
		const index = readFileSync(join(p.root, ".git/index"));
		const indexEntries = () =>
			execFileSync("git", ["--no-optional-locks", "-C", p.root, "ls-files", "--stage", "-z"], { env: p.env });
		const staged = indexEntries();
		const objects = () => execFileSync("git", ["-C", p.root, "count-objects", "-v"], { env: p.env, encoding: "utf8" });
		const beforeObjects = objects();
		try {
			const result = await run(id, policyPath, deps);
			if (phase === "unchanged" || phase === "tracker")
				expect(result, result.detail).toMatchObject({ ended: "completed", exitCode: 0 });
			else {
				expect(result, result.detail).toMatchObject({
					ended: phase === "claim" ? "interrupted" : "refused-at-start",
					exitCode: 2,
				});
				expect(result.detail).toContain("destination-changed");
				const log = events(deps, result.attemptId);
				expect(log.some((e) => e.type === "workspace-intent" || e.type === "artifact")).toBe(false);
				expect(log.some((e) => e.type === "claiming")).toBe(phase === "claim");
				expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
				// Source lifecycle Git reads may refresh tracked racy-stat metadata; I1 untracked reads must preserve exact bytes.
				if (kind === "tracked-binary") expect(indexEntries()).toEqual(staged);
				else expect(readFileSync(join(p.root, ".git/index"))).toEqual(index);
				expect(objects()).toBe(beforeObjects);
			}
		} finally {
			spy.mockRestore();
		}
	},
	30_000,
);

it("keeps a retry unused when code and records share a dirty checkout", async () => {
	const p = await makeProject();
	const id = await addTask(p, "clean checkout required");
	const { deps, policyPath } = setup(p, hello);
	const first = await run(id, policyPath, deps);
	expect(first.ended, first.detail).toBe("completed");
	handback(p, id);
	const grant = await authorize(p, id, deps, first.attemptId as string);
	writeFileSync(join(p.root, "uncommitted.txt"), "local work");
	const before = await p.tasks.showNoFetch(id);
	const result = await bandRun(
		{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
		deps,
	);
	expect(result.detail).toContain("co-located records require a clean checkout");
	expect(events(deps, result.attemptId).some((e) => e.type === "claiming")).toBe(false);
	expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
	expect(await p.tasks.showNoFetch(id)).toEqual(before);
});
