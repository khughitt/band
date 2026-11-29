import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	createWriteStream,
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { captureCommand } from "../capture.ts";
import { canonicalJson } from "../request.ts";
import type { Checked } from "./qualification.ts";
import { requireTrustedReviewDirectory } from "./review-storage.ts";

export type Snapshot = { root: string; manifestPath: string; digest: string; indexText: string };
export type Packet = {
	bytes: Buffer;
	digest: string;
	rubricDigest: string;
	profileDigest: string | null;
	snapshot: Snapshot;
};

type TreeEntry = { mode: string; oid: string };
type Readable = { blob: string; sha256: string; readPath: string };
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const ordinary = (mode: string) => ["100644", "100755"].includes(mode);
const inside = (root: string, path: string) => {
	const distance = relative(root, path);
	return !distance || (!isAbsolute(distance) && distance !== ".." && !distance.startsWith("../"));
};

export function requireSealedReviewSnapshot(snapshot: Snapshot): void {
	requireTrustedReviewDirectory(dirname(snapshot.root));
	for (const directory of [snapshot.root, join(snapshot.root, "files")]) {
		const info = lstatSync(directory);
		if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o222) !== 0)
			throw new Error("snapshot data directory is not sealed");
	}
	const manifest = lstatSync(snapshot.manifestPath);
	if (
		!manifest.isFile() ||
		manifest.nlink !== 1 ||
		manifest.uid !== process.geteuid?.() ||
		(manifest.mode & 0o222) !== 0 ||
		digest(readFileSync(snapshot.manifestPath)) !== snapshot.digest
	)
		throw new Error("snapshot manifest is not sealed or differs from its pin");
}

const gitEnv = { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LANG: "C.UTF-8" };
const gitArgs = (source: string, ...args: string[]) => [
	"--no-lazy-fetch",
	"--no-replace-objects",
	"--no-optional-locks",
	"-C",
	source,
	...args,
];
const gitTimeout = 30_000;

async function streamBlob(
	source: string,
	oid: string,
	size: number,
	signal: AbortSignal,
	path?: string,
): Promise<{ sha256: string; linkBytes: Buffer }> {
	const object = createHash(oid.length === 40 ? "sha1" : "sha256")
		.update("blob ")
		.update(String(size))
		.update("\0");
	const data = createHash("sha256");
	const chunks: Buffer[] = [];
	let length = 0;
	const check = new Transform({
		transform(chunk: Buffer, _encoding, next) {
			length += chunk.length;
			if (length > size) return next(new Error("Git blob exceeds its advertised size"));
			object.update(chunk);
			data.update(chunk);
			next(null, chunk);
		},
	});
	const abort = AbortSignal.any([signal, AbortSignal.timeout(gitTimeout)]);
	abort.throwIfAborted();
	const child = spawn("/usr/bin/git", gitArgs(source, "cat-file", "blob", oid), {
		env: gitEnv,
		cwd: source,
		stdio: ["ignore", "pipe", "ignore"],
		signal: abort,
		killSignal: "SIGKILL",
	});
	const exited = new Promise<boolean>((resolve) => {
		child.once("error", () => {});
		child.once("close", (code) => resolve(code === 0));
	});
	const output = path
		? createWriteStream(path, { flags: "wx", mode: 0o400 })
		: new Writable({
				write(chunk: Buffer, _encoding, next) {
					chunks.push(chunk);
					next();
				},
			});
	try {
		await pipeline(child.stdout, check, output, { signal: abort });
	} catch (error) {
		child.kill("SIGKILL");
		await exited;
		throw error;
	}
	if (!(await exited) || length !== size || object.digest("hex") !== oid)
		throw new Error("Git blob differs from its captured object id");
	return { sha256: data.digest("hex"), linkBytes: Buffer.concat(chunks) };
}

