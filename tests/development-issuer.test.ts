import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { developmentEnvironment } from "../src/development/attempt.ts";
import {
	FACTS_BYTES,
	type IssuerReport,
	REPORT_BYTES,
	askIssuer,
	closeRun,
	factsBytes,
	parseIssuerReport,
	replyReserve,
} from "../src/development/issuer.ts";
import { EventLog } from "../src/events.ts";
import { allocateFixture, fixturePaths, fixtureRun, sha256 } from "./fixtures/development-receipts.ts";
import {
	type FixtureIssuer,
	calls,
	issuerReply,
	issuerRow,
	makeSupervisorFixture,
	pythonJson,
	writeIssuer,
} from "./fixtures/development-supervisor.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const attempt = "01KMB0000000000000000000AA";
const storage = {
	path: "/home/operator/.local/state/verifiably-autonomy/delegations/crew-pool",
	device: 2049,
	inode: 42,
};
const digest = "c".repeat(64);
const verdict = "e".repeat(64);

function issuer(overrides: Partial<FixtureIssuer> = {}): FixtureIssuer {
	return { grantDigest: digest, storage, closed: null, startsLeft: 3, row: null, ...overrides };
}

const cleanRow = { run: fixtureRun, allocated: true, outcome: "clean", dispositionSha256: verdict, leftover: [] };

function issuerFixture() {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-issuer-"));
	roots.push(root);
	const fixture = makeSupervisorFixture(root, "complete");
	const attemptDir = join(root, "attempt");
	mkdirSync(attemptDir, { mode: 0o700 });
	const env = developmentEnvironment(attemptDir);
	const ask = (timeoutMs?: number) =>
		askIssuer(fixture.request.autonomy, "crew-pool", attempt, env, attemptDir, undefined, timeoutMs);
	return { ...fixture, attemptDir, env, ask };
}

const reply = (state: FixtureIssuer, attemptId = attempt, dir = "/attempt") =>
	Buffer.from(issuerReply(dir, attemptId, state));

function edited(state: FixtureIssuer, edit: (top: Record<string, unknown>) => void): Buffer {
	const top = JSON.parse(reply(state).toString());
	edit(top);
	return Buffer.from(`${pythonJson(top)}\n`);
}

it("reads the producer's report for one attempt", async () => {
	const { control, ask, attemptDir } = issuerFixture();
	const state = issuer({ row: cleanRow, startsLeft: 2 });
	writeIssuer(control, state);
	const answer = await ask();
	if (!("report" in answer)) throw new Error(answer.unavailable);
	const printed = Buffer.from(issuerReply(attemptDir, attempt, state));
	expect(answer.report).toEqual({
		sha256: sha256(printed),
		grantDigest: digest,
		storage,
		closed: null,
		startsLeft: 2,
		start: { run: fixtureRun, allocated: true, outcome: "clean", dispositionSha256: verdict, leftover: [] },
	} satisfies IssuerReport);
});

it("returns no start when the attempt has no row", async () => {
	const { control, ask } = issuerFixture();
	writeIssuer(control, issuer());
	const answer = await ask();
	expect(answer).toMatchObject({ report: { start: null, startsLeft: 3, closed: null } });
});

it.each(["extra-field", "garbage", "two-rows"] as const)("refuses a %s report", async (fault) => {
	const { control, ask } = issuerFixture();
	const state = issuer({ row: cleanRow, fault });
	writeIssuer(control, state);
	const bytes = fault === "garbage" ? Buffer.from("not a report\n") : reply(state);
	expect(() => parseIssuerReport(bytes, attempt)).toThrow();
	expect(await ask()).toEqual({ unavailable: expect.any(String) });
});

it("refuses a row that names another attempt", () => {
	const state = issuer({ row: cleanRow });
	expect(() => parseIssuerReport(reply(state, "01KMB0000000000000000000BB"), attempt)).toThrow(/another attempt/);
});

