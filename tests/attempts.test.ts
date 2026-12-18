import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	attemptsRoot,
	createAttempt,
	openLocked,
	readAttemptSummaries,
	setState,
	stateBeforeRecovery,
	stateOf,
	unfinishedIds,
} from "../src/attempts.ts";
import { type BandEvent, EventLog } from "../src/events.ts";
import { tmpDir } from "./helpers/tmp.ts";

const ev = (type: string, fields: Record<string, unknown> = {}): BandEvent => ({
	type,
	at: "",
	...fields,
});

describe("attempts", () => {
	it("roots under XDG_STATE_HOME, else ~/.local/state", () => {
		expect(attemptsRoot({ XDG_STATE_HOME: "/s", HOME: "/h" })).toBe("/s/band/attempts");
		expect(attemptsRoot({ HOME: "/h" })).toBe("/h/.local/state/band/attempts");
	});
	it("creates a locked attempt with created then preparing", () => {
		const root = join(tmpDir(), "nested", "attempts");
		const a = createAttempt(root, { item: { ref: "tst-1" } }, "01J0000000000000000000000A");
		expect(a.log.read().events.map((e) => e.type)).toEqual(["created", "state"]);
		expect(openLocked(root, a.id)).toBeNull();
		a.lock.release();
		const again = openLocked(root, a.id);
		expect(again?.id).toBe(a.id);
		again?.lock.release();
	});
	it("derives state from the last state event, recovery and ended", () => {
		expect(stateOf([ev("created"), ev("state", { state: "preparing" }), ev("state", { state: "working" })])).toBe(
			"working",
		);
		expect(stateOf([ev("state", { state: "working" }), ev("recovery-started")])).toBe("recovering");
		expect(stateOf([ev("state", { state: "working" }), ev("ended", { reason: "completed" })])).toBe("ended");
		expect(
			stateBeforeRecovery([ev("state", { state: "reviewing" }), ev("recovery-started"), ev("recovery-started")]),
		).toBe("reviewing");
	});
	it("rejects malformed state events during state derivation", () => {
		const malformed = [
			ev("state"),
			ev("state", { state: 42 }),
			ev("state", { state: "unknown" }),
			ev("state", { state: "recovering" }),
			ev("state", { state: "ended" }),
		];
		for (const event of malformed) {
			expect(() => stateOf([event])).toThrow(/invalid state event/);
			expect(() => stateBeforeRecovery([event, ev("recovery-started")])).toThrow(/invalid state event/);
		}
	});
	it("refuses an existing attempt id without modifying its ended log", () => {
		const root = tmpDir();
		const id = "01J0000000000000000000000F";
		const existing = createAttempt(root, {}, id);
		existing.log.append("ended", { reason: "completed" });
		existing.lock.release();
		const original = readFileSync(join(existing.dir, "events.jsonl"), "utf8");
		let duplicate: ReturnType<typeof createAttempt> | undefined;
		try {
			expect(() => {
				duplicate = createAttempt(root, { item: "must not append" }, id);
			}).toThrow();
		} finally {
			duplicate?.lock.release();
		}
		expect(readFileSync(join(existing.dir, "events.jsonl"), "utf8")).toBe(original);
	});
	it("lists unfinished attempts, skipping empty directories and ended ones", () => {
		const root = tmpDir();
		const done = createAttempt(root, {}, "01J0000000000000000000000B");
		done.log.append("ended", { reason: "completed" });
		done.lock.release();
		const open = createAttempt(root, {}, "01J0000000000000000000000C");
		open.lock.release();
		mkdirSync(join(root, "01J0000000000000000000000D"));
		expect(unfinishedIds(root)).toEqual(["01J0000000000000000000000C"]);
	});
	it("lets an explicit skip predicate decide alone whether a consultation-waiting attempt is listed", () => {
		const root = tmpDir();
		const a = createAttempt(root, {}, "01J0000000000000000000000W");
		const questionId = "6f1c2b9e-0d4a-4c8e-9b7a-2f3e4d5c6b7a";
		a.log.append("question", {
			round: 1,
			attempt: a.id,
			questionId,
			asked: { questionId, expiresAt: 2_000 },
			deadlineMs: 3_000,
		});
		a.log.append("question-parked", { questionId });
		a.log.append("relay-asked", { questionId });
		a.lock.release();
		expect(unfinishedIds(root, { nowMs: 1_000 })).toEqual([]);
		expect(unfinishedIds(root, { nowMs: 1_000, skip: () => false })).toEqual([a.id]);
		expect(unfinishedIds(root, { nowMs: 1_000, skip: () => true })).toEqual([]);
	});
	it("repairs a torn last line when the lock is taken, and records what it dropped", () => {
		const root = tmpDir();
		const a = createAttempt(root, {}, "01J0000000000000000000000T");
		appendFileSync(join(a.dir, "events.jsonl"), '{"type":"sta');
		a.lock.release();
		expect(unfinishedIds(root)).toEqual([a.id]);
		const again = openLocked(root, a.id);
		const events = again?.log.read().events ?? [];
		expect(events.at(-1)).toMatchObject({
			type: "torn-tail-dropped",
			text: '{"type":"sta',
		});
		again?.lock.release();
	});
	it("lists an attempt whose log is unreadable, so recovery can report it", () => {
		const root = tmpDir();
		const a = createAttempt(root, {}, "01J0000000000000000000000U");
		appendFileSync(join(a.dir, "events.jsonl"), "not json\n");
		a.lock.release();
		expect(unfinishedIds(root)).toEqual([a.id]);
	});
	it("setState refuses recovering and ended, which have their own events", () => {
		const a = createAttempt(tmpDir(), {});
		// @ts-expect-error recovering is not settable
		expect(() => setState(a, "recovering")).toThrow(/own event/);
		a.lock.release();
	});
	it("releases the lock when a created event cannot be written", () => {
		const root = tmpDir();
		const id = "01J0000000000000000000000E";
		expect(() => createAttempt(root, { type: "reserved" }, id)).toThrow(/reserved/);
		const attempt = openLocked(root, id);
		expect(attempt).not.toBeNull();
		attempt?.lock.release();
	});
});

