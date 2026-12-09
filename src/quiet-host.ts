import { randomUUID } from "node:crypto";
import { captureCommand } from "./capture.ts";
import { bandEnv, which } from "./environment.ts";

/**
 * Relay launch admission for work that competes for the host (docs/attempts.md#quiet-host-holds).
 * One launch spans one Band command invocation: `enter` before the first competing process,
 * `leave` once that work has ended.
 */

export interface Hold {
	id: string;
	expiresAt: number;
}

/** `refused` also carries Relay's `ended` reply for a reused id, as `code: "ENDED:<end>"`. */
export type Admission =
	| { state: "admitted"; id: string }
	| { state: "unknown"; id: string; cause: string }
	| { state: "held"; id: string; holds: Hold[] }
	| { state: "refused"; id: string; code: string }
	| { state: "cancelled"; id: string };

/** What a command reports about its launch: admitted or unknown, with whether `leave` ended it. */
export interface LaunchReport {
	id: string;
	state: "admitted" | "unknown";
	cause?: string;
	leave?: string;
}

export interface LaunchDeps {
	/** The relay executable, or null to look it up on PATH. */
	relayBin: string | null;
	env: Record<string, string>;
	/** The process that outlives the launched work: the Band command itself. */
	pid: number;
	capture?: typeof captureCommand;
}

const ENTER_TIMEOUT_MS = 15_000;
/** Relay accepts a label of 1-256 bytes with no control characters (Relay docs/questions.md, Launch admission). */
const LABEL_BYTES = 256;
const LEAVE_TIMEOUT_MS = 15_000;
const EXITS: Record<string, number> = { admitted: 0, held: 3, unknown: 5, refused: 1, ended: 1, cancelled: 4 };

function relayOf(d: LaunchDeps): string | null {
	if (d.relayBin) return d.relayBin;
	try {
		return which("relay", d.env.PATH ?? "");
	} catch {
		return null;
	}
}

/** Fit display text to Relay's label rule, cutting on a character boundary, so a long path never refuses a launch. */
export function launchLabel(text: string): string {
	let out = "";
	for (const ch of text.replace(/\p{Cc}/gu, "")) {
		if (Buffer.byteLength(out + ch) > LABEL_BYTES) break;
		out += ch;
	}
	return out || "band";
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);

/** Ask Relay to admit a launch; never throws. A hold withholds it; a fault reads as unknown. */
export async function enterLaunch(d: LaunchDeps, label: string): Promise<Admission> {
	const id = randomUUID();
	const relay = relayOf(d);
	if (!relay) return { state: "unknown", id, cause: "relay executable not found" };
	const capture = d.capture ?? captureCommand;
	let r: Awaited<ReturnType<typeof captureCommand>>;
	try {
		r = await capture(
			relay,
			["quiet-host", "enter", id, "--pid", String(d.pid), "--label", launchLabel(label)],
			d.env,
			ENTER_TIMEOUT_MS,
		);
	} catch (error) {
		return { state: "unknown", id, cause: `relay quiet-host enter failed: ${oneLine(String(error))}` };
	}
	if (r.code === null) return { state: "unknown", id, cause: `relay quiet-host enter: ${oneLine(r.err)}` };
	let reply: { state?: unknown; id?: unknown; holds?: unknown; code?: unknown; end?: unknown; leave?: unknown };
	try {
		reply = JSON.parse(r.out);
	} catch {
		return {
			state: "unknown",
			id,
			cause: `relay quiet-host enter exited ${r.code} without a reply${r.err ? `: ${oneLine(r.err)}` : ""}`,
		};
	}
	const state = typeof reply?.state === "string" ? reply.state : "";
	if (EXITS[state] !== r.code)
		return { state: "unknown", id, cause: `relay quiet-host enter replied ${state || "no state"} with exit ${r.code}` };
	if (state === "admitted" && reply.id === id) return { state: "admitted", id };
	if (state === "unknown") return { state: "unknown", id, cause: "relay could not tell whether a hold is active" };
	if (state === "held" && validHolds(reply.holds)) return { state: "held", id, holds: reply.holds };
	if (state === "refused" && typeof reply.code === "string") return { state: "refused", id, code: reply.code };
	if (state === "ended" && typeof reply.end === "string") return { state: "refused", id, code: `ENDED:${reply.end}` };
	if (state === "cancelled") {
		// Relay: after `cancelled` with `leave: "unknown"`, retry `leave`; Band does so once.
		if (reply.leave === "unknown") await leaveLaunch(d, id);
		return { state: "cancelled", id };
	}
	return { state: "unknown", id, cause: `relay quiet-host enter gave an invalid ${state} reply` };
}

