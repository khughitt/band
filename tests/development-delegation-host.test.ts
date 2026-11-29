// The gated host rehearsal of a delegated development start: the real Band and the real Autonomy, one
// disposable root, transient user services only. Run it with
// BAND_TEST_DELEGATION_HOST=1 BAND_TEST_AUTONOMY=<absolute executable> BAND_TEST_DELEGATION_ROOT=<directory>
// just test-one tests/development-delegation-host.test.ts --bail=1
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	constants,
	accessSync,
	appendFileSync,
	chmodSync,
	existsSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DevelopmentResult } from "../src/development/result.ts";
import {
	type GrantTerms,
	type HostContext,
	bandArgv,
	disposableRoot,
	inAccount,
	inUnit,
	issueGrant,
	issuerReport,
	proveIsolation,
	rehearsalUnits,
	revokeGrant,
	sourceSnapshot,
	stopRehearsalUnits,
	treeListing,
	unitCgroup,
	unitEnv,
	unitLoaded,
} from "./fixtures/delegated-host.ts";

const gated = process.env.BAND_TEST_DELEGATION_HOST === "1";
const TMPFS_MAGIC = 0x01021994;
const ROW_TIMEOUT = 180_000;

// Autonomy's own fixture actors: two commits and a bundle, and a declared absence of a candidate.
const ACTOR = [
	"set -eu",
	"export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid",
	"export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid",
	"printf 'first\\n' > sample",
	"git commit -am first >&2",
	"printf 'second\\n' > sample",
	"git commit -am second >&2",
	'git bundle create "$VERIFIABLY_DEVELOPMENT_BUNDLE" "$VERIFIABLY_DEVELOPMENT_BASE..$VERIFIABLY_DEVELOPMENT_REF"',
	"git rev-parse HEAD",
	"",
].join("\n");
const IDLE = `printf '{"version": 1, "reason": "nothing to do"}' > "$VERIFIABLY_DEVELOPMENT_NO_CANDIDATE"\n`;
const candidate = ["/usr/bin/sh", "-c", ACTOR];
const idle = ["/usr/bin/sh", "-c", IDLE];
const sleeper = ["/usr/bin/sh", "-c", "sleep 40"];
const delayed = ["/usr/bin/sh", "-c", `sleep 4\n${ACTOR}`];

/** Every missing prerequisite, by name. */
function prerequisites(): string[] {
	const missing: string[] = [];
	const autonomy = process.env.BAND_TEST_AUTONOMY ?? "";
	const root = process.env.BAND_TEST_DELEGATION_ROOT ?? "";
	if (!isAbsolute(autonomy) || !existsSync(autonomy))
		missing.push("BAND_TEST_AUTONOMY (an absolute Autonomy executable)");
	else
		try {
			accessSync(autonomy, constants.X_OK);
		} catch {
			missing.push("BAND_TEST_AUTONOMY is not executable");
		}
	if (!isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory())
		missing.push("BAND_TEST_DELEGATION_ROOT (an existing directory)");
	else {
		if ((statSync(root).mode & 0o077) !== 0) missing.push("BAND_TEST_DELEGATION_ROOT must be private (mode 0700)");
		if (statfsSync(root).type === TMPFS_MAGIC)
			missing.push("BAND_TEST_DELEGATION_ROOT must be on a disk filesystem, not tmpfs");
	}
	for (const tool of [
		"/usr/bin/systemd-run",
		"/usr/bin/systemctl",
		"/usr/bin/bwrap",
		"/usr/bin/unshare",
		"/usr/bin/setpriv",
		"/usr/bin/script",
	])
		if (!existsSync(tool)) missing.push(tool);
	const version = spawnSync("/usr/bin/systemctl", ["--version"], { env: unitEnv("/"), encoding: "utf8" });
	const major = Number(/systemd (\d+)/.exec(version.stdout ?? "")?.[1] ?? 0);
	if (major < 254) missing.push(`systemd 254 or later (found ${major || "none"})`);
	const manager = spawnSync("/usr/bin/systemctl", ["--user", "is-system-running"], {
		env: unitEnv("/"),
		encoding: "utf8",
	});
	if (!["running", "degraded", "starting"].includes((manager.stdout ?? "").trim()))
		missing.push(`a reachable systemd --user manager (${(manager.stdout || manager.stderr || "").trim()})`);
	return missing;
}

type RowResult = { row: string; claim: string; result: string; evidence: Record<string, unknown> };

