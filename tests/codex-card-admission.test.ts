import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import {
	type Card,
	type CodexControl,
	type CodexRecipe,
	admitCodexCard,
	codexControlValid,
	openCard,
	prepareCardCodexFixture,
	prepareCardFixture,
	reconcile,
	reserveCodex,
} from "../src/review-card/index.ts";
import { observeProcess, reserveNative, startTicks } from "../src/review-card/journal.ts";
import type { CardBackend, LaunchGate } from "../src/review-card/sandbox.ts";
import { type Exit, type SpawnSpec, plainSpawner } from "../src/scopes.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const repo = realpathSync(new URL("..", import.meta.url).pathname);
const codexFixture = readFileSync(new URL("fixtures/review-card/codex.ts", import.meta.url));
const claudeFixture = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));
const fake = { pid: 90_001_000, startTicks: "17" };
const fakeLaunch = { wrapper: fake, init: { ...fake, pid: fake.pid + 1 }, inner: { ...fake, pid: fake.pid + 2 } };
const signal = () => new AbortController().signal;

function validControl(overrides: Partial<CodexControl> = {}, base = Date.now()): CodexControl {
	return {
		schema: 1,
		authMode: "chatgpt",
		spendableCredits: 0,
		autoReload: false,
		exclusiveCustody: true,
		accountBinding: sha("offline-fixture-codex-account"),
		validFrom: new Date(base - 60_000).toISOString(),
		validUntil: new Date(base + 60_000).toISOString(),
		...overrides,
	};
}

function prepareCodex(control: CodexControl = validControl()) {
	return prepareCardCodexFixture(join(realpathSync(tmpDir()), "card"), repo, codexFixture, artifactContents, control);
}

function readJournal(card: Card) {
	const result = new EventLog(join(card.root, "state", "journal.jsonl")).read();
	expect(result.tornTail).toBe(false);
	return result.events;
}

function setPreflightScenario(card: Card, scenario: string) {
	writeFileSync(join(card.root, "slots", "preflight", "scenario"), scenario, { mode: 0o600 });
}

function portableBackend(
	card: Card<CodexRecipe>,
	hooks: {
		onStart?: (spec: SpawnSpec, gate: LaunchGate) => void;
		onDone?: (spec: SpawnSpec, gate: LaunchGate, exit: Exit) => void;
	} = {},
): { backend: CardBackend; launches: { argv: string[]; slot: LaunchGate["slot"]; env: Record<string, string> }[] } {
	const launches: { argv: string[]; slot: LaunchGate["slot"]; env: Record<string, string> }[] = [];
	const backend: CardBackend = (spec, gate) => {
		launches.push({ argv: [...spec.argv], slot: gate.slot, env: { ...spec.env } });
		hooks.onStart?.(spec, gate);
		const slotDir =
			gate.slot === "preflight"
				? join(card.root, "slots", "preflight")
				: gate.slot
					? card.data.slots[gate.slot].output
					: undefined;
		if (!slotDir) throw Error("portable backend requires a bound slot");
		const env = { ...spec.env, BAND_FIXTURE_SLOT: slotDir };
		const running = plainSpawner({ ...spec, env });
		const pid = running.child.pid;
		if (pid !== undefined) {
			gate.recordLaunch({
				wrapper: fake,
				init: { ...fake, pid: fake.pid + 1 },
				inner: { pid, startTicks: startTicks(pid) },
			});
		}
		return {
			...running,
			done: running.done.then((exit) => {
				hooks.onDone?.(spec, gate, exit);
				if (pid !== undefined) {
					gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
				} else {
					gate.settled({ kind: "no-child" }, { term: false, escalated: false });
				}
				return exit;
			}),
		};
	};
	return { backend, launches };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const end = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() >= end) throw Error("condition did not arrive before timeout");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("codexControlValid", () => {
	it("accepts a valid control inside its interval and refuses invalid values or boundaries", () => {
		const base = Date.parse("2026-12-12T12:00:00.000Z");
		const control = validControl({}, base);
		expect(codexControlValid(control, base)).toBe(true);
		expect(codexControlValid(control, Date.parse(control.validFrom))).toBe(true);
		expect(codexControlValid(control, Date.parse(control.validFrom) - 1)).toBe(false);
		expect(codexControlValid(control, Date.parse(control.validUntil))).toBe(false);
		expect(codexControlValid(undefined, base)).toBe(false);
		expect(codexControlValid({ ...control, authMode: "api-key" }, base)).toBe(false);
		expect(codexControlValid({ ...control, spendableCredits: 1 }, base)).toBe(false);
		const { spendableCredits: _omitted, ...withoutCredits } = control;
		expect(codexControlValid(withoutCredits, base)).toBe(false);
		expect(codexControlValid({ ...control, autoReload: true }, base)).toBe(false);
		expect(codexControlValid({ ...control, exclusiveCustody: false }, base)).toBe(false);
		expect(codexControlValid({ ...control, accountBinding: "not-a-digest" }, base)).toBe(false);
		expect(codexControlValid({ ...control, validFrom: "not-a-date" }, base)).toBe(false);
		expect(codexControlValid({ ...control, validUntil: "2026-02-30T00:00:00.000Z" }, base)).toBe(false);
	});
});

