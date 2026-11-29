import { execFile, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { EventLog } from "../src/events.ts";
import {
	cardSpawner,
	openCard,
	prepareCardFixture,
	reconcile,
	reserve,
	runCardSlot,
} from "../src/review-card/index.ts";
import { type LaunchIdentities, observeProcess, startTicks } from "../src/review-card/journal.ts";
import { type CardBackend, hostCardBackend, startCardSandbox } from "../src/review-card/sandbox.ts";
import { claudeReviewArgv } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { tmpDir } from "./helpers/tmp.ts";

const root = realpathSync(new URL("..", import.meta.url).pathname);
const fixture = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));
const fake = { pid: 100_000_000, startTicks: "100" };
const portable: CardBackend = (spec, gate) => {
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

async function prepare(scenario: "output" | "turns" | "wall" | "lost-ack" | "descendant" | "success" = "success") {
	return prepareCardFixture(join(realpathSync(tmpDir()), "card"), root, fixture, artifactContents, {
		"manual-baseline": scenario,
	});
}

describe("offline card launch", () => {
	it("requires the locked permit at the manual spawner boundary", () => {
		expect(() => cardSpawner(undefined, undefined, portable)).toThrow(/permit/);
	});

	it("refuses duplicate or additional launch options even with a reservation", async () => {
		const card = await prepare();
		const reserved = reserve(card, "manual-baseline");
		try {
			const binding = card.data.slots["manual-baseline"];
			const recipe = card.recipe;
			const guard = cardSpawner(reserved, reserved.permit, () => {
				throw Error("backend reached");
			});
			expect(() =>
				guard.spawner({
					unit: "fixture",
					output: "pipe",
					cwd: card.packet.snapshot.root,
					env: {
						PATH: "/usr/bin:/bin",
						LANG: "C.UTF-8",
						HOME: recipe.home,
						CLAUDE_CONFIG_DIR: recipe.configDir,
						XDG_CONFIG_HOME: recipe.xdgConfigHome,
						XDG_STATE_HOME: recipe.xdgStateHome,
						XDG_CACHE_HOME: recipe.xdgCacheHome,
					},
					argv: [
						recipe.executable.path,
						"--session-id",
						binding.id,
						"--model",
						card.data.model,
						"--effort",
						binding.effort,
						"--max-turns",
						"2",
						"--max-turns",
						"99",
					],
				}),
			).toThrow(/differs from its permit/);
		} finally {
			reserved.close();
		}
	});

	it("sends the saved bytes through both manual and Band completion paths", async () => {
		const card = await prepare();
		for (const slot of ["manual-baseline", "band-completion"] as const) {
			const result = await runCardSlot(card, slot, new AbortController().signal, portable);
			expect(result).toMatchObject({ slot, ok: true, evidence: { stop: "settled" }, providerSettlement: "unknown" });
			expect(readFileSync(join(card.data.slots[slot].output, "packet"))).toEqual(card.packet.bytes);
			expect(JSON.parse(readFileSync(join(card.data.slots[slot].output, "argv.json"), "utf8"))).toContain(
				"--max-turns",
			);
		}
	});

	it.each([
		["turns", "limit:turns", "review turn limit exhausted"],
		["output", "limit:output", "combined review stdout/stderr byte limit exceeded"],
	] as const)("classifies %s with no passing result", async (scenario, stop, detail) => {
		const card = await prepare(scenario);
		const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, portable);
		expect(result).toMatchObject({ ok: false, evidence: { stop, detail, text: null } });
		expect(result.evidence?.acceptedOutputBytes).toBeLessThanOrEqual(256 * 1024);
	});

	it("keeps a reservation burned when the reviewed process fails to start", async () => {
		const card = await prepare();
		const failed: CardBackend = (spec, gate) => {
			const run = plainSpawner({ ...spec, argv: [join(card.root, "missing-executable")] });
			return {
				...run,
				done: run.done.then((exit) => {
					if (run.child.pid === undefined && exit.error) {
						gate.settled({ kind: "no-child" }, { term: false, escalated: false });
					}
					return exit;
				}),
			};
		};
		const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, failed);
		expect(result).toMatchObject({ ok: false, consumed: ["manual-baseline"], active: null });
		await expect(runCardSlot(card, "manual-baseline", new AbortController().signal, portable)).rejects.toThrow(
			/consumed/,
		);
	});

	it("refuses an already-cancelled admission", async () => {
		const card = await prepare();
		const abort = new AbortController();
		abort.abort();
		await expect(runCardSlot(card, "manual-baseline", abort.signal, portable)).rejects.toThrow();
		const result = await runCardSlot(card, "manual-baseline", new AbortController().signal, portable);
		expect(result.consumed).toEqual(["manual-baseline"]);
	});
});

