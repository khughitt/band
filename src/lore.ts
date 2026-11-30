import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	constants,
	accessSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { captureCommand } from "./capture.ts";
import { ownedBytes } from "./document.ts";
import { canonicalJson } from "./request.ts";

/**
 * lore's launcher, located as lore's profile-delivery protocol directs: lore has no PATH
 * install, so `tasks resolve lore --json` must give one resolved result whose root holds
 * an executable `bin/lore`. Anything else is an error, never a guessed installation path.
 */
export function loreLauncher(tasksBin: string, env: Record<string, string | undefined>): string {
	const r = spawnSync(tasksBin, ["resolve", "lore", "--json"], { env, encoding: "utf8", timeout: 10_000 });
	if (r.error) throw new Error(`tasks resolve lore: ${r.error.message}`);
	if (r.status !== 0) throw new Error(`tasks resolve lore: ${r.stderr.trim() || `exit ${r.status}`}`);
	let results: unknown;
	try {
		results = (JSON.parse(r.stdout) as { results?: unknown }).results;
	} catch {
		throw new Error(`tasks resolve lore: unparsable output ${JSON.stringify(r.stdout.slice(0, 200))}`);
	}
	if (!Array.isArray(results) || results.length !== 1)
		throw new Error("tasks resolve lore: expected exactly one result");
	const [only] = results as { status?: unknown; root?: unknown; detail?: unknown }[];
	if (only?.status !== "resolved")
		throw new Error(`tasks resolve lore: ${String(only?.status)}${only?.detail ? `: ${String(only.detail)}` : ""}`);
	if (typeof only.root !== "string" || !isAbsolute(only.root))
		throw new Error(`tasks resolve lore: no absolute root (${JSON.stringify(only.root)})`);
	const launcher = join(only.root, "bin", "lore");
	try {
		if (!statSync(launcher).isFile()) throw new Error("not a file");
		accessSync(launcher, constants.X_OK);
	} catch (error) {
		throw new Error(`lore launcher ${launcher}: ${(error as Error).message}`);
	}
	return launcher;
}

export type LoreSource = { launcher: string; revision: string };

export interface SelectionPin {
	revision: string;
	selector: string;
	artifact: string;
	manifest: string;
	applicability: string | null;
}

export interface WorkerSelection {
	bytes: Buffer;
	record: Record<string, unknown>;
}

const versionHash = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const sha = /^[0-9a-f]{64}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export async function resolveLore(
	tasks: string,
	env: Record<string, string>,
	signal?: AbortSignal,
): Promise<LoreSource> {
	const launcher = realpathSync(loreLauncher(tasks, env));
	const revision = await readRevision(launcher, env, signal);
	return { launcher, revision };
}

async function readRevision(launcher: string, env: Record<string, string>, signal?: AbortSignal): Promise<string> {
	const result = await captureCommand("git", ["rev-parse", "--verify", "HEAD"], env, 10_000, dirname(launcher), signal);
	const revision = result.out.trim();
	if (result.code !== 0 || !versionHash.test(revision)) {
		throw new Error(`could not pin Lore checkout revision: ${result.err.trim() || result.code}`);
	}
	return revision;
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("invalid Lore selection record object");
	}
	return value as Record<string, unknown>;
}

const digest = (value: unknown): value is string => typeof value === "string" && sha.test(value);

function checkRules(rules: unknown): void {
	if (!Array.isArray(rules) || !rules.length) throw new Error("selection record has no rule decisions");
	const ids = new Set<string>();
	for (const item of rules) {
		const r = object(item);
		if (
			typeof r.id !== "string" ||
			!/^rule:[0-9a-f]{32}$/.test(r.id) ||
			ids.has(r.id) ||
			(r.decision !== "include" && r.decision !== "omit") ||
			typeof r.reason !== "string" ||
			r.reason.length === 0 ||
			typeof r.bytes !== "number" ||
			!Number.isSafeInteger(r.bytes) ||
			r.bytes <= 0 ||
			!Object.hasOwn(r, "detail")
		) {
			throw new Error("invalid or duplicate selection rule decision");
		}
		ids.add(r.id);
	}
}

export async function selectWorkerInstructions(i: {
	source: LoreSource;
	globalPath: string;
	context: { schema: 1; name: string };
	dir: string;
	env: Record<string, string>;
	signal?: AbortSignal;
	comparison?: { arm: "full" | "selected"; pin: SelectionPin };
	capture?: typeof captureCommand;
}): Promise<WorkerSelection> {
	const capture = i.capture ?? captureCommand;
	const full = readFileSync(i.globalPath);
	const fullDigest = sha256(full);
	const checkRevision = async () => {
		if ((await readRevision(i.source.launcher, i.env, i.signal)) !== i.source.revision) {
			throw new Error("Lore checkout revision changed during selection");
		}
	};
	await checkRevision();
	const ctx = i.comparison?.arm === "full" ? { schema: 1, name: "band-full-control" } : i.context;
	const scratch = mkdtempSync(join(i.dir, ".selection-"));
	const contextFile = join(scratch, "context.json");
	const recordFile = join(scratch, "record.json");
	writeFileSync(contextFile, JSON.stringify(ctx), { flag: "wx", mode: 0o600 });
	const result = await capture(
		i.source.launcher,
		["context", "select", "--context", contextFile, "--record", recordFile],
		i.env,
		15_000,
		dirname(i.source.launcher),
		i.signal,
	);
	if (result.code !== 0) throw new Error(`lore context select: ${result.err.trim() || result.code}`);
	const r = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(ownedBytes(recordFile, scratch))));
	const selector = object(r.selector);
	const corpus = object(r.corpus);
	const output = object(r.output);
	if (
		r.schema !== 1 ||
		r.mode !== "live" ||
		r.replayable !== true ||
		r.delivery !== null ||
		selector.clean !== true ||
		selector.commit !== i.source.revision ||
		!digest(selector.sha256)
	) {
		throw new Error("Lore selection must be live and replayable at the pinned revision");
	}
	if (canonicalJson(r.context) !== canonicalJson(ctx)) throw new Error("Lore selection record has the wrong context");
	if (
		corpus.artifact_sha256 !== fullDigest ||
		!full.equals(readFileSync(i.globalPath)) ||
		!digest(corpus.manifest_sha256) ||
		!(corpus.applicability_sha256 === null || digest(corpus.applicability_sha256))
	) {
		throw new Error("Lore corpus identity differs from the configured source");
	}
	if (
		output.sha256 !== sha256(result.rawOut) ||
		output.bytes !== result.rawOut.length ||
		output.artifact_bytes !== full.length
	) {
		throw new Error("Lore selection output differs from its record");
	}
	checkRules(r.rules);
	if (i.comparison) {
		const { pin, arm } = i.comparison;
		if (
			pin.revision !== selector.commit ||
			pin.selector !== selector.sha256 ||
			pin.artifact !== fullDigest ||
			pin.manifest !== corpus.manifest_sha256 ||
			pin.applicability !== corpus.applicability_sha256
		) {
			throw new Error("Lore selection differs from comparison pins");
		}
		if (arm === "full" && !result.rawOut.equals(full))
			throw new Error("Full comparison output differs from the corpus");
	}
	await checkRevision();
	i.signal?.throwIfAborted();
	rmSync(scratch, { recursive: true });
	return { bytes: result.rawOut, record: r };
}
