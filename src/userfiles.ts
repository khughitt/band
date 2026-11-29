import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export function watchedFiles(env: NodeJS.ProcessEnv): string[] {
	const home = env.HOME ?? "";
	const config = env.XDG_CONFIG_HOME || join(home, ".config");
	return [
		join(home, ".gitconfig"),
		join(config, "git", "config"),
		join(config, "tasks", "projects.toml"),
		join(config, "tasks", "config.toml"),
		join(config, "band", "policy.toml"),
		join(home, ".pi", "agent"),
	];
}

const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A file digests its bytes; a directory its contents, links followed, skipping root `sessions/`. */
function digestPath(p: string, ancestors = new Set<string>(), root = true): string | null {
	if (!existsSync(p)) return null;
	const st = statSync(p);
	if (!st.isDirectory()) return hash(readFileSync(p));
	const real = realpathSync(p);
	if (ancestors.has(real)) throw new Error(`directory symlink cycle while digesting ${p}`);
	ancestors.add(real);
	const entries = readdirSync(p)
		.filter((e) => !root || e !== "sessions")
		.sort();
	const digest = hash(
		entries
			.map((e) => {
				const q = join(p, e);
				if (!existsSync(q)) return `${e}:-`;
				const s = statSync(q);
				return `${e}:${s.isDirectory() ? `dir:${digestPath(q, ancestors, false)}` : `file:${hash(readFileSync(q))}`}`;
			})
			.join("\n"),
	);
	ancestors.delete(real);
	return digest;
}

export function digestFiles(paths: string[]): Record<string, string | null> {
	return Object.fromEntries(paths.map((p) => [p, digestPath(p)]));
}

export function changedFiles(before: Record<string, string | null>, after: Record<string, string | null>): string[] {
	return Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
}
