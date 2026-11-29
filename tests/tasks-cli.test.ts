import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bandEnv } from "../src/environment.ts";
import { NoFetchUnsupported, TasksCli, TasksError, prefixOf, readyFilter, runCommand } from "../src/tasks-cli.ts";
import { shelfContract } from "./helpers/shelf-contract.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("TasksCli", () => {
	it("attaches exact bytes with a caption and returns the local inventory handle", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Resolution attachment");
		const file = join(p.env.HOME, "decision.json");
		writeFileSync(file, '{"schema":1}\n');
		const attached = await p.tasks.attach(id, file, "decision.json", "Prepared decision");
		expect(attached).toEqual({ name: "decision.json", path: join(p.root, "tasks", "files", id, "decision.json") });
		const detail = await p.tasks.showNoFetch(id);
		expect(detail.files).toEqual([{ ...attached, bytes: 13 }]);
		expect(detail.task.notes.at(-1)?.text).toBe("attached: decision.json (13 bytes): Prepared decision");
	});
	it("shows a task with its claim and park after band's start and park", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Add a hello file");
		const band = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: "01JATTEMPT", runnerPid: process.pid }) });
		await band.start(id);
		let s = await band.showNoFetch(id);
		expect(s.task.status).toBe("doing");
		expect(s.task.owner).toBe("band");
		expect(s.claim).toMatchObject({ session: "band:01JATTEMPT", live: true });
		await band.note(id, 'band: attempt 01JATTEMPT started — "quoted" $(not run)');
		const parked = await band.park(id, "review the branch", "user", "review");
		s = await band.showNoFetch(id);
		expect(s.claim).toBeNull();
		expect(s.park).toMatchObject({ session: "band:01JATTEMPT", next_step: "review the branch", waiting_on: "user" });
		const supportsDecision = /^\s*--decision-kind\s+</m.test(
			execFileSync(TASKS_BIN, ["help", "park"], { env: p.env, encoding: "utf8" }),
		);
		if (supportsDecision) {
			expect(parked.decisionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
			expect(s.park?.decision_id).toBe(parked.decisionId);
			expect(s.decisions).toEqual([
				{
					id: parked.decisionId,
					state: "open",
					subject: { scope: expect.stringMatching(/^[a-f0-9]{64}$/) },
					data: {
						kind: "question",
						origin: "band",
						text: "review the branch",
						source: "direct",
					},
					resolution: null,
				},
			]);
			await new Promise((r) => setTimeout(r, 1100));
			expect(await band.showNoFetch(id)).toEqual(s);

			const partialId = await addTask(p, "Retry interrupted store save");
			const retryBand = p.tasks.withEnv({
				...p.env,
				...bandEnv(p.env, { attemptId: "01JPARTIAL", runnerPid: process.pid }),
			});
			await retryBand.start(partialId);
			const claimsDir = join(p.env.XDG_STATE_HOME, "tasks", "claims");
			chmodSync(claimsDir, 0o555);
			try {
				await expect(retryBand.park(partialId, "review partial", "user", "review")).rejects.toThrow(/not parked/);
			} finally {
				chmodSync(claimsDir, 0o755);
			}
			expect((await retryBand.showNoFetch(partialId)).decisions).toHaveLength(1);
			const retried = await retryBand.park(partialId, "review partial", "user", "review");
			const afterRetry = await retryBand.showNoFetch(partialId);
			expect(afterRetry.decisions?.map((d) => ({ id: d.id, state: d.state }))).toEqual([
				{ id: retried.decisionId, state: "open" },
			]);
			expect(afterRetry.park?.decision_id).toBe(retried.decisionId);
		} else {
			expect(parked).toEqual({ decisionId: null });
			expect(s.park?.decision_id).toBeUndefined();
		}
		// tasks park adds a note of its own, so look for band's note rather than at the last one.
		expect(
			s.task.notes.some((n) => n.text === 'band: attempt 01JATTEMPT started — "quoted" $(not run)' && n.by === "band"),
		).toBe(true);
	});
	it("detects park decision support explicitly, omits decision flags on older trackers, and refuses broken probes", async () => {
		const dir = tmpDir();
		try {
			const recorded = join(dir, "calls.jsonl");
			const makeBin = (mode: "decision" | "legacy" | "broken" | "partial") => {
				const bin = join(dir, `tasks-${mode}`);
				writeFileSync(
					bin,
					`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(recorded)}, JSON.stringify({ mode: ${JSON.stringify(mode)}, args }) + "\\n");
if (args[0] === "help" && args[1] === "park") {
	if (${JSON.stringify(mode)} === "broken") {
		console.log("{}");
		process.exit(0);
	}
	console.log("Usage: tasks park [OPTIONS] <ID> <NEXT_STEP>\\n\\nOptions:\\n      --waiting-on <WHO>\\n      --reason <WHY>");
	if (${JSON.stringify(mode)} === "decision") {
		console.log("      --decision <UUID>\\n      --decision-kind <KIND>\\n      --decision-origin <ORIGIN>\\n      --decision-text <TEXT>");
	} else if (${JSON.stringify(mode)} === "partial") {
		console.log("      --decision-kind <KIND>");
	}
	process.exit(0);
}
if (args[0] === "park") {
	const hasDecisionFlags = args.some((a) => a.startsWith("--decision"));
	if (${JSON.stringify(mode)} === "legacy" && hasDecisionFlags) {
		console.error("error: unexpected argument '--decision' found");
		process.exit(2);
	}
	if (${JSON.stringify(mode)} === "decision") {
		const reason = args[args.indexOf("--reason") + 1];
		if ((reason === "review" || reason === "decision") && !hasDecisionFlags) {
			console.error("missing inline decision flags");
			process.exit(1);
		}
		if ((reason === "environment" || reason === "session") && hasDecisionFlags) {
			console.error("decision flags forbidden on non-request park");
			process.exit(1);
		}
	}
	console.log(JSON.stringify({ id: args[1], warnings: [] }));
	process.exit(0);
}
process.exit(1);
`,
					{ mode: 0o755 },
				);
				return new TasksCli({
					bin,
					cwd: dir,
					env: bandEnv(process.env, { attemptId: "01JATTEMPT", runnerPid: process.pid }),
				});
			};

			const decisionCli = makeBin("decision");
			const first = await decisionCli.park("tst-000001", "review attempt", "user", "review");
			const replay = await decisionCli.park("tst-000001", "review attempt", "user", "review");
			expect(first.decisionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
			expect(replay.decisionId).toBe(first.decisionId);
			expect(await decisionCli.park("tst-000001", "fix baseline", "user", "environment")).toEqual({
				decisionId: null,
			});
			expect(await decisionCli.park("tst-000001", "cancelled", "user", "session")).toEqual({ decisionId: null });

			const legacyCli = makeBin("legacy");
			expect(await legacyCli.park("tst-000001", "review attempt", "user", "review")).toEqual({
				decisionId: null,
			});

			await expect(makeBin("broken").park("tst-000001", "review attempt", "user", "review")).rejects.toThrow(
				/unexpected output/,
			);
			await expect(makeBin("partial").park("tst-000001", "review attempt", "user", "review")).rejects.toThrow(
				/partial inline decision flags/,
			);

			const calls = readFileSync(recorded, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { mode: string; args: string[] });
			const decisionReviewArgs = calls.find((c) => c.mode === "decision" && c.args[0] === "park")?.args ?? [];
			expect(decisionReviewArgs).toEqual([
				"park",
				"tst-000001",
				"review attempt",
				"--waiting-on",
				"user",
				"--reason",
				"review",
				"--decision",
				first.decisionId,
				"--decision-kind",
				"question",
				"--decision-origin",
				"band",
				"--decision-text",
				"review attempt",
			]);
			expect(calls.filter((c) => c.mode === "decision" && c.args[0] === "help")).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("lists ready and parked doing tasks with band's filters", async () => {
		const p = await makeProject();
		const ready = await addTask(p, "ready one");
		await addTask(p, "too big", ["--process", "direct", "--size", "m", "--complexity", "low"]);
		expect(await p.tasks.readyIds(p.prefix, readyFilter({ process: "direct", size: "xs" }))).toEqual([ready]);
		expect(await p.tasks.projectRoot(p.prefix)).toBe(p.root);
	});
	it("names the records directory: the checkout in-tree, <records>/<prefix> once detached", async () => {
		const p = await makeProject();
		expect(await p.tasks.projectRecords(p.prefix)).toBe(p.root);
		const recordsRoot = tmpDir("crew-records-");
		const git = (...args: string[]) => execFileSync("git", ["-C", recordsRoot, ...args], { env: p.env });
		git("init", "-q", "-b", "main");
		const code = tmpDir("crew-code-");
		execFileSync("git", ["-C", code, "init", "-q", "-b", "main"], { env: p.env });
		execFileSync(TASKS_BIN, ["init", "--prefix", "det", "--records", recordsRoot], { cwd: code, env: p.env });
		expect(await p.tasks.projectRecords("det")).toBe(join(recordsRoot, "det"));
		expect(await p.tasks.projectRoot("det")).toBe(code);
	});
	it("resolves a renamed project prefix through the task registry", async () => {
		const p = await makeProject({ prefix: "old" });
		execFileSync(TASKS_BIN, ["rename", "old", "new"], { cwd: p.root, env: p.env });
		expect(await p.tasks.resolvePrefix("old")).toBe("new");
		expect(await p.tasks.resolvePrefix("gone")).toBeNull();
	});
	it("throws TasksError with the child's stderr on a refused command", async () => {
		const p = await makeProject();
		const error = await p.tasks.showNoFetch("tst-nope").catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(TasksError);
		expect((error as TasksError).stderr.length).toBeGreaterThan(0);
	});
	it("prefixOf takes the text before the last dash", () => {
		expect(prefixOf("demo-012abc")).toBe("demo");
		expect(() => prefixOf("nodash")).toThrow(/not a task id/);
	});
});

describe("runCommand", () => {
	it("preserves split UTF-8 stdout paths, NUL delimiters, text and stderr", async () => {
		const out = "tasks/é.md\0diff: λ → café\n";
		const err = "échec: déconnecté\n";
		const script = `
			const out = Buffer.from(${JSON.stringify(out)});
			const err = Buffer.from(${JSON.stringify(err)});
			process.stdout.write(out.subarray(0, 7));
			process.stderr.write(err.subarray(0, 1));
			setTimeout(() => {
				process.stdout.write(out.subarray(7));
				process.stderr.write(err.subarray(1));
			}, 100);
		`;
		expect(
			await runCommand(bandEnv(process.env))(process.execPath, ["--input-type=module", "-e", script], "."),
		).toEqual({ code: 0, out, err });
	});
});

describe("bounded control commands", () => {
	it("cancels and reaps a command and its inherited-pipe child", async () => {
		const dir = tmpDir();
		const pidFile = join(dir, "pid");
		const script = `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.exit(0);`;
		const ac = new AbortController();
		const pending = runCommand(bandEnv(process.env), ac.signal)(process.execPath, ["-e", script], ".");
		const abort = setTimeout(() => ac.abort(), 200);
		const safety = setTimeout(() => {
			try {
				process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
			} catch {}
		}, 1200);
		try {
			const r = await pending;
			expect(r.code).toBeNull();
			expect(r.err).toContain("cancelled");
			const pid = Number(readFileSync(pidFile, "utf8"));
			let state = "";
			try {
				state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
			} catch {}
			expect(state === "" || state.startsWith("Z")).toBe(true);
		} finally {
			clearTimeout(abort);
			clearTimeout(safety);
		}
	});
	it("times out even when an exited code0 parent leaves a pipe-holding child", async () => {
		const dir = tmpDir();
		const pidFile = join(dir, "pid");
		const script = `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.exit(0);`;
		const pending = runCommand(bandEnv(process.env))(process.execPath, ["-e", script], ".");
		let safetyKilled = false;
		const safety = setTimeout(() => {
			safetyKilled = true;
			try {
				process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
			} catch {}
		}, 32_000);
		try {
			const r = await pending;
			expect(r.code).toBeNull();
			expect(r.err).toContain("timed out after 30000 ms");
			expect(safetyKilled).toBe(false);
		} finally {
			clearTimeout(safety);
		}
	}, 35_000);
});

describe("assertNoFetch", () => {
	const shim = (body: string): string => {
		const bin = join(tmpDir(), "tasks");
		writeFileSync(bin, `#!/bin/sh\n${body}\n`);
		chmodSync(bin, 0o755);
		return bin;
	};
	const cli = (bin: string, timeoutMs?: number) =>
		new TasksCli({ bin, cwd: tmpDir(), env: bandEnv(process.env), timeoutMs });

	it("accepts tasks' invalid_id refusal of the probe", async () => {
		await expect(cli(TASKS_BIN).assertNoFetch()).resolves.toBeUndefined();
	});
	it("names a rejected flag as unsupported", async () => {
		const bin = shim(`echo "error: unexpected argument '--no-fetch' found" >&2; exit 2`);
		const rejection = cli(bin).assertNoFetch();
		await expect(rejection).rejects.toBeInstanceOf(NoFetchUnsupported);
		await expect(rejection).rejects.toThrow("band never falls back");
	});
	it("propagates a timeout instead of treating it as support", async () => {
		const failure = cli(shim("sleep 5"), 200).assertNoFetch();
		await expect(failure).rejects.toThrow(
			/tasks show --no-fetch band-no-fetch-probe: the no-fetch probe expected an invalid_id refusal[\s\S]*timed out/,
		);
		await expect(failure).rejects.not.toBeInstanceOf(NoFetchUnsupported);
	});
	it("propagates a launch failure and an unexpected answer", async () => {
		await expect(cli(join(tmpDir(), "missing-tasks")).assertNoFetch()).rejects.toThrow(
			/expected an invalid_id refusal/,
		);
		await expect(cli(shim("echo '{}'; exit 0")).assertNoFetch()).rejects.toThrow(/got exit 0/);
		const notFound = shim(`echo '{"error":{"kind":"not_found","detail":"x"}}' >&2; exit 1`);
		await expect(cli(notFound).assertNoFetch()).rejects.toThrow(/expected an invalid_id refusal/);
	});
});

describe("shelf discovery contract", () => {
	it("retains shelves in ordinary and tagged lists but only reads todo from ready", async () => {
		const p = await makeProject({ prefix: "sci" });
		const cli = shelfContract(p);
		const open = await cli.listOpen("sci");
		const tagged = await cli.listTagged("sci", "band-code-xs");
		expect(open).toHaveLength(3);
		expect(tagged).toHaveLength(1);
		expect(open).toContain(tagged[0]);
		const shelf = await cli.showNoFetch(tagged[0]);
		expect(shelf.task.status).toBe("shelved");
		expect(shelf.deferred?.due).toBe(false);
		expect(await cli.readyIds("sci", readyFilter({ process: "direct", size: "xs" }))).not.toContain(tagged[0]);
	});
});

describe("named revision decision parks, answers, withdrawals and capability checks", () => {
	it("retains decision subject, exact reply/withdraw resolution, and intermediate agent-park handoff in showNoFetch", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Clarify curation scope");
		const band = p.tasks.withEnv({ ...p.env, ...bandEnv(p.env, { attemptId: "01JREV0001", runnerPid: process.pid }) });
		await band.assertDecisionSupport();
		await band.start(id);
		const questionId = "0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01";
		const nextStep = "answer relay question 0b9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a01, then run band resume 01JREV0001";
		const decisionText = "Round 1 (sha256 deadbeefdead): Keep or drop target?";
		await band.parkQuestion(id, nextStep, { id: questionId, text: decisionText });

		const parked = await band.showNoFetch(id);
		expect(parked.claim).toBeNull();
		expect(parked.park).toMatchObject({
			session: "band:01JREV0001",
			waiting_on: "user",
			reason: "decision",
			decision_id: questionId,
			next_step: nextStep,
		});
		expect(parked.decisions).toMatchObject([
			{
				id: questionId,
				state: "open",
				subject: { scope: expect.stringMatching(/^[a-f0-9]{64}$/) },
				data: { kind: "question", origin: "band", text: decisionText },
				resolution: null,
			},
		]);
		const originalScope = parked.decisions?.[0]?.subject?.scope;

		const replyText = "relay-answer:5f0d7c9e-28d1-4a55-8a6f-3d0c53c9b7aa:sha256:cafebabe";
		await band.answerDecision(id, questionId, replyText, {
			by: "operator",
			source: `relay:question:${questionId}`,
		});
		const answered = await band.showNoFetch(id);
		expect(answered.claim).toBeNull();
		expect(answered.park).toMatchObject({
			session: "band:01JREV0001",
			waiting_on: "agent",
			reason: "decision",
			next_step: nextStep,
		});
		expect(answered.park?.decision_id).toBeUndefined();
		expect(answered.decisions).toMatchObject([
			{
				id: questionId,
				state: "resolved",
				subject: { scope: originalScope },
				data: { kind: "question", origin: "band", text: decisionText },
				resolution: {
					by: "operator",
					subject: { entry: questionId },
					data: {
						outcome: "reply",
						text: replyText,
						source: `relay:question:${questionId}`,
					},
				},
			},
		]);

		// Also verify withdrawDecision on a second open question decision
		const id2 = await addTask(p, "Withdraw expired question");
		await band.start(id2);
		const q2 = "1c9e7f0a-6a43-4f0c-9f55-6b8b5d2f1a02";
		await band.parkQuestion(id2, "answer q2", { id: q2, text: "Round 1: Q2?" });
		await band.withdrawDecision(id2, q2, "parent deadline expired");
		const withdrawn = await band.showNoFetch(id2);
		expect(withdrawn.park).toMatchObject({
			session: "band:01JREV0001",
			waiting_on: "agent",
			reason: "decision",
			next_step: "answer q2",
		});
		expect(withdrawn.park?.decision_id).toBeUndefined();
		expect(withdrawn.decisions?.[0]).toMatchObject({
			id: q2,
			state: "resolved",
			resolution: {
				by: "band",
				subject: { entry: q2 },
				data: { outcome: "withdraw", text: "parent deadline expired" },
			},
		});
	});

	it("refuses assertDecisionSupport when park or decision subcommands are missing", async () => {
		const dir = tmpDir();
		try {
			const bin = join(dir, "tasks-old-park");
			writeFileSync(
				bin,
				`#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "help" && args[1] === "park") {
	console.log("Usage: tasks park [OPTIONS] <ID> <NEXT_STEP>\\n\\nOptions:\\n      --waiting-on <WHO>\\n      --reason <WHY>");
	process.exit(0);
}
process.exit(2);
`,
				{ mode: 0o755 },
			);
			const cli = new TasksCli({ bin, cwd: dir, env: bandEnv(process.env) });
			await expect(cli.assertDecisionSupport()).rejects.toThrow(/decision/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
