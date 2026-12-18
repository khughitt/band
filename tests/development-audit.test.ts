import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	EVIDENCE_EVENT_BYTES,
	RECOVERY_OBSERVATIONS,
	REQUEST_EVENT_BYTES,
	appendDelegated,
	readAudit,
	replayAudit,
} from "../src/development/audit.ts";
import { FACTS_BYTES } from "../src/development/issuer.ts";
import { type BandEvent, EventLog, eventLine } from "../src/events.ts";
import { fixtureBootId } from "./fixtures/development-receipts.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const at = "2026-11-28T00:00:00.000Z";
const e = (type: string, fields: Record<string, unknown> = {}): BandEvent => ({ type, at, ...fields });
const runner = { pid: 4242, startTicks: "123456", bootId: fixtureBootId, host: "host-a" };
const attempt = "01KMB0000000000000000000AA";
const digest = "d".repeat(64);
const run = "a".repeat(32);
const store = {
	path: "/home/operator/.local/state/verifiably-autonomy/delegations/crew-pool",
	device: 2049,
	inode: 42,
};
const otherStore = { ...store, inode: 43 };
const supervisedRequest = {
	autonomy: "/opt/autonomy/bin/autonomy",
	repository: "/work/source",
	base: "b".repeat(40),
	deadlineSeconds: 2,
	failAfterBundle: false,
};
const delegation = { id: "crew-pool", grantDigest: digest, attempt };
const actor = ["/usr/bin/sh", "-c", "exit 0"];

const created = (request: Record<string, unknown> = supervisedRequest) => [
	e("created", { mode: "development", request, runner }),
	e("state", { state: "preparing" }),
];
const delegatedCreated = (argv = actor) => created({ ...supervisedRequest, delegation, actor: argv });

type Row = { run: string; allocated: boolean; outcome: string; dispositionSha256: string | null; leftover: string[] };
const row = (outcome: string, overrides: Partial<Row> = {}): Row => ({
	run,
	allocated: outcome !== "not-allocated",
	outcome,
	dispositionSha256: ["clean", "idle", "quarantined", "unwired"].includes(outcome) ? "2".repeat(64) : null,
	leftover: [],
	...overrides,
});
const facts = (start: Row | null = null, overrides: Record<string, unknown> = {}) => ({
	sha256: "1".repeat(64),
	grantDigest: digest,
	storage: store,
	closed: null,
	startsLeft: 3,
	start,
	...overrides,
});
const pinned = e("delegation-pin", { outcome: "pinned", detail: null, report: facts() });
const launching = e("launching");
const supervisor = e("autonomy-supervisor", { ...runner, pid: 4343 });
const observed = (exit: number | null = 0) =>
	e("supervisor-observed", { supervisorExit: exit, escalated: false, failure: null });
const header = e("autonomy-run", { runId: run });
const disposition = (kind = "clean") =>
	e("autonomy-disposition", {
		runId: run,
		disposition: kind,
		dispositionSha256: "2".repeat(64),
		grantSha256: "3".repeat(64),
		candidateSha256: kind === "clean" ? "4".repeat(64) : null,
	});
const ended = (reason: string, start: string, fields: Record<string, unknown> = {}) =>
	e("ended", { reason, supervisorExit: null, detail: null, start, report: null, ...fields });
const launched = () => [...delegatedCreated(), pinned, launching, supervisor];

const live = () => [
	...launched(),
	header,
	observed(0),
	disposition(),
	ended("settled", "consumed", { supervisorExit: 0 }),
];
const recovered = () => [
	...launched(),
	e("delegation-start", { report: facts(row("running")) }),
	e("delegation-report", { report: facts(row("unfinished")), unavailable: null }),
	header,
	disposition(),
	ended("settled", "consumed", { report: facts(row("clean")) }),
];

