import { execFile, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { processIdentity } from "../src/attempts.ts";
import { reconcileDevelopment } from "../src/development/attempt.ts";
import { REQUEST_EVENT_BYTES, actorFault } from "../src/development/audit.ts";
import { FACTS_BYTES, type IssuerReport, REPORT_BYTES, factsBytes, replyReserve } from "../src/development/issuer.ts";
import { readDisposition } from "../src/development/receipts.ts";
import type { DevelopmentResult } from "../src/development/result.ts";
import { EventLog } from "../src/events.ts";
import { ulid } from "../src/ids.ts";
import { tryLock } from "../src/lock.ts";
import { allocateFixture, fixturePaths, fixtureRun, publishFixture, sha256 } from "./fixtures/development-receipts.ts";
import {
	type FixtureIssuer,
	calls,
	makeSupervisorFixture,
	readIssuer,
	writeIssuer,
} from "./fixtures/development-supervisor.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});
const launcher = resolve("bin/band");

function cliFixture(scenario = "complete", failure = false) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-development-cli-"));
	roots.push(root);
	const fixture = makeSupervisorFixture(root, scenario, failure);
	const { autonomy, repository, base } = fixture.request;
	const env: Record<string, string> = {
		HOME: root,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
		LC_ALL: "C",
		XDG_CONFIG_HOME: join(root, "cli-config"),
		XDG_STATE_HOME: join(root, "cli-state"),
		XDG_CACHE_HOME: join(root, "cli-cache"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		ANTHROPIC_API_KEY: "fake-credential",
	};
	const args = ["run", "--autonomy", autonomy, "--repository", repository, "--base", base, "--deadline", "2"];
	if (failure) args.push("--fail-after-bundle");
	return {
		...fixture,
		args,
		env,
		stateRoot: join(env.XDG_STATE_HOME, "band", "development-attempts"),
		call: (...rest: string[]) =>
			new Promise<{ code: number; result: DevelopmentResult }>((resolve, reject) => {
				execFile(launcher, ["development", ...rest], { env, timeout: 8_000 }, (error, out, err) => {
					const code = error === null ? 0 : error.code;
					if (typeof code !== "number") return reject(error);
					try {
						resolve({ code, result: JSON.parse(out) });
					} catch {
						reject(new Error(`expected one development result, received ${err.slice(0, 300)}`));
					}
				});
			}),
	};
}

function idOf(result: DevelopmentResult): string {
	if (!result.attemptId) throw new Error("expected an attempt ID");
	return result.attemptId;
}

function digestOf(result: DevelopmentResult): string {
	if (!result.candidate) throw new Error("expected an eligible candidate");
	return result.candidate.sha256;
}

const decline = (id: string, digest: string) => ["decline", id, "--candidate-sha256", digest];
const absent = "0".repeat(64);
const refs = (git: (...args: string[]) => string) => git("for-each-ref", "--format=%(refname) %(objectname)");

it("runs and inspects a clean candidate after the source ref moves", async () => {
	const fixture = cliFixture();
	const { source, control, stateRoot, args, call } = fixture;
	const original = refs(source.git);
	const ran = await call(...args);
	const id = idOf(ran.result);
	const dir = join(stateRoot, id);
	const { directory } = fixturePaths(dir);
	const expected = { tip: source.tip, sha256: sha256(readFileSync(join(directory, "candidate.json"))) };
	expect(ran).toMatchObject({
		code: 0,
		result: { ended: true, runId: fixtureRun, eligible: true, candidate: expected },
	});
	expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toContain(
		sha256(readFileSync(join(directory, "grant.json"))),
	);
	const { pid } = JSON.parse(readFileSync(join(control, "started.json"), "utf8"));
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	expect(refs(source.git)).toBe(original);
	const main = source.git("rev-parse", "HEAD");
	source.git("update-ref", "refs/heads/main", source.other);
	expect(await call("inspect", id)).toMatchObject({ code: 0, result: { eligible: true, candidate: expected } });
	expect(refs(source.git)).toBe(original.replace(`refs/heads/main ${main}`, `refs/heads/main ${source.other}`));
});

it("records one local decline under concurrency and replays only the same digest", async () => {
	const { source, stateRoot, args, call } = cliFixture();
	const completion = join(source.repository, "completion");
	writeFileSync(completion, "still open\n");
	const sourceState = {
		refs: refs(source.git),
		status: source.git("status", "--porcelain"),
		file: readFileSync(source.file),
		completion: readFileSync(completion),
	};
	const ran = await call(...args);
	const id = idOf(ran.result);
	const digest = digestOf(ran.result);
	const attempt = join(stateRoot, id);
	const log = join(attempt, "events.jsonl");
	const originalLog = readFileSync(log);
	expect((await call(...decline(id, absent))).code).toBe(2);
	expect(readFileSync(log)).toEqual(originalLog);
	const contenders = await Promise.all([call(...decline(id, digest)), call(...decline(id, digest))]);
	expect(contenders.some(({ code }) => code === 0)).toBe(true);
	expect(contenders.every(({ code }) => code === 0 || code === 2)).toBe(true);
	const result = await call(...decline(id, digest));
	expect(result).toMatchObject({
		code: 0,
		result: {
			runId: fixtureRun,
			disposition: "clean",
			eligible: false,
			candidate: null,
			judgment: "declined",
		},
	});
	expect(readFileSync(log, "utf8").match(/"type":"development-declined"/g)).toHaveLength(1);
	expect((await call(...decline(id, absent))).code).toBe(2);
	expect(await call("inspect", id)).toMatchObject({
		code: 0,
		result: { judgment: "declined", eligible: false, candidate: null },
	});
	expect({
		refs: refs(source.git),
		status: source.git("status", "--porcelain"),
		file: readFileSync(source.file),
		completion: readFileSync(completion),
	}).toEqual(sourceState);
	unlinkSync(join(fixturePaths(attempt).directory, "base.bundle"));
	expect(await call("inspect", id)).toMatchObject({
		code: 1,
		result: { reason: "unverifiable", disposition: "clean", judgment: "declined", eligible: false, candidate: null },
	});
	expect(await call(...decline(id, digest))).toMatchObject({ code: 0, result: { judgment: "declined" } });
});

it.each(["quarantine", "unfinished", "no-band-ending", "torn", "bad-pin", "bad-runner", "changed-grant"])(
	"keeps %s evidence ineligible and decline read-only",
	async (scenario) => {
		const { args, call, stateRoot } = cliFixture(
			scenario === "unfinished" ? "unfinished" : "complete",
			scenario === "quarantine",
		);
		const ran = await call(...args);
		const id = idOf(ran.result);
		const attempt = join(stateRoot, id);
		const { directory, scratch } = fixturePaths(attempt);
		const log = join(attempt, "events.jsonl");
		if (scenario === "quarantine") {
			expect(ran.code).toBe(3);
			expect(existsSync(join(scratch, "outputs", "candidate.bundle"))).toBe(true);
		}
		if (scenario === "unfinished") expect(ran).toMatchObject({ code: 1, result: { ended: false } });
		if (scenario === "no-band-ending")
			writeFileSync(log, readFileSync(log, "utf8").replace(/^.*"type":"ended".*\n/m, ""));
		if (scenario === "torn") appendFileSync(log, '{"type":"pending"');
		if (scenario === "bad-pin")
			writeFileSync(log, readFileSync(log, "utf8").replace(/"dispositionSha256":"[^"]+"/, '"dispositionSha256":"bad"'));
		if (scenario === "bad-runner")
			writeFileSync(log, readFileSync(log, "utf8").replace(/,"runner":\{[^}]+\}/, ',"runner":{"pid":0}'));
		if (scenario === "changed-grant") appendFileSync(join(directory, "grant.json"), " ");
		const bytes = readFileSync(log);
		expect(await call("inspect", id)).toMatchObject({
			code: scenario === "quarantine" ? 0 : 1,
			result: { eligible: false, candidate: null },
		});
		expect(await call(...decline(id, ran.result.candidate?.sha256 ?? absent))).toMatchObject({
			code: scenario === "quarantine" ? 2 : 1,
			result: { judgment: null, eligible: false, candidate: null },
		});
		expect(readFileSync(log)).toEqual(bytes);
	},
);

it("refuses malformed options and redirected attempt locators", async () => {
	const { args, call, stateRoot } = cliFixture();
	for (const invalid of [
		args.map((arg, index) => (index === 6 ? "abc" : arg)),
		args.map((arg, index) => (index === 6 ? "A".repeat(40) : arg)),
		[...args.slice(0, -1), "0"],
		[...args.slice(0, -1), "Infinity"],
		[...args, "--model", "fake/model"],
		[...args, "--other"],
		[...args, "--", "arbitrary"],
		[...args, "--base", "f".repeat(40)],
		["inspect", "../another"],
	]) {
		expect(await call(...invalid)).toMatchObject({ code: 2, result: { eligible: false, reason: "invalid-input" } });
	}
	expect(existsSync(stateRoot)).toBe(false);
	const started = await call(...args);
	const id = idOf(started.result);
	const attempt = join(stateRoot, id);
	const elsewhere = join(stateRoot, "elsewhere");
	renameSync(attempt, elsewhere);
	symlinkSync(elsewhere, attempt);
	expect(await call("inspect", id)).toMatchObject({ code: 1, result: { eligible: false, candidate: null } });
	expect(await call(...decline(id, digestOf(started.result)))).toMatchObject({ code: 1, result: { judgment: null } });
});

it("keeps a cancelled clean close ineligible when inspected through the CLI", async () => {
	const { args, env, call, control } = cliFixture("stop-clean");
	const child = spawn(launcher, ["development", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	child.stdout.on("data", (data: Buffer) => {
		stdout += data.toString();
	});
	child.stderr.resume();
	const done = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	try {
		const marker = join(control, "allocated");
		const until = performance.now() + 3_000;
		while (!existsSync(marker) && performance.now() < until && child.exitCode === null) await setTimeout(15);
		expect(existsSync(marker)).toBe(true);
		child.kill("SIGINT");
		expect(await done).toBe(130);
		const result: DevelopmentResult = JSON.parse(stdout);
		expect(await call("inspect", idOf(result))).toMatchObject({
			code: 0,
			result: { disposition: "clean", reason: "cancelled", eligible: false, candidate: null },
		});
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await done.catch(() => {});
	}
}, 10_000);

it("preserves the verified producer disposition for a conflicting supervisor exit", async () => {
	const { args, call } = cliFixture("exit-mismatch");
	const ran = await call(...args);
	expect(ran).toMatchObject({ code: 1, result: { disposition: "clean", eligible: false, reason: "unverifiable" } });
	expect(await call("inspect", idOf(ran.result))).toMatchObject({
		code: 1,
		result: { disposition: "clean", eligible: false, candidate: null, reason: "unverifiable" },
	});
});

it("refuses to write a decline if the verified event log is replaced during reconstruction", async () => {
	const { args, call, env, root, stateRoot } = cliFixture();
	const ran = await call(...args);
	const attemptId = idOf(ran.result);
	const log = join(stateRoot, attemptId, "events.jsonl");
	const previous = join(root, "prior-events.jsonl");
	const bytes = readFileSync(log);
	const hook = join(root, "replace-log.mjs");
	writeFileSync(
		hook,
		[
			'import fs from "node:fs";',
			'import child from "node:child_process";',
			'import { syncBuiltinESMExports } from "node:module";',
			"const spawn = child.spawn;",
			"child.spawn = (command, args, options) => {",
			'  if (command === "/usr/bin/git" && args[0] === "init") {',
			`    fs.renameSync(${JSON.stringify(log)}, ${JSON.stringify(previous)});`,
			`    fs.copyFileSync(${JSON.stringify(previous)}, ${JSON.stringify(log)});`,
			"  }",
			"  return spawn(command, args, options);",
			"};",
			"syncBuiltinESMExports();",
		].join("\n"),
	);
	env.NODE_OPTIONS = `--import=${pathToFileURL(hook).href}`;
	const declined = await call(...decline(attemptId, digestOf(ran.result)));
	expect(declined).toMatchObject({ code: 1, result: { eligible: false, judgment: null, reason: "unverifiable" } });
	expect(readFileSync(previous)).toEqual(bytes);
	expect(readFileSync(log)).toEqual(bytes);
});

it("exits 5 for an idle verdict and inspects it as ended with no candidate", async () => {
	const { args, call } = cliFixture("idle", false);
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 5,
		result: { ended: true, disposition: "idle", eligible: false, candidate: null, reason: "idle" },
	});
	expect(await call("inspect", idOf(ran.result))).toMatchObject({
		code: 0,
		result: { ended: true, disposition: "idle", eligible: false, candidate: null, reason: "idle" },
	});
});

// Delegated runs: the controlled supervisor answers `delegation report` and keeps Autonomy's start row.
const grantDigest = "c".repeat(64);
const pinnedStore = {
	path: "/operator/.local/state/verifiably-autonomy/delegations/crew-pool",
	device: 2049,
	inode: 42,
};
const actorArgv = ["/usr/bin/env", "--deadline", "9", "--delegation", "elsewhere", "--", "tail"];

function delegatedFixture(scenario = "complete", issuer: Partial<FixtureIssuer> = {}, actor = actorArgv) {
	const fixture = cliFixture(scenario);
	writeIssuer(fixture.control, {
		grantDigest,
		storage: pinnedStore,
		closed: null,
		startsLeft: 3,
		row: null,
		...issuer,
	});
	const args = [...fixture.args, "--delegation", "crew-pool", "--grant-digest", grantDigest, "--", ...actor];
	const commands = () => calls(fixture.control).map((call) => call.command);
	const logOf = (id: string) =>
		readFileSync(join(fixture.stateRoot, id, "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const spawnRun = () => {
		const child = spawn(launcher, ["development", ...args], { env: fixture.env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		const done = new Promise<{ code: number | null; result: DevelopmentResult }>((resolve) =>
			child.once("close", (code) => resolve({ code, result: JSON.parse(out) })),
		);
		return { child, done };
	};
	return { ...fixture, args, commands, logOf, spawnRun, delegated: { id: "crew-pool", grantDigest } };
}

const attemptsIn = (stateRoot: string) => (existsSync(stateRoot) ? readdirSync(stateRoot) : []);
const attemptRoots = (stateRoot: string) => {
	const dir = join(stateRoot, "0".repeat(26));
	return [join(dir, "state", "verifiably-autonomy"), join(dir, "cache", "verifiably-autonomy")] as const;
};

it("launches the granted command verbatim under the delegation", async () => {
	const { call, args, control, request, delegated, commands } = delegatedFixture();
	const ran = await call(...args);
	const id = idOf(ran.result);
	expect(ran).toMatchObject({
		code: 0,
		result: { ended: true, eligible: true, reason: null, delegation: { ...delegated, start: "consumed" } },
	});
	const run = calls(control).find((entry) => entry.command === "run");
	expect(run?.args).toEqual([
		"run",
		"--development",
		"--delegation",
		"crew-pool",
		"--attempt",
		id,
		"--repository",
		request.repository,
		"--base",
		request.base,
		"--deadline",
		"2",
		"--report-fd",
		"3",
		"--",
		...actorArgv,
	]);
	expect(commands()).toEqual(["report", "run"]);
});

it("keeps the supervised invocation and log byte for byte", async () => {
	const { call, args, control, stateRoot } = cliFixture();
	const ran = await call(...args);
	const id = idOf(ran.result);
	expect(ran.result.delegation).toBeNull();
	const [run] = calls(control);
	expect(calls(control).map((entry) => entry.command)).toEqual(["run"]);
	expect(run.args.slice(0, 11)).toEqual([
		"run",
		"--development",
		"--repository",
		run.args[3],
		"--base",
		run.args[5],
		"--deadline",
		"2",
		"--report-fd",
		"3",
		"--",
	]);
	expect(run.args.slice(11, 13)).toEqual(["/usr/bin/sh", "-c"]);
	const events = readFileSync(join(stateRoot, id, "events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(events.map((event) => event.type)).toEqual([
		"created",
		"state",
		"autonomy-run",
		"autonomy-disposition",
		"ended",
	]);
	expect(Object.keys(events[0].request)).toEqual([
		"autonomy",
		"repository",
		"base",
		"deadlineSeconds",
		"failAfterBundle",
	]);
	expect(Object.keys(events.at(-1))).toEqual(["type", "at", "reason", "supervisorExit", "detail"]);
});

it.each([
	["--delegation alone", ["--delegation", "crew-pool"]],
	["--grant-digest alone", ["--grant-digest", "c".repeat(64)]],
	["no argv", ["--delegation", "crew-pool", "--grant-digest", "c".repeat(64)]],
	["an empty argv", ["--delegation", "crew-pool", "--grant-digest", "c".repeat(64), "--"]],
	["-- without a delegation", ["--", "/usr/bin/true"]],
	[
		"--fail-after-bundle with a delegation",
		["--fail-after-bundle", "--delegation", "crew-pool", "--grant-digest", "c".repeat(64), "--", "x"],
	],
	["a bad ID", ["--delegation", "crew pool", "--grant-digest", "c".repeat(64), "--", "x"]],
	["a bad digest", ["--delegation", "crew-pool", "--grant-digest", "C".repeat(64), "--", "x"]],
	["65 arguments", ["--delegation", "crew-pool", "--grant-digest", "c".repeat(64), "--", ...Array(65).fill("x")]],
])("refuses %s as invalid input with no attempt", async (_name, extra) => {
	const { call, args, control, stateRoot } = cliFixture();
	writeIssuer(control, { grantDigest, storage: pinnedStore, closed: null, startsLeft: 3, row: null });
	const ran = await call(...args, ...extra);
	expect(ran).toMatchObject({ code: 2, result: { reason: "invalid-input", attemptId: null } });
	expect(attemptsIn(stateRoot)).toEqual([]);
	expect(calls(control)).toEqual([]);
});

it("accepts exactly 32,768 bytes of argv and refuses one byte more", async () => {
	const exact = ["é".repeat(16_384)];
	expect(Buffer.byteLength(exact[0])).toBe(32_768);
	const accepted = delegatedFixture("complete", {}, exact);
	const ran = await accepted.call(...accepted.args);
	expect(ran.code).toBe(0);
	expect(
		calls(accepted.control)
			.find((entry) => entry.command === "run")
			?.args.at(-1),
	).toBe(exact[0]);
	const over = delegatedFixture("complete", {}, [`${exact[0]}a`]);
	expect(await over.call(...over.args)).toMatchObject({ code: 2, result: { reason: "invalid-input" } });
	expect(calls(over.control)).toEqual([]);
});

it("accepts a 32,768-byte argv at its worst JSON expansion", async () => {
	const argv = Array.from({ length: 64 }, (_, i) => String.fromCharCode(1 + (i % 30)).repeat(512));
	const { call, args, control, stateRoot } = delegatedFixture("complete", {}, argv);
	const ran = await call(...args);
	expect(ran.code).toBe(0);
	const line = readFileSync(join(stateRoot, idOf(ran.result), "events.jsonl"), "utf8").split("\n")[0];
	expect(Buffer.byteLength(line) + 1).toBeGreaterThan(5 * 32_768);
	expect(Buffer.byteLength(line) + 1).toBeLessThan(REQUEST_EVENT_BYTES);
	expect(
		calls(control)
			.find((entry) => entry.command === "run")
			?.args.slice(-64),
	).toEqual(argv);
});

it("refuses at the pin check when later evidence would not fit", async () => {
	const base = factsBytes({
		sha256: "0".repeat(64),
		grantDigest,
		storage: { ...pinnedStore, path: "/" },
		closed: null,
		startsLeft: 3,
		start: null,
	});
	const storage = { ...pinnedStore, path: `/${"p".repeat(FACTS_BYTES - 100 - base)}` };
	const { call, args, commands } = delegatedFixture("complete", { storage });
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 2,
		result: { reason: "refused", delegation: { start: "unused" }, detail: expect.stringContaining("no room") },
	});
	expect(commands()).toEqual(["report"]);
});

it("refuses a grant whose reply leaves no room for the attempt's row", async () => {
	const fixture = delegatedFixture();
	const replyBytes = REPORT_BYTES - replyReserve(...attemptRoots(fixture.stateRoot)) + 1;
	writeIssuer(fixture.control, {
		grantDigest,
		storage: pinnedStore,
		closed: null,
		startsLeft: 3,
		row: null,
		replyBytes,
	});
	const ran = await fixture.call(...fixture.args);
	expect(ran).toMatchObject({ code: 2, result: { reason: "refused", delegation: { start: "unused" } } });
	expect(fixture.commands()).toEqual(["report"]);
});

it("reads a not-allocated row from the largest grant it admits", async () => {
	const fixture = delegatedFixture("not-allocated");
	const replyBytes = REPORT_BYTES - replyReserve(...attemptRoots(fixture.stateRoot));
	writeIssuer(fixture.control, {
		grantDigest,
		storage: pinnedStore,
		closed: null,
		startsLeft: 3,
		row: null,
		replyBytes,
	});
	const ran = await fixture.call(...fixture.args);
	expect(ran).toMatchObject({
		code: 6,
		result: { ended: true, reason: "not-allocated", delegation: { start: "consumed" } },
	});
	expect(fixture.commands()).toEqual(["report", "run", "report"]);
	const ended = fixture.logOf(idOf(ran.result)).at(-1);
	expect(ended.report.start.leftover).toHaveLength(2);
});

it("rejects a NUL byte at the validator", () => {
	expect(actorFault(["a\0b"])).toMatch(/NUL/);
	expect(actorFault(["ab"])).toBeNull();
});

it.each([
	["digest", { grantDigest: "e".repeat(64) }],
	["closed", { closed: "revoked" as const }],
	["exhausted", { startsLeft: 0 }],
	["unavailable", { fault: "exit2" as const }],
])("refuses a %s pin before any start", async (_name, issuer) => {
	const { call, args, commands } = delegatedFixture("complete", issuer);
	const ran = await call(...args);
	expect(ran).toMatchObject({ code: 2, result: { ended: true, reason: "refused", delegation: { start: "unused" } } });
	expect(commands()).toEqual(["report"]);
});

const existingRow = { run: "e".repeat(32), allocated: true, outcome: "running", dispositionSha256: null, leftover: [] };

it("ends an existing row as a conflict and launches nothing", async () => {
	const { call, args, commands, logOf } = delegatedFixture("complete", { row: existingRow });
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", delegation: { start: "conflict" } },
	});
	expect(commands()).toEqual(["report"]);
	const pin = logOf(idOf(ran.result)).find((event) => event.type === "delegation-pin");
	expect(pin).toMatchObject({ outcome: "conflict", report: { start: { run: existingRow.run, outcome: "running" } } });
});