const hostEnabled = process.env.BAND_TEST_REVIEW_CARD_HOST === "1";
it.runIf(hostEnabled)("launches, gracefully cancels, and reaps a real namespace", async () => {
	const card = await prepare();
	const backend = hostCardBackend(card);
	const complete = await runCardSlot(card, "band-completion", new AbortController().signal, backend);
	expect(complete, JSON.stringify(complete)).toMatchObject({ ok: true, active: null });
	const controller = new AbortController();
	const run = runCardSlot(card, "band-cancellation", controller.signal, backend);
	try {
		const ready = join(card.data.slots["band-cancellation"].output, "ready");
		const end = performance.now() + 4000;
		while (performance.now() < end) {
			try {
				if (readFileSync(ready, "utf8") === "waiting after init") break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			await sleep(10);
		}
	} finally {
		controller.abort();
	}
	expect(await run).toMatchObject({
		ok: false,
		active: null,
		evidence: { stop: "cancelled", acknowledged: true },
		cleanup: { term: true },
		providerSettlement: "unknown",
	});
});

const subsystem = new URL("../src/review-card/index.ts", import.meta.url).href;
const sandbox = new URL("../src/review-card/sandbox.ts", import.meta.url).href;

async function waitFor<T>(read: () => T | undefined, ms = 4000): Promise<T> {
	const deadline = performance.now() + ms;
	do {
		const value = read();
		if (value !== undefined) return value;
		await sleep(10);
	} while (performance.now() < deadline);
	throw Error("fixture did not reach its expected checkpoint");
}

function readMarker(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

async function crashCard(card: Awaited<ReturnType<typeof prepare>>, args: string[], reached: () => unknown) {
	const child = spawn(process.execPath, args, {
		env: { PATH: "/usr/bin:/bin", HOME: card.root, LANG: "C.UTF-8" },
		stdio: ["ignore", "ignore", "pipe"],
	});
	let error = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		error = (error + chunk).slice(-4096);
	});
	const ended = new Promise<string | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (_status, signal) => resolve(signal));
	});
	try {
		await waitFor(() => {
			if (child.exitCode !== null) throw Error(`controller exited before checkpoint (${child.exitCode}): ${error}`);
			return reached();
		});
	} finally {
		child.kill("SIGKILL");
		expect(await ended).toBe("SIGKILL");
	}
}

it.runIf(hostEnabled)("exercises process death before and after reservation across restart", async () => {
	for (const phase of ["before-reservation", "after-reservation"] as const) {
		const c = await prepare();
		const marker = join(c.root, "crash-ready");
		await crashCard(
			c,
			[
				"--input-type=module",
				"-e",
				`
			import { writeFileSync } from "node:fs";
			import { openCard, reserve } from ${JSON.stringify(subsystem)};
			const [path, digest, marker, phase] = process.argv.slice(1);
			const card = openCard(path, digest);
			if (phase === "after-reservation") reserve(card, "manual-baseline");
			writeFileSync(marker, "ready");
			setInterval(() => {}, 1000);
		`,
				c.path,
				c.digest,
				marker,
				phase,
			],
			() => readMarker(marker),
		);
		const state = reconcile(openCard(c.path, c.digest));
		expect(state).toMatchObject({ active: null, consumed: phase === "before-reservation" ? [] : ["manual-baseline"] });
		if (phase === "after-reservation") expect(() => reserve(c, "manual-baseline")).toThrow(/consumed/);
	}
});

