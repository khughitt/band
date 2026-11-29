import { createHash, randomUUID } from "node:crypto";
import { captureCommand } from "./capture.ts";
import type { LockHandle } from "./lock.ts";
import { type ClaimBasis, type QualifiedWriter, claimBasis, fencedStart, qualifyClaimWriter } from "./tasks-fence.ts";

export class TasksError extends Error {
	code: number | null;
	stderr: string;
	constructor(message: string, code: number | null, stderr: string) {
		super(message);
		this.code = code;
		this.stderr = stderr;
	}
}

export class UnregisteredProjectError extends Error {}

export interface TaskNote {
	at: string;
	by: string;
	text: string;
}

export interface TaskDecisionResolution {
	id?: string;
	by?: string;
	subject?: { entry?: string };
	data?: { outcome?: string; text?: string; source?: string };
}

export interface TaskDecision {
	id: string;
	state: string;
	subject?: { scope?: string };
	data?: { kind?: string; origin?: string; text?: string; source?: string };
	resolution?: TaskDecisionResolution | null;
}

export interface TaskShow {
	task: {
		id: string;
		title: string;
		long_title?: string;
		tldr?: string;
		body: string;
		status: string;
		priority?: number;
		owner?: string;
		process?: string;
		size?: string;
		complexity?: string;
		depends?: string[];
		needs?: string[];
		parent?: string;
		origin?: string;
		tags?: string[];
		created?: string;
		updated: string;
		notes: TaskNote[];
	};
	claim: { session: string; live: boolean; owner: string } | null;
	park: { session: string; next_step: string; waiting_on: string; reason?: string; decision_id?: string } | null;
	decisions?: TaskDecision[];
}

export type Run = (
	cmd: string,
	args: string[],
	cwd: string,
) => Promise<{ code: number | null; out: string; err: string }>;

/** Source calls keep an independent deadline; attempt discovery can additionally be cancelled. */
export function runCommand(env: Record<string, string>, signal?: AbortSignal, timeoutMs = 30_000): Run {
	return async (cmd, args, cwd) => {
		const { code, out, err } = await captureCommand(cmd, args, env, timeoutMs, cwd, signal);
		return { code, out, err };
	};
}

export function prefixOf(taskId: string): string {
	const i = taskId.lastIndexOf("-");
	if (i <= 0) throw new Error(`${taskId} is not a task id`);
	return taskId.slice(0, i);
}

export interface ReadyFilter {
	process: string;
	size: string;
	maxComplexity: "low" | "mid";
}

/** Eligibility (docs/attempts.md#preflight): the kind's process and size, and complexity at most mid. */
export function readyFilter(kind: { process: string; size: string }): ReadyFilter {
	return { process: kind.process, size: kind.size, maxComplexity: "mid" };
}

/** A read that never runs a document provider. */
export const NO_FETCH = "--no-fetch";

export class NoFetchUnsupported extends Error {}

export interface TaskDetail extends TaskShow {
	task: TaskShow["task"] & { spec?: string; plan?: string; step?: string };
	deferred: { until: string; due: boolean } | null;
	depends_on: { id: string; status?: string; resolved: boolean }[];
	files: { name: string; path: string; bytes: number }[];
}

const unsupported = () =>
	new NoFetchUnsupported(
		`the installed tasks has no ${NO_FETCH} read; band never falls back to a read that can run a document provider`,
	);

