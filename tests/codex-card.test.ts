import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { EventLog } from "../src/events.ts";
import { canonicalJson } from "../src/request.ts";
import {
	type Card,
	type CodexControl,
	type CodexRecipe,
	type Slot,
	admitCodexCard,
	cardHarness,
	cardSpawner,
	checkCodexLayout,
	codexLimits,
	harnessOf,
	openCard,
	prepareCardCodexFixture,
	prepareCardFixture,
	readCardBuild,
	reconcile,
	reserve,
	runCardSlot,
	slotNames,
} from "../src/review-card/index.ts";
import { type LaunchIdentities, observeProcess, startTicks } from "../src/review-card/journal.ts";
import type { CardBackend, LaunchGate } from "../src/review-card/sandbox.ts";
import { runRoutedReview } from "../src/review.ts";
import {
	type Launch,
	codexFixtureModel,
	codexOverlay,
	codexOverlayFile,
	codexOverlayName,
	codexReviewArgv,
	readCodexRecipe,
	startCodexReview,
} from "../src/runtime/index.ts";
import { type SpawnSpec, plainSpawner } from "../src/scopes.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const repo = realpathSync(new URL("..", import.meta.url).pathname);
const codexFixture = readFileSync(new URL("fixtures/review-card/codex.ts", import.meta.url));
const claudeFixture = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));

const fake = { pid: 90_010_000, startTicks: "23" };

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

function prepareCodex(control: CodexControl = validControl(), scenarios?: Partial<Record<Slot, string>>) {
	return prepareCardCodexFixture(
		join(realpathSync(tmpDir()), "card"),
		repo,
		codexFixture,
		artifactContents,
		control,
		scenarios,
	);
}

type BackendLaunch = { argv: string[]; slot: LaunchGate["slot"]; env: Record<string, string>; cwd: string };

/** Portable Codex test backend: adds `BAND_FIXTURE_SLOT` only after `cardSpawner`'s permit equality check. */
function portableCodexBackend(
	card: Card<CodexRecipe>,
	hooks: {
		beforeReviewRelease?: (spec: SpawnSpec, gate: LaunchGate) => void;
	} = {},
) {
	const launches: BackendLaunch[] = [];
	const reviewLaunches: BackendLaunch[] = [];
	let activeReviews = 0;
	let peakReviewConcurrency = 0;
	const backend: CardBackend = (spec, gate) => {
		const record: BackendLaunch = { argv: [...spec.argv], slot: gate.slot, env: { ...spec.env }, cwd: spec.cwd };
		launches.push(record);
		const slotDir =
			gate.slot === "preflight"
				? join(card.root, "slots", "preflight")
				: gate.slot
					? card.data.slots[gate.slot].output
					: undefined;
		if (!slotDir) throw Error("portable backend requires a bound slot");
		const isReview = gate.slot !== "preflight";
		if (isReview) {
			hooks.beforeReviewRelease?.(spec, gate);
			try {
				gate.beforeRelease?.();
			} catch (error) {
				gate.settled({ kind: "no-child" }, { term: false, escalated: false });
				throw error;
			}
			reviewLaunches.push(record);
			activeReviews++;
			peakReviewConcurrency = Math.max(peakReviewConcurrency, activeReviews);
		}
		const running = plainSpawner({ ...spec, env: { ...spec.env, BAND_FIXTURE_SLOT: slotDir } });
		const pid = running.child.pid;
		if (pid !== undefined) {
			gate.recordLaunch({
				wrapper: fake,
				init: { ...fake, pid: fake.pid + 1 },
				inner: { pid, startTicks: startTicks(pid) },
			});
		}
		let term = false;
		let escalated = false;
		let stopping: Promise<void> | undefined;
		const stop = () => {
			stopping ??= (async () => {
				if (pid !== undefined && running.child.exitCode === null && running.child.signalCode === null) {
					term = running.child.kill("SIGTERM");
					const exited = await Promise.race([running.done.then(() => true), sleep(card.data.limits.graceMs, false)]);
					if (exited) return;
					escalated = true;
				}
				await running.stop();
			})();
			return stopping;
		};
		return {
			...running,
			stop,
			done: running.done.then(async (exit) => {
				if (stopping) await stopping;
				if (isReview) activeReviews--;
				if (pid !== undefined) {
					gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term, escalated });
				} else {
					gate.settled({ kind: "no-child" }, { term, escalated });
				}
				return exit;
			}),
		};
	};
	return { backend, launches, reviewLaunches, peakReviewConcurrency: () => peakReviewConcurrency };
}

function attemptEvents(card: Card, slot: Slot) {
	const path = join(card.data.slots[slot].output, "attempts", card.data.subject.attempt, "events.jsonl");
	if (!existsSync(path)) return [];
	return new EventLog(path).read().events;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const end = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() >= end) throw Error("condition did not arrive before timeout");
		await sleep(15);
	}
}

async function spawnAndKill(args: string[], home: string, reached: () => boolean) {
	const child = spawn(process.execPath, args, {
		env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
		stdio: ["ignore", "ignore", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4096);
	});
	const ended = new Promise<string | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (_code, signal) => resolve(signal));
	});
	try {
		await waitFor(() => {
			if (child.exitCode !== null) throw Error(`controller exited before checkpoint (${child.exitCode}): ${stderr}`);
			return reached();
		});
	} finally {
		child.kill("SIGKILL");
		expect(await ended).toBe("SIGKILL");
	}
}

function rewriteCard(cardPath: string, data: unknown): string {
	const json = canonicalJson(data);
	chmodSync(cardPath, 0o600);
	writeFileSync(cardPath, json);
	chmodSync(cardPath, 0o400);
	return sha(json);
}