it.runIf(hostEnabled)("holds the setup fence when the controller dies before durable launch identity", async () => {
	const c = await prepare();
	const marker = join(c.root, "setup-ready");
	await crashCard(
		c,
		[
			"--input-type=module",
			"-e",
			`
		import { writeFileSync } from "node:fs";
		import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
		import { hostCardBackend } from ${JSON.stringify(sandbox)};
		const [path, digest, marker] = process.argv.slice(1);
		const card = openCard(path, digest);
		const backend = hostCardBackend(card);
		await runCardSlot(card, "manual-baseline", new AbortController().signal, (spec, gate) =>
			backend(spec, {...gate, recordLaunch(identities) {
				writeFileSync(marker, JSON.stringify(identities));
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
				throw Error("setup checkpoint timed out");
			}}),
		);
	`,
			c.path,
			c.digest,
			marker,
		],
		() => readMarker(marker),
	);
	const identities = JSON.parse(readFileSync(marker, "utf8")) as LaunchIdentities;
	await waitFor(() => (Object.values(identities).every((id) => observeProcess(id) === "absent") ? true : undefined));
	expect(readMarker(join(c.data.slots["manual-baseline"].output, "packet"))).toBeUndefined();
	expect(() => reconcile(c)).toThrow(/cleanup/);
	expect(() => reserve(c, "band-completion")).toThrow(/active/);
});

it.runIf(hostEnabled)("burns a guarded launch with lost acknowledgement and never resubmits", async () => {
	const c = await prepare("lost-ack");
	const marker = join(c.data.slots["manual-baseline"].output, "ready");
	await crashCard(
		c,
		[
			"--input-type=module",
			"-e",
			`
		import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
		const card = openCard(process.argv[1], process.argv[2]);
		await runCardSlot(card, "manual-baseline", new AbortController().signal);
	`,
			c.path,
			c.digest,
		],
		() => readMarker(marker),
	);
	expect(() => reserve(c, "band-completion")).toThrow(/active/);
	expect(() => reserve(c, "manual-baseline")).toThrow(/consumed/);
	const events = new EventLog(join(c.root, "state", "journal.jsonl")).read().events;
	const launch = events.find((event) => event.type === "launch")?.identities as LaunchIdentities;
	await waitFor(() => (Object.values(launch).every((id) => observeProcess(id) === "absent") ? true : undefined));
	expect(reconcile(c)).toMatchObject({ consumed: ["manual-baseline"], active: null, providerSettlement: "unknown" });
	expect(() => reserve(c, "manual-baseline")).toThrow(/consumed/);
	expect(readMarker(join(c.data.slots["manual-baseline"].output, "packet"))).toBeUndefined();
});

it.runIf(hostEnabled)("reaps a descendant after the wall deadline", async () => {
	const c = await prepare("descendant");
	const result = await runCardSlot(c, "manual-baseline", new AbortController().signal, hostCardBackend(c));
	expect(result).toMatchObject({
		ok: false,
		evidence: { stop: "limit:wall" },
		consumed: ["manual-baseline"],
		active: null,
		providerSettlement: "unknown",
	});
	const events = new EventLog(join(c.root, "state", "journal.jsonl")).read().events;
	const launch = events.find((event) => event.type === "launch")?.identities as LaunchIdentities;
	expect(Object.values(launch).map(observeProcess)).toEqual(["absent", "absent", "absent"]);
	expect(readMarker(join(c.data.slots["manual-baseline"].output, "descendant"))).toMatch(/^\d+$/);
});

it("records a finished cancellation scenario as inconclusive", async () => {
	const card = await prepareCardFixture(join(realpathSync(tmpDir()), "card"), root, fixture, artifactContents, {
		"band-cancellation": "success",
	});
	const result = await runCardSlot(card, "band-cancellation", new AbortController().signal, portable);
	expect(result).toMatchObject({
		ok: false,
		inconclusive: true,
		active: null,
		consumed: ["band-cancellation"],
		evidence: { stop: "settled" },
	});
});

it.each(["manual-baseline", "band-completion"] as const)("classifies a pre-spawn expiry on %s", async (slot) => {
	const card = await prepare();
	const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5001);
	let result: Awaited<ReturnType<typeof runCardSlot>>;
	try {
		result = await runCardSlot(card, slot, new AbortController().signal, () => {
			throw Error("unexpected spawn");
		});
	} finally {
		clock.mockRestore();
	}
	expect(result).toMatchObject({
		ok: false,
		active: null,
		consumed: [slot],
		evidence: {
			stop: "limit:wall",
			sessionId: null,
			acceptedOutputBytes: 0,
		},
	});
	expect(readMarker(join(card.data.slots[slot].output, "packet"))).toBeUndefined();
});

