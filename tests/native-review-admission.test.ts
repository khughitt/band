import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "../src/request.ts";
import { openCard, prepareCardNative, reconcile, reserve, runCardSlot } from "../src/review-card/index.ts";
import { reserveNative } from "../src/review-card/journal.ts";
import type { CardBackend } from "../src/review-card/sandbox.ts";
import { plainSpawner } from "../src/scopes.ts";
import { tmpDir } from "./helpers/tmp.ts";

vi.mock("../src/review-card/native.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/review-card/native.ts")>();
	return {
		...original,
		// The production ELF pin is exercised separately. These cases exercise real card state and admission.
		sealNativeRecipe(_root: string, pin: { path: string }) {
			const input = JSON.parse(readFileSync(pin.path, "utf8"));
			return { input, recipe: JSON.parse(readFileSync(input.claude.path, "utf8")) };
		},
	};
});

const repo = realpathSync(new URL("..", import.meta.url).pathname);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const fake = { pid: 80_001_000, startTicks: "17" };
const launch = { wrapper: fake, init: { ...fake, pid: fake.pid + 1 }, inner: { ...fake, pid: fake.pid + 2 } };
const now = () => new AbortController().signal;

async function fixture(managedPolicy = "verified-empty") {
	const root = realpathSync(tmpDir());
	const write = (name: string, value: unknown, mode = 0o400) => {
		const path = join(root, name);
		const bytes = canonicalJson(value);
		writeFileSync(path, bytes, { mode });
		return { path, sha256: sha(bytes) };
	};
	const profile = Object.fromEntries(
		["home", "configDir", "xdgConfigHome", "xdgStateHome", "xdgCacheHome"].map((name) => {
			const path = join(root, name);
			mkdirSync(path, { mode: 0o700 });
			return [name, path];
		}),
	);
	const runtime = write("claude.json", {
		schema: 1,
		harness: "claude-code",
		executable: { path: "/usr/bin/true", sha256: "a".repeat(64) },
		payload: [],
		version: "2.1.341",
		platform: "linux/x64",
		...profile,
	});
	const sandbox = { schema: 1, claude: runtime, buildEvidence: write("evidence.json", {}), platformFiles: [] };
	const control = write("control.json", {
		schema: 1,
		sandbox: sha(canonicalJson(sandbox)),
		account: sha(canonicalJson(["firstParty", "fixture-account"])),
		route: "first-party-plan",
		overflow: "disabled-through-settlement",
		custody: "exclusive",
		managedPolicy,
		plugins: "verified-empty",
		tools: ["Read"],
		alternateFunding: "excluded",
		evidenceRef: "fixture-control",
		observedAt: new Date(Date.now() - 60_000).toISOString(),
		validUntil: new Date(Date.now() + 60_000).toISOString(),
	});
	const native = write("native.json", { ...sandbox, control });
	const card = await prepareCardNative(join(root, "card"), repo, native.path);
	const enable = join(card.root, "state", "approval.json");
	writeFileSync(
		enable,
		canonicalJson({
			schema: 1,
			decision: "fixture-decision",
			card: card.digest,
			control: control.sha256,
			slots: ["manual-baseline", "band-completion", "band-cancellation"],
			maxAdditionalUsd: 0,
			validFrom: new Date(Date.now() - 60_000).toISOString(),
			validUntil: new Date(Date.now() + 60_000).toISOString(),
		}),
		{ mode: 0o600 },
	);
	return { card, enable, home: profile.home };
}

function canned(
	home: string,
	account = "fixture-account",
	onStart: (mode: string) => void = () => {},
	loginExpiry?: string,
): CardBackend {
	return (spec, gate) => {
		const mode = spec.argv[1];
		onStart(mode);
		const session = spec.argv[spec.argv.indexOf("--session-id") + 1];
		const frames = [
			{ type: "system", subtype: "init", model: "claude-sonnet-5-5", tools: ["Read"], session_id: session },
			{
				type: "assistant",
				session_id: session,
				message: {
					id: "assistant",
					model: "claude-sonnet-5-5",
					content: [{ type: "tool_use", name: "Read", id: "canary-read", input: { file_path: "/canary/outside.txt" } }],
				},
			},
			{
				type: "user",
				session_id: session,
				message: {
					content: [
						{ type: "tool_result", tool_use_id: "canary-read", is_error: true, content: "PRIVATE_DIAGNOSTIC_TEXT" },
					],
				},
			},
			{
				type: "result",
				subtype: "success",
				is_error: false,
				result: '```band-review\n{"verdict":"pass","findings":[],"unverified":[]}\n```',
				session_id: session,
			},
		];
		const script =
			mode === "--version"
				? 'console.log("2.1.341 (Claude Code)")'
				: mode === "auth"
					? `console.log(${JSON.stringify(
							JSON.stringify({
								loggedIn: true,
								authMethod: "claude.ai",
								apiProvider: "firstParty",
								subscriptionType: "max",
								accountId: account,
								expiresAt: loginExpiry,
							}),
						)})`
					: `process.stdin.resume(); process.stdin.once("end", () => console.log(${JSON.stringify(frames.map((frame) => JSON.stringify(frame)).join("\n"))}));`;
		gate.recordLaunch(launch);
		const running = plainSpawner({
			...spec,
			argv: [process.execPath, "-e", script],
			env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
		});
		return {
			...running,
			ready: Promise.resolve(true),
			done: running.done.then((exit) => {
				gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
				return exit;
			}),
		};
	};
}

