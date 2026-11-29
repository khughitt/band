// One probe of band's records directory per test worker, for the cases that read real round-1 data.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RecordsUnavailable, bandRecords } from "../../src/records.ts";

/**
 * The environment `tasks where` gets, built key by key: `PATH` to find `tasks`, a `HOME` this helper owns, and
 * `XDG_CONFIG_HOME` naming the real registry's base so the probe still sees band's pairing. Nothing else, so no
 * credential the runner holds reaches the subprocess or a skip reason.
 */
function probeEnv(home: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
	};
}

let probed: { root: string } | { reason: string } | undefined;
function probe(): { root: string } | { reason: string } {
	if (!probed) {
		const home = mkdtempSync(join(tmpdir(), "records-probe-"));
		try {
			probed = { root: bandRecords(resolve("."), probeEnv(home)) };
		} catch (e) {
			if (!(e instanceof RecordsUnavailable)) throw e;
			probed = { reason: e.reason };
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}
	return probed;
}

/** band's records directory; throws RecordsUnavailable, with the cached reason, where it cannot be used. */
export function realRecords(): string {
	const p = probe();
	if ("reason" in p) throw new RecordsUnavailable(p.reason);
	return p.root;
}

/** A path under band's records directory, which must exist; throws RecordsUnavailable otherwise. */
export function realRecordsPath(relative: string): string {
	const path = join(realRecords(), relative);
	if (!existsSync(path)) throw new RecordsUnavailable(`${relative} does not exist in the records directory (${path})`);
	return path;
}

/** Why `relative` (band's records directory itself when omitted) cannot be read here, or undefined when it can. */
export function recordsUnavailable(relative?: string): string | undefined {
	try {
		if (relative === undefined) realRecords();
		else realRecordsPath(relative);
		return undefined;
	} catch (e) {
		if (!(e instanceof RecordsUnavailable)) throw e;
		return e.reason;
	}
}
