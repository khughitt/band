import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

/** band's records directory cannot be used on this machine; the reason names why. */
export class RecordsUnavailable extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(`band's records are unavailable: ${reason}`);
		this.name = "RecordsUnavailable";
		this.reason = reason;
	}
}

interface TasksError {
	kind?: string;
	detail?: string;
	message?: string;
}

function tasksError(stderr: string): TasksError | null {
	try {
		const parsed = JSON.parse(stderr) as { error?: TasksError };
		return parsed.error ?? null;
	} catch {
		return null;
	}
}

/** The realpath of the records directory `tasks where --json <root>` pairs with the checkout at `root`. */
export function bandRecords(root: string, env: NodeJS.ProcessEnv = process.env): string {
	const r = spawnSync("tasks", ["where", "--json", root], { env: { ...env, TASKS_FORMAT: "json" }, encoding: "utf8" });
	if (r.error) {
		if ((r.error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new RecordsUnavailable("the tasks binary is not on PATH");
		}
		throw r.error;
	}
	if (r.status !== 0) {
		const err = tasksError(r.stderr);
		const text = err?.detail ?? err?.message ?? r.stderr.trim();
		if (err?.kind === "records_unpaired") throw new RecordsUnavailable(`records_unpaired: ${text}`);
		if (err?.kind === "config" && text.includes("not on this machine")) throw new RecordsUnavailable(text);
		throw new Error(`tasks where failed (exit ${r.status}): ${text}`);
	}
	const out = JSON.parse(r.stdout) as { project: { records?: string } | null };
	if (out.project === null) throw new RecordsUnavailable(`${root} is not registered with tasks`);
	const records = out.project.records;
	if (!records) throw new RecordsUnavailable(`records_unpaired: ${root} has no records directory`);
	return realpathSync(records);
}
