import { StringDecoder } from "node:string_decoder";
import type { Running, SpawnSpec, Spawner } from "../scopes.ts";

export interface PiResponse<T = unknown> {
	type: "response";
	command: string;
	success: boolean;
	data?: T;
	error?: string;
	id?: string;
}

export type PiEvent = { type: string; [k: string]: unknown };

export function isTextDelta(e: PiEvent): boolean {
	const message = e.assistantMessageEvent;
	return (
		e.type === "message_update" &&
		typeof message === "object" &&
		message !== null &&
		!Array.isArray(message) &&
		"type" in message &&
		message.type === "text_delta" &&
		"delta" in message &&
		typeof message.delta === "string" &&
		message.delta.length > 0
	);
}

export interface PiStats {
	sessionId?: string;
	sessionFile?: string;
	tokens?: { total?: number };
	cost?: number;
}

/** pi frames records on LF, so U+2028 and U+2029 stay inside a record. */
export function lfRecords(onRecord: (line: string) => void) {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	const feed = (chunk: Buffer) => {
		pending += decoder.write(chunk);
		let nl = pending.indexOf("\n");
		while (nl !== -1) {
			let line = pending.slice(0, nl);
			pending = pending.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.length > 0) onRecord(line);
			nl = pending.indexOf("\n");
		}
	};
	return Object.assign(feed, { finish: () => pending + decoder.end() });
}

export type Raced<T> = { kind: "value"; value: T } | { kind: "timeout" } | { kind: "rejected"; error: string };

export function raceDeadline<T>(p: Promise<T>, ms: number): Promise<Raced<T>> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
		p.then(
			(value) => {
				clearTimeout(timer);
				resolve({ kind: "value", value });
			},
			(e) => {
				clearTimeout(timer);
				resolve({
					kind: "rejected",
					error: String((e as Error)?.message ?? e),
				});
			},
		);
	});
}

export function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
	return raceDeadline(p, ms).then((r) => (r.kind === "value" ? r.value : null));
}

const PENDING_DRAIN_MS = 2_000;

export function piArgv(o: {
	pi: string;
	provider: string;
	model: string;
	thinking: string;
	tools: readonly string[];
	sessionDir: string;
	extra: string[];
}): string[] {
	return [
		o.pi,
		"--mode",
		"rpc",
		"--provider",
		o.provider,
		"--model",
		o.model,
		"--thinking",
		o.thinking,
		// An empty grant turns pi's tools off rather than passing an empty --tools.
		...(o.tools.length === 0 ? ["--no-tools"] : ["--tools", o.tools.join(",")]),
		"--session-dir",
		o.sessionDir,
		"--no-approve",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		...o.extra,
	];
}

export class PiSession {
	readonly running: Running;
	readonly drained: Promise<void>;
	readonly failed: Promise<Error>;
	private protocolError: Error | undefined;
	private failNotify: (error: Error) => void = () => {};
	private seq = 0;
	private exited = false;
	private runningError: string | undefined;
	private inputError: Error | undefined;
	private pending = new Map<
		string,
		{ resolve: (r: PiResponse) => void; reject: (e: Error) => void; writing: boolean }
	>();
	private listeners = new Set<(e: PiEvent) => void>();
	private stderr = "";