it("replays every supervised log shape exactly as before", () => {
	const settled = replayAudit([
		...created(),
		header,
		disposition(),
		e("ended", { reason: "settled", supervisorExit: 0, detail: null }),
		e("development-declined", { runId: run, candidateSha256: "4".repeat(64) }),
	]);
	expect(settled).toMatchObject({
		request: supervisedRequest,
		actor: null,
		runId: run,
		declined: true,
		ending: { reason: "settled", supervisorExit: 0, detail: null, start: null, report: null },
		pinCheck: null,
		launching: false,
	});
	expect(settled.request).toEqual(supervisedRequest);
	const refused = replayAudit([...created(), e("ended", { reason: "refused", supervisorExit: 2, detail: "no" })]);
	expect(refused.ending?.reason).toBe("refused");
	const cancelled = replayAudit([
		...created(),
		e("cancellation-requested", { cause: "operator" }),
		header,
		disposition(),
		e("ended", { reason: "cancelled", supervisorExit: 0, detail: "x" }),
	]);
	expect(cancelled).toMatchObject({ cancellation: "operator", ending: { reason: "cancelled" } });
	const diagnosed = replayAudit([
		...created(),
		e("development-diagnostic", { detail: "lost" }),
		header,
		disposition("quarantined"),
		e("ended", { reason: "unverifiable", supervisorExit: 1, detail: "x" }),
	]);
	expect(diagnosed.ending?.reason).toBe("unverifiable");
	expect(() =>
		replayAudit([...created(), header, e("ended", { reason: "unverifiable", supervisorExit: 1, detail: null })]),
	).toThrow();
});

it("replays a delegated attempt through each ending", () => {
	const never = [...delegatedCreated()];
	const refusedPin = e("delegation-pin", {
		outcome: "refused",
		detail: "closed",
		report: facts(null, { closed: "revoked" }),
	});
	const conflictPin = e("delegation-pin", { outcome: "conflict", detail: "row", report: facts(row("running")) });
	const cases: [string, BandEvent[]][] = [
		["refused, unused", [...never, refusedPin, ended("refused", "unused")]],
		["refused at exit 2", [...launched(), observed(2), ended("refused", "unused", { supervisorExit: 2 })]],
		[
			"not-allocated without a run",
			[
				...launched(),
				observed(2),
				ended("not-allocated", "consumed", { supervisorExit: 2, report: facts(row("not-allocated")) }),
			],
		],
		[
			"not-allocated with a run",
			[...launched(), header, ended("not-allocated", "consumed", { report: facts(row("not-allocated")) })],
		],
		["settled, agreeing exit", live()],
		["settled from a matching report", recovered()],
		["unverifiable, conflict", [...never, conflictPin, ended("unverifiable", "conflict")]],
		[
			"cancelled, conflict",
			[...never, conflictPin, e("cancellation-requested", { cause: "operator" }), ended("cancelled", "conflict")],
		],
		[
			"cancelled with a run",
			[
				...launched(),
				header,
				e("cancellation-requested", { cause: "operator" }),
				disposition(),
				ended("cancelled", "consumed"),
			],
		],
		["unverifiable before launch", [...never, pinned, ended("unverifiable", "unused")]],
	];
	for (const [name, events] of cases) {
		const audit = replayAudit(events);
		expect(audit.ending, name).not.toBeNull();
		expect(audit.ending?.start, name).toBe((events.at(-1) as BandEvent).start);
	}
});

