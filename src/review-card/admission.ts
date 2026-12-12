import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../request.ts";
import { codexLoggedInLine, parseClaudeAuthObservation, readReviewPin, withinMs } from "../runtime/index.ts";
import type { SpawnSpec } from "../scopes.ts";
import { type Card, sha, slotNames } from "./card.ts";
import { checkCodexLayout, codexControlValid, harnessOf } from "./harness.ts";
import { type PreflightScope, reserveCodex, reserveNative } from "./journal.ts";
import { checkNativeLocalPolicy, nativeEnv, nativeExecutable } from "./native.ts";
import { type CardBackend, nativeSandbox, startNativeSandbox } from "./sandbox.ts";

type Approval = {
	schema: 1;
	decision: string;
	card: string;
	control: string;
	slots: readonly string[];
	maxAdditionalUsd: 0;
	validFrom: string;
	validUntil: string;
};

const digest = /^[0-9a-f]{64}$/;

function instant(value: unknown): number {
	if (typeof value !== "string") return Number.NaN;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : Number.NaN;
}

export function readNativeApproval(card: Card, now = Date.now()) {
	if (!card.native) throw Error("native card approval requires a native recipe");
	try {
		const fd = openSync(
			join(card.root, "state", "approval.json"),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		let text: string;
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0)
				throw Error("unsafe approval");
			const bytes = Buffer.alloc(4097);
			let size = 0;
			while (size < bytes.length) {
				const count = readSync(fd, bytes, size, bytes.length - size, null);
				if (!count) break;
				size += count;
			}
			if (size === bytes.length) throw Error("approval exceeds its bound");
			text = bytes.subarray(0, size).toString("utf8");
		} finally {
			closeSync(fd);
		}
		const approval = JSON.parse(text) as Approval;
		if (
			Object.keys(approval).length !== 8 ||
			canonicalJson(approval) !== text ||
			approval.schema !== 1 ||
			typeof approval.decision !== "string" ||
			!/^\S{1,512}$/.test(approval.decision) ||
			approval.card !== card.digest ||
			approval.control !== card.native.control.sha256 ||
			canonicalJson(approval.slots) !== canonicalJson(slotNames) ||
			approval.maxAdditionalUsd !== 0 ||
			!(instant(approval.validFrom) <= now && now < instant(approval.validUntil))
		)
			throw Error("approval binding differs");
		return { decision: approval.decision, digest: sha(text), control: approval.control };
	} catch {
		throw Error("native card approval is missing, changed, invalid or expired");
	}
}

function readControl(card: Card) {
	const recipe = card.native;
	if (!recipe) throw Error("native review recipe is required");
	const bytes = readReviewPin(recipe.control, "native account control", true);
	const control = JSON.parse(bytes.toString("utf8"));
	const { control: _pin, ...sandboxRecipe } = recipe;
	const now = Date.now();
	if (
		control.schema !== 1 ||
		control.sandbox !== sha(canonicalJson(sandboxRecipe)) ||
		!digest.test(control.account) ||
		control.route !== "first-party-plan" ||
		control.overflow !== "disabled-through-settlement" ||
		control.custody !== "exclusive" ||
		control.managedPolicy !== "verified-empty" ||
		control.plugins !== "verified-empty" ||
		canonicalJson(control.tools) !== canonicalJson(["Read"]) ||
		control.alternateFunding !== "excluded" ||
		typeof control.evidenceRef !== "string" ||
		!/^\S{1,512}$/.test(control.evidenceRef) ||
		!(instant(control.observedAt) <= now && now < instant(control.validUntil))
	)
		throw Error("native managed policy or included funding control is unverified");
	return { account: control.account as string, validUntil: instant(control.validUntil) };
}

async function observe(
	card: Card,
	scope: PreflightScope,
	command: string[],
	network: boolean,
	signal: AbortSignal,
	testBackend?: CardBackend,
): Promise<Buffer> {
	return scope(async (recordLaunch, settled) => {
		const deadline = performance.now() + 15_000;
		const spec: SpawnSpec = {
			unit: "native-card-preflight",
			cwd: card.packet.snapshot.root,
			output: "pipe",
			argv: [nativeExecutable, ...command],
			env: nativeEnv,
		};
		const gate = { recordLaunch, remainingMs: () => deadline - performance.now(), settled };
		const running = testBackend
			? testBackend(spec, gate)
			: startNativeSandbox(nativeSandbox(card, network, true), spec, gate, card.data.limits);
		const stop = () => {
			void running.stop();
		};
		signal.addEventListener("abort", stop, { once: true });
		try {
			if (signal.aborted) stop();
			running.child.stdin?.end();
			let size = 0;
			const output: Buffer[] = [];
			const collect = (chunk: Buffer, keep: boolean) => {
				size += chunk.length;
				if (size > 64 * 1024) stop();
				else if (keep) output.push(chunk);
			};
			running.child.stdout?.on("data", (chunk: Buffer) => collect(chunk, true));
			running.child.stderr?.on("data", (chunk: Buffer) => collect(chunk, false));
			const exit = await running.done;
			signal.throwIfAborted();
			if (size > 64 * 1024 || exit.code !== 0 || exit.error || exit.timedOut || exit.stopped || exit.leftover)
				throw Error("native no-inference preflight failed");
			return Buffer.concat(output);
		} finally {
			signal.removeEventListener("abort", stop);
		}
	});
}