function treeEntries(bytes: Buffer, width: number): Map<string, TreeEntry> {
	const names = utf8.decode(bytes).split("\0");
	if (names.pop() !== "") throw new Error("Git tree enumeration was truncated");
	const entries = new Map<string, TreeEntry>();
	for (const line of names) {
		const match = /^(040000|100644|100755|120000|160000) (tree|blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(line);
		if (!match) throw new Error("unrepresentable Git tree entry");
		const [, mode, type, oid, path] = match;
		const expected = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
		if (
			type !== expected ||
			oid.length !== width ||
			entries.has(path) ||
			path.includes("\\") ||
			path.split("/").some((part) => part === "" || part === "." || part === "..")
		)
			throw new Error("ambiguous Git path or object");
		entries.set(path, { mode, oid });
	}
	return entries;
}

async function resolveLink(
	linkPath: string,
	tree: Map<string, TreeEntry>,
	readBlob: (oid: string) => Promise<Buffer>,
): Promise<{ target: string; blob: string }> {
	let path = linkPath;
	const seen = new Set<string>();
	let original = "";
	while (true) {
		if (seen.has(path)) throw new Error("cyclic file link in Git tree");
		seen.add(path);
		const entry = tree.get(path);
		if (!entry) throw new Error("dangling file link in Git tree");
		if (ordinary(entry.mode)) return { target: original, blob: entry.oid };
		if (entry.mode !== "120000") throw new Error("file link does not resolve to an ordinary blob");
		const target = utf8.decode(await readBlob(entry.oid));
		if (!target || target.startsWith("/") || target.endsWith("/") || target.includes("\0") || target.includes("\\"))
			throw new Error("invalid file link target");
		if (seen.size === 1) original = target;
		const parent = posix.dirname(path);
		const parts = parent === "." ? [] : parent.split("/");
		const steps = target.split("/");
		for (let n = 0; n < steps.length; n++) {
			const part = steps[n];
			if (part === "..") {
				if (!parts.pop()) throw new Error("file link escapes Git tree");
			} else if (part && part !== ".") {
				parts.push(part);
				if (n < steps.length - 1 && tree.get(parts.join("/"))?.mode !== "040000")
					throw new Error("file link crosses a non-directory in Git tree");
			}
		}
		path = parts.join("/");
	}
}

/** Copy only objects from the captured tree. Logical paths never become paths on disk. */
export async function prepareReviewSnapshot(
	repo: string,
	tree: string,
	outputDir: string,
	signal: AbortSignal,
): Promise<Checked<Snapshot>> {
	let cleanup: (() => void) | undefined;
	try {
		if (!isAbsolute(repo) || !isAbsolute(outputDir) || !oidPattern.test(tree))
			throw new Error("snapshot requires a full Git tree id and absolute controller paths");
		const source = realpathSync(repo);
		requireTrustedReviewDirectory(outputDir);
		const destination = outputDir;
		if (inside(source, destination)) throw new Error("review data must be outside its source checkout");
		const git = async (...args: string[]) => {
			signal.throwIfAborted();
			const result = await captureCommand("/usr/bin/git", gitArgs(source, ...args), gitEnv, gitTimeout, source, signal);
			if (result.code !== 0 || result.timedOut) throw new Error("pinned Git object could not be read");
			return result.rawOut;
		};
		if ((await git("cat-file", "-t", tree)).toString().trim() !== "tree")
			throw new Error("snapshot input must name a Git tree");
		const entries = treeEntries(await git("ls-tree", "-rzt", "--full-tree", tree), tree.length);
		const blobSize = async (oid: string) => {
			const text = (await git("cat-file", "-s", oid)).toString().trim();
			const size = Number(text);
			if (!/^\d+$/.test(text) || !Number.isSafeInteger(size)) throw new Error("invalid Git blob size");
			return size;
		};
		const readLink = async (oid: string) => {
			const size = await blobSize(oid);
			if (size > 4096) throw new Error("Git link target exceeds the supported path bound");
			return (await streamBlob(source, oid, size, signal)).linkBytes;
		};
		const root = join(destination, "review-data");
		const files = join(root, "files");
		const manifestPath = join(destination, "review-snapshot.json");
		const stagedIndex = join(destination, "review-snapshot.partial");
		mkdirSync(root, { mode: 0o700 });
		let filesCreated = false;
		let indexCreated = false;
		cleanup = () => {
			if (filesCreated) chmodSync(files, 0o700);
			chmodSync(root, 0o700);
			rmSync(root, { recursive: true });
			if (indexCreated) rmSync(stagedIndex);
		};
		mkdirSync(files, { mode: 0o700 });
		filesCreated = true;
		const data = new Map<string, Readable>();
		const materialize = async (blob: string) => {
			const cached = data.get(blob);
			if (cached) return cached;
			const readPath = `files/${blob}.data`;
			const { sha256 } = await streamBlob(source, blob, await blobSize(blob), signal, join(root, readPath));
			const entry = { blob, readPath, sha256 };
			data.set(blob, entry);
			return entry;
		};
		const sorted = [...entries.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
		const index = [];
		for (const path of sorted) {
			const { mode, oid } = entries.get(path) as TreeEntry;
			if (mode === "040000") continue;
			if (mode === "160000") index.push({ path, mode, commit: oid });
			else if (mode === "120000") {
				const { target, blob } = await resolveLink(path, entries, readLink);
				index.push({ path, mode, target, ...(await materialize(blob)) });
			} else index.push({ path, mode, ...(await materialize(oid)) });
		}
		signal.throwIfAborted();
		const indexText = canonicalJson({ schema: 1, tree, entries: index });
		writeFileSync(stagedIndex, indexText, { flag: "wx", mode: 0o400 });
		indexCreated = true;
		chmodSync(files, 0o500);
		chmodSync(root, 0o500);
		const snapshot = { root, manifestPath, digest: digest(indexText), indexText };
		requireTrustedReviewDirectory(destination);
		linkSync(stagedIndex, manifestPath);
		rmSync(stagedIndex);
		cleanup = undefined;
		return { ok: true, value: snapshot };
	} catch (error) {
		const detail = error instanceof Error ? error.message : "snapshot is unavailable";
		try {
			cleanup?.();
		} catch {
			return { ok: false, check: "review-snapshot-refused", detail: `${detail}; partial snapshot cleanup failed` };
		}
		return { ok: false, check: "review-snapshot-refused", detail };
	}
}
