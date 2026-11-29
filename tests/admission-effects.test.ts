import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { claimStateDigest, observeClaimEffect, recoverTask } from "../src/adapters/tasks/index.ts";
import { admissionValue, openAdmission, readAdmission, reserveAdmission } from "../src/admission/index.ts";
import { createAttempt } from "../src/attempts.ts";
import { loadPolicy } from "../src/config.ts";
import { tryLock } from "../src/lock.ts";
import { recoverAll } from "../src/recovery.ts";
import { itemLockPath, tryItemLock } from "../src/resolution-store.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { setup, whenExists } from "./helpers/run.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";

it.each(["pending write", "pending commit", "writer dies", "successful start"] as const)(
	"fences the real writer across Band death (%s)",
	async (boundary) => {
		const p = await makeProject();
		const task = await addTask(p, "supervised fixture");
		const cfg = join(p.root, "tasks", ".config.toml");
		const config = readFileSync(cfg, "utf8");
		writeFileSync(
			cfg,
			config.includes("[git]")
				? config.replace("commit = false", "commit = true")
				: `${config}\n[git]\ncommit = true\n`,
		);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: p.root, env: p.env, encoding: "utf8" });
		git("add", "--", "tasks");
		git("commit", "-qm", "fixture task");
		const hooks = join(p.root, ".git", "hooks");
		git("config", "core.hooksPath", hooks);
		git("config", "hook.pre-commit.enabled", "true");
		const file = (name: string) => join(p.env.HOME, name);
		const entered = file("commit-entered");
		const release = file("commit-release");
		const helperDone = file("helper-done");
		// The long-lived hook helper owns no pipes from Tasks and exits on our barrier or deadline.
		writeFileSync(
			join(hooks, "pre-commit"),
			`#!/bin/sh
python3 -c 'import os, pathlib, time
home = pathlib.Path(os.environ["HOME"])
(home / "helper-pid").write_text(str(os.getpid()))
fds = [os.path.realpath(p) for p in pathlib.Path("/proc/self/fd").iterdir()]
(home / "helper-fds").write_text("\\n".join(fds))
end = time.monotonic() + 12
while not (home / "helper-release").exists() and time.monotonic() < end: time.sleep(.02)
(home / "helper-done").touch()' </dev/null >/dev/null 2>&1 &
echo "$PPID" > "$HOME/commit-entered"
for i in $(seq 1 500); do test -f "$HOME/commit-release" && exit 0; sleep 0.02; done
exit 99
`,
			{ mode: 0o700 },
		);
		const source = { kind: "tasks", project: p.prefix, ref: task };
		const fixture = boundary === "writer dies" ? setup(p, {}) : null;
		const attempts = fixture?.deps.attemptsRoot ?? file("attempts");
		const record = join(p.root, "tasks", `${task}.md`);
		const lockPath = itemLockPath(attempts, source);
		const mutation =
			boundary === "pending write" ? tryLock(join(p.env.XDG_STATE_HOME, "tasks", "claims", `${p.prefix}.lock`)) : null;
		if (boundary === "pending write") expect(mutation).toBeTruthy();
		const module = (name: string) => JSON.stringify(pathToFileURL(join(process.cwd(), "src", `${name}.ts`)).href);
		const intent = {
			type: "claiming",
			at: "t",
			ref: task,
			session: "band:fence",
			fence: 1,
			reservation: null,
			basis: p.tasks.claimBasis(record),
			stateDigest: claimStateDigest(await p.tasks.showNoFetch(task)),
		};
		if (fixture) {
			const policy = loadPolicy(fixture.policyPath);
			if (!policy.tasks.admission) throw Error("expected fixture admission");
			const store = admissionValue(openAdmission(policy.tasks.admission, fixture.policyPath, attempts));
			const sourceBasis = intent.basis;
			const kindDigest = "1".repeat(64);
			const grantDigest = "2".repeat(64);
			const request = { id: "fixture", reason: null };
			const a = createAttempt(
				attempts,
				{
					project: p.prefix,
					root: p.root,
					item: { ref: task, source: "tasks" },
					request,
					policyDigest: policy.digest,
					admission: { namespace: store.namespace, sourceBasis, kindDigest, grantDigest },
				},
				"fence",
			);
			try {
				const r = admissionValue(
					reserveAdmission(store, admissionValue(readAdmission(store)), {
						attempt: a.id,
						source,
						sourceBasis,
						request,
						retry: null,
						policyDigest: policy.digest,
						kindDigest,
						grantDigest,
						reviewIds: [],
					}),
				);
				a.log.append("reserved", { reservation: r.ref });
				a.log.append("claiming", {
					ref: task,
					session: intent.session,
					fence: 1,
					basis: sourceBasis,
					stateDigest: intent.stateDigest,
					writer: createHash("sha256").update(readFileSync(TASKS_BIN)).digest("hex"),
					reservation: r.ref,
				});
			} finally {
				a.lock.release();
			}
		}
		const recoverLost = async () => {
			if (!fixture) return;
			const rows = await recoverAll(attempts, { ...fixture.deps, policyPath: fixture.policyPath });
			expect(rows).toMatchObject([{ id: "fence", settlement: { executionHeld: false, reviewHeld: true } }]);
		};
		const observeLost = async () => {
			const lock = tryItemLock(attempts, source);
			if (!lock) throw Error("writer still has the item fence");
			try {
				return observeClaimEffect({
					events: [{ ...intent, writer: readFileSync(file("writer"), "utf8") }],
					taskId: task,
					attempt: "fence",
					reservation: null,
					itemLock: lock,
					expectedLock: lockPath,
					current: await p.tasks.showNoFetch(task),
					basis: p.tasks.claimBasis(record),
				}).state;
			} finally {
				lock.release();
			}
		};
		const driver = [
			`import { tryItemLock } from ${module("resolution-store")}`,
			`import { TasksCli } from ${module("tasks-cli")}`,
			`const lock=tryItemLock(${JSON.stringify(attempts)},${JSON.stringify(source)})`,
			`const cli=new TasksCli({bin:${JSON.stringify(TASKS_BIN)},cwd:process.cwd(),env:{...${JSON.stringify(p.env)},TASKS_SESSION:"band:fence",TASKS_OWNER:"band",TASKS_SESSION_PID:String(process.pid)}})`,
			"const writer=await cli.qualifyClaimWriter()",
			`(await import("node:fs")).writeFileSync(${JSON.stringify(file("writer"))},writer.sha256)`,
			`await cli.fencedStart(${JSON.stringify(task)},lock,cli.claimBasis(${JSON.stringify(record)}),writer)`,
			"writer.close();lock.release()",
		].join(";\n");
		const parent = spawn(process.execPath, ["--input-type=module", "-e", driver], {
			cwd: p.root,
			env: p.env,
			stdio: "ignore",
		});
		const closed = once(parent, "close");
		const reusable = () => {
			const handle = tryItemLock(attempts, source);
			handle?.release();
			return !!handle;
		};
		let writerPid: number | undefined;
		try {
			// Observe the actual fenced Tasks writer, including CLOEXEC on its own descriptor.
			await expect
				.poll(
					() => {
						const children = readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, "utf8")
							.trim()
							.split(/\s+/);
						for (const pid of children) {
							try {
								if (
									readlinkSync(`/proc/${pid}/fd/3`) !== lockPath ||
									!readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("--claim-fence-v1")
								)
									continue;
								const octal = /^flags:\s*([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/3`, "utf8"))?.[1];
								if (octal && Number.parseInt(octal, 8) & 0o2000000) {
									writerPid = Number(pid);
									return true;
								}
							} catch {
								/* The help probe and Git helpers may already have exited. */
							}
						}
						return false;
					},
					{ timeout: 8000 },
				)
				.toBe(true);
			if (!mutation) await whenExists(entered, 8000);
			if (boundary !== "successful start") {
				parent.kill("SIGKILL");
				await closed;
			}
			expect(reusable()).toBe(false);
			mutation?.release();
			await whenExists(entered, 8000);
			await whenExists(file("helper-fds"), 8000);
			expect(readFileSync(file("helper-fds"), "utf8")).not.toContain(lockPath);
			if (boundary === "writer dies") {
				process.kill(writerPid as number, "SIGKILL");
				await expect.poll(reusable).toBe(true);
				expect(git("show", `HEAD:tasks/${task}.md`)).toContain("status: todo");
				expect(await observeLost()).toBe("unknown");
				await recoverLost();
			}
			writeFileSync(release, "go");
			await expect.poll(() => git("show", `HEAD:tasks/${task}.md`), { timeout: 8000 }).toContain("status: doing");
			expect(git("show", `HEAD:tasks/${task}.md`)).toBe(readFileSync(record, "utf8"));
			await expect.poll(reusable).toBe(true);
			if (boundary === "successful start") await closed;
			expect(existsSync(helperDone)).toBe(false);
			const helperPid = Number(readFileSync(file("helper-pid"), "utf8"));
			expect(readFileSync(`/proc/${helperPid}/stat`, "utf8").split(") ")[1]?.[0]).not.toBe("Z");
			expect((await p.tasks.showNoFetch(task)).claim?.session).toBe("band:fence");
			expect(await observeLost()).toBe("unknown");
			await recoverLost();
		} finally {
			mutation?.release();
			writeFileSync(release, "cleanup");
			writeFileSync(file("helper-release"), "cleanup");
			parent.kill("SIGKILL");
			await closed;
			if (existsSync(entered)) await whenExists(helperDone, 12000);
		}
	},
	30000,
);

it("rejects an unsupported executable and detects replacement before the fenced call", async () => {
	const p = await makeProject();
	const id = await addTask(p, "qualified writer");
	const bin = join(p.env.HOME, "tasks");
	const stub = join(p.env.HOME, "replacement");
	copyFileSync("/bin/true", bin);
	const cli = new TasksCli({
		bin,
		cwd: p.root,
		env: { ...p.env, TASKS_SESSION: "band:fence", TASKS_SESSION_PID: String(process.pid) },
	});
	await expect(cli.qualifyClaimWriter()).rejects.toThrow(/does not advertise/);
	copyFileSync(TASKS_BIN, bin);
	const writer = await cli.qualifyClaimWriter();
	const lock = tryLock(join(p.env.HOME, "test-lock"));
	if (!lock) throw Error("fixture lock unavailable");
	try {
		copyFileSync("/bin/true", stub);
		renameSync(stub, bin);
		await expect(cli.fencedStart(id, lock, cli.claimBasis(join(p.root, "tasks", `${id}.md`)), writer)).rejects.toThrow(
			/executable changed/,
		);
		expect((await p.tasks.showNoFetch(id)).task.status).toBe("todo");
	} finally {
		writer.close();
		lock.release();
	}
});

it("keeps source ownership separate from evidence that the exact writer finished", async () => {
	const p = await makeProject();
	const task = await addTask(p, "source effect");
	const before = await p.tasks.showNoFetch(task);
	const source = { kind: "tasks", project: p.prefix, ref: task };
	const attempts = join(p.env.HOME, "attempts");
	const lock = tryItemLock(attempts, source);
	if (!lock) throw Error("fixture fence unavailable");
	const basis = p.tasks.claimBasis(join(p.root, "tasks", `${task}.md`));
	const reservation = { namespace: "a".repeat(32), attempt: "fixture", sequence: 1 };
	const intent = {
		type: "claiming",
		at: "t",
		ref: task,
		fence: 1,
		session: "band:fixture",
		reservation,
		basis,
		stateDigest: claimStateDigest(before),
		writer: "3".repeat(64),
	};
	const own = {
		...before,
		task: { ...before.task, status: "doing" },
		claim: { live: true, owner: "band", session: "band:fixture" },
	};
	const published = { ...intent, type: "claim-publication", result: { outcome: "committed", commit: "2".repeat(40) } };
	const observe = (events: (typeof intent)[] | (typeof intent | typeof published)[], current = before) =>
		observeClaimEffect({
			events,
			taskId: task,
			attempt: "fixture",
			itemLock: lock,
			expectedLock: itemLockPath(attempts, source),
			reservation,
			current,
			basis,
		}).state;
	try {
		expect(observe([intent], own)).toBe("unknown");
		expect(observe([intent, { ...published, result: { ...published.result, outcome: "unknown" } }], own)).toBe(
			"unknown",
		);
		expect(observe([intent, published], own)).toBe("owned");
		expect(observe([intent, published], { ...own, claim: { ...own.claim, owner: "foreign" } })).toBe("unknown");
		expect(observe([intent, published], { ...own, claim: { ...own.claim, live: false } })).toBe("unknown");
		expect(observe([intent, published], { ...own, claim: { ...own.claim, session: "foreign" } })).toBe("unknown");
		expect(
			observe([intent, published], {
				...own,
				claim: null,
				park: { session: "band:fixture", waiting_on: "user", next_step: "review" },
			}),
		).toBe("settled");
		const attempt = createAttempt(attempts, {}, "fixture");
		const read = vi.spyOn(p.tasks, "showNoFetch").mockResolvedValue(own);
		const note = vi.spyOn(p.tasks, "note").mockResolvedValue(undefined);
		const park = vi.spyOn(p.tasks, "park").mockImplementation(async (_id, next_step, waiting_on, reason) => {
			read.mockResolvedValue({ ...own, claim: null, park: { session: "band:fixture", next_step, waiting_on, reason } });
			return { decisionId: null };
		});
		try {
			for (const events of [
				[published, intent],
				[intent, { ...published, reservation: null }],
				[intent, { ...published, result: { outcome: "committed" } }],
			]) {
				const recovery = await recoverTask({ a: attempt, events, tasks: p.tasks, taskId: task, reservation });
				expect(recovery).toEqual({ case: 4, writes: [] });
			}
			const historical = { type: "claiming", at: "t", ref: task };
			for (const input of [{ events: [intent, historical] }, { reservation, events: [historical] }]) {
				expect(await recoverTask({ a: attempt, tasks: p.tasks, taskId: task, ...input })).toEqual({
					case: 4,
					writes: [],
				});
			}
			expect(note).not.toHaveBeenCalled();
			expect(park).not.toHaveBeenCalled();
			expect(
				await recoverTask({ a: attempt, events: [intent, published], tasks: p.tasks, taskId: task, reservation }),
			).toEqual({ case: 2, writes: ["note", "park"] });
		} finally {
			read.mockRestore();
			note.mockRestore();
			park.mockRestore();
			attempt.lock.release();
		}
		const refused = { ...published, result: { ...published.result, outcome: "refused", detail: "fixture refusal" } };
		expect(observe([intent, refused])).toBe("untouched");
		expect(observe([intent, refused], { ...before, task: { ...before.task, notes: [] } })).toBe("unknown");
		expect(observe([intent, { ...published, writer: "0".repeat(64) }], own)).toBe("unknown");
	} finally {
		lock.release();
	}
});