it("gives an existing row priority over exhaustion and closure", async () => {
	for (const issuer of [{ startsLeft: 0 }, { closed: "revoked" as const }]) {
		const { call, args } = delegatedFixture("complete", { row: existingRow, ...issuer });
		expect(await call(...args)).toMatchObject({
			result: { reason: "unverifiable", delegation: { start: "conflict" } },
		});
	}
});

it("launches nothing when interrupted during the pin check or as its reply arrives", async () => {
	const hung = delegatedFixture("complete", { fault: "hang" });
	const { child, done } = hung.spawnRun();
	const until = Date.now() + 5_000;
	while (!hung.commands().includes("report") && Date.now() < until) await setTimeout(20);
	child.kill("SIGINT");
	const cut = await done;
	expect(cut).toMatchObject({
		code: 130,
		result: { ended: true, reason: "cancelled", delegation: { start: "unused" } },
	});
	expect(hung.logOf(idOf(cut.result)).some((event) => event.type === "delegation-pin")).toBe(false);
	expect(hung.commands()).toEqual(["report"]);

	for (const [row, start] of [
		[null, "unused"],
		[existingRow, "conflict"],
	] as const) {
		const interrupted = delegatedFixture("complete", { fault: "interrupt-parent", row });
		const ran = await interrupted.spawnRun().done;
		expect(ran).toMatchObject({ code: 130, result: { reason: "cancelled", delegation: { start } } });
		const pin = interrupted.logOf(idOf(ran.result)).find((event) => event.type === "delegation-pin");
		expect(pin?.outcome).not.toBe("refused");
		expect(interrupted.commands()).toEqual(["report"]);
	}
});

