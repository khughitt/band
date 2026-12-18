import type { Kind, SourcePolicy } from "../../config.ts";
import { type RequestRead, canonicalJson } from "../../request.ts";
import { type Resolution, projectResolution } from "../../resolution.ts";
import { readResolution } from "../../resolve.ts";
import {
	NoFetchUnsupported,
	type Run,
	type TaskDetail,
	type TaskNote,
	type TasksCli,
	readyFilter,
} from "../../tasks-cli.ts";
import { type Refusal, projectChecks } from "./eligibility.ts";
import { readRequest } from "./request.ts";

export interface TaskFacts {
	id: string;
	title: string;
	status: string;
	process?: string;
	size?: string;
	complexity?: string;
	/** Set only while the deferral is not yet due, as tasks reports it. */
	deferredUntil: string | null;
	needs: string[];
	claim: { live: boolean; session: string; owner: string } | null;
	park: { session: string; next_step: string; waiting_on: string; reason?: string } | null;
	dependencies: { id: string; status: string | null; resolved: boolean }[];
	/** Attempt ids named by `band: attempt <id>` notes on the task. */
	attemptNotes: string[];
}
export interface OptedIn {
	kind: Kind;
	id: string;
	facts: TaskFacts | null;
	factsError?: string;
	request: RequestRead | null;
	resolution: Resolution | null;
}
export interface ProjectSnapshot {
	prefix: string;
	root: string;
	notOptedIn: number | null;
	/** By kind name; null when that ready call failed. */
	ready: Record<string, string[] | null>;
	haltIds: string[] | null;
	/** A confirmed project refusal (flows opt-in, trial). */
	projectRefusal: Refusal | null;
	/** Set when the project checks could not be read: unknown, never a refusal. */
	projectCheckError: string | null;
	optedIn: OptedIn[];
	policy: SourcePolicy;
	errors: string[];
}

export function attemptIdsInNotes(notes: TaskNote[]): string[] {
	const ids = new Set<string>();
	for (const n of notes) {
		const m = n.text.match(/^band: attempt (\S+)/);
		if (m) ids.add(m[1]);
	}
	return [...ids];
}

export function taskFacts(d: TaskDetail): TaskFacts {
	return {
		id: d.task.id,
		title: d.task.title,
		status: d.task.status,
		process: d.task.process,
		size: d.task.size,
		complexity: d.task.complexity,
		deferredUntil: d.deferred && !d.deferred.due ? d.deferred.until : null,
		needs: d.task.needs ?? [],
		claim: d.claim,
		park: d.park,
		dependencies: d.depends_on.map((x) => ({ id: x.id, status: x.status ?? null, resolved: x.resolved })),
		attemptNotes: attemptIdsInNotes(d.task.notes),
	};
}

export interface SnapshotInput {
	prefix: string;
	root: string;
	kinds: Kind[];
	policy: SourcePolicy;
	/** Runs from the project's main checkout. */
	tasks: TasksCli;
	/** git only; the sweep never runs just or project code. */
	run: Run;
	trialsDir: string | null;
	now: Date;
	attemptsRoot: string;
}

/** Every read the sweep makes for one project (docs/sweep.md#what-the-sweep-reads). A failed read is recorded, never guessed. */
export async function projectSnapshot(i: SnapshotInput): Promise<ProjectSnapshot> {
	const errors: string[] = [];
	const tryRead = async <T>(what: string, f: () => Promise<T>): Promise<T | null> => {
		try {
			return await f();
		} catch (error) {
			if (error instanceof NoFetchUnsupported) throw error;
			errors.push(`${what}: ${(error as Error).message}`);
			return null;
		}
	};
	const open = await tryRead("tasks list", () => i.tasks.listOpen(i.prefix));
	let untagged = open === null ? null : new Set(open);
	const haltIds = await tryRead("halt tasks", () => i.tasks.openHaltIds(i.prefix));
	let projectRefusal: Refusal | null = null;
	let projectCheckError: string | null = null;
	try {
		projectRefusal = await projectChecks({
			project: i.prefix,
			root: i.root,
			policy: i.policy,
			trialsDir: i.trialsDir,
			now: i.now,
			tasks: i.tasks,
		});
	} catch (error) {
		// Missing evidence is unknown, never a refusal: the opt-in or trial was not established.
		projectCheckError = `project checks: ${(error as Error).message}`;
		errors.push(projectCheckError);
	}
	const ready: Record<string, string[] | null> = {};
	const optedIn: OptedIn[] = [];
	const details = new Map<string, TaskDetail | Error>();
	for (const kind of i.kinds) {
		ready[kind.name] = await tryRead(`tasks ready (${kind.name})`, () => i.tasks.readyIds(i.prefix, readyFilter(kind)));
		const ids = await tryRead(`tasks list --tag band-${kind.name}`, () =>
			i.tasks.listTagged(i.prefix, `band-${kind.name}`),
		);
		if (ids === null) {
			untagged = null;
			continue;
		}
		for (const id of ids) {
			untagged?.delete(id);
			if (!details.has(id)) {
				try {
					details.set(id, await i.tasks.showNoFetch(id));
				} catch (error) {
					if (error instanceof NoFetchUnsupported) throw error;
					const failure = new Error(`tasks show ${id}: ${(error as Error).message}`);
					errors.push(failure.message);
					details.set(id, failure);
				}
			}
			const d = details.get(id) as TaskDetail | Error;
			if (d instanceof Error)
				optedIn.push({ kind, id, facts: null, factsError: d.message, request: null, resolution: null });
			else {
				const request = await readRequest(i.tasks, d, kind.name);
				// An unreadable local document leaves the sweep incomplete (exit 1); an external one is normal output.
				if (!request.ok && request.check === "request-input-unreadable")
					errors.push(`request-input-unreadable ${id}: ${request.detail}`);
				const input = await readResolution(
					{ kind: "tasks", project: i.prefix, ref: id },
					{
						attemptsRoot: i.attemptsRoot,
						tasksBin: i.tasks.bin,
						callerCwd: i.tasks.cwd,
						env: i.tasks.env,
						run: i.run,
						action: kind.name,
					},
				);
				const binding = request.ok ? { id: request.id, reason: null } : { id: null, reason: request.check };
				if (canonicalJson(d) !== canonicalJson(input.task) || canonicalJson(binding) !== canonicalJson(input.request))
					input.issues.push({
						check: "source-changed",
						detail: "task or linked request changed between sweep and resolution reads",
						attempt: null,
					});
				const resolution = projectResolution(input);
				optedIn.push({ kind, id, facts: taskFacts(d), request, resolution });
			}
		}
	}
	return {
		prefix: i.prefix,
		root: i.root,
		notOptedIn: untagged?.size ?? null,
		ready,
		haltIds,
		projectRefusal,
		projectCheckError,
		optedIn,
		policy: i.policy,
		errors,
	};
}