	private constructor(running: Running, strictOutput: boolean) {
		this.running = running;
		this.failed = new Promise((resolve) => {
			this.failNotify = resolve;
		});
		const child = running.child;
		this.drained = new Promise((resolve) => {
			const stdout = child.stdout;
			if (!stdout || stdout.readableEnded || stdout.closed) return resolve();
			stdout.once("end", resolve);
			stdout.once("close", resolve);
		});
		const records = lfRecords((line) => {
			if (this.protocolError) return;
			let decoded: unknown;
			try {
				decoded = JSON.parse(line);
			} catch {
				this.failProtocol(line);
				return;
			}
			if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
				this.failProtocol(line);
				return;
			}
			const rec = decoded as PiEvent;
			if (
				typeof rec.type !== "string" ||
				!rec.type ||
				(rec.type === "response" &&
					(typeof rec.command !== "string" ||
						!rec.command ||
						typeof rec.success !== "boolean" ||
						(rec.id !== undefined && typeof rec.id !== "string") ||
						(rec.error !== undefined && typeof rec.error !== "string"))) ||
				(rec.type === "agent_settled" && rec.aborted !== undefined && typeof rec.aborted !== "boolean")
			) {
				this.failProtocol(line);
				return;
			}
			if (rec.type === "response" && typeof rec.id === "string" && this.pending.has(rec.id)) {
				const p = this.pending.get(rec.id);
				this.pending.delete(rec.id);
				p?.resolve(rec as unknown as PiResponse);
				return;
			}
			for (const fn of this.listeners) fn(rec);
		});
		child.stdout?.on("data", records);
		if (strictOutput) {
			child.stdout?.once("error", () => this.failProtocol("review stdout I/O failed"));
			child.stdout?.once("end", () => {
				if (records.finish() !== "") this.failProtocol("truncated record");
			});
		}
		child.stderr?.on("data", (d) => {
			this.stderr = (this.stderr + d).slice(-4000);
		});
		child.stdin?.on("error", (error) => this.failInput(error));
		child.once("exit", () => this.markExited());
		child.once("error", () => this.markExited());
		if (child.exitCode !== null || child.signalCode !== null) this.markExited();
		// Scope cleanup can reject after the child exits; keep that failure observable via running.done
		// while handling this attached promise and retaining its detail for any pending RPC errors.
		void running.done.catch((e) => {
			this.runningError = String((e as Error)?.message ?? e);
		});
	}

	private failProtocol(line: string): void {
		this.protocolError ??= new Error(`pi protocol failed: malformed record ${line.slice(0, 300)}`);
		for (const p of this.pending.values()) p.reject(this.protocolError);
		this.pending.clear();
		this.failNotify(this.protocolError);
	}

	private markExited(): void {
		if (this.exited) return;
		this.exited = true;
		void this.rejectPendingAfterDrain();
	}

	private failInput(error: Error): void {
		this.inputError ??= error;
		const failure = new Error(`pi stdin failed: ${this.inputError.message}`);
		for (const [id, p] of this.pending) {
			if (!p.writing) continue;
			this.pending.delete(id);
			p.reject(failure);
		}
	}

	private async rejectPendingAfterDrain(): Promise<void> {
		await withinMs(this.drained, PENDING_DRAIN_MS);
		const detail = [this.stderr.trim().slice(-500), this.runningError].filter(Boolean).join(": ");
		for (const p of this.pending.values()) p.reject(new Error(`pi exited${detail ? `: ${detail}` : ""}`));
		this.pending.clear();
	}

	static start(spawner: Spawner, spec: SpawnSpec): PiSession {
		if (spec.output !== "pipe") throw new Error("pi needs piped stdio");
		return PiSession.attach(spawner(spec));
	}

	static attach(running: Running, strictOutput = false): PiSession {
		if (!running.child.stdin || !running.child.stdout) throw new Error("pi needs piped stdio");
		return new PiSession(running, strictOutput);
	}

	get outputComplete(): boolean {
		return this.running.child.stdout?.readableEnded === true && this.protocolError === undefined;
	}

	onEvent(fn: (e: PiEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	command<T>(cmd: Record<string, unknown>): Promise<PiResponse<T>> {
		if (this.protocolError) return Promise.reject(this.protocolError);
		if (this.exited) return Promise.reject(new Error(`pi exited: ${this.stderr.trim().slice(-500)}`));
		if (this.inputError) return Promise.reject(new Error(`pi stdin failed: ${this.inputError.message}`));
		const stdin = this.running.child.stdin;
		if (!stdin || stdin.destroyed || stdin.closed || stdin.writableEnded || !stdin.writable)
			return Promise.reject(new Error("pi stdin is closed"));
		const id = `band-${++this.seq}`;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				resolve: resolve as (r: PiResponse) => void,
				reject,
				writing: true,
			});
			try {
				stdin.write(`${JSON.stringify({ ...cmd, id })}\n`, (error) => {
					if (error) {
						this.failInput(error);
						return;
					}
					const pending = this.pending.get(id);
					if (pending) pending.writing = false;
				});
			} catch (e) {
				this.failInput(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}

	prompt(message: string) {
		return this.command<{ disposition: string }>({ type: "prompt", message });
	}

	abort() {
		return this.command({ type: "abort" });
	}

	stats() {
		return this.command<PiStats>({ type: "get_session_stats" });
	}

	state() {
		return this.command<{
			sessionId?: string;
			sessionFile?: string;
			thinkingLevel?: string | null;
			model?: {
				id?: string;
				provider?: string;
				cost?: Record<string, number>;
				baseUrl?: string;
				contextWindow?: number;
				maxTokens?: number;
			};
		}>({ type: "get_state" });
	}

	lastText() {
		return this.command<{ text: string | null }>({ type: "get_last_assistant_text" });
	}

	closeInput(): void {
		this.running.child.stdin?.end();
	}

	stderrTail(): string {
		return this.stderr;
	}
}