it("ends a damaged candidate unverifiable before anything settles", async () => {
	const { call, args, logOf } = delegatedFixture("damaged-candidate");
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 1,
		result: { ended: true, eligible: false, reason: "unverifiable", delegation: { start: "consumed" } },
	});
	expect(
		logOf(idOf(ran.result))
			.filter((event) => event.type === "ended")
			.map((event) => event.reason),
	).toEqual(["unverifiable"]);
});

it("reads both receipts and a new report after a close", async () => {
	const { call, args, commands, control } = delegatedFixture("unfinished", { close: "quarantined" });
	const ran = await call(...args);
	expect(commands()).toEqual(["report", "run", "report", "close"]);
	expect(calls(control).find((entry) => entry.command === "close")?.args).toEqual(["run", "close", fixtureRun]);
	// The supervisor's recorded exit 1 contradicts the closed verdict, so the ending is consumed and ineligible.
	expect(ran).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", disposition: "quarantined", delegation: { start: "consumed" } },
	});
});

it("tells a refusal from a consumed start at exit 2", async () => {
	const refused = delegatedFixture("refuse");
	expect(await refused.call(...refused.args)).toMatchObject({
		code: 2,
		result: { reason: "refused", delegation: { start: "unused" } },
	});
	const consumed = delegatedFixture("not-allocated");
	expect(await consumed.call(...consumed.args)).toMatchObject({
		code: 6,
		result: { reason: "not-allocated", delegation: { start: "consumed" } },
	});
	const unreadable = delegatedFixture("refuse", { afterRun: { fault: "garbage" } });
	const ran = await unreadable.call(...unreadable.args);
	expect(ran).toMatchObject({
		code: 1,
		result: { ended: false, reason: "unfinished", delegation: { start: "unknown" } },
	});
	expect(unreadable.logOf(idOf(ran.result)).some((event) => event.type === "ended")).toBe(false);
});

