import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";

export interface LockHandle {
	readonly path: string;
	withDescriptor<T>(use: (fd: number) => T): T;
	release(): void;
}

const CONFLICT = 75;

/**
 * An exclusive flock(2) on `path`, held for as long as this process keeps the descriptor open (docs/attempts.md#recovery-and-locks).
 * Node opens files close-on-exec, so no child inherits it; `flock` is handed the one descriptor for the call,
 * and the lock, which belongs to the open file description, outlives that call.
 */
export function tryLock(path: string, options: { existing?: boolean } = {}): LockHandle | null {
	const fd = openSync(path, options.existing ? "r" : "a");
	const r = spawnSync("flock", ["--nonblock", "--exclusive", "--conflict-exit-code", String(CONFLICT), "3"], {
		env: { PATH: process.env.PATH ?? "" },
		stdio: ["ignore", "ignore", "pipe", fd],
	});
	if (r.error) {
		closeSync(fd);
		throw r.error;
	}
	if (r.status === 0) {
		let open = true;
		return {
			path,
			withDescriptor(use) {
				if (!open) throw Error("lock already released");
				return use(fd);
			},
			release: () => {
				if (open) closeSync(fd);
				open = false;
			},
		};
	}
	closeSync(fd);
	if (r.status === CONFLICT) return null;
	throw new Error(`flock ${path}: exit ${r.status}: ${r.stderr.toString().trim()}`);
}