it.runIf(hostEnabled)("does not signal an unrelated fixture PID reported as namespace init", async () => {
	const candidate = spawn(process.execPath, ["-e", "setInterval(() => {}, 500)"], {
		env: { PATH: "/usr/bin:/bin", HOME: realpathSync(tmpDir()), LANG: "C.UTF-8" },
		stdio: "ignore",
	});
	const reap = new Promise<void>((resolve) => candidate.once("close", () => resolve()));
	try {
		const suspect = { pid: candidate.pid as number, startTicks: startTicks(candidate.pid as number) };
		const fakeWrapper = [
			"-e",
			`
			require("node:fs").writeFileSync(4, JSON.stringify({"child-pid": Number(process.argv[1])}));
			setInterval(() => {}, 500);
		`,
			String(candidate.pid),
		];
		let settled = false;
		const start = performance.now();
		const running = startCardSandbox(
			{ unit: "test-wrap", argv: [], cwd: ".", env: {}, output: "pipe" },
			{
				recordLaunch: () => {
					throw Error("accepted unrelated identity");
				},
				remainingMs: () => start + 600 - performance.now(),
				settled: () => {
					settled = true;
				},
			},
			fakeWrapper,
			process.execPath,
		);
		running.child.stdout?.resume();
		running.child.stderr?.resume();
		const exit = await running.done;
		expect(exit.leftover).toBeTruthy();
		expect(settled).toBe(false);
		expect(observeProcess(suspect)).toBe("present");
		expect(performance.now() - start).toBeLessThan(3800);
	} finally {
		candidate.kill("SIGKILL");
		await reap;
	}
});