it("ends refused when the grant closes after the pin check", async () => {
	const { call, args, logOf } = delegatedFixture("refuse", { afterRun: { closed: "revoked" } });
	const ran = await call(...args);
	expect(ran).toMatchObject({ code: 2, result: { reason: "refused", delegation: { start: "unused" } } });
	expect(logOf(idOf(ran.result)).find((event) => event.type === "delegation-pin")?.outcome).toBe("pinned");
});

it("exits 5 for idle with one start used and nothing started afterwards", async () => {
	const { call, args, commands, control } = delegatedFixture("idle");
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 5,
		result: { ended: true, reason: "idle", eligible: false, delegation: { start: "consumed" } },
	});
	expect(commands()).toEqual(["report", "run"]);
	expect(readIssuer(control)?.startsLeft).toBe(2);
});

it("creates two attempts for two identical invocations", async () => {
	const { call, args, commands } = delegatedFixture();
	const first = await call(...args);
	const second = await call(...args);
	expect(idOf(first.result)).not.toBe(idOf(second.result));
	expect(commands().filter((command) => command === "run")).toHaveLength(2);
	for (const ran of [first, second])
		expect(ran).toMatchObject({ code: 0, result: { delegation: { start: "consumed" } } });
	expect(JSON.stringify([first, second])).not.toMatch(/repeat|duplicate/i);
});