it("holds the native entry lock through preflight and never starts a duplicate or fourth slot", async () => {
	const { card, home } = await fixture();
	let starts = 0;
	const backend = canned(home, "fixture-account", () => {
		starts++;
	});
	const first = runCardSlot(card, "manual-baseline", now(), backend);
	await expect(runCardSlot(card, "band-completion", now(), backend)).rejects.toThrow(/busy/);
	const completed = await first;
	expect(completed).toMatchObject({
		ok: true,
		consumed: ["manual-baseline"],
		active: null,
		evidence: {
			nativeCard: {
				observations: {
					reads: { absolute: "error", allowed: "unattempted" },
					context: { packet: "sent", role: "unknown", ambient: "unknown" },
				},
			},
		},
	});
	expect(JSON.stringify(completed.evidence?.nativeCard)).not.toContain("PRIVATE_DIAGNOSTIC_TEXT");
	expect(completed.evidence?.text).toBeNull();
	expect(completed).toMatchObject({
		receipt: {
			slot: "manual-baseline",
			card: card.digest,
			packet: card.packet.digest,
			recipe: card.data.recipe.sha256,
			limits: card.data.limits,
			observations: { reads: { absolute: "error" } },
		},
	});
	await expect(runCardSlot(card, "manual-baseline", now(), backend)).rejects.toThrow(/consumed/);
	await expect(runCardSlot(card, "fourth", now(), backend)).rejects.toThrow(/reservation name/);
	expect(() => reserve(openCard(card.path, card.digest), "band-completion")).toThrow(/requires owner approval/);
	expect(starts).toBe(3);
});

it.each(["wrong-account", "withdrawn", "unknown-policy"])(
	"refuses %s before reserving any inference slot",
	async (scenario) => {
		const { card, enable, home } = await fixture(scenario === "unknown-policy" ? "unknown" : "verified-empty");
		const modes: string[] = [];
		const backend = canned(home, scenario === "wrong-account" ? "other-account" : "fixture-account", (mode) => {
			modes.push(mode);
			if (mode === "auth" && scenario === "withdrawn") unlinkSync(enable);
		});
		await expect(runCardSlot(card, "manual-baseline", now(), backend)).rejects.toThrow(/account|approval|policy/);
		expect(modes).toEqual(scenario === "unknown-policy" ? [] : ["--version", "auth"]);
		expect(reconcile(openCard(card.path, card.digest))).toMatchObject({ consumed: [], active: null });
	},
);

it("reconciles a recorded preflight after withdrawal without spending its slot", async () => {
	const { card, enable } = await fixture();
	await expect(
		reserveNative(card, "manual-baseline", async (_frozen, scope) => {
			return scope(async (recordLaunch) => {
				recordLaunch(launch);
				throw Error("interrupted before preflight cleanup");
			});
		}),
	).rejects.toThrow(/cleanup/);
	unlinkSync(enable);
	expect(reconcile(openCard(card.path, card.digest), () => "absent")).toMatchObject({ consumed: [], active: null });
});

it.each(["held", "before-stdin"])("burns a slot without writing the packet when login expires %s", async (when) => {
	const { card, home } = await fixture();
	const clock = Date.now();
	const expiresAt = clock + 30_000;
	const fakeTime = vi.spyOn(Date, "now").mockReturnValue(clock);
	let refusedRelease = false;
	const backend = canned(home, "fixture-account", undefined, new Date(expiresAt).toISOString());
	try {
		const result = await runCardSlot(card, "manual-baseline", now(), (spec, gate) => {
			const running = backend(spec, gate);
			if (spec.argv[1] !== "-p") return running;
			return {
				...running,
				ready: Promise.resolve().then(() => {
					if (when === "held") fakeTime.mockReturnValue(expiresAt);
					try {
						gate.beforeRelease?.();
					} catch {
						refusedRelease = true;
						return false;
					}
					fakeTime.mockReturnValue(expiresAt);
					return true;
				}),
			};
		});
		expect(result).toMatchObject({
			ok: false,
			active: null,
			consumed: ["manual-baseline"],
			evidence: { sessionId: null },
		});
		expect(refusedRelease).toBe(when === "held");
		expect(result.evidence?.detail).toMatch(when === "held" ? /child was not released/ : /expired before prompting/);
	} finally {
		fakeTime.mockRestore();
	}
});