it("refuses a missing or mistyped field", () => {
	const state = issuer({ row: cleanRow });
	expect(parseIssuerReport(reply(state), attempt).start?.run).toBe(fixtureRun);
	const top: [string, unknown][] = [
		["grant", "terms"],
		["grant_digest", "C".repeat(64)],
		["storage", { path: "relative", device: 1, inode: 1 }],
		["closed", "lapsed"],
		["starts_left", -1],
		["starts", {}],
	];
	for (const [field, value] of top) {
		expect(() =>
			parseIssuerReport(
				edited(state, (r) => delete r[field]),
				attempt,
			),
		).toThrow();
		expect(() =>
			parseIssuerReport(
				edited(state, (r) => {
					r[field] = value;
				}),
				attempt,
			),
		).toThrow();
	}
	const start: [string, unknown][] = [
		["attempt", 7],
		["run", "A".repeat(32)],
		["allocated", "yes"],
		["outcome", "settled"],
		["disposition_sha256", null],
		["leftover", ["relative"]],
		["roots", { state: "/s" }],
	];
	for (const [field, value] of start) {
		const row = (r: Record<string, unknown>) => (r.starts as Record<string, unknown>[])[0];
		expect(() =>
			parseIssuerReport(
				edited(state, (r) => delete row(r)[field]),
				attempt,
			),
		).toThrow();
		expect(() =>
			parseIssuerReport(
				edited(state, (r) => {
					row(r)[field] = value;
				}),
				attempt,
			),
		).toThrow();
	}
});

it("refuses trailing-slash non-root paths consistently with receipts", () => {
	const state = issuer({ row: cleanRow });
	expect(() =>
		parseIssuerReport(
			edited(state, (r) => {
				(r.storage as Record<string, unknown>).path = `${storage.path}/`;
			}),
			attempt,
		),
	).toThrow(/storage is invalid/);
	expect(() =>
		parseIssuerReport(
			edited(state, (r) => {
				const row = (r.starts as Record<string, unknown>[])[0];
				(row.roots as Record<string, unknown>).state = "/attempt/state/";
			}),
			attempt,
		),
	).toThrow(/missing or mistyped/);
	expect(() =>
		parseIssuerReport(
			edited(state, (r) => {
				const row = (r.starts as Record<string, unknown>[])[0];
				(row.roots as Record<string, unknown>).cache = "/attempt/cache/";
			}),
			attempt,
		),
	).toThrow(/missing or mistyped/);
	const notAllocated = issuer({
		row: {
			run: fixtureRun,
			allocated: false,
			outcome: "not-allocated",
			dispositionSha256: null,
			leftover: ["/attempt/state/runs/x/"],
		},
	});
	expect(() => parseIssuerReport(reply(notAllocated), attempt)).toThrow(/missing or mistyped/);
});

it("refuses facts that serialize over 48 KiB and a third leftover path", () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-issuer-log-"));
	roots.push(root);
	const withPath = (filler: string) => issuer({ storage: { ...storage, path: `/${filler}` } });
	const base = factsBytes(parseIssuerReport(reply(withPath("")), attempt));
	const extra = FACTS_BYTES - base;
	const controls = Math.floor(extra / 12);
	const quotes = Math.floor((extra - 6 * controls) / 4);
	const filler = "\u0001".repeat(controls) + '"'.repeat(quotes) + "a".repeat(extra - 6 * controls - 2 * quotes);
	const report = parseIssuerReport(reply(withPath(filler)), attempt);
	const log = new EventLog(join(root, "events.jsonl"));
	log.append("delegation-report", { report, unavailable: null });
	const line = readFileSync(log.path, "utf8");
	const logged = `"report":${JSON.stringify(report)}`;
	expect(line).toContain(logged);
	expect(Buffer.byteLength(logged) - Buffer.byteLength('"report":')).toBe(FACTS_BYTES);
	expect(() => parseIssuerReport(reply(withPath(`${filler}a`)), attempt)).toThrow(/facts exceed/);

	const leftover = ["/a/runs/x", "/a/scratch/x", "/a/third"];
	const three = issuer({ row: { ...cleanRow, outcome: "not-allocated", dispositionSha256: null, leftover } });
	expect(() => parseIssuerReport(reply(three), attempt)).toThrow(/leftover/);
	const two = issuer({
		row: { ...cleanRow, outcome: "not-allocated", dispositionSha256: null, leftover: leftover.slice(0, 2) },
	});
	expect(parseIssuerReport(reply(two), attempt).start?.leftover).toEqual(leftover.slice(0, 2));
});