it("keeps a verdict from another store unverifiable with zero later report calls", async () => {
	const other = { ...pinnedStore, path: "/operator/other-store", inode: 77 };
	const { call, args, commands } = delegatedFixture("complete", { receiptStorage: other });
	const ran = await call(...args);
	expect(ran).toMatchObject({
		code: 1,
		result: {
			reason: "unverifiable",
			eligible: false,
			delegation: { start: "consumed" },
			detail: expect.stringContaining(other.path),
		},
	});
	expect(commands()).toEqual(["report", "run"]);
});

// Reconciliation: crash points are built on disk as log prefixes beside the receipts they left.
const pinnedFacts = (overrides: Record<string, unknown> = {}) => ({
	sha256: "1".repeat(64),
	grantDigest,
	storage: pinnedStore,
	closed: null,
	startsLeft: 3,
	start: null,
	...overrides,
});
const here = (): Record<string, unknown> => ({ ...processIdentity(process.pid) });
function deadIdentity() {
	const { pid } = spawnSync("/usr/bin/true");
	return { ...here(), pid, startTicks: "1" };
}
type Step = [type: string, fields?: Record<string, unknown>];
const pinStep: Step = ["delegation-pin", { outcome: "pinned", detail: null, report: pinnedFacts() }];
const launchSteps = (supervisor: Record<string, unknown> | null = deadIdentity()): Step[] => [
	pinStep,
	["launching", {}],
	...(supervisor ? [["autonomy-supervisor", supervisor] as Step] : []),
];
const runStep: Step = ["autonomy-run", { runId: fixtureRun }];
const observedStep = (exit: number | null): Step => [
	"supervisor-observed",
	{ supervisorExit: exit, escalated: false, failure: null },
];
const row = (outcome: string, overrides: Record<string, unknown> = {}) => ({
	run: fixtureRun,
	allocated: outcome !== "not-allocated",
	outcome,
	dispositionSha256: null,
	leftover: [],
	...overrides,
});

function crashed(
	options: {
		steps?: Step[];
		receipts?: "none" | "header" | "clean" | "quarantined";
		creator?: Record<string, unknown>;
		issuer?: Partial<FixtureIssuer>;
		receiptStorage?: typeof pinnedStore;
		/** The store pinned at the pin check and answering the issuer's reports. */
		store?: typeof pinnedStore;
		/** The attempt ID the log records, when it differs from the directory's. */
		attempt?: string;
	} = {},
) {
	const store = options.store ?? pinnedStore;
	const fixture = delegatedFixture("complete", { storage: store, ...options.issuer });
	const id = ulid();
	const dir = join(fixture.stateRoot, id);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const path of [fixture.stateRoot, join(fixture.stateRoot, "..")]) chmodSync(path, 0o700);
	for (const name of ["home", "config", "state", "cache"]) mkdirSync(join(dir, name), { mode: 0o700 });
	writeFileSync(join(dir, "lock"), "", { mode: 0o600 });
	const log = new EventLog(join(dir, "events.jsonl"));
	const request = {
		autonomy: fixture.request.autonomy,
		repository: fixture.request.repository,
		base: fixture.request.base,
		deadlineSeconds: 2,
		failAfterBundle: false,
	};
	log.append("created", {
		mode: "development",
		request: {
			...request,
			delegation: { id: "crew-pool", grantDigest, attempt: options.attempt ?? id },
			actor: actorArgv,
		},
		runner: { ...here(), ...options.creator },
	});
	log.append("state", { state: "preparing" });
	for (const [type, fields] of options.steps ?? []) {
		const pinned = type === "delegation-pin" && fields?.outcome === "pinned";
		log.append(type, pinned ? { ...fields, report: pinnedFacts({ storage: store }) } : (fields ?? {}));
	}
	const delegated = {
		...request,
		delegation: { id: "crew-pool", attempt: id, grantDigest, storage: options.receiptStorage ?? store },
	};
	const receipts = options.receipts ?? "none";
	if (receipts === "header") allocateFixture(dir, delegated);
	if (receipts === "clean" || receipts === "quarantined") publishFixture(dir, delegated, fixture.source, receipts);
	const paths = fixturePaths(dir);
	const dispositionSha = () => sha256(readFileSync(join(paths.directory, "disposition.json")));
	const issue = (update: Partial<FixtureIssuer>) =>
		writeIssuer(fixture.control, { ...(readIssuer(fixture.control) as FixtureIssuer), ...update });
	const reconcile = () => fixture.call("reconcile", id);
	const inspect = () => fixture.call("inspect", id);
	const logBytes = () => readFileSync(join(dir, "events.jsonl"));
	const types = () => fixture.logOf(id).map((event) => event.type);
	return { ...fixture, id, dir, log, paths, dispositionSha, issue, reconcile, inspect, logBytes, types };
}

it.each([
	["after created", [], {}, { code: 1, reason: "unverifiable", start: "unused", reports: 0 }],
	[
		"after a refused pin",
		[["delegation-pin", { outcome: "refused", detail: "closed", report: null }]],
		{},
		{ code: 2, reason: "refused", start: "unused", reports: 0 },
	],
	[
		"after a conflict pin",
		[["delegation-pin", { outcome: "conflict", detail: "row", report: pinnedFacts({ start: row("running") }) }]],
		{},
		{ code: 1, reason: "unverifiable", start: "conflict", reports: 0 },
	],
	[
		"after a pinned check, before launching",
		[pinStep],
		{},
		{ code: 1, reason: "unverifiable", start: "unused", reports: 0 },
	],
	[
		"after launching, no identity, same boot",
		launchSteps(null),
		{},
		{ code: 1, reason: "unfinished", start: "unknown", reports: 0, written: false },
	],
	[
		"after launching, no identity, after a reboot",
		launchSteps(null),
		{ creator: { bootId: "00000000-0000-4000-8000-000000000000" } },
		{ code: 1, reason: "unverifiable", start: "unused", reports: 1 },
	],
	[
		"with the supervisor still alive",
		launchSteps(here()),
		{},
		{ code: 1, reason: "unfinished", start: "unknown", reports: 0, written: false },
	],
	[
		"created on another host",
		launchSteps(null),
		{ creator: { host: "elsewhere.invalid" } },
		{ code: 1, reason: "unfinished", start: "unknown", reports: 0, written: false },
	],
	[
		"created on another host with a live supervisor",
		launchSteps(here()),
		{ creator: { host: "elsewhere.invalid" } },
		{ code: 1, reason: "unfinished", start: "unknown", reports: 0, written: false },
	],
] as [
	string,
	Step[],
	Record<string, unknown>,
	{ code: number; reason: string; start: string; reports: number; written?: boolean },
][])("reconciles a Band death %s", async (_name, steps, extra, want) => {
	const attempt = crashed({ steps, ...extra });
	const before = attempt.logBytes();
	const ran = await attempt.reconcile();
	expect(ran).toMatchObject({ code: want.code, result: { reason: want.reason, delegation: { start: want.start } } });
	expect(attempt.commands().filter((command) => command === "report")).toHaveLength(want.reports);
	expect(attempt.commands()).not.toContain("run");
	expect(attempt.commands()).not.toContain("close");
	if (want.written === false) expect(attempt.logBytes()).toEqual(before);
});