const refusals: [string, BandEvent[]][] = [
	["a new event on a supervised log", [...created(), launching]],
	[
		"a delegation field on a supervised ending",
		[...created(), e("ended", { reason: "refused", supervisorExit: 2, detail: null, start: "unused" })],
	],
	["a repeated event", [...launched(), supervisor]],
	["launching without a pinned check", [...delegatedCreated(), launching]],
	[
		"launching after a refused check",
		[...delegatedCreated(), e("delegation-pin", { outcome: "refused", detail: null, report: null }), launching],
	],
	["autonomy-supervisor before the pin", [...delegatedCreated(), supervisor]],
	[
		"ended without start",
		[...launched(), e("ended", { reason: "unverifiable", supervisorExit: null, detail: null, report: null })],
	],
	["refused with consumed", [...launched(), observed(2), ended("refused", "consumed", { supervisorExit: 2 })]],
	["unused beside autonomy-run", [...launched(), header, ended("unverifiable", "unused")]],
	[
		"unused beside delegation-start",
		[...launched(), e("delegation-start", { report: facts(row("running")) }), ended("unverifiable", "unused")],
	],
	["not-allocated with a pin", [...launched(), header, disposition("quarantined"), ended("not-allocated", "consumed")]],
	[
		"settled with a null exit and no matching report",
		[
			...launched(),
			header,
			disposition(),
			ended("settled", "consumed", { report: facts(row("clean", { dispositionSha256: "9".repeat(64) })) }),
		],
	],
	[
		"settled with a contradicting exit",
		[...launched(), header, observed(1), disposition(), ended("settled", "consumed", { supervisorExit: 1 })],
	],
	[
		"settled beside a cancellation",
		[
			...launched(),
			e("cancellation-requested", { cause: "supervision-timeout" }),
			header,
			disposition(),
			ended("settled", "consumed", { supervisorExit: 0 }),
		],
	],
	["a run with no pin ending refused", [...launched(), header, ended("refused", "consumed")]],
	["conflict without a conflict pin", [...launched(), ended("unverifiable", "conflict")]],
	[
		"delegation-start after autonomy-run",
		[...launched(), header, e("delegation-start", { report: facts(row("running")) })],
	],
	["delegation-start without a row", [...launched(), e("delegation-start", { report: facts() })]],
	[
		"delegation-start from another store",
		[...launched(), e("delegation-start", { report: facts(row("running"), { storage: otherStore }) })],
	],
	[
		"delegation-report before launching",
		[...delegatedCreated(), pinned, e("delegation-report", { report: null, unavailable: "x" })],
	],
	[
		"delegation-report with both fields",
		[...launched(), e("delegation-report", { report: facts(), unavailable: "x" })],
	],
	["supervisor-observed before launching", [...delegatedCreated(), pinned, observed(0)]],
	["autonomy-disposition before autonomy-run", [...launched(), disposition()]],
	["any event but a decline after ended", [...live(), e("delegation-report", { report: null, unavailable: "x" })]],
	["a diagnostic on a delegated log", [...launched(), e("development-diagnostic", { detail: "x" })]],
	["a launching event with fields", [...delegatedCreated(), pinned, e("launching", { pid: 1 })]],
	["an actor with a NUL byte", delegatedCreated(["a\0b"])],
	["a delegation without an actor", created({ ...supervisedRequest, delegation, actor: [] })],
	[
		"a delegation-report past the observation limit",
		[
			...launched(),
			...Array.from({ length: RECOVERY_OBSERVATIONS + 1 }, (_, i) =>
				e("delegation-report", { report: null, unavailable: `x${i}` }),
			),
		],
	],
];

it.each(refusals)("refuses %s", (_name, events) => {
	expect(() => replayAudit(events)).toThrow(/invalid development attempt event/);
});

it("replays a supervisor that could not be spawned", () => {
	const failed = e("supervisor-observed", { supervisorExit: null, escalated: false, failure: "spawn EACCES" });
	const audit = replayAudit([...delegatedCreated(), pinned, launching, failed]);
	expect(audit).toMatchObject({ launching: true, supervisor: null, observed: { failure: "spawn EACCES" } });
});

it.each(["live", "recovered"] as const)("replays the %s order of evidence", (order) => {
	const audit = replayAudit(order === "live" ? live() : recovered());
	expect(audit).toMatchObject({ runId: run, launching: true, ending: { reason: "settled", start: "consumed" } });
	if (order === "recovered") {
		expect(audit.issuerProof?.start?.outcome).toBe("running");
		expect(audit.reports).toBe(1);
		expect(audit.lastReport).toMatchObject({ start: { outcome: "unfinished" } });
	} else expect(audit.observed).toEqual({ supervisorExit: 0, escalated: false, failure: null });
});

function logAt(events: BandEvent[]) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-audit-"));
	roots.push(root);
	const log = new EventLog(join(root, "events.jsonl"));
	for (const { type, at: _at, ...fields } of events) log.append(type, fields);
	return { root, log };
}

/** A storage path whose facts serialize to exactly FACTS_BYTES. */
function largestFacts(start: Row | null, salt: string) {
	const small = Buffer.byteLength(JSON.stringify(facts(start, { storage: { ...store, path: `/${salt}` } })));
	return facts(start, {
		storage: { ...store, path: `/${salt}${"\u0001".repeat(Math.floor((FACTS_BYTES - small) / 6))}` },
	});
}

