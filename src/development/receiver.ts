import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureCommand } from "../capture.ts";

const BASE_REF = "refs/heads/base";
export const DEVELOPMENT_REF = "refs/heads/development";
const HEADER_BYTES = 1024 * 1024;

function checkHeader(bundle: Buffer, format: string, oid: string, ref: string, prerequisite?: string) {
	const end = bundle.subarray(0, HEADER_BYTES).indexOf("\n\n");
	if (end < 0) throw new Error("bundle header is missing or too large");
	const [version, ...entries] = bundle.subarray(0, end).toString("latin1").split("\n");
	const hasFormat = version === "# v3 git bundle" && entries[0] === `@object-format=${format}`;
	if (hasFormat) entries.shift();
	if (!hasFormat && (format !== "sha1" || (version !== "# v2 git bundle" && version !== "# v3 git bundle")))
		throw new Error("bundle does not have the selected Git object format");
	if (prerequisite && !entries.shift()?.startsWith(`-${prerequisite} `))
		throw new Error("candidate bundle must list the pinned base as its only prerequisite");
	if (entries.length !== 1 || entries[0] !== `${oid} ${ref}`)
		throw new Error("bundle must advertise exactly the expected object and ref");
}

export async function reconstructCandidate(
	attemptDir: string,
	input: { base: string; tip: string; baseBundle: Buffer; candidateBundle: Buffer },
	signal?: AbortSignal,
): Promise<void> {
	const { base, tip, baseBundle, candidateBundle } = input;
	const format = base.length === 40 ? "sha1" : "sha256";
	checkHeader(baseBundle, format, base, BASE_REF);
	checkHeader(candidateBundle, format, tip, DEVELOPMENT_REF, base);
	const until = performance.now() + 30_000;
	const directory = mkdtempSync(join(attemptDir, ".receiver-"));
	try {
		const home = join(directory, "home");
		const receiver = join(directory, "repo");
		const basePath = join(directory, "base.bundle");
		const candidatePath = join(directory, "candidate.bundle");
		mkdirSync(home, { mode: 0o700 });
		writeFileSync(basePath, baseBundle, { flag: "wx", mode: 0o600 });
		writeFileSync(candidatePath, candidateBundle, { flag: "wx", mode: 0o600 });
		const env = {
			PATH: "/usr/bin:/bin",
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			LC_ALL: "C",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_CEILING_DIRECTORIES: attemptDir,
		};
		const runGit = async (args: string[]) => {
			signal?.throwIfAborted();
			const remaining = Math.floor(until - performance.now());
			if (remaining <= 0) throw new Error("candidate reconstruction timed out");
			const result = await captureCommand("/usr/bin/git", args, env, remaining, directory, signal);
			if (result.code !== 0) throw new Error(`receiver Git failed: ${result.err.trim().slice(0, 512) || args[0]}`);
			return result.out.trim();
		};
		await runGit(["init", "--bare", "--template=", `--object-format=${format}`, receiver]);
		const git = (...args: string[]) =>
			runGit([`--git-dir=${receiver}`, "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...args]);
		if ((await git("rev-parse", "--absolute-git-dir", "--is-bare-repository")) !== `${receiver}\ntrue`)
			throw new Error("candidate receiver is not the private bare repository");
		for (const [file, ref] of [
			[basePath, BASE_REF],
			[candidatePath, DEVELOPMENT_REF],
		]) {
			await git("bundle", "verify", file);
			await git(
				"-c",
				"fetch.fsckObjects=true",
				"fetch",
				"--no-auto-maintenance",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-write-fetch-head",
				file,
				`${ref}:${ref}`,
			);
		}
		await git("fsck", "--strict", "--full");
		if (
			(await git("rev-parse", "--verify", `${BASE_REF}^{commit}`)) !== base ||
			(await git("rev-parse", "--verify", `${DEVELOPMENT_REF}^{commit}`)) !== tip ||
			base === tip
		)
			throw new Error("receiver ref did not reconstruct the exact candidate");
		await git("merge-base", "--is-ancestor", base, tip);
		signal?.throwIfAborted();
	} finally {
		rmSync(directory, { recursive: true });
	}
}