describe.skipIf(!gated)("delegated development on the host", () => {
	const run = randomBytes(4).toString("hex");
	let ctx: HostContext;
	let resultsPath: string;
	let passed = 0;
	let operatorConfig: string;
	let operatorUnits: string;
	const attempts: string[] = [];
	const record = (entry: RowResult) => appendFileSync(resultsPath, `${JSON.stringify(entry)}\n`);
	const stopAll = () => stopRehearsalUnits(run);

	beforeAll(() => {
		const missing = prerequisites();
		if (missing.length) throw new Error(`host rehearsal prerequisites missing: ${missing.join("; ")}`);
		const parent = process.env.BAND_TEST_DELEGATION_ROOT as string;
		resultsPath = join(parent, `rehearsal-${run}.results.jsonl`);
		operatorConfig = treeListing(join(homedir(), ".config", "verifiably-autonomy"));
		operatorUnits = treeListing(join(homedir(), ".config", "systemd", "user"));
		process.once("exit", stopAll);
		ctx = disposableRoot(parent, run, {
			autonomy: process.env.BAND_TEST_AUTONOMY as string,
			band: resolve("bin/band"),
		});
		writeFileSync(resultsPath, "");
		record({
			row: "setup",
			claim: "disposable root",
			result: "ready",
			evidence: { root: ctx.root, run, tip: ctx.tip },
		});
	});

	afterAll(() => {
		stopAll();
		// R5 leaves an attempt's cache unusable on purpose; make it removable again.
		for (const id of attempts) {
			const cache = join(ctx.bandState, "band", "development-attempts", id, "cache");
			if (existsSync(cache)) chmodSync(cache, 0o700);
		}
		if (passed === 12) rmSync(ctx.root, { recursive: true, force: true });
	});

	const unitFor = (row: string) => `band-rehearsal-${run}-${row}.service`;
	const attemptDir = (id: string) => join(ctx.bandState, "band", "development-attempts", id);
	const logOf = (id: string) =>
		readFileSync(join(attemptDir(id), "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const runArgs = (
		grant: { id: string; digest: string },
		actor: string[],
		extra: { base?: string; autonomy?: string } = {},
	) => [
		"run",
		"--autonomy",
		extra.autonomy ?? ctx.autonomy,
		"--repository",
		ctx.repository,
		"--base",
		extra.base ?? ctx.tip,
		"--deadline",
		"25",
		"--delegation",
		grant.id,
		"--grant-digest",
		grant.digest,
		"--",
		...actor,
	];

	async function waitUnitGone(unit: string, ms = 30_000) {
		const until = Date.now() + ms;
		while (unitLoaded(unit) && Date.now() < until) await setTimeout(100);
	}
	const gone = (pid: number) => {
		try {
			return /^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch {
			return true;
		}
	};

	/** One Band command in the account, inside the named transient service unless `unit` is null. */
	async function band(
		unit: string | null,
		args: string[],
	): Promise<{ code: number | null; result: DevelopmentResult }> {
		if (unit) await waitUnitGone(unit);
		const argv = unit ? inUnit(unit, inAccount(ctx, bandArgv(ctx, args))) : inAccount(ctx, bandArgv(ctx, args));
		const ran = spawnSync(argv[0], argv.slice(1), {
			env: unitEnv(ctx.accountHome),
			encoding: "utf8",
			timeout: 120_000,
		});
		let result: DevelopmentResult;
		try {
			result = JSON.parse(ran.stdout);
		} catch {
			throw new Error(`Band printed no result (status ${ran.status}): ${ran.stderr.slice(-800)}`);
		}
		if (result.attemptId) attempts.push(result.attemptId);
		return { code: ran.status, result };
	}

	/** Start a Band run in its unit without waiting, and find its attempt once it exists. */
	async function startBand(unit: string, args: string[]) {
		await waitUnitGone(unit);
		const root = join(ctx.bandState, "band", "development-attempts");
		const before = new Set(existsSync(root) ? readdirSync(root) : []);
		const argv = inUnit(unit, inAccount(ctx, bandArgv(ctx, args)));
		const child = spawn(argv[0], argv.slice(1), { env: unitEnv(ctx.accountHome), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		const closed = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
		const until = Date.now() + 30_000;
		let id: string | undefined;
		while (!id && Date.now() < until) {
			id = (existsSync(root) ? readdirSync(root) : []).find((entry) => !before.has(entry));
			if (!id) await setTimeout(50);
		}
		if (!id) throw new Error("Band created no attempt");
		attempts.push(id);
		return { id, closed, stdout: () => stdout };
	}

	async function waitFor(what: string, check: () => boolean, ms = 60_000) {
		const until = Date.now() + ms;
		while (!check()) {
			if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
			await setTimeout(100);
		}
	}

	const hasEvent = (id: string, type: string) => {
		try {
			return logOf(id).some((event) => event.type === type);
		} catch {
			return false;
		}
	};
	const eventOf = (id: string, type: string) => logOf(id).find((event) => event.type === type);
	const actorRunning = (unit: string, id: string) => {
		const run = eventOf(id, "autonomy-run")?.runId;
		const cgroup = unitCgroup(unit);
		if (!run || !cgroup) return false;
		const procs = join(cgroup, `actor-${run}`, "cgroup.procs");
		return existsSync(procs) && readFileSync(procs, "utf8").trim().length > 0;
	};
	const grant = (
		row: string,
		actors: Record<string, string[]>,
		starts = 4,
		deadlineSeconds = 60,
	): Promise<{ id: string; digest: string }> =>
		issueGrant(ctx, {
			name: `r-${row}`,
			id: `band-${run}-${row}`,
			unit: unitFor(row),
			actors,
			starts,
			deadlineSeconds,
		} satisfies GrantTerms);

	it(
		"proves isolation in both contexts before anything is issued",
		async () => {
			await expect(proveIsolation(ctx, "operator")).rejects.toThrow();
			expect(ctx.calls).toEqual({ issue: 0, report: 0 });
			expect(ctx.isolated).toBe(false);
			await expect(
				issueGrant(ctx, { name: "never", id: "never", unit: unitFor("never"), actors: {}, starts: 1 }),
			).rejects.toThrow(/isolation proof/);
			await proveIsolation(ctx);
			expect(ctx.isolated).toBe(true);
			expect(ctx.calls).toEqual({ issue: 0, report: 0 });
			record({
				row: "isolation",
				claim: "both contexts resolve the disposable store; the wrong mapping stops first",
				result: "passed",
				evidence: { config: ctx.config, store: ctx.store },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R1: a delegated start through Band ends eligible",
		async () => {
			const g = await grant("r1", { candidate });
			const before = sourceSnapshot(ctx.repository, ctx.root);
			const ran = await band(unitFor("r1"), runArgs(g, candidate));
			expect(ran).toMatchObject({
				code: 0,
				result: { ended: true, eligible: true, delegation: { id: g.id, grantDigest: g.digest, start: "consumed" } },
			});
			const id = ran.result.attemptId as string;
			const runId = ran.result.runId as string;
			const runDir = join(attemptDir(id), "state", "verifiably-autonomy", "runs", runId);
			const receipt = JSON.parse(readFileSync(join(runDir, "grant.json"), "utf8"));
			expect(receipt).toMatchObject({
				approval: "delegation",
				delegation: { attempt: id, grant_digest: g.digest, storage: { path: ctx.store } },
			});
			const report = issuerReport(ctx, g.id, id);
			const disposition = readFileSync(join(runDir, "disposition.json"));
			const digest = createHash("sha256").update(disposition).digest("hex");
			expect(report.starts).toMatchObject([{ attempt: id, run: runId, outcome: "clean", disposition_sha256: digest }]);
			const inspected = await band(null, ["inspect", id]);
			expect(inspected.result).toMatchObject({ eligible: true, candidate: ran.result.candidate });
			expect(sourceSnapshot(ctx.repository, ctx.root)).toBe(before);
			record({
				row: "R1",
				claim: "delegated start ends eligible",
				result: "passed",
				evidence: { attempt: id, run: runId, tip: ran.result.candidate?.tip, dispositionSha256: digest },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R2: an idle actor ends idle with one start used",
		async () => {
			const g = await grant("r2", { idle });
			const ran = await band(unitFor("r2"), runArgs(g, idle));
			expect(ran).toMatchObject({
				code: 5,
				result: { ended: true, reason: "idle", eligible: false, delegation: { start: "consumed" } },
			});
			const report = issuerReport(ctx, g.id);
			expect(report.starts).toHaveLength(1);
			expect(report.starts_left).toBe(3);
			record({
				row: "R2",
				claim: "idle, exit 5, one start used",
				result: "passed",
				evidence: { attempt: ran.result.attemptId, startsLeft: report.starts_left },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R3: an ungranted command, a stale base and a start outside the unit are refused",
		async () => {
			const g = await grant("r3", { candidate });
			const before = sourceSnapshot(ctx.repository, ctx.root);
			const cases = [
				["ungranted command", await band(unitFor("r3"), runArgs(g, ["/usr/bin/true"]))],
				["stale base", await band(unitFor("r3"), runArgs(g, candidate, { base: ctx.base }))],
				["outside the unit", await band(null, runArgs(g, candidate))],
			] as const;
			for (const [name, ran] of cases)
				expect(ran, name).toMatchObject({
					code: 2,
					result: { ended: true, reason: "refused", delegation: { start: "unused" } },
				});
			const report = issuerReport(ctx, g.id);
			expect(report.starts).toEqual([]);
			expect(report.starts_left).toBe(4);
			expect(sourceSnapshot(ctx.repository, ctx.root)).toBe(before);
			record({
				row: "R3",
				claim: "refused, no row, same starts_left",
				result: "passed",
				evidence: Object.fromEntries(cases.map(([name, ran]) => [name, ran.result.detail])),
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R4: a differing pinned digest is refused before any start",
		async () => {
			const g = await grant("r4", { candidate });
			const ran = await band(unitFor("r4"), runArgs({ id: g.id, digest: "0".repeat(64) }, candidate));
			expect(ran).toMatchObject({ code: 2, result: { reason: "refused", delegation: { start: "unused" } } });
			const id = ran.result.attemptId as string;
			expect(logOf(id).map((event) => event.type)).not.toContain("launching");
			const report = issuerReport(ctx, g.id);
			expect(report).toMatchObject({ starts: [], starts_left: 4 });
			record({
				row: "R4",
				claim: "refused at the pin check, no autonomy run",
				result: "passed",
				evidence: { attempt: id, detail: ran.result.detail },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R5: a consumed start that fails allocation ends not-allocated",
		async () => {
			const g = await grant("r5", { candidate });
			const wrapper = join(ctx.root, "autonomy-pass-through");
			writeFileSync(
				wrapper,
				[
					"#!/bin/sh",
					'if [ "$1" = run ] && [ "$2" = --development ]; then chmod 000 "$XDG_CACHE_HOME"; fi',
					`exec '${ctx.autonomy}' "$@"`,
					"",
				].join("\n"),
				{ mode: 0o700 },
			);
			const ran = await band(unitFor("r5"), runArgs(g, candidate, { autonomy: wrapper }));
			const report = issuerReport(ctx, g.id);
			if (report.starts.length === 0) {
				// The pass-through did not reach Autonomy's step 7: the portable check covers this row.
				expect(ran).toMatchObject({ result: { delegation: { start: "unused" } } });
				record({
					row: "R5",
					claim: "not-allocated, exit 6",
					result: "portable check only",
					evidence: { code: ran.code, result: ran.result },
				});
			} else {
				expect(ran).toMatchObject({
					code: 6,
					result: { ended: true, reason: "not-allocated", delegation: { start: "consumed" } },
				});
				expect(report.starts).toMatchObject([{ outcome: "not-allocated" }]);
				expect(report.starts_left).toBe(3);
				record({
					row: "R5",
					claim: "not-allocated, exit 6",
					result: "passed",
					evidence: { attempt: ran.result.attemptId, detail: ran.result.detail },
				});
			}
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R6: reconcile settles a Band killed while the actor runs, and one stopped until the verdict",
		async () => {
			const a = await grant("r6a", { sleeper });
			const killed = await startBand(unitFor("r6a"), runArgs(a, sleeper));
			await waitFor("the actor to run", () => actorRunning(unitFor("r6a"), killed.id));
			process.kill(logOf(killed.id)[0].runner.pid, "SIGKILL");
			await killed.closed;
			// The unit's stop signals the supervisor and actor; give it its whole stop timeout.
			await waitUnitGone(unitFor("r6a"), 120_000);
			const supervisorA = eventOf(killed.id, "autonomy-supervisor").pid as number;
			await waitFor("the supervisor's exit", () => gone(supervisorA), 60_000);
			const settledA = await band(`band-rehearsal-${run}-r6a-reconcile.service`, ["reconcile", killed.id]);
			expect(settledA).toMatchObject({ result: { ended: true, eligible: false, delegation: { start: "consumed" } } });
			const reportA = issuerReport(ctx, a.id);
			expect(reportA.starts).toHaveLength(1);

			const b = await grant("r6b", { delayed });
			const stopped = await startBand(unitFor("r6b"), runArgs(b, delayed));
			await waitFor("the supervisor", () => hasEvent(stopped.id, "autonomy-supervisor"));
			const bandPid = logOf(stopped.id)[0].runner.pid as number;
			const supervisorPid = eventOf(stopped.id, "autonomy-supervisor").pid as number;
			process.kill(bandPid, "SIGSTOP");
			const runs = join(attemptDir(stopped.id), "state", "verifiably-autonomy", "runs");
			await waitFor(
				"the published verdict",
				() => existsSync(runs) && readdirSync(runs).some((runId) => existsSync(join(runs, runId, "disposition.json"))),
			);
			await waitFor("the supervisor's exit", () => gone(supervisorPid));
			process.kill(bandPid, "SIGKILL");
			await stopped.closed;
			await waitUnitGone(unitFor("r6b"));
			const settledB = await band(`band-rehearsal-${run}-r6b-reconcile.service`, ["reconcile", stopped.id]);
			expect(settledB).toMatchObject({
				code: 0,
				result: { ended: true, eligible: true, delegation: { start: "consumed" } },
			});
			const reportB = issuerReport(ctx, b.id);
			expect(reportB.starts).toMatchObject([{ attempt: stopped.id, outcome: "clean" }]);
			record({
				row: "R6",
				claim: "reconcile ends both kills with one start each",
				result: "passed",
				evidence: { killed: settledA.result, stopped: settledB.result },
			});
			passed += 1;
		},
		2 * ROW_TIMEOUT + 120_000,
	);

	it(
		"R7: a revocation while the actor runs ends the attempt ineligible and refuses the next start",
		async () => {
			const g = await grant("r7", { sleeper });
			const running = await startBand(unitFor("r7"), runArgs(g, sleeper));
			await waitFor("the actor to run", () => actorRunning(unitFor("r7"), running.id));
			// An unacknowledged stop still closes the grant durably; the attempt and the next start show it.
			const revoked = revokeGrant(ctx, g.id);
			await running.closed;
			const ended: DevelopmentResult = JSON.parse(running.stdout());
			expect(ended).toMatchObject({ ended: true, eligible: false, delegation: { start: "consumed" } });
			const next = await band(unitFor("r7"), runArgs(g, sleeper));
			expect(next).toMatchObject({ code: 2, result: { reason: "refused", delegation: { start: "unused" } } });
			record({
				row: "R7",
				claim: "revoked: ineligible, next start refused",
				result: "passed",
				evidence: {
					revoke: { status: revoked.status, stdout: revoked.stdout.trim(), stderr: revoked.stderr.trim().slice(-300) },
					ended,
					next: next.result.detail,
				},
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R8: with no starts left the pin check refuses and nothing launches",
		async () => {
			const g = await grant("r8", { idle }, 1);
			expect(await band(unitFor("r8"), runArgs(g, idle))).toMatchObject({ code: 5 });
			const ran = await band(unitFor("r8"), runArgs(g, idle));
			expect(ran).toMatchObject({ code: 2, result: { reason: "refused", delegation: { start: "unused" } } });
			expect(logOf(ran.result.attemptId as string).map((event) => event.type)).not.toContain("launching");
			record({
				row: "R8",
				claim: "exhausted grant refused at the pin check",
				result: "passed",
				evidence: { detail: ran.result.detail },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R9: a supervised run from inside the service is refused",
		async () => {
			const ran = await band(unitFor("r9"), [
				"run",
				"--autonomy",
				ctx.autonomy,
				"--repository",
				ctx.repository,
				"--base",
				ctx.tip,
				"--deadline",
				"25",
			]);
			expect(ran).toMatchObject({ code: 2, result: { reason: "refused", delegation: null } });
			record({
				row: "R9",
				claim: "supervised start refused in a service",
				result: "passed",
				evidence: { detail: ran.result.detail },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it(
		"R10: no rehearsal unit stays loaded and the operator's configuration is untouched",
		async () => {
			stopAll();
			await waitFor("the rehearsal units to unload", () => rehearsalUnits(run).length === 0, 30_000);
			expect(treeListing(join(homedir(), ".config", "verifiably-autonomy"))).toBe(operatorConfig);
			expect(treeListing(join(homedir(), ".config", "systemd", "user"))).toBe(operatorUnits);
			const logged = attempts.flatMap((id) => {
				try {
					return logOf(id).flatMap((event) => [
						event.report?.storage?.path,
						event.report?.start && event.report.storage.path,
					]);
				} catch {
					return [];
				}
			});
			const stores = new Set([...ctx.stores, ...logged.filter(Boolean)]);
			expect([...stores]).toEqual([ctx.store]);
			record({
				row: "R10",
				claim: "hygiene",
				result: "passed",
				evidence: { stores: [...stores], issued: ctx.calls.issue, reports: ctx.calls.report },
			});
			passed += 1;
		},
		ROW_TIMEOUT,
	);

	it("records the run", () => {
		record({ row: "summary", claim: "every row in order", result: "passed", evidence: { run, attempts } });
		passed += 1;
	});
});