function parkDecisionId(session: string, id: string, reason: string, next: string): string {
	const bytes = createHash("sha256").update(`band.park.decision.1\0${session}\0${id}\0${reason}\0${next}`).digest();
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Every call is an argv array run from the project's main checkout; output is tasks' JSON. */
export class TasksCli {
	readonly bin: string;
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly timeoutMs: number;
	private parkDecisionSupport?: Promise<boolean>;

	constructor(o: { bin: string; cwd: string; env: Record<string, string>; timeoutMs?: number }) {
		this.bin = o.bin;
		this.cwd = o.cwd;
		this.env = o.env;
		this.timeoutMs = o.timeoutMs ?? 30_000;
	}

	withEnv(env: Record<string, string>): TasksCli {
		return new TasksCli({ bin: this.bin, cwd: this.cwd, env, timeoutMs: this.timeoutMs });
	}

	private async run(args: string[]): Promise<string> {
		const r = await runCommand({ ...this.env, TASKS_FORMAT: "json" }, undefined, this.timeoutMs)(
			this.bin,
			args,
			this.cwd,
		);
		if (r.code !== 0) throw new TasksError(`tasks ${args.join(" ")}: exit ${r.code}: ${r.err.trim()}`, r.code, r.err);
		return r.out;
	}

	private async runNoFetch(args: string[]): Promise<string> {
		try {
			return await this.run(args);
		} catch (error) {
			if (error instanceof TasksError && /unexpected argument/.test(error.stderr) && error.stderr.includes(NO_FETCH))
				throw unsupported();
			throw error;
		}
	}

	async showNoFetch(id: string): Promise<TaskDetail> {
		const d = JSON.parse(await this.runNoFetch(["show", NO_FETCH, id]));
		const decisions: TaskDecision[] = Array.isArray(d.decisions)
			? (
					d.decisions as {
						id: string;
						state: string;
						subject?: { scope?: string };
						data?: { kind?: string; origin?: string; text?: string; source?: string };
						resolution?: {
							id?: string;
							by?: string;
							subject?: { entry?: string };
							data?: { outcome?: string; text?: string; source?: string };
						} | null;
					}[]
				).map((x) => ({
					id: x.id,
					state: x.state,
					...(x.subject?.scope !== undefined ? { subject: { scope: x.subject.scope } } : {}),
					...(x.data
						? {
								data: {
									...(x.data.kind === undefined ? {} : { kind: x.data.kind }),
									...(x.data.origin === undefined ? {} : { origin: x.data.origin }),
									...(x.data.text === undefined ? {} : { text: x.data.text }),
									...(x.data.source === undefined ? {} : { source: x.data.source }),
								},
							}
						: {}),
					resolution: x.resolution
						? {
								...(x.resolution.id === undefined ? {} : { id: x.resolution.id }),
								...(x.resolution.by === undefined ? {} : { by: x.resolution.by }),
								...(x.resolution.subject?.entry === undefined
									? {}
									: { subject: { entry: x.resolution.subject.entry } }),
								...(x.resolution.data
									? {
											data: {
												...(x.resolution.data.outcome === undefined ? {} : { outcome: x.resolution.data.outcome }),
												...(x.resolution.data.text === undefined ? {} : { text: x.resolution.data.text }),
												...(x.resolution.data.source === undefined ? {} : { source: x.resolution.data.source }),
											},
										}
									: {}),
							}
						: null,
				}))
			: [];
		return {
			task: { ...d.task, notes: d.task.notes ?? [] },
			claim: d.claim ?? null,
			park: d.park ?? null,
			...(decisions.length > 0 ? { decisions } : {}),
			deferred: d.deferred ?? null,
			depends_on: d.depends_on ?? [],
			files: d.files ?? [],
		};
	}

	/** The body bytes of a local linked document; never called for an external reference. */
	async docNoFetch(id: string, which: "spec" | "plan"): Promise<string> {
		return this.runNoFetch(["doc", NO_FETCH, id, `--${which}`]);
	}

	async listTagged(project: string, tag: string): Promise<string[]> {
		const d = JSON.parse(await this.run(["list", "--project", project, "--tag", tag]));
		return (d.tasks as { id: string }[]).map((t) => t.id);
	}

	async listOpen(project: string): Promise<string[]> {
		const d = JSON.parse(await this.run(["list", "--project", project]));
		return (d.tasks as { id: string }[]).map((t) => t.id);
	}

	/**
	 * The sweep's capability check, independent of what it will read. The probe id is not a valid task
	 * id, so tasks parses the flag, then refuses the id with `invalid_id` before any document link
	 * exists to fetch. Only that answer establishes support; anything else is an error.
	 */
	async assertNoFetch(): Promise<void> {
		const probe = "band-no-fetch-probe";
		for (const args of [
			["show", NO_FETCH, probe],
			["doc", NO_FETCH, probe, "--spec"],
		]) {
			const r = await runCommand({ ...this.env, TASKS_FORMAT: "json" }, undefined, this.timeoutMs)(
				this.bin,
				args,
				this.cwd,
			);
			if (r.code === 2 && /unexpected argument/.test(r.err) && r.err.includes(NO_FETCH)) throw unsupported();
			let kind: unknown;
			try {
				kind = JSON.parse(r.err).error?.kind;
			} catch {
				kind = undefined;
			}
			if (r.code === 1 && kind === "invalid_id") continue;
			throw new Error(
				`tasks ${args.join(" ")}: the no-fetch probe expected an invalid_id refusal; got exit ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}`,
			);
		}
	}

	async readyIds(project: string, f: ReadyFilter): Promise<string[]> {
		const d = JSON.parse(
			await this.run([
				"ready",
				"--project",
				project,
				"--process",
				f.process,
				"--size",
				f.size,
				"--max-complexity",
				f.maxComplexity,
			]),
		);
		return (d.tasks as { id: string }[]).map((t) => t.id);
	}

	async parkedDoingIds(project: string, f: ReadyFilter): Promise<{ id: string; parkSession: string }[]> {
		const complexities = f.maxComplexity === "mid" ? ["low", "mid"] : ["low"];
		const d = JSON.parse(
			await this.run([
				"list",
				"--project",
				project,
				"--parked",
				"--status",
				"doing",
				"--process",
				f.process,
				"--size",
				f.size,
				...complexities.flatMap((c) => ["--complexity", c]),
			]),
		);
		return (d.tasks as { id: string; park?: { session?: string } }[]).map((t) => ({
			id: t.id,
			parkSession: t.park?.session ?? "",
		}));
	}

	async openHaltIds(project: string): Promise<string[]> {
		const d = JSON.parse(
			await this.run([
				"list",
				"--project",
				project,
				"--tag",
				"halt",
				"--status",
				"idea",
				"--status",
				"todo",
				"--status",
				"doing",
				"--status",
				"blocked",
				"--status",
				"shelved",
			]),
		);
		return (d.tasks as { id: string }[]).map((t) => t.id);
	}

	private async registered(prefix: string): Promise<{ prefix: string; root: string; records: string }> {
		const d = JSON.parse(await this.run(["projects"]));
		const p = (d.projects as { prefix: string; root: string; records?: string }[]).find((x) => x.prefix === prefix);
		if (!p) throw new UnregisteredProjectError(`project ${prefix} is not registered`);
		if (typeof p.records !== "string" || !p.records)
			throw new Error(`tasks projects lists no records directory for ${prefix}`);
		return { prefix, root: p.root, records: p.records };
	}

	/** The project's main checkout: where its code lives. */
	async projectRoot(prefix: string): Promise<string> {
		return (await this.registered(prefix)).root;
	}

	/** The directory holding the project's tasks/ records: the checkout itself until its records detach. */
	async projectRecords(prefix: string): Promise<string> {
		return (await this.registered(prefix)).records;
	}

	async resolvePrefix(prefix: string): Promise<string | null> {
		const d = JSON.parse(await this.run(["resolve", "--json", prefix]));
		if (!Array.isArray(d.results) || d.results.length !== 1)
			throw new Error(`tasks resolve returned no result for ${prefix}`);
		const result = d.results[0] as { kind: string; status: string; prefix?: string };
		if (result.status !== "resolved") return null;
		if (result.kind !== "prefix" || typeof result.prefix !== "string") {
			throw new Error(`tasks resolve returned an unexpected result for ${prefix}`);
		}
		return result.prefix;
	}

	claimBasis = claimBasis;
	qualifyClaimWriter() {
		return qualifyClaimWriter(this);
	}
	fencedStart(id: string, lock: LockHandle, basis: ClaimBasis, writer: QualifiedWriter) {
		return fencedStart(this, id, lock, basis, writer);
	}
	async start(id: string): Promise<void> {
		await this.run(["start", id]);
	}
	async note(id: string, text: string): Promise<void> {
		await this.run(["note", id, text]);
	}
	async attach(id: string, file: string, name: string, caption: string): Promise<{ name: string; path: string }> {
		const d = JSON.parse(await this.run(["attach", id, file, "--name", name, "--caption", caption]));
		return { name: d.files[0].name, path: d.files[0].path };
	}
	private supportsParkDecision(): Promise<boolean> {
		this.parkDecisionSupport ??= (async () => {
			const out = await this.run(["help", "park"]);
			if (!/^Usage:\s+tasks park\b/m.test(out))
				throw new Error(`tasks help park returned unexpected output: ${out.trim().slice(0, 200)}`);
			const flags = [
				/^\s*--decision\s+</m,
				/^\s*--decision-kind\s+</m,
				/^\s*--decision-origin\s+</m,
				/^\s*--decision-text\s+</m,
			];
			const count = flags.filter((f) => f.test(out)).length;
			if (count === 0) return false;
			if (count === flags.length) return true;
			throw new Error("tasks help park advertises partial inline decision flags");
		})().catch((error) => {
			this.parkDecisionSupport = undefined;
			throw error;
		});
		return this.parkDecisionSupport;
	}
	async park(
		id: string,
		next: string,
		waitingOn: "user",
		reason: "review" | "decision" | "environment" | "session",
	): Promise<{ decisionId: string | null }> {
		const needsDecision = (reason === "review" || reason === "decision") && (await this.supportsParkDecision());
		const decisionId = needsDecision
			? this.env.TASKS_SESSION?.startsWith("band:")
				? parkDecisionId(this.env.TASKS_SESSION, id, reason, next)
				: randomUUID()
			: null;
		await this.run([
			"park",
			id,
			next,
			"--waiting-on",
			waitingOn,
			"--reason",
			reason,
			...(decisionId
				? [
						"--decision",
						decisionId,
						"--decision-kind",
						"question",
						"--decision-origin",
						"band",
						"--decision-text",
						next,
					]
				: []),
		]);
		return { decisionId };
	}

	async assertDecisionSupport(): Promise<void> {
		if (!(await this.supportsParkDecision()))
			throw new Error("the installed tasks CLI does not support inline named decision parks");
		const answerHelp = await this.run(["decision", "answer", "--help"]);
		if (!/--reply\s+</.test(answerHelp))
			throw new Error("the installed tasks CLI does not support decision answer --reply");
		const withdrawHelp = await this.run(["decision", "withdraw", "--help"]);
		if (!/--reason\s+</.test(withdrawHelp))
			throw new Error("the installed tasks CLI does not support decision withdraw --reason");
	}

	async parkQuestion(id: string, next: string, decision: { id: string; text: string }): Promise<void> {
		await this.assertDecisionSupport();
		await this.run([
			"park",
			id,
			next,
			"--waiting-on",
			"user",
			"--reason",
			"decision",
			"--decision",
			decision.id,
			"--decision-kind",
			"question",
			"--decision-origin",
			"band",
			"--decision-text",
			decision.text,
		]);
	}

	async answerDecision(
		id: string,
		decisionId: string,
		replyText: string,
		options: { by: string; source: string },
	): Promise<void> {
		await this.run([
			"decision",
			"answer",
			"--reply",
			replyText,
			"--by",
			options.by,
			"--source",
			options.source,
			id,
			decisionId,
		]);
	}

	async withdrawDecision(
		id: string,
		decisionId: string,
		reason: string,
		options: { by?: string; source?: string } = {},
	): Promise<void> {
		const by = options.by ?? "band";
		await this.run([
			"decision",
			"withdraw",
			"--reason",
			reason,
			"--by",
			by,
			...(options.source ? ["--source", options.source] : []),
			id,
			decisionId,
		]);
	}
}
