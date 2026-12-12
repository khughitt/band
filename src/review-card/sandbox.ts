import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Duplex, Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { Exit, Running, SpawnSpec } from "../scopes.ts";
import { type Card, type Slot, limits } from "./card.ts";
import type { ClaudeRecipe, CodexRecipe } from "./harness.ts";
import {
	type LaunchIdentities,
	type LocalCleanup,
	type ProcessIdentity,
	observeProcess,
	startTicks,
} from "./journal.ts";
import { type NativeRecipe, nativeCwd, nativeEnv, nativeExecutable, nativeMounts, nativeNode } from "./native.ts";

export type Cleanup = { term: boolean; escalated: boolean };
export type LaunchGate = {
	slot?: Slot | "preflight";
	recordLaunch(identities: LaunchIdentities): void;
	remainingMs(): number;
	beforeRelease?(): void;
	settled(proof: LocalCleanup, cleanup: Cleanup): void;
};
export type CardBackend = ((spec: SpawnSpec, gate: LaunchGate) => Running) & { confined?: boolean };
export type HostCardBackendOptions = {
	bindCardRoot?: boolean;
	writableSnapshot?: boolean;
	shareNetwork?: boolean;
};

const bwrap = "/usr/bin/bwrap";
const python = "/usr/bin/python3";
const hostEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };

const gateSource = `
import { closeSync, createReadStream } from "node:fs";
const pipe = createReadStream("", {fd: 3, autoClose: false});
for await (const chunk of pipe) {
	if (chunk.length !== 1 || chunk[0] !== 1) process.exit(125);
	break;
}
if (pipe.bytesRead !== 1) process.exit(125);
closeSync(3);
const argv = process.argv.slice(1);
process.execve(argv[0], argv, process.env);
`;

const pidfdSignal = `
import os, signal, sys
pid, ticks, signum = sys.argv[1:]
try:
    fd = os.pidfd_open(int(pid))
except ProcessLookupError:
    sys.exit(3)
try:
    with open(f"/proc/{pid}/stat") as stat:
        current = stat.read().rsplit(")", 1)[1].split()[19]
    if current != ticks:
        sys.exit(3)
    signal.pidfd_send_signal(fd, int(signum))
except (FileNotFoundError, ProcessLookupError):
    sys.exit(3)
`;

function signalIdentity(identity: ProcessIdentity, signal: 9 | 15, timeout: number): boolean {
	if (timeout < 1) return false;
	const result = spawnSync(
		python,
		["-I", "-c", pidfdSignal, String(identity.pid), identity.startTicks, String(signal)],
		{
			env: hostEnv,
			stdio: "ignore",
			timeout: Math.max(1, Math.ceil(timeout)),
		},
	);
	return result.status === 0;
}

function runtimeMounts(interpreter: string): string[] {
	const result = spawnSync("/usr/bin/ldd", [interpreter], { env: hostEnv, encoding: "utf8", timeout: 2000 });
	if (result.status !== 0 || result.stdout.includes("not found"))
		throw Error("could not resolve fixture interpreter libraries");
	const paths = [interpreter];
	for (const line of result.stdout.split("\n")) {
		for (const token of line.trim().split(/\s+/)) {
			if (token.startsWith("/")) paths.push(token);
		}
	}
	if (paths.length < 2) throw Error("fixture interpreter loader was not identified");
	return [...new Set(paths)].flatMap((path) => ["--ro-bind", realpathSync(path), path]);
}

async function until<T>(read: () => T | undefined, end: number): Promise<T | undefined> {
	for (;;) {
		if (performance.now() > end) return undefined;
		const value = read();
		if (value !== undefined) return value;
		const remaining = end - performance.now();
		if (remaining <= 0) return undefined;
		await sleep(Math.min(10, remaining));
	}
}

function infoOf(stream: Readable): Promise<number> {
	return new Promise((resolve, reject) => {
		let data = "";
		stream.setEncoding("utf8");
		stream.on("data", (chunk: string) => {
			data += chunk;
			if (data.length > 2048) {
				stream.destroy();
				reject(Error("invalid Bubblewrap identity response"));
				return;
			}
			if (!data.trimEnd().endsWith("}")) return;
			try {
				const info = JSON.parse(data) as { "child-pid": number };
				const pid = info["child-pid"];
				if (!Number.isSafeInteger(pid) || pid <= 1) throw Error("invalid Bubblewrap namespace init");
				resolve(pid);
			} catch (error) {
				reject(error);
			}
		});
		stream.once("error", reject);
		stream.once("close", () => reject(Error("Bubblewrap did not report its namespace init")));
	});
}

