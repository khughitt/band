import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { captureCommand } from "../../capture.ts";
import type { EventLog } from "../../events.ts";
import { canonicalJson } from "../../request.ts";
import type { CodeSubject } from "../../resolution-schema.ts";
import type { Run } from "../../tasks-cli.ts";
import { checkFreshness } from "./integration.ts";
import { defaultBranch } from "./workspace.ts";

/** The default branch an attempt is admitted against, and the guard that it and the checkout stay put until the claim. */
export interface Destination {
	branch: string;
	/** The destination tip when the guard opened. */
	before: string;
	current(): Promise<string>;
	/** Proves the tip moved from `before` only by tracker commits and the checkout is unchanged; returns the new tip. */
	fresh(before: string): Promise<string>;
}

export async function openDestination(i: {
	root: string;
	records: string;
	run: Run;
	env: Record<string, string>;
	signal: AbortSignal;
	subject: CodeSubject | null;
	log: EventLog;
}): Promise<Destination> {
	const { root, records, run } = i;
	const branch = await defaultBranch(root, run);
	const destinationRef = `refs/heads/${branch}`;
	const current = async () => {
		const r = await run(
			"git",
			[
				"--no-lazy-fetch",
				"--no-optional-locks",
				"--no-replace-objects",
				"-c",
				"core.fsmonitor=false",
				"rev-parse",
				"--verify",
				destinationRef,
			],
			root,
		);
		if (r.code !== 0) throw new Error("destination-unavailable");
		return r.out.trim();
	};
	const codeState = async () => {
		const paths = records === root ? [[".", ":(exclude)tasks"], ["tasks/.config.toml"]] : [["."]];
		const outputs: string[] = [];
		for (const args of paths.flatMap((path) => [
			["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--", ...path],
			["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...path],
		])) {
			const result = await run(
				"git",
				["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
				root,
			);
			if (result.code !== 0) throw new Error("destination-unavailable: cannot observe working tree");
			outputs.push(result.out);
		}
		// Status identifies untracked names, not their bytes. Observe raw paths and link targets without index/object writes.
		for (const path of paths) {
			const listed = await captureCommand(
				"git",
				[
					"--no-lazy-fetch",
					"--no-optional-locks",
					"--no-replace-objects",
					"-c",
					"core.fsmonitor=false",
					"ls-files",
					"--others",
					"--exclude-standard",
					"-z",
					"--",
					...path,
				],
				i.env,
				30_000,
				root,
				i.signal,
			);
			if (listed.code !== 0) throw new Error("destination-unavailable: cannot list untracked files");
			for (let offset = 0; offset < listed.rawOut.length; ) {
				const end = listed.rawOut.indexOf(0, offset);
				if (end <= offset) throw new Error("destination-unavailable: invalid untracked path list");
				const name = listed.rawOut.subarray(offset, end);
				offset = end + 1;
				const file = Buffer.concat([Buffer.from(`${root}/`), name]);
				const stat = lstatSync(file);
				let bytes: Buffer;
				if (stat.isSymbolicLink()) bytes = readlinkSync(file, { encoding: "buffer" });
				else {
					if (!stat.isFile()) throw new Error("destination-unavailable: unsupported untracked file type");
					const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
					try {
						const opened = fstatSync(fd);
						if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
							throw new Error("destination-unavailable: untracked file changed while opening");
						bytes = readFileSync(fd);
					} finally {
						closeSync(fd);
					}
				}
				outputs.push(
					canonicalJson({
						path: name.toString("hex"),
						type: stat.isSymbolicLink() ? "symlink" : "file",
						mode: stat.mode & 0o111,
						digest: createHash("sha256").update(bytes).digest("hex"),
					}),
				);
			}
		}
		return canonicalJson(outputs);
	};
	const beforeCode = await codeState();
	const before = await current();
	const fresh = async (from: string) => {
		const after = await current();
		const proof =
			from === after
				? { ok: true as const, value: { before: from, after, commits: [] } }
				: await checkFreshness({
						root,
						recordsRoot: records,
						trackerDir: join(records, "tasks"),
						before: from,
						after,
						subject: i.subject,
						run,
					});
		if (!proof.ok) throw new Error(proof.issues.map((issue) => `${issue.check}: ${issue.detail}`).join("; "));
		if ((await codeState()) !== beforeCode)
			throw new Error("destination-changed: substantive uncommitted changes during admission");
		if ((await current()) !== after) throw new Error("destination-changed: target moved during freshness check");
		i.log.append("admission-freshness", { proof: proof.value });
		return after;
	};
	return { branch, before, current, fresh };
}