it("validates a settlement written at the observation limit", () => {
	// Every byte a control character: the largest legal argv at its worst JSON expansion.
	const argv = Array.from({ length: 64 }, () => "\u0001".repeat(512));
	const first = delegatedCreated(argv);
	expect(eventLine(first[0]).length).toBeLessThan(REQUEST_EVENT_BYTES);
	const reports = Array.from({ length: RECOVERY_OBSERVATIONS }, (_, i) => {
		const report = largestFacts(row(i % 2 ? "running" : "unfinished"), `r${i}`);
		expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(FACTS_BYTES);
		return e("delegation-report", { report, unavailable: null });
	});
	const settling = largestFacts(row("clean"), "final");
	const events = [
		...first,
		pinned,
		launching,
		supervisor,
		...reports,
		header,
		disposition(),
		ended("settled", "consumed", { report: settling }),
	];
	for (const event of events.slice(2)) expect(eventLine(event).length).toBeLessThanOrEqual(EVIDENCE_EVENT_BYTES);
	const { root } = logAt(events);
	expect(statSync(join(root, "events.jsonl")).size).toBeLessThan(4 * 1024 * 1024);
	const { audit } = readAudit(root);
	expect(audit).toMatchObject({ reports: RECOVERY_OBSERVATIONS, ending: { reason: "settled", report: settling } });
});

it("cuts a long detail and refuses a delegated event over 64 KiB", () => {
	const { log } = logAt(delegatedCreated());
	appendDelegated(log, "delegation-pin", { outcome: "refused", detail: `${"é".repeat(2048)}`, report: null });
	const last = JSON.parse(readFileSync(log.path, "utf8").trim().split("\n").at(-1) ?? "");
	expect(Buffer.byteLength(last.detail)).toBe(1024);
	const before = readFileSync(log.path);
	const huge = facts(null, { storage: { ...store, path: `/${"x".repeat(EVIDENCE_EVENT_BYTES)}` } });
	expect(() => appendDelegated(log, "delegation-report", { report: huge, unavailable: null })).toThrow(/budget/);
	expect(readFileSync(log.path)).toEqual(before);
});

it("carries the creator's host and boot, the issuer proof and the header proof", () => {
	const audit = replayAudit(recovered().slice(0, -2));
	expect(audit.creator).toEqual(runner);
	expect(audit.supervisor).toEqual({ ...runner, pid: 4343 });
	expect(audit.issuerProof).toEqual(facts(row("running")));
	expect(audit.runId).toBe(run);
	expect(audit.ending).toBeNull();
});

it("derives the pinned store and delegation from created and delegation-pin", () => {
	expect(replayAudit(delegatedCreated()).request.delegation).toEqual(delegation);
	const audit = replayAudit([...delegatedCreated(), pinned]);
	expect(audit.request.delegation).toEqual({ ...delegation, storage: store });
	expect(audit.actor).toEqual(actor);
	expect(audit.pinCheck).toEqual({ outcome: "pinned", detail: null, report: facts() });
});

it("refuses trailing-slash non-root paths in created request, store and leftovers", () => {
	expect(() => replayAudit(created({ ...supervisedRequest, autonomy: `${supervisedRequest.autonomy}/` }))).toThrow(
		/created request/,
	);
	expect(() => replayAudit(created({ ...supervisedRequest, repository: `${supervisedRequest.repository}/` }))).toThrow(
		/created request/,
	);
	const slashStore = e("delegation-pin", {
		outcome: "pinned",
		detail: null,
		report: facts(null, { storage: { ...store, path: `${store.path}/` } }),
	});
	expect(() => replayAudit([...delegatedCreated(), slashStore])).toThrow(/delegation-pin/);
	const slashLeftover = e("delegation-pin", {
		outcome: "conflict",
		detail: "row",
		report: facts(row("not-allocated", { leftover: ["/tmp/leftover/"] })),
	});
	expect(() => replayAudit([...delegatedCreated(), slashLeftover])).toThrow(/delegation-pin/);
});