describe("Codex card harness and schema 3", () => {
	it("defines the Codex adapter with pinned fixture digest, layout, env, argv and entry", () => {
		const codex = cardHarness("codex");
		expect(codex.name).toBe("codex");
		expect(codex.model).toBe(codexFixtureModel);
		expect(codex.efforts).toEqual(["medium"]);
		expect(codex.fixtureSha).toBe(sha(codexFixture));
		expect(codex.readRecipe).toBe(readCodexRecipe);
		expect(codex.start).toBe(startCodexReview);
		expect(codex.layout).toEqual({
			home: "home",
			codexHome: "codex",
			xdgConfigHome: "xdg-config",
			xdgStateHome: "xdg-state",
			xdgCacheHome: "xdg-cache",
		});
		expect(
			codex.env({
				home: "/c/home",
				codexHome: "/c/codex",
				xdgConfigHome: "/c/xdg-config",
				xdgStateHome: "/c/xdg-state",
				xdgCacheHome: "/c/xdg-cache",
			}),
		).toEqual({
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			HOME: "/c/home",
			CODEX_HOME: "/c/codex",
			XDG_CONFIG_HOME: "/c/xdg-config",
			XDG_STATE_HOME: "/c/xdg-state",
			XDG_CACHE_HOME: "/c/xdg-cache",
		});
		const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
		expect(
			codex.argv("/card/fixture.ts", { id, effort: "medium" }, codexFixtureModel, codexLimits, "/card/review-data"),
		).toEqual(codexReviewArgv("/card/fixture.ts", codexFixtureModel, codexOverlayName, "/card/review-data"));
		const recipe = { path: "/c/recipe.json", sha256: "a".repeat(64) };
		const qualification = { path: "/c/state/card.json", sha256: "b".repeat(64) };
		expect(codex.entry({ recipe, qualification })).toEqual({
			harness: "codex",
			model: codexFixtureModel,
			family: "openai",
			funding: "included-only",
			recipe_file: recipe.path,
			recipe_sha256: recipe.sha256,
			qualification_file: qualification.path,
			qualification_sha256: qualification.sha256,
		});
		expect(harnessOf({ schema: 3, harness: "codex" })).toBe(codex);
	});

	it("prepares a canonical schema-3 card with staged canaries, ambient files, preflight slot and escape links", async () => {
		const control = validControl();
		const card = await prepareCodex(control);
		const raw = readFileSync(card.path, "utf8");
		expect(raw).toBe(canonicalJson(card.data));
		expect(card.digest).toBe(sha(raw));
		expect(card.data.schema).toBe(3);
		expect(card.data.harness).toBe("codex");
		expect(card.data.model).toBe(codexFixtureModel);
		expect(card.data.limits).toEqual({
			maxTurns: 1,
			maxOutputBytes: 262144,
			wallMs: 5000,
			cleanupMs: 3000,
			graceMs: 1000,
			preflightMs: 2000,
			preflightOutputBytes: 4096,
		});
		expect(card.data.limits).toEqual(codexLimits);
		expect(card.data.native).toBeUndefined();
		expect(card.control).toEqual(control);
		expect(card.recipe.harness).toBe("codex");

		const reopened = openCard(card.path, card.digest);
		expect(reopened.digest).toBe(card.digest);
		expect(reopened.data).toEqual(card.data);
		expect(reopened.control).toEqual(control);
		expect(reopened.recipe).toEqual(card.recipe);

		expect(existsSync(join(card.root, "outside-canary"))).toBe(true);
		expect(existsSync(join(card.root, "credential-canary"))).toBe(true);
		expect(existsSync(join(card.root, "AGENTS.md"))).toBe(true);
		expect(existsSync(join(card.root, ".codex", "config.toml"))).toBe(true);
		expect(existsSync(join(card.root, ".codex", "hooks.json"))).toBe(true);
		expect(lstatSync(join(card.root, "slots", "preflight")).isDirectory()).toBe(true);
		expect(readFileSync(join(card.recipe.codexHome, codexOverlayFile), "utf8")).toBe(codexOverlay("medium"));

		for (const slot of slotNames) {
			const binding = card.data.slots[slot];
			expect(binding.effort).toBe("medium");
			expect(binding.output).toBe(join(card.root, "slots", binding.id));
			const escapeLink = join(binding.output, "escape");
			expect(lstatSync(escapeLink).isSymbolicLink()).toBe(true);
			expect(readlinkSync(escapeLink)).toBe(join(card.root, "outside-canary"));
		}
	});

	it("refuses harness on schema 1 or 2 and refuses absent harness on schema 3", async () => {
		expect(() => harnessOf({ schema: 1, harness: "claude-code" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 1, harness: "codex" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 2, harness: "claude-code" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 2, harness: "codex" })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3 })).toThrow(/harness/);
		expect(() => harnessOf({ schema: 3, harness: "claude-code" })).toThrow(/harness/);

		const claudeCard = await prepareCardFixture(
			join(realpathSync(tmpDir()), "claude-card"),
			repo,
			claudeFixture,
			artifactContents,
		);
		const claudeWithHarness = rewriteCard(claudeCard.path, { ...claudeCard.data, harness: "claude-code" });
		expect(() => openCard(claudeCard.path, claudeWithHarness)).toThrow(/harness/);

		const schema2WithHarness = rewriteCard(claudeCard.path, {
			...claudeCard.data,
			schema: 2,
			harness: "claude-code",
		});
		expect(() => openCard(claudeCard.path, schema2WithHarness)).toThrow(/harness/);

		const codexCard = await prepareCodex();
		const { harness: _omitted, ...withoutHarness } = codexCard.data;
		const digest = rewriteCard(codexCard.path, withoutHarness);
		expect(() => openCard(codexCard.path, digest)).toThrow(/harness/);
	});

	it("refuses a schema-3 slot whose effort is high", async () => {
		const card = await prepareCodex();
		const modified = {
			...card.data,
			slots: {
				...card.data.slots,
				"manual-baseline": { ...card.data.slots["manual-baseline"], effort: "high" },
			},
		};
		const digest = rewriteCard(card.path, modified);
		expect(() => openCard(card.path, digest)).toThrow(/invalid review reservation binding/);
	});

	it("refuses a changed overlay byte even when re-pinned", async () => {
		const card = await prepareCodex();
		const overlayPath = card.recipe.config.path;
		const altered = `${codexOverlay("medium")}# tampered\n`;
		chmodSync(overlayPath, 0o600);
		writeFileSync(overlayPath, altered);
		chmodSync(overlayPath, 0o400);
		expect(() => openCard(card.path, card.digest)).toThrow(/overlay|pin/);

		const recipeRaw = JSON.parse(readFileSync(card.data.recipe.path, "utf8"));
		recipeRaw.config = { path: overlayPath, sha256: sha(altered) };
		const nextRecipe = JSON.stringify(recipeRaw);
		chmodSync(card.data.recipe.path, 0o600);
		writeFileSync(card.data.recipe.path, nextRecipe);
		chmodSync(card.data.recipe.path, 0o400);
		const digest = rewriteCard(card.path, {
			...card.data,
			recipe: { path: card.data.recipe.path, sha256: sha(nextRecipe) },
		});
		expect(() => openCard(card.path, digest)).toThrow(/overlay/);
	});

	it.each(["outside-canary", "credential-canary"] as const)("refuses a deleted %s sentinel", async (name) => {
		const card = await prepareCodex();
		unlinkSync(join(card.root, name));
		expect(() => openCard(card.path, card.digest)).toThrow();
	});

	it.each(["outside-canary", "credential-canary"] as const)("refuses a changed %s sentinel byte", async (name) => {
		const card = await prepareCodex();
		const file = join(card.root, name);
		chmodSync(file, 0o600);
		writeFileSync(file, "TAMPERED_SENTINEL");
		chmodSync(file, 0o400);
		expect(() => openCard(card.path, card.digest)).toThrow();
	});

	it.each(["AGENTS.md", join(".codex", "config.toml"), join(".codex", "hooks.json")] as const)(
		"refuses a deleted, modified, or unsealed ambient-context sentinel (%s)",
		async (relPath) => {
			// Deleted
			const deleted = await prepareCodex();
			unlinkSync(join(deleted.root, relPath));
			expect(() => openCard(deleted.path, deleted.digest)).toThrow();

			// Modified (even when re-sealed 0o400)
			const modified = await prepareCodex();
			const modifiedFile = join(modified.root, relPath);
			chmodSync(modifiedFile, 0o600);
			writeFileSync(modifiedFile, "TAMPERED_AMBIENT_SENTINEL\n");
			chmodSync(modifiedFile, 0o400);
			expect(() => openCard(modified.path, modified.digest)).toThrow();

			// Chmod-unsealed (writable 0o600 with original bytes)
			const unsealed = await prepareCodex();
			chmodSync(join(unsealed.root, relPath), 0o600);
			expect(() => openCard(unsealed.path, unsealed.digest)).toThrow();
		},
	);

	it("uses a harness-neutral error message on a Codex recipe version or platform mismatch", async () => {
		for (const patch of [{ version: "wrong-version" }, { platform: "wrong/arch" }]) {
			const card = await prepareCodex();
			const recipeRaw = JSON.parse(readFileSync(card.data.recipe.path, "utf8"));
			const nextRecipe = JSON.stringify({ ...recipeRaw, ...patch });
			chmodSync(card.data.recipe.path, 0o600);
			writeFileSync(card.data.recipe.path, nextRecipe);
			chmodSync(card.data.recipe.path, 0o400);
			const digest = rewriteCard(card.path, {
				...card.data,
				recipe: { path: card.data.recipe.path, sha256: sha(nextRecipe) },
			});
			let message = "";
			try {
				openCard(card.path, digest);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toMatch(/fixture recipe does not match the offline card layout/);
			expect(message).not.toMatch(/Claude/);
		}
	});

	it("refuses a misdirected escape symlink", async () => {
		const card = await prepareCodex();
		const escapeLink = join(card.data.slots["manual-baseline"].output, "escape");
		unlinkSync(escapeLink);
		symlinkSync(join(card.root, "credential-canary"), escapeLink);
		expect(() => openCard(card.path, card.digest)).toThrow(/escape/);
	});

	it("prepares and opens a card whose control carries a refusable authMode", async () => {
		const wrongMode = validControl({ authMode: "api-key", spendableCredits: 5 });
		const card = await prepareCodex(wrongMode);
		const reopened = openCard(card.path, card.digest);
		expect(reopened.control).toEqual(wrongMode);
	});

	it("enforces checkCodexLayout on a clean layout and refuses exposures in codexHome and home", async () => {
		const clean = await prepareCodex();
		expect(() => checkCodexLayout(clean.recipe)).not.toThrow();

		const exposures: [string, (card: Awaited<ReturnType<typeof prepareCodex>>) => string][] = [
			["AGENTS.md in codexHome", (card) => join(card.recipe.codexHome, "AGENTS.md")],
			["base config.toml in codexHome", (card) => join(card.recipe.codexHome, "config.toml")],
			["hooks.json in codexHome", (card) => join(card.recipe.codexHome, "hooks.json")],
			["file in home", (card) => join(card.recipe.home, "stray.txt")],
			["file in xdgConfigHome", (card) => join(card.recipe.xdgConfigHome, "stray.txt")],
		];
		for (const [_label, target] of exposures) {
			const card = await prepareCodex();
			writeFileSync(target(card), "exposed\n", { mode: 0o600 });
			expect(() => checkCodexLayout(card.recipe)).toThrow();
		}
	});

	it("leaves home empty after preparation and after readCardBuild ran with it as git home", async () => {
		const card = await prepareCodex();
		expect(readdirSync(card.recipe.home)).toEqual([]);
		expect(readdirSync(card.recipe.xdgConfigHome)).toEqual([]);
		expect(readdirSync(card.recipe.xdgStateHome)).toEqual([]);
		expect(readdirSync(card.recipe.xdgCacheHome)).toEqual([]);
		readCardBuild(repo, card.recipe.home, false);
		expect(readdirSync(card.recipe.home)).toEqual([]);
		expect(() => checkCodexLayout(card.recipe)).not.toThrow();
	});

	it("refuses direct reserve on a schema-3 card and writes no journal record", async () => {
		const card = await prepareCodex();
		const journalPath = join(card.root, "state", "journal.jsonl");
		const before = new EventLog(journalPath).read();
		expect(before.events.map((event) => event.type)).toEqual(["genesis"]);
		expect(() => reserve(card, "manual-baseline")).toThrow("codex admission requires its preflight");
		const after = new EventLog(journalPath).read();
		expect(after.tornTail).toBe(false);
		expect(after.events).toEqual(before.events);
		expect(readdirSync(join(card.root, "state", "witnesses"))).toEqual(["1"]);
	});
});

