import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BandEvent, EventLog } from "./events.ts";

/** Trusted control calls: bound their process group, retain raw stdout, and decode text only after close. */
export function captureCommand(
	cmd: string,
	args: string[],
	env: Record<string, string>,
	timeoutMs: number,
	cwd?: string,
	signal?: AbortSignal,
	claimDescriptor?: number,
): Promise<{ code: number | null; out: string; rawOut: Buffer; err: string; timedOut: boolean }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd,
			env,
			stdio: claimDescriptor === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", claimDescriptor],
			detached: true,
		});
		const { stdout, stderr } = child;
		if (!stdout || !stderr) throw Error("control transport requires pipes");
		stderr.setEncoding("utf8");
		const chunks: Buffer[] = [];
		let err = "";
		let timedOut = false;
		let cancelled = false;
		const failures: string[] = [];
		const killGroup = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
					failures.push(`process group termination failed: ${String(error)}`);
					child.kill("SIGKILL");
				}
			}
		};
		const stop = () => {
			killGroup();
			// An escaped descendant must not hold local pipes open after the deadline.
			stdout.destroy();
			stderr.destroy();
		};
		const onAbort = () => {
			cancelled = true;
			stop();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		stdout.on("data", (d) => {
			chunks.push(d);
		});
		stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", (error) => {
			failures.push(error.message);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (claimDescriptor === undefined || code !== 0 || timedOut || cancelled || failures.length) killGroup();
			if (timedOut) failures.push(`${cmd}: timed out after ${timeoutMs} ms`);
			if (cancelled) failures.push(`${cmd}: cancelled`);
			const rawOut = Buffer.concat(chunks);
			resolve({
				code: failures.length ? null : code,
				out: rawOut.toString("utf8"),
				rawOut,
				err: [err, ...failures].filter(Boolean).join("\n"),
				timedOut,
			});
		});
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Capture the lifetime of control programs outside managed work scopes. Store no command arguments or environment. */
export function observedControl(
	log: EventLog,
	operation: "review-effort" | "route-probe",
	capture: typeof captureCommand,
): typeof captureCommand {
	return async (...args) => {
		args[5]?.throwIfAborted();
		const id = randomUUID();
		log.append("control-intent", { id, operation });
		const result = await capture(...args);
		if (result.code !== null && !result.timedOut) log.append("control-ended", { id, operation });
		return result;
	};
}

export function controlsSettled(events: BandEvent[], operation?: string) {
	const controls = events.filter(
		(e) => (e.type === "control-intent" || e.type === "control-ended") && (!operation || e.operation === operation),
	);
	const pending = new Map<unknown, unknown>();
	const seen = new Set<unknown>();
	for (const e of controls) {
		if (typeof e.id !== "string" || !["review-effort", "route-probe"].includes(String(e.operation))) return false;
		if (e.type === "control-intent") {
			if (seen.has(e.id)) return false;
			seen.add(e.id);
			pending.set(e.id, e.operation);
		} else if (pending.get(e.id) !== e.operation || !pending.delete(e.id)) return false;
	}
	return pending.size === 0;
}