export function admitNativeCard(card: Card, name: string, signal: AbortSignal, testBackend?: CardBackend) {
	return reserveNative(card, name, async (frozen, scope) => {
		signal.throwIfAborted();
		if (frozen.recipe.harness !== "claude-code") throw Error("native card requires a Claude recipe");
		const recipe = frozen.recipe;
		const approval = readNativeApproval(frozen);
		const control = readControl(frozen);
		checkNativeLocalPolicy(recipe);
		const version = await observe(frozen, scope, ["--version"], false, signal, testBackend);
		if (version.toString().trim().split(/\s+/, 1)[0] !== recipe.version)
			throw Error("native version differs from its pin");
		checkNativeLocalPolicy(recipe);
		const auth = parseClaudeAuthObservation(
			await observe(frozen, scope, ["auth", "status", "--json"], true, signal, testBackend),
			Date.now(),
		);
		if (auth.accountBinding !== control.account || auth.allowance === "exhausted")
			throw Error("native plan account differs or included allowance is exhausted");
		checkNativeLocalPolicy(recipe);
		const current = readNativeApproval(frozen);
		if (
			current.digest !== approval.digest ||
			control.validUntil <= Date.now() ||
			(auth.loginValidUntil !== null && auth.loginValidUntil <= Date.now())
		)
			throw Error("native approval or login changed during preflight");
		signal.throwIfAborted();
		return { ...approval, loginValidUntil: auth.loginValidUntil };
	});
}

export function admitCodexCard(card: Card, name: string, signal: AbortSignal, backend: CardBackend) {
	return reserveCodex(card, name, async (frozen, scope) => {
		signal.throwIfAborted();
		const limits = frozen.data.limits;
		if (!("preflightMs" in limits) || !("preflightOutputBytes" in limits))
			throw Error("codex card limits require preflight bounds");
		checkCodexLayout(frozen.recipe);
		if (!codexControlValid(frozen.control, Date.now())) throw Error("codex control is invalid or expired");
		const output = await scope(async (recordLaunch, settled) => {
			const deadline = performance.now() + limits.preflightMs;
			const spec: SpawnSpec = {
				unit: "codex-card-preflight",
				cwd: frozen.packet.snapshot.root,
				output: "pipe",
				argv: [frozen.recipe.executable.path, "login", "status"],
				env: harnessOf(frozen.data).env(frozen.recipe),
				timeoutMs: limits.preflightMs,
			};
			const gate = {
				slot: "preflight" as const,
				recordLaunch,
				remainingMs: () => deadline - performance.now(),
				settled,
			};
			const running = backend(spec, gate);
			let timedOut = false;
			const stop = () => {
				void running.stop();
			};
			const timer = setTimeout(
				() => {
					timedOut = true;
					stop();
				},
				Math.max(1, limits.preflightMs),
			);
			signal.addEventListener("abort", stop, { once: true });
			try {
				if (signal.aborted) stop();
				running.child.stdin?.end();
				let size = 0;
				const chunks: Buffer[] = [];
				const collect = (chunk: Buffer, keep: boolean) => {
					size += chunk.length;
					if (size > limits.preflightOutputBytes) stop();
					else if (keep) chunks.push(chunk);
				};
				const drain = (stream: NodeJS.ReadableStream | null | undefined, keep: boolean) =>
					stream
						? new Promise<void>((resolve) => {
								stream.on("data", (chunk: Buffer) => collect(chunk, keep));
								stream.once("end", resolve);
								stream.once("close", resolve);
								stream.once("error", resolve);
							})
						: Promise.resolve();
				const drainedOut = drain(running.child.stdout, true);
				const drainedErr = drain(running.child.stderr, false);
				const exit = await running.done;
				if (
					(await withinMs(
						Promise.all([drainedOut, drainedErr]).then(() => true),
						limits.graceMs,
					)) !== true
				) {
					running.child.stdout?.destroy();
					running.child.stderr?.destroy();
					throw Error("codex preflight output stream did not close");
				}
				signal.throwIfAborted();
				if (size > limits.preflightOutputBytes) throw Error("codex preflight output exceeded its bound");
				if (timedOut || exit.timedOut) throw Error("codex preflight exceeded its deadline");
				if (exit.code !== 0 || exit.signal !== null || exit.error || exit.stopped || exit.leftover)
					throw Error("codex preflight status check failed");
				return Buffer.concat(chunks);
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			}
		});
		let line: string;
		try {
			line = new TextDecoder("utf-8", { fatal: true }).decode(output).replace(/\r?\n$/, "");
		} catch {
			throw Error("codex preflight status output is not valid UTF-8");
		}
		if (line !== codexLoggedInLine) throw Error("codex preflight status line differs from expected login mode");
		checkCodexLayout(frozen.recipe);
		signal.throwIfAborted();
	});
}