describe("readAttemptSummaries", () => {
	const canTestPermissions = typeof process.getuid === "function" && process.getuid() !== 0;
	const write = (root: string, id: string, events: [string, Record<string, unknown>][]) => {
		mkdirSync(join(root, id), { recursive: true });
		const log = new EventLog(join(root, id, "events.jsonl"));
		for (const [type, fields] of events) log.append(type, fields);
	};
	const created = (ref: string, requestId?: string): [string, Record<string, unknown>] => [
		"created",
		{ item: { source: "tasks", ref }, project: "tst", kind: "code-xs", request: { id: requestId } },
	];

	it("reads nothing from a missing root", () => {
		expect(readAttemptSummaries(join(tmpDir(), "none"))).toEqual({ attempts: [], storeError: null });
	});
	it("summarizes a full trail", () => {
		const root = tmpDir();
		write(root, "01A", [
			created("tst-1", "req-x"),
			["claiming", { ref: "tst-1" }],
			["claimed", { ref: "tst-1", session: "band:01A" }],
			["workspace", { branch: "band/tst-1-a", branchPoint: "abc" }],
			["verdict", { outcome: "passed", reasons: [], judges: [] }],
			["reported", { write: "park" }],
			["ended", { reason: "completed" }],
		]);
		expect(readAttemptSummaries(root).attempts).toEqual([
			{
				ok: true,
				events: new EventLog(join(root, "01A", "events.jsonl")).read().events,
				summary: {
					id: "01A",
					ref: "tst-1",
					project: "tst",
					kind: "code-xs",
					requestId: "req-x",
					claiming: true,
					claimed: true,
					claimRefused: false,
					reported: true,
					ended: "completed",
					verdict: "passed",
					branch: "band/tst-1-a",
					branchPoint: "abc",
					tornTail: false,
				},
			},
		]);
	});
	it("takes the last validated verdict event in readAttemptSummaries", () => {
		const root = tmpDir();
		write(root, "01MULTI", [
			created("tst-1", "req-x"),
			["verdict", { outcome: "passed", reasons: [], judges: [] }],
			["verdict", { outcome: "not-passed", reasons: ["checks"], judges: [] }],
		]);
		write(root, "01BADLAST", [
			created("tst-1", "req-x"),
			["verdict", { outcome: "passed", reasons: [], judges: [] }],
			["verdict", { outcome: "bogus", reasons: [], judges: [] }],
		]);
		write(root, "01BADFIRST", [
			created("tst-1", "req-x"),
			["verdict", { outcome: "bogus", reasons: [], judges: [] }],
			["verdict", { outcome: "incomplete", reasons: [], judges: [] }],
		]);
		const byId = Object.fromEntries(
			readAttemptSummaries(root)
				.attempts.filter((a) => a.ok)
				.map((a) => [a.summary.id, a.summary.verdict]),
		);
		expect(byId).toEqual({ "01MULTI": "not-passed", "01BADLAST": null, "01BADFIRST": "incomplete" });
	});
	it("ignores a stray file and skips a directory with no events yet", () => {
		const root = tmpDir();
		writeFileSync(join(root, "stray.txt"), "x");
		mkdirSync(join(root, "01EMPTY"));
		expect(readAttemptSummaries(root).attempts).toEqual([]);
	});
	it("reports a log it cannot parse, and one with no created event, as unreadable", () => {
		const root = tmpDir();
		mkdirSync(join(root, "01BAD"));
		writeFileSync(join(root, "01BAD", "events.jsonl"), "not json\n");
		write(root, "01NOC", [["state", { state: "preparing" }]]);
		const attempts = readAttemptSummaries(root).attempts;
		expect(attempts).toMatchObject([
			{ ok: false, id: "01BAD" },
			{ ok: false, id: "01NOC", error: expect.stringContaining("created") },
		]);
	});
	it("reports a torn tail without repairing it or taking the lock", () => {
		const root = tmpDir();
		write(root, "01T", [created("tst-1"), ["claiming", { ref: "tst-1" }]]);
		const path = join(root, "01T", "events.jsonl");
		appendFileSync(path, '{"type":"cla');
		const before = readFileSync(path);
		const [a] = readAttemptSummaries(root).attempts;
		expect(a).toMatchObject({ ok: true, summary: { tornTail: true, ended: null, requestId: null } });
		expect(readFileSync(path)).toEqual(before);
		expect(existsSync(join(root, "01T", "lock"))).toBe(false);
	});
	it("names a store it cannot list", () => {
		const file = join(tmpDir(), "not-a-dir");
		writeFileSync(file, "x");
		expect(readAttemptSummaries(file).storeError).toMatch(/not-a-dir/);
	});
	it.skipIf(!canTestPermissions)("reports a store below an inaccessible ancestor", () => {
		const parent = tmpDir();
		const root = join(parent, "attempts");
		mkdirSync(root);
		chmodSync(parent, 0);
		let store: ReturnType<typeof readAttemptSummaries>;
		try {
			store = readAttemptSummaries(root);
		} finally {
			chmodSync(parent, 0o700);
		}
		expect(store.storeError).toContain(root);
		expect(store.storeError).toMatch(/EACCES|permission denied/i);
	});
	it.skipIf(!canTestPermissions)("reports an inaccessible attempt directory", () => {
		const root = tmpDir();
		write(root, "01ACCESS", [created("tst-1")]);
		const dir = join(root, "01ACCESS");
		chmodSync(dir, 0);
		let store: ReturnType<typeof readAttemptSummaries>;
		try {
			store = readAttemptSummaries(root);
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(store.attempts).toMatchObject([
			{ ok: false, id: "01ACCESS", error: expect.stringMatching(/EACCES|permission denied/i) },
		]);
	});

	it("keeps src/attempts.ts free of upward revision imports and enforces subsystem index surfaces on touched modules", () => {
		const root = join(import.meta.dirname, "..", "src");
		const attemptsSrc = readFileSync(join(root, "attempts.ts"), "utf8");
		expect(attemptsSrc).not.toMatch(/from\s+["']\.\/revision\//);

		const admissionIndex = readFileSync(join(root, "admission", "index.ts"), "utf8");
		expect(admissionIndex.trimStart()).toMatch(/^(\/\/|\/\*)/);
		const resolutionIndex = readFileSync(join(root, "resolution", "index.ts"), "utf8");
		expect(resolutionIndex.trimStart()).toMatch(/^(\/\/|\/\*)/);
		expect(resolutionIndex).not.toMatch(/\b(parseDecision|parseObservationIntent|decisionDigest|activeDecisions)\b/);

		const collectTs = (dir: string, base = ""): string[] => {
			const out: string[] = [];
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const rel = base ? `${base}/${entry.name}` : entry.name;
				if (entry.isDirectory()) out.push(...collectTs(join(dir, entry.name), rel));
				else if (/\.(?:c|m)?ts$/.test(entry.name)) out.push(rel);
			}
			return out;
		};
		for (const rel of collectTs(root)) {
			if (rel.startsWith("resolution/")) continue;
			const text = readFileSync(join(root, rel), "utf8");
			expect(text, rel).not.toMatch(/(?:from\s+|import\s*\(\s*)["'](?:\.\.?\/)+resolution\/(?!index\.ts["'])/);
		}
		const scriptsRoot = join(import.meta.dirname, "..", "scripts");
		for (const rel of collectTs(scriptsRoot)) {
			const text = readFileSync(join(scriptsRoot, rel), "utf8");
			expect(text, `scripts/${rel}`).not.toMatch(
				/(?:from\s+|import\s*\(\s*)["'](?:\.\.?\/)+src\/resolution\/(?!index\.ts["'])/,
			);
		}

		const touchedCallers = [
			"revision/consultation.ts",
			"commands/resolve.ts",
			"commands/revision.ts",
			"revision-lifecycle.ts",
			"recovery.ts",
			"run.ts",
			"change-attempt.ts",
			"reporting.ts",
			"review.ts",
		];
		for (const rel of touchedCallers) {
			const text = readFileSync(join(root, rel), "utf8");
			expect(text, rel).not.toMatch(/conversation\/(question|inbox)\.ts/);
			expect(text, rel).not.toMatch(/admission\/observe\.ts/);
			expect(text, rel).not.toMatch(/adapters\/tasks\/claim\.ts/);
		}
	});

	it("keeps the tasks adapter below consultation, review, verdict and sweep, and revision projection below consultation and resolution", () => {
		const root = join(import.meta.dirname, "..", "src");
		const below = [
			...readdirSync(join(root, "adapters", "tasks")).map((f) => join("adapters", "tasks", f)),
			...readdirSync(join(root, "revision", "projection")).map((f) => join("revision", "projection", f)),
		].filter((rel) => rel.endsWith(".ts"));
		expect(below).toContain(join("adapters", "tasks", "recover.ts"));
		for (const rel of below) {
			const text = readFileSync(join(root, rel), "utf8");
			expect(text, rel).not.toMatch(/from\s+["'][./]*revision\/(index|consultation)\.ts["']/);
			expect(text, rel).not.toMatch(/from\s+["']\.\.\/(index|consultation)\.ts["']/);
			expect(text, rel).not.toMatch(/["'][./]*\/(review|verdict|sweep)\.ts["']/);
			if (rel.startsWith("revision")) {
				expect(text, rel).not.toMatch(/adapters\/tasks\//);
				expect(text, rel).not.toMatch(/from\s+["']\.\.\/\.\.\/resolution\//);
			}
		}
	});
});
