import { spawnSync } from "node:child_process";
import { constants, accessSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * lore's launcher, located as lore's profile-delivery protocol directs: lore has no PATH
 * install, so `tasks resolve lore --json` must give one resolved result whose root holds
 * an executable `bin/lore`. Anything else is an error, never a guessed installation path.
 */
export function loreLauncher(tasksBin: string, env: Record<string, string | undefined>): string {
	const r = spawnSync(tasksBin, ["resolve", "lore", "--json"], { env, encoding: "utf8", timeout: 10_000 });
	if (r.error) throw new Error(`tasks resolve lore: ${r.error.message}`);
	if (r.status !== 0) throw new Error(`tasks resolve lore: ${r.stderr.trim() || `exit ${r.status}`}`);
	let results: unknown;
	try {
		results = (JSON.parse(r.stdout) as { results?: unknown }).results;
	} catch {
		throw new Error(`tasks resolve lore: unparsable output ${JSON.stringify(r.stdout.slice(0, 200))}`);
	}
	if (!Array.isArray(results) || results.length !== 1)
		throw new Error("tasks resolve lore: expected exactly one result");
	const [only] = results as { status?: unknown; root?: unknown; detail?: unknown }[];
	if (only?.status !== "resolved")
		throw new Error(`tasks resolve lore: ${String(only?.status)}${only?.detail ? `: ${String(only.detail)}` : ""}`);
	if (typeof only.root !== "string" || !isAbsolute(only.root))
		throw new Error(`tasks resolve lore: no absolute root (${JSON.stringify(only.root)})`);
	const launcher = join(only.root, "bin", "lore");
	try {
		if (!statSync(launcher).isFile()) throw new Error("not a file");
		accessSync(launcher, constants.X_OK);
	} catch (error) {
		throw new Error(`lore launcher ${launcher}: ${(error as Error).message}`);
	}
	return launcher;
}
