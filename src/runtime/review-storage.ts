import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

export function requireTrustedReviewDirectory(path: string): void {
	if (realpathSync(path) !== path) throw new Error("review storage resolves through a link");
	const uid = process.geteuid?.();
	if (uid === undefined) throw new Error("review storage ownership is unavailable");
	for (let at = path; ; at = dirname(at)) {
		const info = lstatSync(at);
		const leaf = at === path;
		if (
			!info.isDirectory() ||
			(info.uid !== uid && (leaf || info.uid !== 0)) ||
			((info.mode & 0o022) !== 0 && (leaf || (info.mode & 0o1000) === 0))
		)
			throw new Error("review storage has an unsafe directory");
		if (dirname(at) === at) break;
	}
}