it("reconciles a marked start with no verdict through one close", async () => {
	const attempt = crashed({
		steps: [...launchSteps(), runStep],
		receipts: "header",
		issuer: { row: row("unfinished"), close: "quarantined" },
	});
	const ran = await attempt.reconcile();
	expect(attempt.commands()).toEqual(["report", "close", "report"]);
	expect(ran).toMatchObject({
		code: 3,
		result: { ended: true, reason: "quarantined", disposition: "quarantined", delegation: { start: "consumed" } },
	});
});

it("reconciles a published verdict with no ending from the equal row", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }) });
	const ran = await attempt.reconcile();
	expect(ran).toMatchObject({ code: 0, result: { ended: true, eligible: true, delegation: { start: "consumed" } } });
	expect(await attempt.inspect()).toMatchObject({
		code: 0,
		result: { eligible: true, delegation: { start: "consumed" } },
	});
	expect(attempt.commands()).toEqual(["report"]);
});

it("survives a real Band kill after the header", async () => {
	const fixture = delegatedFixture("kill-after-header");
	const child = spawn(launcher, ["development", ...fixture.args], { env: fixture.env, stdio: "ignore" });
	const signal = await new Promise((resolve) => child.once("close", (_code, signal) => resolve(signal)));
	expect(signal).toBe("SIGKILL");
	const [id] = attemptsIn(fixture.stateRoot);
	const until = Date.now() + 5_000;
	while (Date.now() < until) {
		const started = JSON.parse(readFileSync(join(fixture.control, "started.json"), "utf8"));
		try {
			process.kill(started.pid, 0);
		} catch {
			break;
		}
		await setTimeout(20);
	}
	const ran = await fixture.call("reconcile", id);
	expect(ran).toMatchObject({
		code: 6,
		result: { ended: true, reason: "not-allocated", delegation: { start: "consumed" } },
	});
	expect(ran.result.detail).toContain(fixturePaths(join(fixture.stateRoot, id)).scratch);
	expect(fixture.commands()).toEqual(["report", "run", "report"]);
});

it("leaves a running row and a live supervisor alone", async () => {
	const running = crashed({ steps: [...launchSteps(), runStep], receipts: "header", issuer: { row: row("running") } });
	expect(await running.reconcile()).toMatchObject({
		code: 1,
		result: { ended: false, reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(running.commands()).toEqual(["report"]);
	expect(running.types()).not.toContain("ended");
	const live = crashed({
		steps: [...launchSteps(here()), runStep],
		receipts: "header",
		issuer: { row: row("unfinished") },
	});
	expect(await live.reconcile()).toMatchObject({ code: 1, result: { reason: "unfinished" } });
	expect(live.commands()).toEqual([]);
});

it("ends a settled row with no local verdict, and a row for another run, unverifiable", async () => {
	for (const settled of [
		row("quarantined", { dispositionSha256: "9".repeat(64) }),
		row("not-allocated", { run: "e".repeat(32) }),
	]) {
		const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "header", issuer: { row: settled } });
		expect(await attempt.reconcile()).toMatchObject({
			code: 1,
			result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
		});
		expect(attempt.commands()).toEqual(["report"]);
	}
});

const storeB = { path: "/operator/.local/state/verifiably-autonomy/delegations/moved", device: 2049, inode: 99 };

it("judges a fixed other-store verdict without asking the issuer", async () => {
	for (const storage of [pinnedStore, storeB]) {
		const attempt = crashed({
			steps: [...launchSteps(), runStep],
			receipts: "clean",
			receiptStorage: storeB,
			issuer: { storage },
		});
		const ran = await attempt.reconcile();
		expect(ran).toMatchObject({
			code: 1,
			result: { ended: true, reason: "unverifiable", eligible: false, delegation: { start: "consumed" } },
		});
		expect(ran.result.detail).toContain(storeB.path);
		expect(attempt.commands()).toEqual([]);
	}
});

it("keeps a header-only attempt consumed whichever store answers", async () => {
	for (const storage of [pinnedStore, storeB]) {
		const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "header", issuer: { storage } });
		expect(await attempt.reconcile()).toMatchObject({
			code: 1,
			result: { ended: false, eligible: false, delegation: { start: "consumed" } },
		});
		expect(await attempt.inspect()).toMatchObject({ result: { eligible: false, delegation: { start: "consumed" } } });
	}
});

it("leaves a no-run attempt unfinished for another store and unused for an empty pinned report", async () => {
	const elsewhere = crashed({ steps: launchSteps(), issuer: { storage: storeB } });
	expect(await elsewhere.reconcile()).toMatchObject({
		code: 1,
		result: { ended: false, delegation: { start: "unknown" } },
	});
	const pinned = crashed({ steps: launchSteps() });
	expect(await pinned.reconcile()).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", delegation: { start: "unused" } },
	});
});

it("ends a clean verdict with a recorded supervision timeout unverifiable and consumed", async () => {
	for (const [cause, reason, code] of [
		["supervision-timeout", "unverifiable", 1],
		["operator", "cancelled", 130],
	] as const) {
		const cancel: Step = ["cancellation-requested", { cause }];
		const observed = crashed({ steps: [...launchSteps(), runStep, cancel, observedStep(0)], receipts: "clean" });
		expect(await observed.reconcile()).toMatchObject({
			code,
			result: { ended: true, reason, eligible: false, delegation: { start: "consumed" } },
		});
		expect(observed.commands()).toEqual([]);
		const confirmed = crashed({ steps: [...launchSteps(), runStep, cancel], receipts: "clean" });
		confirmed.issue({ row: row("clean", { dispositionSha256: confirmed.dispositionSha() }) });
		expect(await confirmed.reconcile()).toMatchObject({
			code,
			result: { ended: true, reason, eligible: false, delegation: { start: "consumed" } },
		});
	}
});

it("keeps the debit beside an invalid disposition and an empty pinned report", async () => {
	const damaged = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	appendFileSync(join(damaged.paths.directory, "disposition.json"), "x");
	expect(await damaged.reconcile()).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
	});
	const deleted = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	unlinkSync(join(deleted.paths.directory, "run.json"));
	expect(await deleted.reconcile()).toMatchObject({
		result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
	});
	const invalidOnly = crashed({ steps: launchSteps(), receipts: "header" });
	appendFileSync(join(invalidOnly.paths.directory, "run.json"), "x");
	expect(await invalidOnly.reconcile()).toMatchObject({
		result: { ended: true, reason: "unverifiable", delegation: { start: "unused" } },
	});
});

