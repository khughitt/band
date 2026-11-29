/** Supervised Tasks writer identity and the result of one fenced publication. */
import { createHash } from "node:crypto";
import {
	constants,
	chmodSync,
	closeSync,
	copyFileSync,
	fstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { captureCommand } from "./capture.ts";
import { which } from "./environment.ts";
import type { LockHandle } from "./lock.ts";
import { canonicalJson } from "./request.ts";

export const capability = "--claim-fence-v1";
export type ClaimBasis = { record: string; digest: string };
export function claimBasis(path: string): ClaimBasis {
	const record = realpathSync(path);
	return { record, digest: createHash("sha256").update(readFileSync(record)).digest("hex") };
}

type Invocation = { bin: string; cwd: string; env: Record<string, string>; timeoutMs: number };
export type QualifiedWriter = { executable: string; sha256: string; assertCurrent(): void; close(): void };

function version(path: string): string {
	const s = statSync(path, { bigint: true });
	return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

function binaryDigest(fd: number): string {
	const hash = createHash("sha256");
	const bytes = Buffer.alloc(128 * 1024);
	let offset = 0;
	while (true) {
		const count = readSync(fd, bytes, 0, bytes.length, offset);
		if (count === 0) break;
		hash.update(bytes.subarray(0, count));
		offset += count;
	}
	return hash.digest("hex");
}

export async function qualifyClaimWriter(i: Invocation): Promise<QualifiedWriter> {
	const path = isAbsolute(i.bin) ? i.bin : which(i.bin, i.env.PATH ?? "");
	const before = version(path);
	const assertCurrent = () => {
		if (version(path) !== before) throw Error("fenced Tasks executable changed since qualification");
	};
	// Both invocations execute the same private, read-only inode, even if the
	// installed path is replaced or rewritten between the probe and the claim.
	const dir = mkdtempSync(join(tmpdir(), "band-tasks-"));
	let fd: number;
	try {
		const image = join(dir, "tasks");
		copyFileSync(path, image, constants.COPYFILE_FICLONE);
		chmodSync(image, 0o500);
		fd = openSync(image, "r");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	try {
		const executable = `/proc/${process.pid}/fd/${fd}`;
		const head = Buffer.alloc(4);
		if (readSync(fd, head, 0, 4, 0) !== 4 || head.toString("hex") !== "7f454c46")
			throw Error("claim fence requires the native Tasks executable");
		const probe = await captureCommand(executable, ["start", "--help"], i.env, i.timeoutMs, i.cwd);
		if (probe.code !== 0 || !/^\s*--claim-fence-v1\s+</m.test(probe.out))
			throw Error("Tasks does not advertise the v1 supervised claim fence");
		assertCurrent();
		return { executable, sha256: binaryDigest(fd), assertCurrent, close: () => closeSync(fd) };
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

export type ClaimPublication =
	| { outcome: "committed"; commit: string }
	| { outcome: "unknown" }
	| { outcome: "refused"; detail: string };

export async function fencedStart(
	i: Invocation,
	id: string,
	lock: LockHandle,
	basis: ClaimBasis,
	writer: QualifiedWriter,
): Promise<ClaimPublication> {
	writer.assertCurrent();
	const session = i.env.TASKS_SESSION;
	if (!session) throw Error("fenced Tasks start requires an attempt session");
	const { binding, result } = lock.withDescriptor((fd) => {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		const binding = {
			task: id,
			session,
			record: basis.record,
			before_sha256: basis.digest,
			dev: String(dev),
			ino: String(ino),
		};
		return {
			binding,
			result: captureCommand(
				writer.executable,
				["start", id, capability, JSON.stringify(binding)],
				{ ...i.env, TASKS_FORMAT: "json" },
				i.timeoutMs,
				i.cwd,
				undefined,
				fd,
			),
		};
	});
	const { code, out, err } = await result;
	try {
		if (code === 1) {
			const refusal = JSON.parse(err).error;
			if (refusal?.kind === "claim_fence_refused" && typeof refusal.detail === "string")
				return { outcome: "refused", detail: refusal.detail };
		}
		if (code === 0) {
			const receipt = JSON.parse(out);
			const p = receipt.claim_fence_v1;
			if (
				receipt.id === id &&
				Array.isArray(receipt.warnings) &&
				receipt.warnings.length === 0 &&
				p?.outcome === "committed" &&
				canonicalJson(p.binding) === canonicalJson(binding) &&
				typeof p.commit === "string" &&
				/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.commit)
			)
				return { outcome: "committed", commit: p.commit };
		}
	} catch {
		// Missing or incomplete control output cannot settle a source mutation.
	}
	return { outcome: "unknown" };
}
