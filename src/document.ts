/** Attempt-owned documents: sealed once, then read only as regular files inside their directory. */
import { createHash } from "node:crypto";
import {
	constants,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DocumentSubject } from "./resolution-schema.ts";
import type { SourceId } from "./resolution.ts";

/** What every attempt-owned document states about where it came from: its format, attempt, request and input. */
export interface DocumentEnvelope {
	schema: 1;
	format: string;
	attempt: string;
	project: string;
	request: { ref: string; id: string | null };
	inputDigest: string;
	round?: 1 | 2;
	previousDigest?: string;
	previousReviewDigest?: string;
}

export type RevisionEnvelopeExpectation =
	| { round: 1 }
	| { round: 2; previousDigest: string; previousReviewDigest: string };

export interface ReadDocumentOptions {
	requestId?: string | null;
	revision?: RevisionEnvelopeExpectation;
}

/** The bytes of `path`, refused unless it is a regular file directly inside `dir`, reached without a symlink. */
export function ownedBytes(path: string, dir: string): Buffer {
	if (
		lstatSync(dir).isSymbolicLink() ||
		dirname(resolve(path)) !== resolve(dir) ||
		dirname(realpathSync(path)) !== realpathSync(dir)
	)
		throw new Error("evidence locator escapes attempt directory");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		if (!fstatSync(fd).isFile() || dirname(realpathSync(`/proc/self/fd/${fd}`)) !== realpathSync(dir))
			throw new Error("evidence is not an owned regular file");
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function parseUtf8Object(bytes: Buffer, label: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new Error(`${label} is not UTF-8 JSON`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`${label} is not a JSON object`);
	return parsed as Record<string, unknown>;
}

function documentFileName(revision: RevisionEnvelopeExpectation | undefined): string {
	if (revision === undefined) return "proposal.json";
	if (revision.round === 1) return "proposal-1.json";
	if (revision.round === 2) return "proposal-2.json";
	throw new Error("invalid revision document round");
}

/**
 * The frozen input and document a subject names, read as owned regular files of `dir` and checked against the
 * subject's digests and the envelope's identity. Content beyond the envelope is the format's own module to read.
 */
export function readDocument(
	dir: string,
	subject: DocumentSubject,
	source: SourceId,
	options: ReadDocumentOptions = {},
): { input: Buffer; document: Buffer } {
	const fileName = documentFileName(options.revision);
	const input = ownedBytes(join(dir, "input.json"), dir);
	const document = ownedBytes(join(dir, fileName), dir);
	if (sha256(input) !== subject.inputDigest) throw new Error("frozen input differs from its subject digest");
	if (sha256(document) !== subject.digest) throw new Error("document differs from its subject digest");
	const e = parseUtf8Object(document, "document");
	const request = e.request as { ref?: unknown; id?: unknown } | null | undefined;
	if (
		e.schema !== 1 ||
		e.format !== subject.format ||
		e.attempt !== subject.attempt ||
		e.inputDigest !== subject.inputDigest ||
		e.project !== source.project ||
		request?.ref !== source.ref ||
		(request?.id !== null && typeof request?.id !== "string")
	)
		throw new Error("document envelope differs from its subject or source");
	if (options.requestId !== undefined && request?.id !== options.requestId)
		throw new Error("document envelope request id differs from attempt request");
	if (options.revision !== undefined || options.requestId !== undefined) {
		const inp = parseUtf8Object(input, "frozen input");
		const inpReq = inp.request as { ref?: unknown; id?: unknown } | null | undefined;
		if (inp.project !== source.project || inpReq?.ref !== source.ref || inpReq?.id !== request?.id)
			throw new Error("frozen input identity differs from document or source");
	}
	if (options.revision === undefined) {
		if (e.round !== undefined || e.previousDigest !== undefined || e.previousReviewDigest !== undefined)
			throw new Error("single-pass document cannot carry revision lineage fields");
	} else if (options.revision.round === 1) {
		if (e.round !== 1 || e.previousDigest !== undefined || e.previousReviewDigest !== undefined)
			throw new Error("round-1 document envelope has invalid round or lineage fields");
	} else if (
		e.round !== 2 ||
		e.previousDigest !== options.revision.previousDigest ||
		e.previousReviewDigest !== options.revision.previousReviewDigest
	) {
		throw new Error("round-2 document envelope differs from its predecessor lineage");
	}
	return { input, document };
}

/** Creates `dir/name` exclusively as mode 0400, flushes it and its directory, and returns its SHA-256. */
export function sealFile(dir: string, name: string, bytes: Buffer): string {
	const fd = openSync(join(dir, name), "wx", 0o400);
	try {
		let offset = 0;
		while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	const d = openSync(dir, "r");
	try {
		fsyncSync(d);
	} finally {
		closeSync(d);
	}
	return createHash("sha256").update(bytes).digest("hex");
}
