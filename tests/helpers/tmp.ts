import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tmpDir(prefix = "band-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/** Fresh XDG config and state roots, so tasks registries and claim stores never touch the real ones. */
export function isolatedXdg(): { config: string; state: string; env: Record<string, string> } {
	const root = tmpDir("band-xdg-");
	const config = join(root, "config");
	const state = join(root, "state");
	return { config, state, env: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state } };
}