function childOf(init: ProcessIdentity, wrapper: ProcessIdentity): ProcessIdentity | undefined {
	try {
		const status = readFileSync(`/proc/${init.pid}/status`, "utf8");
		if (
			Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]) !== wrapper.pid ||
			!/^NSpid:[^\n]*\s1$/m.test(status) ||
			observeProcess(wrapper) !== "present" ||
			observeProcess(init) !== "present"
		)
			throw Error("Bubblewrap init is not the tracked child namespace");
		const ids = readFileSync(`/proc/${init.pid}/task/${init.pid}/children`, "utf8").trim();
		if (!ids) return undefined;
		if (!/^\d+$/.test(ids)) throw Error("expected one trusted namespace launcher");
		const pid = Number(ids);
		const child = readFileSync(`/proc/${pid}/status`, "utf8");
		if (!/^NSpid:[^\n]*\s2$/m.test(child)) throw Error("unexpected namespace launcher identity");
		return { pid, startTicks: startTicks(pid) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function startCardSandbox(
	spec: SpawnSpec,
	gate: LaunchGate,
	argv: string[],
	executable = bwrap,
	policy: Pick<Card["data"]["limits"], "cleanupMs" | "graceMs"> = limits,
): Running {
	const child = spawn(executable, argv, { env: hostEnv, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
	const release = child.stdio[3] as Duplex;
	const info = child.stdio[4] as Readable;
	release.on("error", () => {});
	let identities: LaunchIdentities | undefined;
	let init: ProcessIdentity | undefined;
	let wrapper: ProcessIdentity | undefined;
	let exited: { code: number | null; signal: string | null; error?: string } | undefined;
	let closed = false;
	let released = false;
	let stopped = false;
	let timedOut = false;
	let term = false;
	let escalated = false;
	let cleanupProofAtStop = false;
	let cleanupStarted: number | undefined;
	const cleanupDeadline = () => {
		cleanupStarted ??= performance.now();
		return cleanupStarted + policy.cleanupMs;
	};
	let stopping: Promise<void> | undefined;
	let failure: string | undefined;
	const absence = () =>
		identities && Object.values(identities).every((identity) => observeProcess(identity) === "absent")
			? true
			: undefined;
	const where = () => (closed && absence() ? true : undefined);
	child.once("exit", (code, signal) => {
		exited = { code, signal };
	});
	child.once("error", (error) => {
		exited = { code: null, signal: null, error: error.message };
	});
	const closedPromise = new Promise<void>((resolve) =>
		child.once("close", () => {
			closed = true;
			resolve();
		}),
	);
	const escalate = (deadline: number) => {
		escalated = true;
		if (init) signalIdentity(init, 9, deadline - performance.now());
		if (!exited && performance.now() < deadline) child.kill("SIGKILL");
	};
	let stopFinished: () => void = () => {};
	const stopFinishedPromise = new Promise<void>((resolve) => {
		stopFinished = resolve;
	});
	const stop = () => {
		stopped = true;
		release.destroy();
		stopping ??= (async () => {
			const now = performance.now();
			const end = cleanupDeadline();
			if (released && identities) {
				term = signalIdentity(identities.inner, 15, Math.min(500, end - performance.now()));
				if (await until(where, Math.min(end, now + policy.graceMs))) {
					cleanupProofAtStop = true;
					return;
				}
			}
			if (!closed || (init && observeProcess(init) !== "absent")) escalate(end);
			cleanupProofAtStop = Boolean(await until(where, end));
		})().finally(stopFinished);
		return stopping;
	};
	const setup = (async () => {
		if (child.pid === undefined) return false;
		wrapper = { pid: child.pid, startTicks: startTicks(child.pid) };
		const end = performance.now() + gate.remainingMs();
		const pid = await infoOf(info);
		const candidate = { pid, startTicks: startTicks(pid) };
		const trackedWrapper = wrapper;
		const inner = await until(() => (stopped ? null : childOf(candidate, trackedWrapper)), end);
		if (!inner) throw Error("trusted namespace launcher did not arrive");
		init = candidate;
		identities = { wrapper, init, inner };
		gate.recordLaunch(identities);
		// A signal delivered during the synchronous journal write is queued by Node.
		await sleep(0);
		if (stopped || gate.remainingMs() <= 0) {
			if (!stopped) timedOut = true;
			void stop();
			return false;
		}
		gate.beforeRelease?.();
		return new Promise<boolean>((resolve) => {
			release.once("close", () => resolve(false));
			release.end(Buffer.from([1]), (error?: Error | null) => {
				if (error) {
					failure = "review launch release write failed";
					void stop();
					resolve(false);
					return;
				}
				released = true;
				resolve(true);
			});
		});
	})().catch((error) => {
		failure = (error as Error).message;
		void stop();
		return false;
	});
	const wall = setTimeout(
		() => {
			timedOut = true;
			void stop();
		},
		Math.max(1, gate.remainingMs()),
	);
	const done = (async (): Promise<Exit> => {
		await Promise.race([closedPromise, stopFinishedPromise]);
		clearTimeout(wall);
		if (!closed) {
			info.destroy();
			child.stdin?.destroy();
			child.stdout?.destroy();
			child.stderr?.destroy();
		} else {
			await setup;
		}
		let naturalProof = !stopping && Boolean(absence());
		if (closed && identities && !stopping && !naturalProof) {
			const end = cleanupDeadline();
			// Bubblewrap can report the command exit while its init is still reaping.
			naturalProof = Boolean(await until(absence, Math.min(end, performance.now() + policy.graceMs)));
			if (!naturalProof && !stopping) {
				escalate(end);
				naturalProof = Boolean(await until(absence, end));
			}
		}
		if (stopping) await stopping;
		const cleanup = { term, escalated };
		const result = exited ?? { code: null, signal: null, error: "fixture wrapper exit was not observed" };
		if (child.pid === undefined && result.error) gate.settled({ kind: "no-child" }, cleanup);
		else if (closed && identities && (stopping ? cleanupProofAtStop : naturalProof))
			gate.settled({ kind: "scope-empty", observe: observeProcess }, cleanup);
		else return { ...result, timedOut, stopped, leftover: failure ?? "namespace cleanup unverified" };
		return { ...result, ...(failure ? { error: failure } : {}), timedOut, stopped };
	})();
	return { child, unit: spec.unit, stop, done, ready: setup };
}

export function hostCardBackend(card: Card, options?: HostCardBackendOptions): CardBackend {
	const node = card.data.interpreter.path;
	const probe = spawnSync(
		python,
		["-I", "-c", "import os, signal; fd = os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd, 0)"],
		{
			env: hostEnv,
			stdio: "ignore",
			timeout: 2000,
		},
	);
	if (probe.status !== 0) throw Error("host review card pidfd capability is unavailable");
	const mounts = runtimeMounts(node);
	const common = ["--unshare-pid", "--die-with-parent", "--clearenv", "--proc", "/proc", "--dev", "/dev", ...mounts];
	const capability = spawnSync(bwrap, ["--unshare-net", ...common, "--", node, "--version"], {
		env: hostEnv,
		stdio: ["ignore", "ignore", "pipe"],
		encoding: "utf8",
		timeout: 2000,
		killSignal: "SIGKILL",
		maxBuffer: 4096,
	});
	if (capability.status !== 0)
		throw Error(
			`host review card Bubblewrap confinement is unavailable: ${capability.stderr?.trim() || capability.error?.message || capability.status}`,
		);
	const backend: CardBackend = (spec, gate) => {
		const env = Object.entries(spec.env).flatMap(([key, value]) => ["--setenv", key, value]);
		let bound: string[];
		let shareNetwork = false;
		if (card.recipe.harness === "codex") {
			if (!gate.slot) throw Error("sandbox lacks a bound fixture slot");
			const recipe: CodexRecipe = card.recipe;
			const isPreflight = gate.slot === "preflight";
			const output =
				gate.slot === "preflight" ? join(card.root, "slots", "preflight") : card.data.slots[gate.slot].output;
			const home = [recipe.home, recipe.codexHome, recipe.xdgConfigHome, recipe.xdgStateHome, recipe.xdgCacheHome];
			const snapshotBind = !isPreflight && options?.writableSnapshot ? "--bind" : "--ro-bind";
			shareNetwork = !isPreflight && Boolean(options?.shareNetwork);
			bound = [
				...(!isPreflight && options?.bindCardRoot ? ["--ro-bind", card.root, card.root] : []),
				...home.flatMap((dir) => ["--ro-bind", dir, dir]),
				snapshotBind,
				spec.cwd,
				spec.cwd,
				"--ro-bind",
				recipe.executable.path,
				recipe.executable.path,
				"--bind",
				output,
				"/run/band-slot",
			];
		} else {
			if (!gate.slot || gate.slot === "preflight") throw Error("sandbox lacks a bound fixture slot");
			const recipe: ClaudeRecipe = card.recipe;
			const home = [recipe.home, recipe.configDir, recipe.xdgConfigHome, recipe.xdgStateHome, recipe.xdgCacheHome];
			const output = card.data.slots[gate.slot].output;
			bound = [
				...home.flatMap((dir) => ["--ro-bind", dir, dir]),
				"--bind",
				output,
				output,
				"--ro-bind",
				spec.cwd,
				spec.cwd,
				"--ro-bind",
				recipe.executable.path,
				recipe.executable.path,
			];
		}
		const argv = [
			...(shareNetwork ? [] : ["--unshare-net"]),
			...common,
			...env,
			...bound,
			"--chdir",
			spec.cwd,
			"--info-fd",
			"4",
			"--",
			node,
			"--input-type=module",
			"-e",
			gateSource,
			"--",
			...spec.argv,
		];
		return startCardSandbox(spec, gate, argv, bwrap, card.data.limits);
	};
	backend.confined = true;
	return backend;
}

type NativeSandbox = {
	root: string;
	snapshot: string;
	profile: Pick<ClaudeRecipe, "home" | "configDir" | "xdgConfigHome" | "xdgStateHome" | "xdgCacheHome">;
	platformFiles: NativeRecipe["platformFiles"];
	node: string;
	executable: string;
	network: boolean;
	check: boolean;
};

export function startNativeSandbox(
	input: NativeSandbox,
	spec: SpawnSpec,
	gate: LaunchGate,
	policy: Pick<Card["data"]["limits"], "cleanupMs" | "graceMs">,
): Running {
	if (spec.argv[0] !== nativeExecutable || spec.cwd !== input.snapshot || spec.output !== "pipe")
		throw Error("native sandbox command differs from its binding");
	const env = Object.entries(nativeEnv).flatMap(([key, value]) => ["--setenv", key, value]);
	const argv = [
		"--unshare-pid",
		...(!input.network ? ["--unshare-net"] : []),
		"--die-with-parent",
		"--clearenv",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		...nativeMounts(input.profile, input.root, input.snapshot, input.platformFiles),
		"--ro-bind",
		input.node,
		nativeNode,
		"--ro-bind",
		input.executable,
		nativeExecutable,
		...env,
		"--chdir",
		input.check ? "/preflight" : nativeCwd,
		"--info-fd",
		"4",
		"--",
		nativeNode,
		"--input-type=module",
		"-e",
		gateSource,
		"--",
		...spec.argv,
	];
	return startCardSandbox(spec, gate, argv, bwrap, policy);
}

export function nativeSandbox(
	card: Card,
	network: boolean,
	check: boolean,
	profile?: NativeSandbox["profile"],
): NativeSandbox {
	if (!card.native || card.recipe.harness !== "claude-code") throw Error("native card required");
	return {
		root: card.root,
		snapshot: card.packet.snapshot.root,
		profile: profile ?? card.recipe,
		platformFiles: card.native.platformFiles,
		node: card.data.interpreter.path,
		executable: card.recipe.executable.path,
		network,
		check,
	};
}

export async function checkNativeCard(card: Card, signal: AbortSignal): Promise<{ version: string; cleanup: boolean }> {
	if (!card.native) throw Error("native card required");
	signal.throwIfAborted();
	const root = mkdtempSync(join(card.root, "native-check-"));
	let verified = false;
	try {
		const profile = {
			home: join(root, "home"),
			configDir: join(root, "config"),
			xdgConfigHome: join(root, "xdg-config"),
			xdgStateHome: join(root, "xdg-state"),
			xdgCacheHome: join(root, "xdg-cache"),
		};
		for (const path of Object.values(profile)) mkdirSync(path, { mode: 0o700 });
		const deadline = performance.now() + 15_000;
		const running = startNativeSandbox(
			nativeSandbox(card, false, true, profile),
			{
				unit: "native-version-check",
				argv: [nativeExecutable, "--version"],
				cwd: card.packet.snapshot.root,
				output: "pipe",
				env: nativeEnv,
			},
			{
				recordLaunch() {},
				remainingMs: () => deadline - performance.now(),
				settled(proof) {
					verified = proof.kind === "scope-empty";
				},
			},
			card.data.limits,
		);
		const stop = () => {
			void running.stop();
		};
		signal.addEventListener("abort", stop, { once: true });
		try {
			if (signal.aborted) stop();
			running.child.stdin?.end();
			let stdout = "";
			let size = 0;
			const onData = (chunk: Buffer, stdoutChunk: boolean) => {
				size += chunk.length;
				if (size > 64 * 1024) stop();
				else if (stdoutChunk) stdout += chunk.toString("utf8");
			};
			running.child.stdout?.on("data", (chunk: Buffer) => onData(chunk, true));
			running.child.stderr?.on("data", (chunk: Buffer) => onData(chunk, false));
			const exit = await running.done;
			if (
				!verified ||
				exit.code !== 0 ||
				exit.stopped ||
				exit.timedOut ||
				exit.error ||
				stdout.trim().split(/\s+/, 1)[0] !== card.recipe.version
			)
				throw Error("network-denied native version check or cleanup failed");
			return { version: card.recipe.version, cleanup: true };
		} finally {
			signal.removeEventListener("abort", stop);
		}
	} finally {
		if (verified) rmSync(root, { recursive: true });
	}
}
