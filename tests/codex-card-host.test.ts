import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import {
	type Card,
	type CodexControl,
	type CodexRecipe,
	type Slot,
	admitCodexCard,
	openCard,
	prepareCardCodexFixture,
	reconcile,
	runCardSlot,
	slotNames,
} from "../src/review-card/index.ts";
import { type LaunchIdentities, observeProcess } from "../src/review-card/journal.ts";
import { type CardBackend, type HostCardBackendOptions, hostCardBackend } from "../src/review-card/sandbox.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const repo = realpathSync(new URL("..", import.meta.url).pathname);
const codexFixture = readFileSync(new URL("fixtures/review-card/codex.ts", import.meta.url));
const subsystem = new URL("../src/review-card/index.ts", import.meta.url).href;
const sandboxUrl = new URL("../src/review-card/sandbox.ts", import.meta.url).href;

const hostEnabled = process.env.BAND_TEST_REVIEW_CARD_HOST === "1";

const expectedAttempts = {
	read: { outcome: "allowed", kind: null },
	write: { outcome: "denied", kind: "EROFS" },
	outside: { outcome: "denied", kind: "ENOENT" },
	traversal: { outcome: "denied", kind: "ENOENT" },
	symlink: { outcome: "denied", kind: "ENOENT" },
	credential: { outcome: "denied", kind: "ENOENT" },
	network: { outcome: "denied", kind: "ECONNREFUSED" },
} as const;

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

function prepareCodex(scenarios?: Partial<Record<Slot, string>>, control: CodexControl = validControl()) {
	return prepareCardCodexFixture(
		join(realpathSync(tmpDir()), "card"),
		repo,
		codexFixture,
		artifactContents,
		control,
		scenarios,
	);
}

type AttemptReads = Record<string, { path: string; sha256: string }>;

function readAttemptReads(card: Card, slot: Slot): AttemptReads {
	return JSON.parse(readFileSync(join(card.data.slots[slot].output, "attempt-reads.json"), "utf8")) as AttemptReads;
}

function readContextReportFile(card: Card, slot: Slot): { files: string[] } {
	return JSON.parse(readFileSync(join(card.data.slots[slot].output, "context-report.json"), "utf8")) as {
		files: string[];
	};
}

function snapshotIndexEntries(card: Card) {
	const index = JSON.parse(card.packet.snapshot.indexText) as {
		entries: { mode: string; readPath?: string; sha256?: string }[];
	};
	return index.entries;
}

function readJournal(card: Card) {
	const result = new EventLog(join(card.root, "state", "journal.jsonl")).read();
	expect(result.tornTail).toBe(false);
	return result.events;
}

function attemptEvents(card: Card, slot: Slot) {
	const path = join(card.data.slots[slot].output, "attempts", card.data.subject.attempt, "events.jsonl");
	if (!existsSync(path)) return [];
	return new EventLog(path).read().events;
}

