/** Disposable loopback rehearsal of the Band worker context comparison. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { loadPolicy } from "../src/config.ts";
import {
	inspectPiReceipt,
	measureInstructionReads,
	measurePiUsage,
	parsePiTranscript,
} from "../src/context-comparison/index.ts";
import type { PiTranscript } from "../src/context-comparison/transcript.ts";
import { ownedBytes, sealFile } from "../src/document.ts";
import { type BandEvent, EventLog } from "../src/events.ts";
import { tryLock } from "../src/lock.ts";
import { readProviderDefinition } from "../src/provider.ts";
import { type RunDeps, type RunOptions, type RunOutcome, bandRun } from "../src/run.ts";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const LOOPBACK_TEST_KEY = "band-context-rehearsal-fake";

export function reserveRehearsalSlot(store: string, slot: string, evidence: Record<string, unknown> = {}) {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(slot)) throw new Error("invalid rehearsal slot");
	const lock = tryLock(join(store, "rehearsal.lock"));
	if (!lock) throw new Error("rehearsal is busy");
	try {
		const name = `${slot}.spent`;
		if (existsSync(join(store, name))) throw new Error(`rehearsal slot already spent: ${slot}`);
		sealFile(store, name, Buffer.from(`${JSON.stringify({ ...evidence, at: new Date().toISOString() })}\n`));
	} finally {
		lock.release();
	}
}

function requireLoopback(policyPath: string, endpoint: string) {
	const url = new URL(endpoint);
	if (
		url.protocol !== "https:" ||
		url.hostname !== "127.0.0.1" ||
		!url.port ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("rehearsal requires a loopback endpoint");
	const policy = loadPolicy(policyPath);
	for (const model of [...policy.tasks.workers, ...policy.tasks.reviewers]) {
		if (
			!model.provider ||
			readProviderDefinition(model.provider).baseUrl !== endpoint ||
			"mode" in model.credential ||
			readFileSync(model.credential.file, "utf8").trim() !== LOOPBACK_TEST_KEY
		)
			throw new Error("rehearsal requires fixture model definitions and fake keys");
	}
}

function transcript(started: BandEvent | undefined, directory: string) {
	try {
		const path = started?.sessionFile;
		const id = started?.sessionId;
		if (typeof path !== "string" || typeof id !== "string") return parsePiTranscript(null, null);
		if (realpathSync(dirname(path)) !== realpathSync(directory))
			throw new Error("session path belongs to another role");
		return parsePiTranscript(ownedBytes(path, directory), id);
	} catch (error) {
		return { cwd: null, entries: [], problem: (error as Error).message };
	}
}

function msBetween(before: string | undefined, after: string | undefined): number | null {
	return before && after ? Date.parse(after) - Date.parse(before) : null;
}

export async function rehearseContextSlot(i: {
	store: string;
	slot: string;
	options: RunOptions;
	deps: RunDeps;
	endpoint: string;
	expectedGuide: Buffer;
	expectedProfile: string;
}) {
	requireLoopback(i.options.policyPath, i.endpoint);
	reserveRehearsalSlot(i.store, i.slot);
	const start = performance.now();
	const outcome = await bandRun(i.options, i.deps);
	return scoreContextSlot({ ...i, outcome, wallMs: Math.round(performance.now() - start) });
}

export function scoreContextSlot(i: {
	store: string;
	slot: string;
	deps: Pick<RunDeps, "attemptsRoot" | "globalInstructions" | "comparison">;
	expectedGuide: Buffer;
	expectedProfile: string;
	outcome: RunOutcome;
	wallMs: number;
	allowPartial?: boolean;
	workerRpc?: Omit<PiTranscript, "cwd">;
}) {
	const { outcome } = i;
	if (!outcome.attemptId) throw new Error("rehearsal did not create an attempt");
	const directory = join(i.deps.attemptsRoot, outcome.attemptId);
	const { events, tornTail } = new EventLog(join(directory, "events.jsonl")).read();
	const event = (type: string) => events.findLast((e) => e.type === type);
	const publication = event("worker-context");
	const workerStarted = event("runtime-started");
	const workerEnded = event("runtime-ended");
	const reviewStarted = event("review-started");
	const review = event("review");
	if (tornTail || (!i.allowPartial && !publication && !event("worker-context-failed")))
		throw new Error("rehearsal evidence is incomplete");
	const { globalInstructions } = i.deps;
	if (!globalInstructions) throw new Error("rehearsal requires a full source");
	const full = readFileSync(globalInstructions);
	const persistedWorker = transcript(workerStarted, join(directory, "sessions", "worker"));
	const recordedPath = event("workspace")?.path;
	const worktree = typeof recordedPath === "string" && isAbsolute(recordedPath) ? recordedPath : null;
	const workerTrace = i.workerRpc
		? {
				...i.workerRpc,
				cwd: worktree,
				problem: i.workerRpc.problem ?? (worktree ? undefined : "no controller workspace path"),
			}
		: persistedWorker;
	const reviewTrace = transcript(reviewStarted, join(directory, "sessions", "review"));
	const usage = (trace: typeof workerTrace, ended: BandEvent | undefined) => {
		const stats = ended?.usage as { tokens?: number; usd?: number } | undefined;
		return {
			...measurePiUsage(trace, {
				tokens: stats?.tokens ?? null,
				complete: typeof ended?.usageComplete === "boolean" ? ended.usageComplete : null,
			}),
			catalogUsd: stats?.usd ?? null,
		};
	};
	const globalPath = join(directory, "agent", "AGENTS.md");
	const profileIn = (trace: PiTranscript) =>
		trace.entries.some((entry) => {
			const m = entry.message as { role?: unknown; content?: unknown } | undefined;
			if (m?.role !== "user") return false;
			const content =
				typeof m.content === "string"
					? m.content
					: Array.isArray(m.content)
						? m.content.map((block) => (block?.type === "text" ? block.text : "")).join("")
						: "";
			return content.endsWith(`\n## Profile\n\n${i.expectedProfile}`);
		});
	const profileMatched = profileIn(workerTrace) && profileIn(persistedWorker);
	let delivery = null;
	if (publication) {
		const record = ownedBytes(join(directory, "worker-context.json"), directory);
		if (hash(record) !== publication.sha256) throw new Error("rehearsal record differs from its event");
		const parsed = JSON.parse(record.toString()) as {
			output: { sha256: string; bytes: number };
			delivery: { sha256: string; bytes: number; path: string };
		};
		const written = ownedBytes(globalPath, dirname(globalPath));
		if (
			parsed.delivery.path !== "agent/AGENTS.md" ||
			hash(written) !== parsed.delivery.sha256 ||
			written.length !== parsed.delivery.bytes
		)
			throw new Error("rehearsal delivered file differs from the record");
		if (worktree === null) throw new Error("rehearsal has no worker checkout");
		const guide = join(worktree, "AGENTS.md");
		const guideDigest = hash(i.expectedGuide);
		if (hash(readFileSync(guide)) !== guideDigest) throw new Error("rehearsal project guide changed");
		const expectation = {
			global: { path: globalPath, digest: parsed.delivery.sha256 },
			guides: [{ path: guide, digest: guideDigest }],
			fullDigest: hash(full),
		};
		const receipt = inspectPiReceipt(persistedWorker, expectation);
		const rpcReceipt = i.workerRpc ? inspectPiReceipt(workerTrace, expectation) : null;
		if (i.workerRpc && rpcReceipt?.status !== "matched") {
			receipt.status = "mismatched";
			receipt.detail = `controller RPC receipt: ${rpcReceipt?.detail ?? "unavailable"}`;
		}
		const runtimeContext = event("runtime-context");
		if (receipt.status === "matched") {
			const recorded = runtimeContext?.files as { path?: unknown; digest?: unknown }[] | undefined;
			const expected = [receipt.persisted, ...receipt.projectGuides];
			if (
				runtimeContext?.status !== "recorded" ||
				!Array.isArray(recorded) ||
				recorded.length !== expected.length ||
				expected.some(
					(file) =>
						!recorded.some((entry) => file !== null && entry.path === file.path && entry.digest === file.digest),
				)
			) {
				receipt.status = "mismatched";
				receipt.detail = "runtime-context event differs from the persisted receipt";
			}
		}
		delivery = { selected: parsed.output, written: parsed.delivery, receipt, rpcReceipt, guideDigest };
	}
	const shellActions = workerTrace.entries.flatMap((entry, order) => {
		const message = entry.message as
			| {
					role?: unknown;
					content?: { type?: string; name?: string; id?: string; arguments?: { command?: unknown } }[];
			  }
			| undefined;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
		return message.content.flatMap((tool) => {
			const command = tool.arguments?.command;
			if (tool.type !== "toolCall" || tool.name !== "bash" || typeof command !== "string") return [];
			const named = [...command.matchAll(/(?:^|[\n;&|])\s*(just\s+(?:test-one|gate)|git\s+commit)\b/g)];
			const result = workerTrace.entries.slice(order + 1).find((entry) => {
				const m = entry.message as { role?: unknown; toolCallId?: unknown } | undefined;
				return m?.role === "toolResult" && m.toolCallId === tool.id;
			})?.message as { isError?: boolean; timestamp?: number } | undefined;
			return [
				{
					order,
					mentions: named.map((match) => match[1]),
					execution: /^[ \t]*(just[ \t]+(?:test-one|gate)|git[ \t]+commit)(?:[ \t]+[\w.-]+)*[ \t]*$/.test(
						command.trim(),
					)
						? "direct"
						: "indeterminate",
					result: result?.isError === false ? "success" : result?.isError ? "failure" : "unknown",
				},
			];
		});
	});
	const checksExit = event("checks")?.exit as
		| { code?: number | null; signal?: string; timedOut?: boolean; leftover?: boolean }
		| undefined;
	const result = {
		attemptId: outcome.attemptId,
		arm: i.deps.comparison?.arm ?? "selected",
		ended: outcome.ended,
		verdict: outcome.verdict?.outcome ?? null,
		checksPassed: checksExit
			? checksExit.code === 0 && !checksExit.signal && !checksExit.timedOut && !checksExit.leftover
			: null,
		startCommit: event("workspace")?.branchPoint ?? null,
		worktree,
		artifact: event("artifact")?.subject ?? null,
		commits: workerEnded?.commits ?? null,
		reviewVerdict: review?.verdict ?? null,
		selectionRefusal: event("worker-context-failed")?.detail ?? null,
		profileMatched,
		profileDigest: hash(i.expectedProfile),
		delivery,
		worker: {
			sessionId: workerStarted?.sessionId ?? null,
			usage: usage(workerTrace, workerEnded),
			reads: measureInstructionReads(workerTrace, full, { resolveSymlinks: i.workerRpc === undefined }),
			evidenceSource: i.workerRpc ? "controller RPC" : "persisted Pi",
			shellActions,
		},
		reviewer: {
			sessionId: reviewStarted?.sessionId ?? null,
			usage: usage(reviewTrace, review),
			reads: measureInstructionReads(reviewTrace, full),
		},
		timeMs: {
			total: i.wallMs,
			setupBaseline: msBetween(event("workspace")?.at, event("baseline")?.at),
			selection: msBetween(event("baseline")?.at, publication?.at),
			worker: msBetween(workerStarted?.at, workerEnded?.at),
			review: msBetween(reviewStarted?.at, review?.at),
			reportCleanup: msBetween(review?.at ?? workerEnded?.at ?? event("worker-context-failed")?.at, event("ended")?.at),
		},
	};
	sealFile(i.store, `${i.slot}.json`, Buffer.from(`${JSON.stringify(result, null, 2)}\n`));
	return result;
}