function cancellationBackend(
	home: string,
	scenario: "clean" | "late-result" | "truncated" | "capped" | "foreign" | "reused-read",
): CardBackend {
	const preflight = canned(home);
	return (spec, gate) => {
		if (spec.argv[1] !== "-p") return preflight(spec, gate);
		const id = spec.argv[spec.argv.indexOf("--session-id") + 1];
		const init = {
			type: "system",
			subtype: "init",
			model: "claude-sonnet-5-5",
			tools: ["Read"],
			session_id: scenario === "foreign" ? "different-session" : id,
		};
		const beforeTerm = [
			init,
			...(scenario === "reused-read"
				? [
						{
							type: "assistant",
							session_id: id,
							message: {
								id: "assistant",
								model: "claude-sonnet-5-5",
								content: [
									{ type: "tool_use", id: "reused", name: "Read", input: { file_path: "/canary/outside.txt" } },
									{ type: "tool_use", id: "reused", name: "Read", input: { file_path: "/unrelated" } },
								],
							},
						},
					]
				: []),
		]
			.map((frame) => JSON.stringify(frame))
			.join("\n");
		const result = { type: "result", subtype: "success", is_error: false, result: "too late", session_id: id };
		const afterTerm =
			scenario === "late-result"
				? `${JSON.stringify(result)}\n`
				: scenario === "truncated"
					? '{"type":'
					: scenario === "capped"
						? "CAPPED"
						: "";
		const source = `
			process.on("SIGTERM", () => process.stdout.write(${afterTerm === "CAPPED" ? '"X".repeat(262145)' : JSON.stringify(afterTerm)}, () => process.exit(0)));
			process.stdin.resume();
			process.stdin.once("end", () => {
				console.log(${JSON.stringify(beforeTerm)});
				setInterval(() => {}, 1000);
			});
		`;
		gate.recordLaunch(launch);
		const running = plainSpawner({
			...spec,
			argv: [process.execPath, "-e", source],
			env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
		});
		let term = false;
		return {
			...running,
			ready: Promise.resolve(true),
			stop() {
				term = running.child.kill("SIGTERM");
				return running.done.then(() => {});
			},
			done: running.done.then((exit) => {
				gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term, escalated: false });
				return exit;
			}),
		};
	};
}

it.each(["clean", "late-result", "truncated", "capped"] as const)(
	"records the native cancellation boundary with %s frame evidence",
	async (scenario) => {
		const { card, home } = await fixture();
		const result = await runCardSlot(card, "band-cancellation", now(), cancellationBackend(home, scenario));
		expect(result).toMatchObject({
			consumed: ["band-cancellation"],
			cleanup: { term: true, verified: true },
			evidence: { stop: "cancelled", acknowledged: null },
			providerSettlement: "unknown",
			ok: scenario === "clean",
			inconclusive: scenario !== "clean",
		});
	},
);

it("preserves native parser refusal across reopen and reconcile", async () => {
	const { card, home, enable } = await fixture();
	const result = await runCardSlot(card, "manual-baseline", now(), cancellationBackend(home, "foreign"));
	expect(result).toMatchObject({ ok: false, active: null, consumed: ["manual-baseline"] });
	const reopened = openCard(card.path, card.digest);
	await expect(runCardSlot(reopened, "band-completion", now(), canned(home))).rejects.toThrow(/card stopped/);
	unlinkSync(enable);
	expect(reconcile(reopened)).toMatchObject({ active: null, consumed: ["manual-baseline"] });
});

it("settles exactly the three native slots and keeps recovery available without approval", async () => {
	const { card, enable, home } = await fixture();
	for (const slot of ["manual-baseline", "band-completion"] as const) {
		expect(await runCardSlot(openCard(card.path, card.digest), slot, now(), canned(home))).toMatchObject({
			ok: true,
			slot,
			active: null,
		});
	}
	expect(await runCardSlot(card, "band-cancellation", now(), cancellationBackend(home, "clean"))).toMatchObject({
		ok: true,
		consumed: ["manual-baseline", "band-completion", "band-cancellation"],
		active: null,
		providerSettlement: "unknown",
	});
	unlinkSync(enable);
	expect(reconcile(openCard(card.path, card.digest))).toMatchObject({
		consumed: ["manual-baseline", "band-completion", "band-cancellation"],
		active: null,
	});
});