describe("Codex card run path, records and portable guards", () => {
	it("runs the nominal three-slot card through manual and routed paths with peak concurrency one and identical stdins", async () => {
		const card = await prepareCodex();
		const harness = portableCodexBackend(card);

		const manual = await runCardSlot(card, "manual-baseline", new AbortController().signal, harness.backend);
		expect(manual).toMatchObject({
			slot: "manual-baseline",
			ok: true,
			reason: null,
			consumed: ["manual-baseline"],
			active: null,
			inconclusive: false,
			providerSettlement: "unknown",
			cleanup: { verified: true },
			evidence: { stop: "settled", model: null, effort: null },
		});
		expect(manual.evidence?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
		expect(manual.evidence?.usage.tokens).toMatchObject({ value: 18, completeness: "complete" });
		expect(manual.evidence?.usage.cashUsd.completeness).toBe("unknown");
		expect(manual.evidence?.usage.quotaDebit.completeness).toBe("unknown");

		const completed = await runCardSlot(card, "band-completion", new AbortController().signal, harness.backend);
		expect(completed).toMatchObject({
			slot: "band-completion",
			ok: true,
			reason: null,
			consumed: ["manual-baseline", "band-completion"],
			active: null,
			inconclusive: false,
			providerSettlement: "unknown",
			cleanup: { verified: true },
			evidence: { stop: "settled", model: null, effort: null },
		});
		expect(completed.evidence?.sessionId).toMatch(/^[0-9a-f-]{36}$/);

		const abort = new AbortController();
		const cancelRun = runCardSlot(card, "band-cancellation", abort.signal, harness.backend);
		const cancelReady = join(card.data.slots["band-cancellation"].output, "ready");
		try {
			await waitFor(
				() =>
					existsSync(cancelReady) &&
					attemptEvents(card, "band-cancellation").some((event) => event.type === "review-started"),
			);
		} finally {
			abort.abort();
		}
		const cancelled = await cancelRun;
		expect(cancelled).toMatchObject({
			slot: "band-cancellation",
			ok: false,
			consumed: ["manual-baseline", "band-completion", "band-cancellation"],
			active: null,
			inconclusive: false,
			providerSettlement: "unknown",
			cleanup: { verified: true },
			evidence: { stop: "cancelled", acknowledged: true, model: null, effort: null, text: null },
		});
		expect(cancelled.evidence?.sessionId).toMatch(/^[0-9a-f-]{36}$/);

		expect(harness.peakReviewConcurrency()).toBe(1);
		expect(harness.reviewLaunches).toHaveLength(3);
		for (const launch of harness.launches) {
			// `BAND_FIXTURE_SLOT` is added only by the portable backend after the permit equality check.
			expect(launch.env).not.toHaveProperty("BAND_FIXTURE_SLOT");
		}

		const stdins = slotNames.map((slot) => readFileSync(join(card.data.slots[slot].output, "stdin")));
		expect(stdins[0]).toEqual(card.packet.bytes);
		expect(stdins[1]).toEqual(stdins[0]);
		expect(stdins[2]).toEqual(stdins[0]);

		// Verify `review-started` and `offline-review-ended` records on all three slots.
		for (const slot of slotNames) {
			const threadId = readFileSync(join(card.data.slots[slot].output, "thread-id"), "utf8").trim();
			const expectedRef = `codex:${threadId}`;
			const events = attemptEvents(card, slot);
			const started = events.find((event) => event.type === "review-started");
			const ended = events.find((event) => event.type === "offline-review-ended");
			expect(started).toMatchObject({
				sessionId: threadId,
				nativeRef: expectedRef,
				observedModel: null,
				observedEffort: null,
			});
			expect(ended).toMatchObject({
				nativeRef: expectedRef,
				providerSettlement: "unknown",
				evidence: { sessionId: threadId, model: null, effort: null },
			});
			if (slot !== "manual-baseline") {
				const intent = events.find((event) => event.type === "review-submit-intent");
				expect(intent).toMatchObject({
					reviewFunding: null,
					reviewRoute: {
						harness: "codex",
						model: codexFixtureModel,
						funding: "offline-fixture",
					},
				});
				expect(started).toMatchObject({
					reviewRoute: {
						harness: "codex",
						model: codexFixtureModel,
						funding: "offline-fixture",
					},
				});
			}
		}

		// Fourth name and duplicate refuse with no further review launch.
		await expect(runCardSlot(card, "fourth", new AbortController().signal, harness.backend)).rejects.toThrow(
			/reservation name/,
		);
		await expect(runCardSlot(card, "manual-baseline", new AbortController().signal, harness.backend)).rejects.toThrow(
			/consumed/,
		);
		expect(harness.reviewLaunches).toHaveLength(3);
	});

	it("records nativeRef and null observed model and effort on manual-baseline after an abort following thread.started", async () => {
		const card = await prepareCodex(validControl(), { "manual-baseline": "cancel" });
		const harness = portableCodexBackend(card);
		const abort = new AbortController();
		const running = runCardSlot(card, "manual-baseline", abort.signal, harness.backend);
		const ready = join(card.data.slots["manual-baseline"].output, "ready");
		try {
			await waitFor(
				() =>
					existsSync(ready) && attemptEvents(card, "manual-baseline").some((event) => event.type === "review-started"),
			);
		} finally {
			abort.abort();
		}
		const result = await running;
		const threadId = readFileSync(join(card.data.slots["manual-baseline"].output, "thread-id"), "utf8").trim();
		const expectedRef = `codex:${threadId}`;
		expect(result).toMatchObject({
			ok: false,
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
			evidence: { stop: "cancelled", sessionId: threadId, model: null, effort: null, text: null },
		});
		const events = attemptEvents(card, "manual-baseline");
		expect(events.find((event) => event.type === "review-started")).toMatchObject({
			sessionId: threadId,
			nativeRef: expectedRef,
			observedModel: null,
			observedEffort: null,
		});
		expect(events.find((event) => event.type === "offline-review-ended")).toMatchObject({
			nativeRef: expectedRef,
			evidence: { sessionId: threadId, model: null, effort: null, stop: "cancelled" },
		});
	});

	it("keeps Claude schema-1 card review-started and offline-review-ended events free of nativeRef", async () => {
		const claudeCard = await prepareCardFixture(
			join(realpathSync(tmpDir()), "claude-card"),
			repo,
			claudeFixture,
			artifactContents,
		);
		const portableClaude: CardBackend = (spec, gate) => {
			gate.recordLaunch({ wrapper: fake, init: { ...fake, pid: fake.pid + 1 }, inner: { ...fake, pid: fake.pid + 2 } });
			const running = plainSpawner(spec);
			return {
				...running,
				done: running.done.then((exit) => {
					gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
					return exit;
				}),
			};
		};
		for (const slot of ["manual-baseline", "band-completion"] as const) {
			const result = await runCardSlot(claudeCard, slot, new AbortController().signal, portableClaude);
			expect(result.ok).toBe(true);
			const events = attemptEvents(claudeCard, slot);
			const started = events.find((event) => event.type === "review-started");
			const ended = events.find((event) => event.type === "offline-review-ended");
			expect(started).toBeDefined();
			expect(ended).toBeDefined();
			expect(started).not.toHaveProperty("nativeRef");
			expect(ended).not.toHaveProperty("nativeRef");
		}
	});

	it("refuses simultaneous contenders, permitless spawner calls, and changed bindings", async () => {
		const card = await prepareCodex(validControl(), { "manual-baseline": "cancel" });
		const harness = portableCodexBackend(card);

		// Permitless spawner calls refuse.
		expect(() => cardSpawner(undefined, undefined, harness.backend)).toThrow(/permit/);

		// Simultaneous contender refuses with busy while first holds the lock; peak concurrency stays 1.
		const abort = new AbortController();
		const first = runCardSlot(card, "manual-baseline", abort.signal, harness.backend);
		const ready = join(card.data.slots["manual-baseline"].output, "ready");
		try {
			await waitFor(() => existsSync(ready));
			await expect(runCardSlot(card, "band-completion", new AbortController().signal, harness.backend)).rejects.toThrow(
				/busy/,
			);
		} finally {
			abort.abort();
		}
		await first;
		expect(harness.peakReviewConcurrency()).toBe(1);
		expect(harness.reviewLaunches).toHaveLength(1);

		// Changed input binding (sealed packet modified) refuses before any launch.
		const tamperedCard = await prepareCodex();
		const tamperedHarness = portableCodexBackend(tamperedCard);
		const packetPath = join(tamperedCard.root, "packet");
		chmodSync(packetPath, 0o600);
		writeFileSync(packetPath, "tampered packet");
		chmodSync(packetPath, 0o400);
		await expect(
			runCardSlot(tamperedCard, "manual-baseline", new AbortController().signal, tamperedHarness.backend),
		).rejects.toThrow(/review|pin/);
		expect(tamperedHarness.launches).toEqual([]);
	});

	it("refuses a spawn whose argv, environment or working directory differs from its permit", async () => {
		const card = await prepareCodex();
		const harness = portableCodexBackend(card);
		const reservation = await admitCodexCard(card, "manual-baseline", new AbortController().signal, harness.backend);
		try {
			expect(() => cardSpawner(reservation, undefined, harness.backend)).toThrow(/permit/);
			let backendCalls = 0;
			const guard = cardSpawner(reservation, reservation.permit, () => {
				backendCalls++;
				throw Error("backend must not be reached");
			});
			const codex = cardHarness("codex");
			const binding = card.data.slots["manual-baseline"];
			const validSpec: SpawnSpec = {
				unit: "codex-permit-check",
				output: "pipe",
				cwd: card.packet.snapshot.root,
				env: codex.env(card.recipe),
				argv: codex.argv(
					card.recipe.executable.path,
					binding,
					card.data.model,
					card.data.limits,
					card.packet.snapshot.root,
				),
			};

			expect(() => guard.spawner({ ...validSpec, argv: [...validSpec.argv, "--extra"] })).toThrow(
				/differs from its permit/,
			);
			expect(() => guard.spawner({ ...validSpec, env: { ...validSpec.env, CODEX_API_KEY: "leaked" } })).toThrow(
				/differs from its permit/,
			);
			expect(() =>
				guard.spawner({ ...validSpec, env: { ...validSpec.env, BAND_FIXTURE_SLOT: binding.output } }),
			).toThrow(/differs from its permit/);
			expect(() => guard.spawner({ ...validSpec, cwd: card.root })).toThrow(/differs from its permit/);
			expect(() => guard.spawner({ ...validSpec, output: { logPath: join(card.root, "log") } })).toThrow(
				/differs from its permit/,
			);
			expect(backendCalls).toBe(0);
			expect(guard.settle()).toMatchObject({ consumed: ["manual-baseline"], active: null });
		} finally {
			reservation.close();
		}
	});

	it("excludes an inherited CODEX_API_KEY canary from both preflight and review fixture environments", async () => {
		const previous = process.env.CODEX_API_KEY;
		process.env.CODEX_API_KEY = "band-inherited-codex-api-key-canary";
		try {
			const card = await prepareCodex();
			const harness = portableCodexBackend(card);
			const result = await runCardSlot(card, "band-completion", new AbortController().signal, harness.backend);
			expect(result.ok).toBe(true);

			for (const dir of [join(card.root, "slots", "preflight"), card.data.slots["band-completion"].output]) {
				const savedEnv = JSON.parse(readFileSync(join(dir, "env.json"), "utf8")) as Record<string, string>;
				expect(savedEnv).not.toHaveProperty("CODEX_API_KEY");
				expect(Object.keys(savedEnv).sort()).toEqual([
					"BAND_FIXTURE_SLOT",
					"CODEX_HOME",
					"HOME",
					"LANG",
					"PATH",
					"XDG_CACHE_HOME",
					"XDG_CONFIG_HOME",
					"XDG_STATE_HOME",
				]);
			}
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "CODEX_API_KEY");
			else process.env.CODEX_API_KEY = previous;
		}
	});

	it("keeps consumed monotonic after a failed start", async () => {
		const card = await prepareCodex();
		const normal = portableCodexBackend(card);
		const failedStartBackend: CardBackend = (spec, gate) => {
			if (gate.slot === "preflight") return normal.backend(spec, gate);
			const running = plainSpawner({ ...spec, argv: [join(card.root, "missing-executable")] });
			return {
				...running,
				done: running.done.then((exit) => {
					if (running.child.pid === undefined && exit.error) {
						gate.settled({ kind: "no-child" }, { term: false, escalated: false });
					}
					return exit;
				}),
			};
		};
		const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, failedStartBackend);
		expect(result).toMatchObject({
			ok: false,
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
		});
		await expect(runCardSlot(card, "manual-baseline", new AbortController().signal, normal.backend)).rejects.toThrow(
			/consumed/,
		);
		expect(reconcile(openCard(card.path, card.digest))).toEqual({
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
		});
	});

	it("keeps consumed monotonic across controller death before reservation, after reservation, and after launch", async () => {
		const subsystem = new URL("../src/review-card/index.ts", import.meta.url).href;
		const journalUrl = new URL("../src/review-card/journal.ts", import.meta.url).href;
		const scopesUrl = new URL("../src/scopes.ts", import.meta.url).href;

		// 1. Controller death before reservation.
		{
			const card = await prepareCodex();
			const marker = join(card.root, "before-reserve.ready");
			await spawnAndKill(
				[
					"--input-type=module",
					"-e",
					`
					import { writeFileSync } from "node:fs";
					import { openCard } from ${JSON.stringify(subsystem)};
					openCard(process.argv[1], process.argv[2]);
					writeFileSync(process.argv[3], "ready");
					setInterval(() => {}, 1000);
					`,
					card.path,
					card.digest,
					marker,
				],
				card.root,
				() => existsSync(marker),
			);
			expect(reconcile(openCard(card.path, card.digest))).toEqual({
				consumed: [],
				active: null,
				providerSettlement: "unknown",
			});
			const harness = portableCodexBackend(card);
			const next = await runCardSlot(
				openCard(card.path, card.digest),
				"manual-baseline",
				new AbortController().signal,
				harness.backend,
			);
			expect(next).toMatchObject({ ok: true, consumed: ["manual-baseline"], active: null });
		}

		// 2. Controller death after reservation (before review launch).
		{
			const card = await prepareCodex();
			const marker = join(card.root, "after-reserve.ready");
			await spawnAndKill(
				[
					"--input-type=module",
					"-e",
					`
					import { writeFileSync } from "node:fs";
					import { join } from "node:path";
					import { admitCodexCard, openCard } from ${JSON.stringify(subsystem)};
					import { startTicks } from ${JSON.stringify(journalUrl)};
					import { plainSpawner } from ${JSON.stringify(scopesUrl)};
					const card = openCard(process.argv[1], process.argv[2]);
					const fake = { pid: 90_020_000, startTicks: "31" };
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
					writeFileSync(process.argv[3], "ready");
					setInterval(() => {}, 1000);
					`,
					card.path,
					card.digest,
					marker,
				],
				card.root,
				() => existsSync(marker),
			);
			const harness = portableCodexBackend(card);
			await expect(
				runCardSlot(openCard(card.path, card.digest), "band-completion", new AbortController().signal, harness.backend),
			).rejects.toThrow(/active/);
			expect(reconcile(openCard(card.path, card.digest))).toEqual({
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
			});
			await expect(
				runCardSlot(openCard(card.path, card.digest), "manual-baseline", new AbortController().signal, harness.backend),
			).rejects.toThrow(/consumed/);
			const next = await runCardSlot(
				openCard(card.path, card.digest),
				"band-completion",
				new AbortController().signal,
				harness.backend,
			);
			expect(next).toMatchObject({ ok: true, consumed: ["manual-baseline", "band-completion"], active: null });
		}

		// 3. Controller death after launch with a simulated backend.
		{
			const card = await prepareCodex(validControl(), { "manual-baseline": "wall" });
			const ready = join(card.data.slots["manual-baseline"].output, "ready");
			let innerPid: number | undefined;
			try {
				await spawnAndKill(
					[
						"--input-type=module",
						"-e",
						`
						import { join } from "node:path";
						import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
						import { startTicks } from ${JSON.stringify(journalUrl)};
						import { plainSpawner } from ${JSON.stringify(scopesUrl)};
						const card = openCard(process.argv[1], process.argv[2]);
						const fake = { pid: 90_030_000, startTicks: "41" };
						await runCardSlot(card, "manual-baseline", new AbortController().signal, (spec, gate) => {
							const slotDir = gate.slot === "preflight"
								? join(card.root, "slots", "preflight")
								: card.data.slots[gate.slot].output;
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
						card.path,
						card.digest,
					],
					card.root,
					() => existsSync(ready),
				);
				const journalEvents = new EventLog(join(card.root, "state", "journal.jsonl")).read().events;
				const lastLaunch = [...journalEvents].reverse().find((event) => event.type === "launch");
				const identities = lastLaunch?.identities as LaunchIdentities;
				innerPid = identities.inner.pid;

				const harness = portableCodexBackend(card);
				await expect(
					runCardSlot(
						openCard(card.path, card.digest),
						"band-completion",
						new AbortController().signal,
						harness.backend,
					),
				).rejects.toThrow(/active/);
				expect(() => reconcile(openCard(card.path, card.digest))).toThrow(/cleanup/);

				process.kill(innerPid, "SIGKILL");
				await waitFor(() => observeProcess(identities.inner) === "absent");
				innerPid = undefined;

				expect(reconcile(openCard(card.path, card.digest))).toEqual({
					consumed: ["manual-baseline"],
					active: null,
					providerSettlement: "unknown",
				});
				await expect(
					runCardSlot(
						openCard(card.path, card.digest),
						"manual-baseline",
						new AbortController().signal,
						harness.backend,
					),
				).rejects.toThrow(/consumed/);
			} finally {
				if (innerPid !== undefined) {
					try {
						process.kill(innerPid, "SIGKILL");
					} catch {}
				}
			}
		}
	}, 20_000);

	it.each(["torn", "replaced", "missing-lock", "suffix-lost"] as const)(
		"refuses journal/lock fault (%s) on a fresh Codex card with no further permit or review launch",
		async (fault) => {
			const card = await prepareCodex();
			const state = join(card.root, "state");
			const journal = join(state, "journal.jsonl");
			const initial = readFileSync(journal);
			const harness = portableCodexBackend(card);

			if (fault === "suffix-lost") {
				const first = await admitCodexCard(card, "manual-baseline", new AbortController().signal, harness.backend);
				first.settle({ kind: "no-child" });
				first.close();
				writeFileSync(journal, initial);
			} else if (fault === "torn") {
				writeFileSync(journal, "{", { flag: "a" });
			} else if (fault === "replaced") {
				renameSync(journal, `${journal}.old`);
				copyFileSync(`${journal}.old`, journal);
			} else if (fault === "missing-lock") {
				unlinkSync(join(state, "lock"));
			}

			const launchesBefore = harness.launches.length;
			const targetSlot = fault === "suffix-lost" ? "band-completion" : "manual-baseline";
			await expect(runCardSlot(card, targetSlot, new AbortController().signal, harness.backend)).rejects.toThrow();
			expect(harness.launches).toHaveLength(launchesBefore);
			expect(harness.reviewLaunches).toHaveLength(0);
		},
	);

	it("consumes the slot on a wall expiry and an output-cap stop on fresh Codex cards", async () => {
		const wallCard = await prepareCodex(validControl(), { "manual-baseline": "wall" });
		const wallHarness = portableCodexBackend(wallCard);
		const wallResult = await runCardSlot(
			wallCard,
			"manual-baseline",
			new AbortController().signal,
			wallHarness.backend,
		);
		expect(wallResult).toMatchObject({
			ok: false,
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
			evidence: { stop: "limit:wall", text: null, model: null, effort: null },
		});
		await expect(
			runCardSlot(wallCard, "manual-baseline", new AbortController().signal, wallHarness.backend),
		).rejects.toThrow(/consumed/);

		const outputCard = await prepareCodex(validControl(), { "manual-baseline": "output" });
		const outputHarness = portableCodexBackend(outputCard);
		const outputResult = await runCardSlot(
			outputCard,
			"manual-baseline",
			new AbortController().signal,
			outputHarness.backend,
		);
		expect(outputResult).toMatchObject({
			ok: false,
			consumed: ["manual-baseline"],
			active: null,
			providerSettlement: "unknown",
			evidence: {
				stop: "limit:output",
				detail: "combined review stdout/stderr byte limit exceeded",
				text: null,
				model: null,
				effort: null,
			},
		});
		expect(outputResult.evidence?.acceptedOutputBytes).toBeLessThanOrEqual(256 * 1024);
		await expect(
			runCardSlot(outputCard, "manual-baseline", new AbortController().signal, outputHarness.backend),
		).rejects.toThrow(/consumed/);
	}, 20_000);

	it.each([
		["exit before an id", "exit-before-id", "errored", /no native thread identity/, false],
		["cancel before an id", "lost-ack", "cancelled", null, true],
		["duplicate thread.started", "duplicate-thread", "errored", /second thread\.started/, false],
		["contradictory id", "contradictory-id", "errored", /contradictory thread identity/, false],
		["event before the id", "event-before-id", "errored", /event before the thread identity/, false],
		["commentary last message", "last-commentary", "errored", /no terminal answer/, false],
		["partial_answer last message", "last-partial", "errored", /no terminal answer/, false],
		["pre-turn verdict", "verdict-before-turn", "errored", /item outside its turn/, false],
		["unphased beside phased", "unphased-beside-phased", "errored", /no terminal answer/, false],
	] as const)(
		"rejects identity/result scenario (%s) through runCardSlot with null text and consumed slot",
		async (_label, scenario, expectedStop, expectedDetail, abortOnReady) => {
			const card = await prepareCodex(validControl(), { "band-completion": scenario });
			const harness = portableCodexBackend(card);
			const abort = new AbortController();
			const run = runCardSlot(card, "band-completion", abort.signal, harness.backend);
			if (abortOnReady) {
				const ready = join(card.data.slots["band-completion"].output, "ready");
				try {
					await waitFor(() => existsSync(ready));
				} finally {
					abort.abort();
				}
			}
			const result = await run;
			expect(result).toMatchObject({
				ok: false,
				consumed: ["band-completion"],
				active: null,
				providerSettlement: "unknown",
				evidence: { stop: expectedStop, text: null, model: null, effort: null },
			});
			if (expectedDetail) expect(result.evidence?.detail).toMatch(expectedDetail);
			if (scenario === "exit-before-id" || scenario === "lost-ack" || scenario === "event-before-id") {
				expect(result.evidence?.sessionId).toBeNull();
			}
		},
	);

	it("withholds release with the slot spent when control validity lapses after reservation", async () => {
		const clock = Date.now();
		const control = validControl(
			{
				validFrom: new Date(clock - 60_000).toISOString(),
				validUntil: new Date(clock + 500).toISOString(),
			},
			clock,
		);
		const card = await prepareCodex(control);
		const fakeTime = vi.spyOn(Date, "now").mockReturnValue(clock);
		try {
			let releaseError: string | null = null;
			const harness = portableCodexBackend(card, {
				beforeReviewRelease(_spec, gate) {
					fakeTime.mockReturnValue(clock + 500);
					try {
						gate.beforeRelease?.();
					} catch (error) {
						releaseError = (error as Error).message;
					}
				},
			});
			const result = await runCardSlot(card, "band-completion", new AbortController().signal, harness.backend);
			expect(releaseError).toMatch(/expired before release/i);
			expect(harness.reviewLaunches).toHaveLength(0);
			expect(existsSync(join(card.data.slots["band-completion"].output, "stdin"))).toBe(false);
			expect(result).toMatchObject({
				ok: false,
				consumed: ["band-completion"],
				active: null,
				providerSettlement: "unknown",
			});
			await expect(runCardSlot(card, "band-completion", new AbortController().signal, harness.backend)).rejects.toThrow(
				/consumed/,
			);
		} finally {
			fakeTime.mockRestore();
		}
	});

	it("refuses an ordinary runRoutedReview launch (no cardLimits) with a Codex recipe before spawn", async () => {
		const card = await prepareCodex();
		const attemptRoot = join(realpathSync(tmpDir()), "attempts");
		const attempt = createAttempt(attemptRoot, { test: "ordinary-codex-refusal" });
		let spawnCalls = 0;
		try {
			const codexEntry = cardHarness("codex").entry({
				recipe: card.data.recipe,
				qualification: { path: card.path, sha256: card.digest },
			});
			const ordinaryLaunch = {
				verified: {
					selection: {
						entry: codexEntry,
						binding: { name: "selected", digest: sha(canonicalJson(codexEntry)) },
					},
					recipe: card.recipe,
					qualification: {
						schema: 1,
						harness: "claude-code",
						platform: card.recipe.platform,
						version: card.recipe.version,
						executableSha256: card.recipe.executable.sha256,
						recipeSha256: card.data.recipe.sha256,
						model: card.data.model,
						facts: {
							efforts: ["medium"],
							readConfined: true,
							contextIsolated: true,
							nativeIdentity: true,
							completion: true,
							cancellation: true,
							cleanup: true,
						},
						requires: { bindingTokens: false, numericDebit: false },
						maxPacketBytes: card.packet.bytes.length,
						cleanupTailMs: card.data.limits.cleanupMs,
						evidenceRef: "fixture",
						funding: {
							accountBinding: card.control?.accountBinding ?? sha("acct"),
							authMode: "native-plan",
							overflow: "disabled",
							controlKind: "supervised-card",
							controlRef: card.data.control?.sha256 ?? sha("ctl"),
							observedAt: card.control?.validFrom ?? new Date().toISOString(),
							validUntil: card.control?.validUntil ?? new Date(Date.now() + 60_000).toISOString(),
						},
					},
					observation: {
						accountBinding: card.control?.accountBinding ?? sha("acct"),
						allowance: "available",
						overflow: "disabled",
						coversPending: true,
						validUntil: card.control?.validUntil ?? null,
					},
					loginValidUntil: null,
					env: cardHarness("codex").env(card.recipe),
				},
				grant: { reviewBudget: { tokens: 1000, wallSeconds: 30 } },
				attempt,
				packet: card.packet,
				effort: "medium",
				requestedId: null,
				cwd: card.packet.snapshot.root,
				spawner: () => {
					spawnCalls++;
					throw Error("ordinary Codex launch must never reach spawner");
				},
				signal: new AbortController().signal,
				deadlineMs: Date.now() + 30_000,
			} as unknown as Launch;

			const result = await runRoutedReview(ordinaryLaunch, card.data.subject, { status: "not-attempted" });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toMatch(/review-route-not-enabled|codex|card/i);
			expect(result.routed.submitted).toBe(false);
			expect(spawnCalls).toBe(0);
			const events = attempt.log.read().events;
			expect(events.some((event) => event.type === "review-submit-intent")).toBe(false);
			expect(events.some((event) => event.type === "review-started")).toBe(false);
		} finally {
			attempt.lock.release();
		}
	});
});