describe("Codex card admission preflight", () => {
	it.each([
		["AGENTS.md in codexHome", (card: Card<CodexRecipe>) => join(card.recipe.codexHome, "AGENTS.md")],
		["base config.toml in codexHome", (card: Card<CodexRecipe>) => join(card.recipe.codexHome, "config.toml")],
		["hooks file in codexHome", (card: Card<CodexRecipe>) => join(card.recipe.codexHome, "hooks.json")],
		["file in home", (card: Card<CodexRecipe>) => join(card.recipe.home, "stray.txt")],
	] as const)("refuses layout exposure (%s) before any preflight record or status launch", async (_label, target) => {
		const card = await prepareCodex();
		writeFileSync(target(card), "ambient exposure\n", { mode: 0o600 });
		const { backend, launches } = portableBackend(card);

		await expect(admitCodexCard(card, "manual-baseline", signal(), backend)).rejects.toThrow(/codex|layout|empty|only/);

		expect(launches).toEqual([]);
		const events = readJournal(card);
		expect(events.map((event) => event.type)).toEqual(["genesis"]);
		expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
	});

	it.each([
		["wrong auth mode", () => validControl({ authMode: "api-key" })],
		["non-zero balance", () => validControl({ spendableCredits: 5 })],
		[
			"absent spendableCredits",
			() => {
				const { spendableCredits: _omitted, ...rest } = validControl();
				return rest;
			},
		],
		["autoReload: true", () => validControl({ autoReload: true })],
		["exclusiveCustody: false", () => validControl({ exclusiveCustody: false })],
		[
			"interval not yet valid",
			() =>
				validControl({
					validFrom: new Date(Date.now() + 60_000).toISOString(),
					validUntil: new Date(Date.now() + 120_000).toISOString(),
				}),
		],
		[
			"expired interval",
			() =>
				validControl({
					validFrom: new Date(Date.now() - 120_000).toISOString(),
					validUntil: new Date(Date.now() - 1_000).toISOString(),
				}),
		],
	] as const)(
		"refuses invalid control (%s) before any preflight record or status launch",
		async (_label, makeControl) => {
			const card = await prepareCodex(makeControl());
			const { backend, launches } = portableBackend(card);

			await expect(admitCodexCard(card, "manual-baseline", signal(), backend)).rejects.toThrow(
				/control|invalid|expired/,
			);

			expect(launches).toEqual([]);
			const events = readJournal(card);
			expect(events.map((event) => event.type)).toEqual(["genesis"]);
			expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
		},
	);

	it("refuses a missing control before any preflight record or status launch", async () => {
		const card = await prepareCodex();
		unlinkSync(join(card.root, "control.json"));
		const { backend, launches } = portableBackend(card);

		await expect(admitCodexCard(card, "manual-baseline", signal(), backend)).rejects.toThrow();

		expect(launches).toEqual([]);
		const events = readJournal(card);
		expect(events.map((event) => event.type)).toEqual(["genesis"]);
	});

	it.each([
		["unknown status line", "status-unknown", /status line/],
		["failed status command", "status-failed", /status check failed/],
		["status output over the cap", "status-flood", /output exceeded/],
		["status past its deadline", "status-hang", /deadline/],
	] as const)(
		"refuses after status launch for %s with no reserve record or consumed slot",
		async (_label, scenario, expectedError) => {
			const card = await prepareCodex();
			setPreflightScenario(card, scenario);
			const { backend, launches } = portableBackend(card);

			await expect(admitCodexCard(card, "manual-baseline", signal(), backend)).rejects.toThrow(expectedError);

			expect(launches).toHaveLength(1);
			expect(launches[0].slot).toBe("preflight");
			expect(launches[0].argv.slice(1)).toEqual(["login", "status"]);
			const events = readJournal(card);
			expect(events.map((event) => event.type)).toEqual(["genesis", "preflight", "launch", "settle"]);
			expect(events.some((event) => event.type === "reserve")).toBe(false);
			expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
		},
	);

	it("refuses an interval that expires during a delayed successful status", async () => {
		const clock = Date.now();
		const control = validControl(
			{
				validFrom: new Date(clock - 60_000).toISOString(),
				validUntil: new Date(clock + 250).toISOString(),
			},
			clock,
		);
		const card = await prepareCodex(control);
		setPreflightScenario(card, "status-slow");
		const fakeTime = vi.spyOn(Date, "now").mockReturnValue(clock);
		try {
			const { backend, launches } = portableBackend(card, {
				onDone() {
					// Advance clock past validUntil while the delayed status command succeeded.
					fakeTime.mockReturnValue(clock + 500);
				},
			});

			await expect(admitCodexCard(card, "manual-baseline", signal(), backend)).rejects.toThrow(/control|expired/);

			expect(launches).toHaveLength(1);
			expect(launches[0].slot).toBe("preflight");
			const events = readJournal(card);
			expect(events.map((event) => event.type)).toEqual(["genesis", "preflight", "launch", "settle"]);
			expect(events.some((event) => event.type === "reserve")).toBe(false);
			expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
		} finally {
			fakeTime.mockRestore();
		}
	});

	it("refuses reserveCodex when its callback returns without entering the scope", async () => {
		const card = await prepareCodex();
		await expect(
			reserveCodex(card, "manual-baseline", async () => {
				// A callback's return value must grant nothing.
				return { control: card.data.control?.sha256, validUntil: Date.now() + 60_000 } as unknown as undefined;
			}),
		).rejects.toThrow("codex preflight did not run");

		const events = readJournal(card);
		expect(events.map((event) => event.type)).toEqual(["genesis"]);
		expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
	});

	it("refuses reserveCodex when its callback enters the scope without recording a launch", async () => {
		const card = await prepareCodex();
		await expect(
			reserveCodex(card, "manual-baseline", async (_frozen, scope) => {
				await scope(async (_recordLaunch, settled) => {
					settled({ kind: "no-child" });
				});
			}),
		).rejects.toThrow("codex preflight did not run");

		const events = readJournal(card);
		expect(events.map((event) => event.type)).toEqual(["genesis", "preflight", "settle"]);
		expect(events.some((event) => event.type === "reserve")).toBe(false);
		expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
	});

	it("refuses reserveCodex when its callback enters the scope twice", async () => {
		const card = await prepareCodex();
		await expect(
			reserveCodex(card, "manual-baseline", async (_frozen, scope) => {
				for (let index = 0; index < 2; index++) {
					await scope(async (recordLaunch, settled) => {
						recordLaunch(fakeLaunch);
						settled({ kind: "scope-empty", observe: () => "absent" });
					});
				}
			}),
		).rejects.toThrow("codex preflight did not run");

		const events = readJournal(card);
		expect(events.some((event) => event.type === "reserve")).toBe(false);
		expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
	});

	it("refuses reserveCodex on a non-schema-3 card by name and writes nothing", async () => {
		const claudeCard = await prepareCardFixture(
			join(realpathSync(tmpDir()), "claude-card"),
			repo,
			claudeFixture,
			artifactContents,
		);
		const before = readJournal(claudeCard);
		await expect(
			reserveCodex(claudeCard, "manual-baseline", async () => {
				throw Error("callback must not run");
			}),
		).rejects.toThrow(/schema[- ]3|codex/i);

		expect(readJournal(claudeCard)).toEqual(before);
		expect(readdirSync(join(claudeCard.root, "state", "witnesses"))).toEqual(["1"]);
	});

	it("refuses reserveNative with a ready approval on a schema-3 card and writes nothing", async () => {
		const card = await prepareCodex();
		const before = readJournal(card);
		await expect(
			reserveNative(card, "manual-baseline", async () => ({
				decision: "forged-decision",
				digest: "a".repeat(64),
				control: card.data.control?.sha256 ?? "b".repeat(64),
				loginValidUntil: null,
			})),
		).rejects.toThrow("native card required");

		expect(readJournal(card)).toEqual(before);
		expect(readdirSync(join(card.root, "state", "witnesses"))).toEqual(["1"]);
	});

	it("fences admission when a controller is killed during login status until reconcile proves the scope gone", async () => {
		const card = await prepareCodex();
		setPreflightScenario(card, "status-hang");
		const scratch = realpathSync(tmpDir());
		const runnerScript = join(scratch, "killed-controller.ts");
		writeFileSync(
			runnerScript,
			`import { join } from "node:path";
import { admitCodexCard, openCard } from ${JSON.stringify(join(repo, "src/review-card/index.ts"))};
import { startTicks } from ${JSON.stringify(join(repo, "src/review-card/journal.ts"))};
import { plainSpawner } from ${JSON.stringify(join(repo, "src/scopes.ts"))};

const card = openCard(process.argv[2], process.argv[3]);
const fake = { pid: 90_002_000, startTicks: "19" };
await admitCodexCard(card, "manual-baseline", new AbortController().signal, (spec, gate) => {
	const slotDir = join(card.root, "slots", "preflight");
	const running = plainSpawner({ ...spec, env: { ...spec.env, BAND_FIXTURE_SLOT: slotDir } });
	const pid = running.child.pid;
	if (pid !== undefined) {
		gate.recordLaunch({
			wrapper: fake,
			init: { ...fake, pid: fake.pid + 1 },
			inner: { pid, startTicks: startTicks(pid) },
		});
	}
	return {
		...running,
		done: running.done.then((exit) => {
			gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
			return exit;
		}),
	};
});
`,
			{ mode: 0o600 },
		);

		const controller = spawn(process.execPath, [runnerScript, card.path, card.digest], {
			cwd: scratch,
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: scratch },
			stdio: "ignore",
		});
		let innerPid: number | undefined;
		try {
			const readyFile = join(card.root, "slots", "preflight", "ready");
			await waitFor(() => existsSync(readyFile));
			controller.kill("SIGKILL");
			await new Promise<void>((resolve) => controller.once("exit", () => resolve()));

			const eventsAfterKill = readJournal(card);
			expect(eventsAfterKill.map((event) => event.type)).toEqual(["genesis", "preflight", "launch"]);
			const identities = eventsAfterKill[2].identities as { inner: { pid: number; startTicks: string } };
			innerPid = identities.inner.pid;
			const innerIdentity = identities.inner;
			expect(observeProcess(innerIdentity)).toBe("present");

			// Next admission is fenced while the interrupted preflight is active.
			const { backend: fencedBackend, launches: fencedLaunches } = portableBackend(card);
			await expect(
				admitCodexCard(openCard(card.path, card.digest), "manual-baseline", signal(), fencedBackend),
			).rejects.toThrow(/unreconciled active reservation/);
			expect(fencedLaunches).toEqual([]);

			// Reconcile refuses while the status process is still alive.
			expect(() => reconcile(openCard(card.path, card.digest))).toThrow(/cleanup is unverified/);

			// Once the orphaned status process is gone, reconcile clears the preflight without consuming any slot.
			process.kill(innerPid, "SIGKILL");
			await waitFor(() => observeProcess(innerIdentity) === "absent");
			innerPid = undefined;

			expect(reconcile(openCard(card.path, card.digest))).toEqual({
				consumed: [],
				active: null,
				providerSettlement: "unknown",
			});

			// The unfenced card now admits the same slot cleanly.
			setPreflightScenario(card, "success");
			const { backend, launches } = portableBackend(card);
			const reservation = await admitCodexCard(openCard(card.path, card.digest), "manual-baseline", signal(), backend);
			try {
				expect(launches).toHaveLength(1);
				expect(reservation.slot).toBe("manual-baseline");
				expect(reservation.approval).toEqual({
					control: card.data.control?.sha256,
					validUntil: Date.parse(card.control?.validUntil ?? ""),
				});
				expect(reservation.settle({ kind: "no-child" })).toEqual({
					consumed: ["manual-baseline"],
					active: null,
					providerSettlement: "unknown",
				});
			} finally {
				reservation.close();
			}
		} finally {
			if (controller.exitCode === null && controller.signalCode === null) {
				try {
					controller.kill("SIGKILL");
				} catch {}
			}
			if (innerPid !== undefined) {
				try {
					process.kill(innerPid, "SIGKILL");
				} catch {}
			}
		}
	});

	it("admits a valid Codex card and records the control digest on its reservation", async () => {
		const control = validControl();
		const card = await prepareCodex(control);
		const { backend, launches } = portableBackend(card);

		const reservation = await admitCodexCard(card, "manual-baseline", signal(), backend);
		try {
			expect(launches).toHaveLength(1);
			expect(launches[0].slot).toBe("preflight");
			expect(launches[0].argv).toEqual([card.recipe.executable.path, "login", "status"]);
			expect(launches[0].env).toEqual({
				PATH: "/usr/bin:/bin",
				LANG: "C.UTF-8",
				HOME: card.recipe.home,
				CODEX_HOME: card.recipe.codexHome,
				XDG_CONFIG_HOME: card.recipe.xdgConfigHome,
				XDG_STATE_HOME: card.recipe.xdgStateHome,
				XDG_CACHE_HOME: card.recipe.xdgCacheHome,
			});
			expect(reservation.slot).toBe("manual-baseline");
			expect(reservation.approval).toEqual({
				control: card.data.control?.sha256,
				validUntil: Date.parse(control.validUntil),
			});
			expect(reservation.settle({ kind: "no-child" })).toEqual({
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
			});
		} finally {
			reservation.close();
		}

		const events = readJournal(card);
		expect(events.map((event) => event.type)).toEqual([
			"genesis",
			"preflight",
			"launch",
			"settle",
			"reserve",
			"settle",
		]);
		expect(events[4]).toMatchObject({
			type: "reserve",
			slot: "manual-baseline",
			session: card.data.slots["manual-baseline"].id,
			approval: {
				control: card.data.control?.sha256,
				validUntil: Date.parse(control.validUntil),
			},
		});
		expect(reconcile(openCard(card.path, card.digest))).toEqual({
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
		});
	});
});
