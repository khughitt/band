import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Slot } from "../admission/index.ts";
import { syncDirectoryEntries } from "../attempts.ts";
import { requireTrustedReviewDirectory } from "../runtime/review-storage.ts";
import { requireArtifact, sha256 } from "./input.ts";

export function artifactAttempts(stateRoot: string): string {
	const path = join(stateRoot, "artifact-attempts");
	mkdirSync(path, { recursive: true, mode: 0o700 });
	requireTrustedReviewDirectory(path);
	return path;
}

function outputPath(stateRoot: string, attempt: string, slot: Slot) {
	return join(stateRoot, "artifact-attempts", attempt, `${slot}.output`);
}

export function sealOutput(stateRoot: string, attempt: string, slot: Slot, bytes: Buffer): string {
	const path = outputPath(stateRoot, attempt, slot);
	requireTrustedReviewDirectory(dirname(path));
	writeFileSync(path, bytes, { flag: "wx", mode: 0o400, flush: true });
	syncDirectoryEntries(dirname(path));
	return sha256(bytes);
}

export function readOutput(stateRoot: string, attempt: string, slot: Slot, digest: string): Buffer {
	const path = outputPath(stateRoot, attempt, slot);
	requireTrustedReviewDirectory(dirname(path));
	const stat = lstatSync(path);
	requireArtifact(
		stat.isFile() &&
			stat.uid === process.geteuid?.() &&
			stat.nlink === 1 &&
			stat.size <= 1024 * 1024 &&
			(stat.mode & 0o222) === 0,
		"artifact review output is not sealed",
	);
	const bytes = readFileSync(path);
	requireArtifact(sha256(bytes) === digest, "artifact review output differs from the journal");
	return bytes;
}