function validHolds(holds: unknown): holds is Hold[] {
	return (
		Array.isArray(holds) &&
		holds.length > 0 &&
		holds.every((h) => typeof h?.id === "string" && Number.isSafeInteger(h?.expiresAt))
	);
}

/** End an admitted or unknown launch. Returns how it ended (`ended: left`, `not admitted`) or why that is unknown. */
export async function leaveLaunch(d: LaunchDeps, id: string): Promise<string> {
	const relay = relayOf(d);
	if (!relay) return "unknown: relay executable not found";
	const capture = d.capture ?? captureCommand;
	let r: Awaited<ReturnType<typeof captureCommand>>;
	try {
		r = await capture(relay, ["quiet-host", "leave", id], d.env, LEAVE_TIMEOUT_MS);
	} catch (error) {
		return `unknown: ${oneLine(String(error))}`;
	}
	if (r.code === null) return `unknown: ${oneLine(r.err)}`;
	let reply: { state?: unknown; end?: unknown; code?: unknown };
	try {
		reply = JSON.parse(r.out);
	} catch {
		return `unknown: relay quiet-host leave exited ${r.code} without a reply`;
	}
	if (r.code === 0 && reply?.state === "ended" && typeof reply.end === "string") return `ended: ${reply.end}`;
	if (r.code === 1 && reply?.state === "refused" && reply.code === "NOT_FOUND") return "not admitted";
	if (r.code === 1 && reply?.state === "refused" && typeof reply.code === "string") return `refused: ${reply.code}`;
	return `unknown: relay quiet-host leave replied ${String(reply?.state)} with exit ${r.code}`;
}

/** Launch admission as Band commands use it; tests inject a fake. */
export interface Launcher {
	enter(label: string): Promise<Admission>;
	leave(id: string): Promise<string>;
}

/** Band's child environment plus Relay's own state-directory override, so `enter` reaches the same service. */
export function launchEnv(base: NodeJS.ProcessEnv): Record<string, string> {
	const env = bandEnv(base);
	if (base.RELAY_STATE_DIR !== undefined) env.RELAY_STATE_DIR = base.RELAY_STATE_DIR;
	return env;
}

export function relayLauncher(d: LaunchDeps): Launcher {
	return { enter: (label) => enterLaunch(d, label), leave: (id) => leaveLaunch(d, id) };
}

/** One line naming the holds that withheld a launch. */
export function heldDetail(a: Extract<Admission, { state: "held" }>): string {
	return `quiet-host-held: ${a.holds.map((h) => `${h.id} until ${new Date(h.expiresAt).toISOString()}`).join(", ")}`;
}

/** A launch Band may start: admitted, or unknown (said so). */
export function started(a: Admission): a is Extract<Admission, { state: "admitted" | "unknown" }> {
	return a.state === "admitted" || a.state === "unknown";
}

export function reportOf(a: Extract<Admission, { state: "admitted" | "unknown" }>, leave?: string): LaunchReport {
	return {
		id: a.id,
		state: a.state,
		...(a.state === "unknown" ? { cause: a.cause } : {}),
		...(leave === undefined ? {} : { leave }),
	};
}
