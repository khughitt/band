// Consult the shared reviewer-effort assignment through a claim-scoped tasks command.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assignmentClaimCheckPath } from "../adapters/tasks/index.ts";
import type { Attempt } from "../attempts.ts";
import { captureCommand } from "../capture.ts";
import { shQuote, which } from "../environment.ts";

type Disposition = { status: "assigned"; arm: "medium" | "high" } | { status: "inactive" | "excluded" | "unsupported" };

/** `not-applicable`: the review is not one the effort trial assigns (a document review), so no lookup is made. */
export type EffortLookup =
	| Disposition
	| { status: "local-high-only" | "not-attempted" | "lookup-failed" | "not-applicable" };

type LookupResult =
	| { ok: true; effortLookup: Disposition }
	| { ok: false; effortLookup: { status: "not-attempted" | "lookup-failed" }; reason: string };

function disposition(out: string): Disposition {
	const reply = JSON.parse(out);
	if (
		!reply ||
		typeof reply !== "object" ||
		Array.isArray(reply) ||
		typeof reply.policy !== "string" ||
		!/^[a-z0-9-]+$/.test(reply.policy) ||
		typeof reply.unit !== "string" ||
		!/^[a-z][a-z0-9]*-[0-9a-f]{6}$/.test(reply.unit) ||
		typeof reply.recorded !== "boolean"
	)
		throw new Error("invalid assignment response");
	const { status, assigned, recorded, reason } = reply;
	if (status === "assigned" && recorded && reason === null && (assigned === "medium" || assigned === "high"))
		return { status, arm: assigned };
	if (
		(status === "inactive" || status === "excluded" || status === "unsupported") &&
		assigned === null &&
		typeof reason === "string" &&
		reason.trim()
	)
		return { status };
	throw new Error("inconsistent assignment response");
}

const failedLookup = (error: unknown): LookupResult => ({
	ok: false,
	effortLookup: { status: "lookup-failed" },
	reason: `reviewer effort lookup: ${String(error)}`,
});

function adapterCheckPending(a: Pick<Attempt, "log">): boolean {
	try {
		lstatSync(assignmentClaimCheckPath(a.log));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export async function lookupReviewerEffort(i: {
	a: Pick<Attempt, "dir" | "id" | "log">;
	taskId: string;
	helper: string;
	tasksBin: string;
	model: string;
	harness?: "pi" | "claude-code";
	root: string;
	worktree: string;
	env: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs?: number;
	capture?: typeof captureCommand;
}): Promise<LookupResult> {
	const path = i.env.PATH ?? "";
	let helperPath: string;
	let helper: string;
	try {
		if (!isAbsolute(i.helper) || !isAbsolute(i.tasksBin))
			throw new Error("the reviewer-effort and tasks executables must have absolute paths");
		const tree = realpathSync(i.worktree);
		const outsideWorker = (candidate: string) => {
			const resolved = realpathSync(candidate);
			const fromWorker = relative(tree, resolved);
			if (!fromWorker || (fromWorker !== ".." && !fromWorker.startsWith(`..${sep}`) && !isAbsolute(fromWorker)))
				throw new Error(`reviewer effort control path is inside the worker tree: ${resolved}`);
			return resolved;
		};
		try {
			helper = realpathSync(i.helper);
		} catch (error) {
			return failedLookup(error);
		}
		helper = outsideWorker(helper);
		const shim = join(outsideWorker(i.a.dir), "effort-bin");
		if (shim.includes(delimiter)) throw new Error(`private tasks launcher directory cannot be a PATH entry: ${shim}`);
		const launcher = join(shim, "tasks");
		helperPath = path ? `${shim}${delimiter}${path}` : shim;
		const argv = [
			outsideWorker(process.execPath),
			outsideWorker(fileURLToPath(new URL("../adapters/tasks/effort-command.ts", import.meta.url))),
			outsideWorker(i.tasksBin),
			i.taskId,
			i.a.id,
			outsideWorker(i.a.log.path),
			path,
		];
		mkdirSync(shim, { mode: 0o700 });
		writeFileSync(launcher, `#!/bin/sh\nexec ${argv.map(shQuote).join(" ")} "$@"\n`, {
			flag: "wx",
			mode: 0o700,
		});
		if (which("tasks", helperPath) !== launcher)
			throw new Error("reviewer effort PATH does not select the private tasks launcher");
	} catch (error) {
		return {
			ok: false,
			effortLookup: { status: "not-attempted" },
			reason: `reviewer effort preparation: ${String(error)}`,
		};
	}

	try {
		const result = await (i.capture ?? captureCommand)(
			helper,
			[i.taskId, "--harness", i.harness ?? "pi", "--model", i.model],
			{ ...i.env, PATH: helperPath },
			i.timeoutMs ?? 45_000,
			i.root,
			i.signal,
		);
		let refusal = i.a.log.read().events.find((event) => event.type === "write-failed");
		if (!refusal && adapterCheckPending(i.a)) {
			refusal = i.a.log.append("write-failed", {
				write: "note",
				ref: i.taskId,
				error: `${i.taskId}: pre-note claim verification did not finish`,
			});
		}
		if (result.code !== 0) throw new Error(result.err.trim() || `helper exit ${result.code}`);
		if (refusal) throw new Error(String(refusal.error));
		return { ok: true, effortLookup: disposition(result.out) };
	} catch (error) {
		return failedLookup(error);
	}
}