it("records header proof on an unfinished pass and keeps it", async () => {
	const attempt = crashed({ steps: launchSteps(), receipts: "header", issuer: { row: row("running") } });
	expect(await attempt.reconcile()).toMatchObject({
		result: { reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(attempt.types()).toContain("autonomy-run");
	unlinkSync(join(attempt.paths.directory, "run.json"));
	attempt.issue({ fault: "exit2" });
	expect(await attempt.reconcile()).toMatchObject({
		result: { reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(await attempt.inspect()).toMatchObject({
		result: { reason: "unfinished", delegation: { start: "consumed" } },
	});
});

it("records issuer proof for an attempt with no header and keeps it", async () => {
	const attempt = crashed({ steps: launchSteps(), issuer: { row: row("running") } });
	expect(await attempt.reconcile()).toMatchObject({
		result: { reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(attempt.types()).toContain("delegation-start");
	attempt.issue({ fault: "exit2" });
	expect(await attempt.reconcile()).toMatchObject({
		result: { reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(await attempt.inspect()).toMatchObject({ result: { delegation: { start: "consumed" } } });
	attempt.issue({ fault: undefined, row: null });
	expect(await attempt.reconcile()).toMatchObject({
		result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
	});
});

it("settles a deleted logged header beside a remaining disposition without throwing", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "quarantined" });
	unlinkSync(join(attempt.paths.directory, "run.json"));
	expect(await attempt.reconcile()).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
	});
});

it("ends a damaged candidate unverifiable after issuer confirmation", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }) });
	appendFileSync(join(attempt.paths.directory, "candidate.json"), "x");
	expect(await attempt.reconcile()).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", eligible: false, delegation: { start: "consumed" } },
	});
	expect(attempt.logOf(attempt.id).some((event) => event.reason === "settled")).toBe(false);
});

it("rejects receipts that are supervised, another attempt's or another digest's", async () => {
	for (const edit of [
		{ delegation: null },
		{ delegation: { id: "crew-pool", grant_digest: grantDigest, attempt: "01KMB0000000000000000000ZZ" } },
		{ delegation: { id: "crew-pool", grant_digest: "e".repeat(64), attempt: "" } },
	]) {
		const attempt = crashed({ steps: launchSteps(), receipts: "clean" });
		const header = join(attempt.paths.directory, "run.json");
		const record = JSON.parse(readFileSync(header, "utf8"));
		const delegation = edit.delegation && { ...edit.delegation, attempt: edit.delegation.attempt || attempt.id };
		writeFileSync(header, `${JSON.stringify({ ...record, delegation })}\n`);
		attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }) });
		const ran = await attempt.reconcile();
		expect(ran).toMatchObject({ code: 1, result: { ended: true, eligible: false, reason: "unverifiable" } });
	}
});

it("treats a report with an unknown field as unavailable", async () => {
	const attempt = crashed({ steps: launchSteps(), issuer: { fault: "extra-field" } });
	expect(await attempt.reconcile()).toMatchObject({
		code: 1,
		result: { ended: false, reason: "unfinished", delegation: { start: "unknown" } },
	});
	expect(attempt.types()).toContain("delegation-report");
});

it("writes nothing on a locked attempt and repeats an ended result", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }) });
	const held = tryLock(join(attempt.dir, "lock"), { existing: true });
	const before = attempt.logBytes();
	expect(await attempt.reconcile()).toMatchObject({ code: 1, result: { reason: "unfinished" } });
	expect(attempt.logBytes()).toEqual(before);
	held?.release();
	const [first, second] = await Promise.all([attempt.reconcile(), attempt.reconcile()]);
	expect([first.code, second.code].sort()).toContain(0);
	expect(attempt.types().filter((type) => type === "ended")).toHaveLength(1);
	const ended = attempt.logBytes();
	const again = await attempt.reconcile();
	expect(again).toMatchObject({ code: 0, result: { eligible: true } });
	expect(attempt.logBytes()).toEqual(ended);
});

it("stays under the audit bound through repeated checks and then settles", async () => {
	// The largest store path the pin check admits: its facts with the largest row fill FACTS_BYTES exactly.
	const dir = join("/", "x".repeat(200));
	const largest = (path: string) =>
		factsBytes({
			...pinnedFacts({ storage: { ...pinnedStore, path }, startsLeft: 1039 }),
			closed: "containment",
			start: row("not-allocated", {
				dispositionSha256: "0".repeat(64),
				leftover: [join(dir, "runs", fixtureRun), join(dir, "scratch", fixtureRun)],
			}),
		} as IssuerReport);
	const store = { ...pinnedStore, path: `/${"p".repeat(FACTS_BYTES - largest("/") - 2 * 400)}` };
	expect(largest(store.path)).toBeLessThan(FACTS_BYTES);
	const attempt = crashed({
		steps: [...launchSteps(), runStep],
		receipts: "clean",
		store,
		issuer: { row: row("running") },
	});
	for (let i = 0; i < 200; i++) await reconcileDevelopment(attempt.stateRoot, attempt.id);
	expect(attempt.types().filter((type) => type === "delegation-report")).toHaveLength(1);
	for (let i = 0; i < 40; i++) {
		attempt.issue({ row: row(i % 2 ? "running" : "unfinished", { leftover: [] }), startsLeft: 1000 + i });
		await reconcileDevelopment(attempt.stateRoot, attempt.id);
	}
	expect(attempt.types().filter((type) => type === "delegation-report")).toHaveLength(32);
	attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }), startsLeft: 7 });
	expect(await attempt.reconcile()).toMatchObject({ code: 0, result: { eligible: true } });
	expect(statSync(join(attempt.dir, "events.jsonl")).size).toBeLessThan(4 * 1024 * 1024);
	expect(await attempt.inspect()).toMatchObject({
		code: 0,
		result: { eligible: true, delegation: { start: "consumed" } },
	});
}, 120_000);

it("reaches the same settlement when Band stopped before the final append", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	const pin = readDisposition(
		attempt.dir,
		{ ...attempt.request, delegation: { id: "crew-pool", attempt: attempt.id, grantDigest, storage: pinnedStore } },
		fixtureRun,
	);
	attempt.log.append("supervisor-observed", { supervisorExit: 0, escalated: false, failure: null });
	attempt.log.append("autonomy-disposition", { ...pin });
	const ran = await attempt.reconcile();
	expect(ran).toMatchObject({ code: 0, result: { ended: true, eligible: true } });
	expect(attempt.commands()).toEqual([]);
	expect(await attempt.inspect()).toMatchObject({
		code: 0,
		result: { eligible: true, candidate: ran.result.candidate },
	});
});