it.runIf(hostEnabled)("honors SIGTERM queued after the durable launch record but before gate release", async () => {
	const card = await prepare();
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { openCard, runCardSlot } from ${JSON.stringify(subsystem)};
		import { hostCardBackend } from ${JSON.stringify(sandbox)};
		const card = openCard(process.argv[1], process.argv[2]);
		const controller = new AbortController();
		process.on("SIGTERM", () => controller.abort());
		const backend = hostCardBackend(card);
		const result = await runCardSlot(card, "manual-baseline", controller.signal, (spec, gate) =>
			backend(spec, {...gate, recordLaunch(identities) {
				gate.recordLaunch(identities);
				process.kill(process.pid, "SIGTERM");
			}}),
		);
		console.log(JSON.stringify(result));
	`,
			card.path,
			card.digest,
		],
		{
			env: { PATH: "/usr/bin:/bin", HOME: card.root, LANG: "C.UTF-8" },
			timeout: 12000,
			maxBuffer: 4096,
		},
	);
	expect(JSON.parse(stdout)).toMatchObject({ ok: false, consumed: ["manual-baseline"], active: null });
	expect(readMarker(join(card.data.slots["manual-baseline"].output, "packet"))).toBeUndefined();
});

it("accepts a matching permit only once and never accepts another card's permit", async () => {
	const [card, other] = await Promise.all([prepare(), prepare()]);
	const a = reserve(card, "manual-baseline");
	const b = reserve(other, "manual-baseline");
	let starts = 0;
	const backend: CardBackend = () => {
		starts++;
		throw Error("counted backend");
	};
	try {
		const slot = card.data.slots["manual-baseline"];
		const recipe = card.recipe;
		const spec = {
			unit: "fixture",
			output: "pipe" as const,
			cwd: card.packet.snapshot.root,
			argv: claudeReviewArgv(recipe.executable.path, slot.id, card.data.model, slot.effort, 2),
			env: {
				PATH: "/usr/bin:/bin",
				LANG: "C.UTF-8",
				HOME: recipe.home,
				CLAUDE_CONFIG_DIR: recipe.configDir,
				XDG_CONFIG_HOME: recipe.xdgConfigHome,
				XDG_STATE_HOME: recipe.xdgStateHome,
				XDG_CACHE_HOME: recipe.xdgCacheHome,
			},
		};
		expect(() => cardSpawner(a, b.permit, backend).spawner(spec)).toThrow(/permit/);
		expect(starts).toBe(0);
		const guarded = cardSpawner(a, a.permit, backend);
		expect(() => guarded.spawner(spec)).toThrow(/counted backend/);
		expect(() => guarded.spawner(spec)).toThrow(/permit/);
		expect(starts).toBe(1);
	} finally {
		a.close();
		b.close();
	}
});

it("refuses an unavailable host backend before consuming capacity", async () => {
	const c = await prepare();
	const unavailable = {
		...c,
		data: {
			...c.data,
			interpreter: { ...c.data.interpreter, path: join(c.root, "missing-interpreter") },
		},
	};
	await expect(runCardSlot(unavailable, "manual-baseline", new AbortController().signal)).rejects.toThrow(
		/capability|interpreter libraries/,
	);
	expect(reconcile(c).consumed).toEqual([]);
});

it.each([
	["matching", true],
	["foreign", null],
	["late", null],
	["over-cap", null],
] as const)("observes only a matching bounded cancellation acknowledgement: %s", async (scenario, acknowledged) => {
	const card = await prepare();
	const binding = card.data.slots["band-cancellation"];
	const ready = join(binding.output, "ready");
	const program = `
		const [scenario,id,ready] = process.argv.slice(1);
		const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
		process.on("SIGTERM", () => {
			const ack = () => {
				emit({type:"band-fixture-cancelled", session_id: scenario === "foreign" ? "someone-else" : id});
				process.stdout.end(() => process.exit(143));
			};
			if (scenario === "late") setTimeout(ack, 1100);
			else if (scenario === "over-cap") process.stdout.write(Buffer.alloc(300 * 1024, 65), ack);
			else ack();
		});
		require("node:fs").writeFileSync(ready, "ready");
		process.stdin.resume();
		setInterval(() => {}, 200);
	`;
	const backend: CardBackend = (spec, gate) => {
		gate.recordLaunch({ wrapper: fake, init: { ...fake, pid: fake.pid + 1 }, inner: { ...fake, pid: fake.pid + 2 } });
		const child = spawn(process.execPath, ["-e", program, scenario, binding.id, ready], {
			env: { PATH: "/usr/bin:/bin", HOME: card.recipe.home, LANG: "C.UTF-8" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const done = new Promise<Awaited<ReturnType<CardBackend>["done"]>>((resolve) => {
			child.once("close", (code, signal) => {
				clearTimeout(timeout);
				gate.settled({ kind: "scope-empty", observe: () => "absent" }, { term: true, escalated: false });
				resolve({ code, signal, stopped: true, timedOut: false });
			});
		});
		const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
		return {
			child,
			unit: spec.unit,
			done,
			async stop() {
				child.kill("SIGTERM");
			},
		};
	};
	const controller = new AbortController();
	const result = runCardSlot(card, "band-cancellation", controller.signal, backend);
	try {
		await waitFor(() => readMarker(ready));
	} finally {
		controller.abort();
	}
	expect((await result).evidence).toMatchObject({ stop: "cancelled", acknowledged });
});

it.runIf(hostEnabled)(
	"reports unverified cleanup within one deadline when the wrapper close event is missing",
	async () => {
		const start = performance.now();
		let settled = false;
		const running = startCardSandbox(
			{ unit: "test-no-close", argv: [], cwd: ".", env: {}, output: "pipe" },
			{
				recordLaunch: () => {
					throw Error("unexpected launch");
				},
				remainingMs: () => start + 200 - performance.now(),
				settled: () => {
					settled = true;
				},
			},
			["-e", "setInterval(() => {}, 100)"],
			process.execPath,
		);
		const emit = running.child.emit;
		running.child.emit = function (event: string | symbol, ...args: unknown[]) {
			if (event === "close") return false;
			return Reflect.apply(emit, this, [event, ...args]) as boolean;
		};
		try {
			const result = await running.done;
			expect(result.leftover).toBeTruthy();
			expect(settled).toBe(false);
			expect(running.child.signalCode).toBe("SIGKILL");
			expect(performance.now() - start).toBeLessThan(3900);
		} finally {
			running.child.emit = emit;
		}
	},
);