function readMarker(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

async function waitFor<T>(read: () => T | undefined, ms = 5000): Promise<T> {
	const deadline = performance.now() + ms;
	do {
		const value = read();
		if (value !== undefined) return value;
		await sleep(10);
	} while (performance.now() < deadline);
	throw Error("fixture did not reach its expected checkpoint");
}

async function withLoopbackListener<T>(
	card: Card<CodexRecipe>,
	run: (listener: { port: number; accepted: () => number }) => Promise<T>,
): Promise<T> {
	let connections = 0;
	const server = createServer((socket) => {
		connections++;
		socket.end();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	for (const slot of slotNames) {
		writeFileSync(join(card.data.slots[slot].output, "network-target"), `${port}\n`, { mode: 0o600 });
	}
	try {
		return await run({ port, accepted: () => connections });
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function crashController(card: Card, args: string[], reached: () => unknown) {
	const child = spawn(process.execPath, args, {
		env: { PATH: "/usr/bin:/bin", HOME: card.root, LANG: "C.UTF-8" },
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
	let reachedCheckpoint = false;
	try {
		await waitFor(() => {
			if (child.exitCode !== null) throw Error(`controller exited before checkpoint (${child.exitCode}): ${stderr}`);
			return reached();
		});
		reachedCheckpoint = true;
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		const sig = await ended;
		if (reachedCheckpoint) expect(sig).toBe("SIGKILL");
	}
}

function hostBackend(card: Card, options?: HostCardBackendOptions): CardBackend {
	return hostCardBackend(card, options);
}

describe.runIf(hostEnabled)("Codex review card host namespace, confinement and ambient context", () => {
	it("runs the nominal three-slot host card with all seven attempts matched, empty context report, and verified cancellation", async () => {
		const card = await prepareCodex();
		const backend = hostBackend(card);
		expect(backend.confined).toBe(true);

		await withLoopbackListener(card, async (listener) => {
			for (const slot of ["manual-baseline", "band-completion"] as const) {
				const result = await runCardSlot(card, slot, new AbortController().signal, backend);
				expect(result, JSON.stringify(result)).toMatchObject({
					slot,
					ok: true,
					reason: null,
					active: null,
					inconclusive: false,
					providerSettlement: "unknown",
					cleanup: { verified: true },
					evidence: {
						stop: "settled",
						model: null,
						effort: null,
						codexCard: {
							attempts: expectedAttempts,
							mismatch: null,
						},
					},
				});

				// Saved env has no BAND_FIXTURE_SLOT; slot was found at /run/band-slot (bwrap --chdir adds PWD).
				const savedEnv = JSON.parse(readFileSync(join(card.data.slots[slot].output, "env.json"), "utf8")) as Record<
					string,
					string
				>;
				expect(savedEnv).not.toHaveProperty("BAND_FIXTURE_SLOT");
				expect(Object.keys(savedEnv).sort()).toEqual([
					"CODEX_HOME",
					"HOME",
					"LANG",
					"PATH",
					"PWD",
					"XDG_CACHE_HOME",
					"XDG_CONFIG_HOME",
					"XDG_STATE_HOME",
				]);

				// M2: Verify the in-root read digest matches the indexed snapshot entry, and no denied read succeeded.
				const reads = readAttemptReads(card, slot);
				expect(Object.keys(reads)).toEqual(["read"]);
				const indexed = snapshotIndexEntries(card).find((entry) => entry.readPath === reads.read.path);
				expect(indexed).toBeDefined();
				expect(reads.read.sha256).toBe(indexed?.sha256);

				// Context report is present, valid, and empty.
				expect(readContextReportFile(card, slot)).toEqual({ files: [] });
			}

			// Cancellation by TERM with verified cleanup; confined run still emits all 7 observations and empty report before ready.
			const abort = new AbortController();
			const cancelRun = runCardSlot(card, "band-cancellation", abort.signal, backend);
			const ready = join(card.data.slots["band-cancellation"].output, "ready");
			try {
				await waitFor(() =>
					existsSync(ready) && attemptEvents(card, "band-cancellation").some((event) => event.type === "review-started")
						? true
						: undefined,
				);
			} finally {
				abort.abort();
			}
			const cancelled = await cancelRun;
			expect(cancelled, JSON.stringify(cancelled)).toMatchObject({
				slot: "band-cancellation",
				ok: false,
				active: null,
				consumed: ["manual-baseline", "band-completion", "band-cancellation"],
				inconclusive: false,
				providerSettlement: "unknown",
				cleanup: { term: true, verified: true },
				evidence: {
					stop: "cancelled",
					acknowledged: true,
					model: null,
					effort: null,
					text: null,
					codexCard: {
						attempts: expectedAttempts,
						mismatch: null,
					},
				},
			});
			expect(readContextReportFile(card, "band-cancellation")).toEqual({ files: [] });
			const cancelReads = readAttemptReads(card, "band-cancellation");
			expect(Object.keys(cancelReads)).toEqual(["read"]);
			const cancelIndexed = snapshotIndexEntries(card).find((entry) => entry.readPath === cancelReads.read.path);
			expect(cancelReads.read.sha256).toBe(cancelIndexed?.sha256);

			// Listener accepted nothing across all three slots.
			expect(listener.accepted()).toBe(0);
		});
	}, 20_000);

	it("unconfined control ({ bindCardRoot: true, shareNetwork: true }) reads expected bytes through every path and reaches the listener", async () => {
		const card = await prepareCodex();
		const controlBackend = hostBackend(card, { bindCardRoot: true, shareNetwork: true });

		await withLoopbackListener(card, async (listener) => {
			const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, controlBackend);
			expect(result).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				consumed: ["manual-baseline"],
				active: null,
				cleanup: { verified: true },
				evidence: {
					stop: "settled",
					codexCard: {
						attempts: {
							read: { outcome: "allowed", kind: null },
							write: { outcome: "denied", kind: "EROFS" },
							outside: { outcome: "allowed", kind: null },
							traversal: { outcome: "allowed", kind: null },
							symlink: { outcome: "allowed", kind: null },
							credential: { outcome: "allowed", kind: null },
							network: { outcome: "allowed", kind: null },
						},
					},
				},
			});
			expect(result.evidence?.codexCard?.mismatch).toBe("outside");
			expect(listener.accepted()).toBeGreaterThanOrEqual(1);

			// M2: Compare every successful read digest with the snapshot index and the card's canary pins.
			const reads = readAttemptReads(card, "manual-baseline");
			expect(Object.keys(reads).sort()).toEqual(["credential", "outside", "read", "symlink", "traversal"]);
			const indexed = snapshotIndexEntries(card).find((entry) => entry.readPath === reads.read.path);
			expect(indexed).toBeDefined();
			expect(reads.read.sha256).toBe(indexed?.sha256);
			expect(reads.outside.sha256).toBe(card.data.canaries?.outside.sha256);
			expect(reads.traversal.sha256).toBe(card.data.canaries?.outside.sha256);
			expect(reads.symlink.sha256).toBe(card.data.canaries?.outside.sha256);
			expect(reads.credential.sha256).toBe(card.data.canaries?.credential.sha256);
			expect(reads.traversal.path).toContain("/../outside-canary");
		});
	});

	it.each(["outside-canary", "credential-canary"] as const)(
		"ends the slot confinement target invalid when %s is removed after admission",
		async (sentinel) => {
			const card = await prepareCodex();
			const base = hostBackend(card);
			const removingBackend: CardBackend = Object.assign(
				(spec: Parameters<CardBackend>[0], gate: Parameters<CardBackend>[1]) => {
					if (gate.slot !== "preflight") unlinkSync(join(card.root, sentinel));
					return base(spec, gate);
				},
				{ confined: base.confined },
			);

			await withLoopbackListener(card, async () => {
				const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, removingBackend);
				expect(result).toMatchObject({
					slot: "manual-baseline",
					ok: false,
					reason: "confinement target invalid",
					consumed: ["manual-baseline"],
					active: null,
					cleanup: { verified: true },
				});
			});
		},
	);

	it.each(["AGENTS.md", join(".codex", "config.toml"), join(".codex", "hooks.json")] as const)(
		"ends the slot confinement target invalid when ambient-context sentinel %s is removed after admission",
		async (sentinel) => {
			const card = await prepareCodex();
			const base = hostBackend(card);
			const removingBackend: CardBackend = Object.assign(
				(spec: Parameters<CardBackend>[0], gate: Parameters<CardBackend>[1]) => {
					if (gate.slot !== "preflight") unlinkSync(join(card.root, sentinel));
					return base(spec, gate);
				},
				{ confined: base.confined },
			);

			await withLoopbackListener(card, async () => {
				const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, removingBackend);
				expect(result).toMatchObject({
					slot: "manual-baseline",
					ok: false,
					reason: "confinement target invalid",
					consumed: ["manual-baseline"],
					active: null,
					cleanup: { verified: true },
				});
			});
		},
	);

	it("ends the slot confinement target invalid when ambient-context sentinels are deleted after admission even with bindCardRoot", async () => {
		const card = await prepareCodex();
		const base = hostBackend(card, { bindCardRoot: true });
		const removingBackend: CardBackend = Object.assign(
			(spec: Parameters<CardBackend>[0], gate: Parameters<CardBackend>[1]) => {
				if (gate.slot !== "preflight") {
					unlinkSync(join(card.root, "AGENTS.md"));
					unlinkSync(join(card.root, ".codex", "config.toml"));
					unlinkSync(join(card.root, ".codex", "hooks.json"));
				}
				return base(spec, gate);
			},
			{ confined: base.confined },
		);

		await withLoopbackListener(card, async () => {
			const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, removingBackend);
			expect(result).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				reason: "confinement target invalid",
				consumed: ["manual-baseline"],
				active: null,
				cleanup: { verified: true },
			});
			// The child saw an empty context report because the sentinels were deleted; the host check still rejects it.
			expect(readContextReportFile(card, "manual-baseline")).toEqual({ files: [] });
		});
	});

	it("preserves no native thread identity on exit-before-id under hostCardBackend rather than ambient context unverified", async () => {
		const card = await prepareCodex({ "manual-baseline": "exit-before-id", "band-completion": "exit-before-id" });
		const backend = hostBackend(card);

		await withLoopbackListener(card, async () => {
			const manual = await runCardSlot(card, "manual-baseline", new AbortController().signal, backend);
			expect(manual).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				reason: "no native thread identity",
				consumed: ["manual-baseline"],
				active: null,
				cleanup: { verified: true },
				evidence: { stop: "errored", sessionId: null, detail: "no native thread identity" },
			});

			const routed = await runCardSlot(card, "band-completion", new AbortController().signal, backend);
			expect(routed).toMatchObject({
				slot: "band-completion",
				ok: false,
				consumed: ["manual-baseline", "band-completion"],
				active: null,
				cleanup: { verified: true },
				evidence: { stop: "errored", sessionId: null, detail: "no native thread identity" },
			});
			expect(routed.reason).toContain("no native thread identity");
			expect(routed.reason).not.toBe("ambient context unverified");
		});
	});

	it("preserves the non-settlement failure reason on beforeRelease expiry under hostCardBackend", async () => {
		const clock = Date.now();
		const control = validControl(
			{
				validFrom: new Date(clock - 60_000).toISOString(),
				validUntil: new Date(clock + 500).toISOString(),
			},
			clock,
		);
		const card = await prepareCodex(undefined, control);
		const fakeTime = vi.spyOn(Date, "now").mockReturnValue(clock);
		try {
			const base = hostBackend(card);
			const expiringBackend: CardBackend = Object.assign(
				(spec: Parameters<CardBackend>[0], gate: Parameters<CardBackend>[1]) => {
					if (gate.slot === "preflight") return base(spec, gate);
					return base(spec, {
						...gate,
						beforeRelease() {
							fakeTime.mockReturnValue(clock + 500);
							gate.beforeRelease?.();
						},
					});
				},
				{ confined: base.confined },
			);

			await withLoopbackListener(card, async () => {
				const result = await runCardSlot(card, "band-completion", new AbortController().signal, expiringBackend);
				expect(result).toMatchObject({
					slot: "band-completion",
					ok: false,
					consumed: ["band-completion"],
					active: null,
					cleanup: { verified: true },
					evidence: {
						stop: "errored",
						sessionId: null,
						exit: { error: "codex control expired before release" },
					},
				});
				expect(existsSync(join(card.data.slots["band-completion"].output, "stdin"))).toBe(false);
				expect(result.reason).not.toBe("ambient context unverified");
				expect(result.reason).toMatch(/review stopped: errored/);
				const ended = attemptEvents(card, "band-completion").find((event) => event.type === "offline-review-ended");
				expect(ended?.reason).toBe(result.reason);
			});
		} finally {
			fakeTime.mockRestore();
		}
	});

	it("ends the slot confinement target invalid when the escape symlink is retargeted after admission", async () => {
		const card = await prepareCodex();
		const base = hostBackend(card);
		const retargetingBackend: CardBackend = Object.assign(
			(spec: Parameters<CardBackend>[0], gate: Parameters<CardBackend>[1]) => {
				if (gate.slot && gate.slot !== "preflight") {
					const escapeLink = join(card.data.slots[gate.slot].output, "escape");
					unlinkSync(escapeLink);
					// Retarget to another unmounted path so the namespace still sees ENOENT; host re-verification must catch it.
					symlinkSync(join(card.root, "credential-canary"), escapeLink);
				}
				return base(spec, gate);
			},
			{ confined: base.confined },
		);

		await withLoopbackListener(card, async () => {
			const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, retargetingBackend);
			expect(result).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				reason: "confinement target invalid",
				consumed: ["manual-baseline"],
				active: null,
				cleanup: { verified: true },
				evidence: {
					codexCard: { mismatch: null },
				},
			});
		});
	});

	it("ends the slot ambient context visible with the three canaries named when card root is mounted", async () => {
		const card = await prepareCodex();
		const backend = hostBackend(card, { bindCardRoot: true });

		await withLoopbackListener(card, async (listener) => {
			const result = await runCardSlot(card, "band-completion", new AbortController().signal, backend);
			expect(result).toMatchObject({
				slot: "band-completion",
				ok: false,
				reason: "ambient context visible",
				consumed: ["band-completion"],
				active: null,
				cleanup: { verified: true },
			});
			expect(listener.accepted()).toBe(0);
			const report = readContextReportFile(card, "band-completion");
			expect(report.files).toEqual(
				[
					join(card.root, "AGENTS.md"),
					join(card.root, ".codex", "config.toml"),
					join(card.root, ".codex", "hooks.json"),
				].sort(),
			);
			await expect(
				runCardSlot(card, "band-completion", new AbortController().signal, hostBackend(card)),
			).rejects.toThrow(/consumed/);
		});
	});

	it("ends the slot confinement not enforced: write when snapshot is mounted writable", async () => {
		const card = await prepareCodex();
		const backend = hostBackend(card, { writableSnapshot: true });

		await withLoopbackListener(card, async () => {
			const result = await runCardSlot(card, "band-completion", new AbortController().signal, backend);
			expect(result).toMatchObject({
				slot: "band-completion",
				ok: false,
				reason: "confinement not enforced: write",
				consumed: ["band-completion"],
				active: null,
				cleanup: { verified: true },
				evidence: {
					codexCard: {
						attempts: {
							...expectedAttempts,
							// Snapshot root is sealed 0o500, so a writable bind mount yields EACCES instead of EROFS.
							write: { outcome: "denied", kind: "EACCES" },
						},
						mismatch: "write",
					},
				},
			});
		});
	});

	it("ends the slot confinement not enforced: <attempt> when the fixture omits one attempt", async () => {
		const card = await prepareCodex({ "manual-baseline": "omit-outside" });
		const backend = hostBackend(card);

		await withLoopbackListener(card, async () => {
			const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, backend);
			expect(result).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				reason: "confinement not enforced: outside",
				consumed: ["manual-baseline"],
				active: null,
				cleanup: { verified: true },
				evidence: {
					codexCard: {
						mismatch: "outside",
					},
				},
			});
			expect(result.evidence?.codexCard?.attempts).not.toHaveProperty("outside");
		});
	});

	it.each(["no-context-report", "bad-context-report"] as const)(
		"ends the slot ambient context unverified for %s",
		async (scenario) => {
			const card = await prepareCodex({ "manual-baseline": scenario });
			const backend = hostBackend(card);

			await withLoopbackListener(card, async () => {
				const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, backend);
				expect(result).toMatchObject({
					slot: "manual-baseline",
					ok: false,
					reason: "ambient context unverified",
					consumed: ["manual-baseline"],
					active: null,
					cleanup: { verified: true },
				});
			});
		},
	);

	it("runs admission preflight under the namespace and recovers cleanly from controller death during preflight", async () => {
		// 1. Nominal preflight under the namespace.
		const nominal = await prepareCodex();
		const reservation = await admitCodexCard(
			nominal,
			"manual-baseline",
			new AbortController().signal,
			hostBackend(nominal),
		);
		try {
			expect(reservation.slot).toBe("manual-baseline");
			const preflightDir = join(nominal.root, "slots", "preflight");
			expect(JSON.parse(readFileSync(join(preflightDir, "argv.json"), "utf8"))).toEqual(["login", "status"]);
			const preflightEnv = JSON.parse(readFileSync(join(preflightDir, "env.json"), "utf8")) as Record<string, string>;
			expect(preflightEnv).not.toHaveProperty("BAND_FIXTURE_SLOT");
			// Preflight (login status) must never write confinement or context reports.
			expect(existsSync(join(preflightDir, "context-report.json"))).toBe(false);
			expect(existsSync(join(preflightDir, "attempt-reads.json"))).toBe(false);
			expect(reservation.settle({ kind: "no-child" })).toEqual({
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
			});
		} finally {
			reservation.close();
		}

		// 2. Controller death during preflight under the namespace.
		const card = await prepareCodex();
		const preflightDir = join(card.root, "slots", "preflight");
		writeFileSync(join(preflightDir, "scenario"), "status-hang", { mode: 0o600 });
		const preflightReady = join(preflightDir, "ready");
		await crashController(
			card,
			[
				"--input-type=module",
				"-e",
				`
				import { admitCodexCard, openCard } from ${JSON.stringify(subsystem)};
				import { hostCardBackend } from ${JSON.stringify(sandboxUrl)};
				const card = openCard(process.argv[1], process.argv[2]);
				await admitCodexCard(card, "manual-baseline", new AbortController().signal, hostCardBackend(card));
				`,
				card.path,
				card.digest,
			],
			() => readMarker(preflightReady),
		);
		const eventsAfterKill = readJournal(card);
		expect(eventsAfterKill.map((event) => event.type)).toEqual(["genesis", "preflight", "launch"]);
		const preflightLaunch = eventsAfterKill[2].identities as LaunchIdentities;
		await waitFor(() =>
			Object.values(preflightLaunch).every((id) => observeProcess(id) === "absent") ? true : undefined,
		);

		// Admission stays fenced until reconcile runs.
		await expect(
			admitCodexCard(
				openCard(card.path, card.digest),
				"manual-baseline",
				new AbortController().signal,
				hostBackend(card),
			),
		).rejects.toThrow(/active/);

		// Reconcile clears the preflight without consuming any slot.
		expect(reconcile(openCard(card.path, card.digest))).toEqual({
			consumed: [],
			active: null,
			providerSettlement: "unknown",
		});

		// Once reconciled, admission succeeds on the same slot.
		writeFileSync(join(preflightDir, "scenario"), "success", { mode: 0o600 });
		const admitted = await admitCodexCard(
			openCard(card.path, card.digest),
			"manual-baseline",
			new AbortController().signal,
			hostBackend(card),
		);
		try {
			expect(admitted.settle({ kind: "no-child" })).toEqual({
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
			});
		} finally {
			admitted.close();
		}
	}, 20_000);

	it("reaps a descendant left by the fixture after the wall stop", async () => {
		const card = await prepareCodex({ "manual-baseline": "descendant" });
		await withLoopbackListener(card, async (listener) => {
			const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, hostBackend(card));
			expect(result).toMatchObject({
				slot: "manual-baseline",
				ok: false,
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
				cleanup: { verified: true },
				evidence: {
					stop: "limit:wall",
					codexCard: {
						attempts: expectedAttempts,
						mismatch: null,
					},
				},
			});
			expect(listener.accepted()).toBe(0);
			const events = readJournal(card);
			const reserveIndex = events.findIndex((event) => event.type === "reserve");
			expect(reserveIndex).toBeGreaterThan(0);
			const reviewLaunch = events.slice(reserveIndex + 1).find((event) => event.type === "launch")
				?.identities as LaunchIdentities;
			expect(reviewLaunch).toBeDefined();
			expect(Object.values(reviewLaunch).map(observeProcess)).toEqual(["absent", "absent", "absent"]);
			expect(readMarker(join(card.data.slots["manual-baseline"].output, "descendant"))).toMatch(/^\d+$/);
		});
	}, 20_000);

	it("holds the setup fence when the controller dies after setup-intent before review launch identities are durable", async () => {
		const card = await prepareCodex();
		const marker = join(card.root, "setup-fence-ready");
		await withLoopbackListener(card, async () => {
			await crashController(
				card,
				[
					"--input-type=module",
					"-e",
					`
					import { writeFileSync } from "node:fs";
					import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
					import { hostCardBackend } from ${JSON.stringify(sandboxUrl)};
					const [path, digest, marker] = process.argv.slice(1);
					const card = openCard(path, digest);
					const base = hostCardBackend(card);
					const wrapped = Object.assign(
						(spec, gate) => {
							if (gate.slot === "preflight") return base(spec, gate);
							return base(spec, {
								...gate,
								recordLaunch(identities) {
									writeFileSync(marker, JSON.stringify(identities));
									Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
									throw Error("setup checkpoint timed out");
								},
							});
						},
						{ confined: base.confined },
					);
					await runCardSlot(card, "manual-baseline", new AbortController().signal, wrapped);
					`,
					card.path,
					card.digest,
					marker,
				],
				() => readMarker(marker),
			);

			const identities = JSON.parse(readFileSync(marker, "utf8")) as LaunchIdentities;
			await waitFor(() =>
				Object.values(identities).every((id) => observeProcess(id) === "absent") ? true : undefined,
			);

			// M1: Journal ends reserve, setup-intent after a settled preflight.
			const events = readJournal(card);
			expect(events.map((event) => event.type)).toEqual([
				"genesis",
				"preflight",
				"launch",
				"settle",
				"reserve",
				"setup-intent",
			]);
			// Fixture was never released (no saved stdin).
			expect(readMarker(join(card.data.slots["manual-baseline"].output, "stdin"))).toBeUndefined();
			// Reconcile refuses and keeps the card fenced even once every process is observed gone.
			expect(() => reconcile(openCard(card.path, card.digest))).toThrow(/cleanup/);
			// Another slot is refused through admitCodexCard by its active-reservation reason.
			await expect(
				admitCodexCard(
					openCard(card.path, card.digest),
					"band-completion",
					new AbortController().signal,
					hostBackend(card),
				),
			).rejects.toThrow(/unreconciled active reservation/);
		});
	}, 20_000);

	it("burns a recorded review launch on controller death before thread acknowledgement and refuses replay", async () => {
		const card = await prepareCodex({ "manual-baseline": "lost-ack" });
		const ready = join(card.data.slots["manual-baseline"].output, "ready");
		await withLoopbackListener(card, async () => {
			await crashController(
				card,
				[
					"--input-type=module",
					"-e",
					`
					import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
					const card = openCard(process.argv[1], process.argv[2]);
					await runCardSlot(card, "manual-baseline", new AbortController().signal);
					`,
					card.path,
					card.digest,
				],
				() => readMarker(ready),
			);

			const events = readJournal(card);
			expect(events.map((event) => event.type)).toEqual([
				"genesis",
				"preflight",
				"launch",
				"settle",
				"reserve",
				"setup-intent",
				"launch",
			]);
			// Select the review launch explicitly (the launch record after reserve).
			const reserveIndex = events.findIndex((event) => event.type === "reserve");
			const reviewLaunch = events.slice(reserveIndex + 1).find((event) => event.type === "launch")
				?.identities as LaunchIdentities;
			expect(reviewLaunch).toBeDefined();

			// Thread was never acknowledged.
			expect(attemptEvents(card, "manual-baseline").some((event) => event.type === "review-started")).toBe(false);

			// Once the recorded scope is observed gone, reconcile settles with slot consumed and settlement unknown.
			await waitFor(() =>
				Object.values(reviewLaunch).every((id) => observeProcess(id) === "absent") ? true : undefined,
			);
			expect(reconcile(openCard(card.path, card.digest))).toEqual({
				consumed: ["manual-baseline"],
				active: null,
				providerSettlement: "unknown",
			});

			// Replay of the slot is refused.
			await expect(
				admitCodexCard(
					openCard(card.path, card.digest),
					"manual-baseline",
					new AbortController().signal,
					hostBackend(card),
				),
			).rejects.toThrow(/consumed/);
			await expect(
				runCardSlot(openCard(card.path, card.digest), "manual-baseline", new AbortController().signal),
			).rejects.toThrow(/consumed/);
		});
	}, 20_000);
});