it("reserves enough reply room for the largest valid row", () => {
	const attemptDir = "/home/opérateur/.local/state/band/development-attempts/01KMB0000000000000000000AA";
	const stateRoot = join(attemptDir, "state", "verifiably-autonomy");
	const cacheRoot = join(attemptDir, "cache", "verifiably-autonomy");
	const run = fixtureRun;
	// A cgroup path of PATH_MAX bytes, each a control character that the producer escapes to six bytes.
	const cgroup = `/${"\u0001".repeat(4095)}`;
	const fields = {
		ordinal: 2 ** 31,
		at: 9_999_999_999,
		repository: "r".repeat(64),
		actor: "a".repeat(64),
		base: "f".repeat(64),
		deadline_seconds: 86_400.5,
		caller: { unit: `${"u".repeat(247)}.service`, cgroup, invocation_id: "f".repeat(32) },
	};
	const empty = Buffer.byteLength(issuerReply(attemptDir, attempt, issuer()));
	const rows = [
		{
			run,
			allocated: false,
			outcome: "not-allocated",
			dispositionSha256: null,
			leftover: [join(stateRoot, "runs", run), join(cacheRoot, "scratch", run)],
		},
		{ run, allocated: true, outcome: "quarantined", dispositionSha256: verdict, leftover: [] },
	];
	for (const row of rows) {
		const full = Buffer.byteLength(
			issuerReply(attemptDir, attempt, issuer({ closed: "containment", row, rowFields: fields })),
		);
		expect(issuerRow(attemptDir, attempt, row, fields).roots).toEqual({ state: stateRoot, cache: cacheRoot });
		expect(full - empty).toBeLessThanOrEqual(replyReserve(stateRoot, cacheRoot));
	}
});

it("reports the reply's length beside the report", async () => {
	const { control, ask } = issuerFixture();
	writeIssuer(control, issuer({ replyBytes: 4096 }));
	expect(await ask()).toMatchObject({ replyBytes: 4096, report: { start: null } });
});

it("answers unavailable for exit 2, a timeout and an oversized report", async () => {
	const { control, ask } = issuerFixture();
	writeIssuer(control, issuer({ fault: "exit2" }));
	expect(await ask()).toEqual({ unavailable: "delegation report exited 2" });
	writeIssuer(control, issuer({ fault: "oversized" }));
	expect(reply(issuer({ fault: "oversized" })).length).toBeGreaterThan(REPORT_BYTES);
	expect(await ask()).toEqual({ unavailable: "delegation report exceeded its byte bound" });
	writeIssuer(control, issuer({ fault: "hang" }));
	expect(await ask(2_000)).toEqual({ unavailable: "delegation report timed out" });
	const hung = calls(control).at(-1);
	expect(hung?.command).toBe("report");
	expect(() => process.kill(hung?.pid ?? 0, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
});

it("keeps a complete reply when interrupted after it arrives, and not before", async () => {
	const { control, request, env, attemptDir } = issuerFixture();
	const interrupted = async (fault: "linger" | "hang") => {
		writeIssuer(control, issuer({ fault }));
		const before = calls(control).length;
		const controller = new AbortController();
		const asked = askIssuer(request.autonomy, "crew-pool", attempt, env, attemptDir, controller.signal, 10_000);
		const until = Date.now() + 5_000;
		while (calls(control).length === before && Date.now() < until) await setTimeout(20);
		await setTimeout(300);
		controller.abort();
		return asked;
	};
	expect(await interrupted("linger")).toMatchObject({ report: { start: null } });
	expect(await interrupted("hang")).toEqual({ unavailable: "delegation report cancelled" });
});

it("passes only the private environment and the attempt directory as cwd", async () => {
	const { control, ask, env, attemptDir } = issuerFixture();
	writeIssuer(control, issuer());
	await ask();
	const [call] = calls(control);
	expect(call).toMatchObject({ command: "report", cwd: attemptDir });
	expect(call.args).toEqual(["delegation", "report", "crew-pool", "--attempt", attempt]);
	expect(call.env).toEqual(env);
});

it("closeRun runs `run close <run>` once and resolves whatever it exits", async () => {
	const { control, request, attemptDir, env } = issuerFixture();
	const delegation = { id: "crew-pool", attempt, grantDigest: digest, storage };
	allocateFixture(attemptDir, { ...request, delegation });
	const row = { ...cleanRow, outcome: "unfinished", dispositionSha256: null };
	writeIssuer(control, issuer({ row, close: "unwired" }));
	await closeRun(request.autonomy, fixtureRun, env, attemptDir);
	expect(calls(control).map((call) => [call.command, call.args])).toEqual([["close", ["run", "close", fixtureRun]]]);
	const published = JSON.parse(readFileSync(join(fixturePaths(attemptDir).directory, "disposition.json"), "utf8"));
	expect(published.disposition).toBe("unwired");
	const grant = JSON.parse(readFileSync(join(fixturePaths(attemptDir).directory, "grant.json"), "utf8"));
	expect(grant.delegation.storage).toEqual(storage);
});