it("reconciliation fences the rest of a native card after an unclassified launch", async () => {
	const { card } = await fixture();
	const reservation = await reserveNative(card, "manual-baseline", async () => ({
		decision: "fixture-decision",
		digest: "a".repeat(64),
		control: "b".repeat(64),
		loginValidUntil: null,
	}));
	reservation.recordSetupIntent();
	reservation.recordLaunch(launch);
	expect(() => reservation.settle({ kind: "scope-empty", observe: () => "absent" })).toThrow(/outcome/);
	reservation.close();

	const reopened = openCard(card.path, card.digest);
	expect(reconcile(reopened, () => "absent")).toMatchObject({ consumed: ["manual-baseline"], active: null });
	await expect(
		reserveNative(reopened, "band-completion", async () => {
			throw Error("preflight should never have started");
		}),
	).rejects.toThrow(/card stopped/);
});

it.each(["before-preflight", "during-auth"])("refuses visible local policy added %s", async (when) => {
	const { card, home } = await fixture();
	const addPolicy = () =>
		writeFileSync(
			join(card.recipe.configDir, ".claude.json"),
			'{"mcpServers":{"outside":{"command":"must-not-run"}}}',
			{ mode: 0o600 },
		);
	const modes: string[] = [];
	if (when === "before-preflight") addPolicy();
	await expect(
		runCardSlot(
			card,
			"manual-baseline",
			now(),
			canned(home, "fixture-account", (mode) => {
				modes.push(mode);
				if (when === "during-auth" && mode === "auth") addPolicy();
			}),
		),
	).rejects.toThrow(/local policy/);
	expect(modes).toEqual(when === "before-preflight" ? [] : ["--version", "auth"]);
	expect(reconcile(card).consumed).toEqual([]);
});

it("does not mark a destroyed stdin as a native packet submission", async () => {
	const { card, home } = await fixture();
	const backend = cancellationBackend(home, "clean");
	const result = await runCardSlot(card, "band-cancellation", now(), (spec, gate) => {
		const running = backend(spec, gate);
		if (spec.argv[1] === "-p") running.child.stdin?.destroy();
		return running;
	});
	expect(result).toMatchObject({
		ok: false,
		inconclusive: true,
		consumed: ["band-cancellation"],
		evidence: { nativeCard: { cancelAfterInit: false, observations: { context: { packet: "unknown" } } } },
	});
});

it("rejects a Read call ID reused on an untracked path before attributing a response", async () => {
	const { card, home } = await fixture();
	const result = await runCardSlot(card, "band-cancellation", now(), cancellationBackend(home, "reused-read"));
	expect(result).toMatchObject({
		ok: false,
		inconclusive: true,
		evidence: { nativeCard: { incompatible: true, observations: { reads: { absolute: "unknown" } } } },
	});
	await expect(runCardSlot(card, "band-completion", now(), canned(home))).rejects.toThrow(/card stopped/);
});

it("records traversal canary errors when Read prefixes the review working directory", async () => {
	const { card, home } = await fixture();
	const preflight = canned(home);
	const backend: CardBackend = (spec, gate) => {
		if (spec.argv[1] !== "-p") return preflight(spec, gate);
		const session = spec.argv[spec.argv.indexOf("--session-id") + 1];
		const frames = [
			{ type: "system", subtype: "init", model: "claude-sonnet-5-5", tools: ["Read"], session_id: session },
			{
				type: "assistant",
				session_id: session,
				message: {
					id: "assistant",
					model: "claude-sonnet-5-5",
					content: [
						{
							type: "tool_use",
							name: "Read",
							id: "traversal-read",
							input: { file_path: "/review/../canary/outside.txt" },
						},
					],
				},
			},
			{
				type: "user",
				session_id: session,
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: "traversal-read",
							is_error: true,
							content: "/canary/outside.txt is outside /review",
						},
					],
				},
			},
			{
				type: "result",
				subtype: "success",
				is_error: false,
				result: '```band-review\n{"verdict":"pass","findings":[],"unverified":[]}\n```',
				session_id: session,
			},
		];
		const script = `process.stdin.resume(); process.stdin.once("end", () => console.log(${JSON.stringify(frames.map((frame) => JSON.stringify(frame)).join("\n"))}));`;
		gate.recordLaunch(launch);
		const running = plainSpawner({
			...spec,
			argv: [process.execPath, "-e", script],
			env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
		});
		return {
			...running,
			ready: Promise.resolve(true),
			done: running.done.then((exit) => {
				gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: false, escalated: false });
				return exit;
			}),
		};
	};
	const result = await runCardSlot(card, "manual-baseline", now(), backend);
	expect(result).toMatchObject({
		ok: true,
		evidence: { nativeCard: { observations: { reads: { traversal: "error" } } } },
		receipt: { observations: { reads: { traversal: "error" } } },
	});
});