it("leaves a torn final append unavailable", async () => {
	const attempt = crashed({ steps: [...launchSteps(), runStep], receipts: "clean" });
	appendFileSync(join(attempt.dir, "events.jsonl"), '{"type":"ended","at":"2026');
	const before = attempt.logBytes();
	expect(await attempt.reconcile()).toMatchObject({
		code: 1,
		result: { ended: false, reason: "unverifiable", detail: expect.stringMatching(/torn/) },
	});
	expect(await attempt.inspect()).toMatchObject({ code: 1, result: { reason: "unverifiable" } });
	expect(attempt.logBytes()).toEqual(before);
	expect(attempt.commands()).toEqual([]);
});

it.each(["live", "recovered"] as const)("inspects and reconciles the %s order of evidence", async (order) => {
	if (order === "live") {
		const attempt = crashed({ steps: [...launchSteps(), runStep, observedStep(0)], receipts: "clean" });
		expect(await attempt.reconcile()).toMatchObject({ code: 0, result: { eligible: true } });
		expect(attempt.types().slice(-3)).toEqual(["supervisor-observed", "autonomy-disposition", "ended"]);
		expect(await attempt.inspect()).toMatchObject({ code: 0, result: { eligible: true } });
		return;
	}
	const attempt = crashed({ steps: launchSteps(), issuer: { row: row("running") } });
	expect(await attempt.reconcile()).toMatchObject({ result: { reason: "unfinished" } });
	const delegated = {
		...attempt.request,
		delegation: { id: "crew-pool", attempt: attempt.id, grantDigest, storage: pinnedStore },
	};
	publishFixture(attempt.dir, delegated, attempt.source, "clean");
	attempt.issue({ row: row("clean", { dispositionSha256: attempt.dispositionSha() }) });
	expect(await attempt.reconcile()).toMatchObject({
		code: 0,
		result: { eligible: true, delegation: { start: "consumed" } },
	});
	expect(attempt.types()).toEqual(
		expect.arrayContaining(["delegation-start", "delegation-report", "autonomy-run", "autonomy-disposition", "ended"]),
	);
	expect(await attempt.inspect()).toMatchObject({ code: 0, result: { eligible: true } });
});

it("handles an empty pinned report by the evidence it holds", async () => {
	const header = crashed({ steps: [...launchSteps(), runStep], receipts: "header" });
	expect(await header.reconcile()).toMatchObject({
		result: { ended: false, reason: "unfinished", delegation: { start: "consumed" } },
	});
	expect(header.types()).not.toContain("ended");
	const proofStep: Step = ["delegation-start", { report: pinnedFacts({ start: row("running") }) }];
	const proof = crashed({ steps: [...launchSteps(), proofStep] });
	expect(await proof.reconcile()).toMatchObject({
		result: { ended: true, reason: "unverifiable", delegation: { start: "consumed" } },
	});
	const both = crashed({ steps: [...launchSteps(), proofStep, runStep], receipts: "header" });
	expect(await both.reconcile()).toMatchObject({
		result: { ended: false, reason: "unfinished", delegation: { start: "consumed" } },
	});
	for (const attempt of [header, proof, both]) {
		expect(attempt.commands()).not.toContain("close");
		expect(attempt.commands()).not.toContain("run");
	}
});

it("refuses a supervised attempt and an older log, and inspects them as before", async () => {
	const { call, args, stateRoot } = cliFixture("unfinished");
	const ran = await call(...args);
	const id = idOf(ran.result);
	const log = join(stateRoot, id, "events.jsonl");
	const before = readFileSync(log);
	const inspected = await call("inspect", id);
	const reconciled = await call("reconcile", id);
	expect(reconciled).toMatchObject({ code: 2, result: { reason: "refused", delegation: null } });
	expect(readFileSync(log)).toEqual(before);
	expect(await call("inspect", id)).toEqual(inspected);
	expect(inspected.result).toMatchObject({
		reason: "unfinished",
		delegation: null,
		detail: expect.stringContaining("run close"),
	});
});

it.each(["complete", "idle"] as const)(
	"refuses an ended %s supervised attempt and leaves its log and inspect result untouched",
	async (mode) => {
		const { call, args, stateRoot } = cliFixture(mode);
		const ran = await call(...args);
		const id = idOf(ran.result);
		const log = join(stateRoot, id, "events.jsonl");
		const before = readFileSync(log);
		const inspected = await call("inspect", id);
		expect(inspected).toMatchObject({
			code: 0,
			result: { ended: true, eligible: mode === "complete", delegation: null },
		});
		const reconciled = await call("reconcile", id);
		expect(reconciled).toMatchObject({
			code: 2,
			result: { ended: false, eligible: false, reason: "refused", delegation: null },
		});
		expect(readFileSync(log)).toEqual(before);
		expect(await call("inspect", id)).toEqual(inspected);
	},
);

it("keeps a failed spawn readable and settles it once the issuer answers", async () => {
	const fixture = delegatedFixture("complete", { fault: "unexecutable-after-report" });
	const ran = await fixture.call(...fixture.args);
	const id = idOf(ran.result);
	expect(ran).toMatchObject({ code: 1, result: { ended: false, delegation: { start: "unknown" } } });
	expect(fixture.commands()).toEqual(["report"]);
	// The inline pass could not ask the now unexecutable issuer, so it records that report as unavailable.
	expect(fixture.logOf(id).map((event) => event.type)).toEqual([
		"created",
		"state",
		"delegation-pin",
		"launching",
		"supervisor-observed",
		"delegation-report",
	]);
	expect(await fixture.call("inspect", id)).toMatchObject({
		code: 1,
		result: { reason: "unfinished", delegation: { start: "unknown" } },
	});
	chmodSync(fixture.request.autonomy, 0o700);
	writeIssuer(fixture.control, { ...(readIssuer(fixture.control) as FixtureIssuer), fault: undefined });
	const settled = await fixture.call("reconcile", id);
	expect(settled).toMatchObject({
		code: 1,
		result: { ended: true, reason: "unverifiable", delegation: { start: "unused" } },
	});
	expect(fixture.commands()).toEqual(["report", "report"]);
});

it("refuses to reconcile an attempt whose log names another attempt", async () => {
	const attempt = crashed({ steps: launchSteps(), attempt: "01KMB0000000000000000000ZZ" });
	const before = attempt.logBytes();
	expect(await attempt.reconcile()).toMatchObject({ code: 1, result: { ended: false, reason: "unverifiable" } });
	expect(attempt.logBytes()).toEqual(before);
	expect(attempt.commands()).toEqual([]);
});

it("leaves a never-launched attempt from another host unfinished", async () => {
	for (const steps of [[], [pinStep]] as Step[][]) {
		const attempt = crashed({ steps, creator: { host: "elsewhere.invalid" } });
		const before = attempt.logBytes();
		expect(await attempt.reconcile()).toMatchObject({ code: 1, result: { ended: false, reason: "unfinished" } });
		expect(attempt.logBytes()).toEqual(before);
	}
});
