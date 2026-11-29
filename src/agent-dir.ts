import { createHash } from "node:crypto";
import {
	constants,
	type BigIntStats,
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Credential } from "./config.ts";
import { assertCredentialEnv } from "./environment.ts";
import { type ProviderRef, readProviderDefinition } from "./provider.ts";

export interface ContextFile {
	path: string;
	digest: string | null;
	source: "copied" | "session";
}

const CONFIG_NAMES = ["models.json", "auth.json"] as const;
type ConfigName = (typeof CONFIG_NAMES)[number];

/**
 * One provider configuration file as observed (docs/attempt-record.md#provider-configuration): its identity, that it is gone, that something other
 * than a regular file stands at its path (`notFile` names the kind), or that it could not be read.
 */
export type ConfigFileState =
	| { name: ConfigName; sha256: string; ino: string; ctimeNs: string }
	| { name: ConfigName; missing: true }
	| { name: ConfigName; notFile: string }
	| { name: ConfigName; unreadable: string };
/** Always both files, in the order models.json, auth.json. */
export type ProviderConfig = ConfigFileState[];

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/**
 * Reads the policy's credential file into the one env var it names; refuses a reserved name, a missing or an empty file.
 * An explicit no-secret credential has no file: nothing is opened and no variable is set.
 */
export function readCredentialEnv(credential: Credential): Record<string, string> {
	if ("mode" in credential) return {};
	assertCredentialEnv(credential.env);
	if (!existsSync(credential.file))
		throw new Error(`credential file ${credential.file} for ${credential.env} does not exist`);
	let key: string;
	try {
		key = readFileSync(credential.file, "utf8").trim();
	} catch (error) {
		throw new Error(`credential file ${credential.file} for ${credential.env}: ${(error as Error).message}`);
	}
	if (!key) throw new Error(`credential file ${credential.file} for ${credential.env} is empty`);
	return { [credential.env]: key };
}

/**
 * A per-attempt pi agent directory: instructions copied (a link would let a write reach the live file); docs/attempts.md#worker-session.
 * models.json holds only the granted provider (or none) and auth.json is empty; both are seeded read-only and
 * observed, so a change during the session can be detected afterwards (docs/attempt-record.md#provider-configuration).
 */
export function prepareAgentDir(
	dir: string,
	o: { globalInstructions: string | null; credential: Credential; provider: ProviderRef | null },
): { contextFiles: ContextFile[]; credentialEnv: Record<string, string>; providerConfig: ProviderConfig } {
	const credentialEnv = readCredentialEnv(o.credential);
	const providers = o.provider ? { [o.provider.id]: readProviderDefinition(o.provider) } : {};
	mkdirSync(dir, { recursive: true });
	const contextFiles: ContextFile[] = [];
	if (o.globalInstructions) {
		const text = readFileSync(o.globalInstructions);
		const to = join(dir, "AGENTS.md");
		writeFileSync(to, text);
		contextFiles.push({ path: to, digest: digest(text), source: "copied" });
	}
	const seeds: Record<ConfigName, string> = { "models.json": JSON.stringify({ providers }), "auth.json": "{}" };
	for (const name of CONFIG_NAMES) writeFileSync(join(dir, name), seeds[name], { flag: "wx" });
	for (const name of CONFIG_NAMES) chmodSync(join(dir, name), 0o444);
	return { contextFiles, credentialEnv, providerConfig: observeProviderConfig(dir) };
}

/**
 * The identity of the agent directory's models.json and auth.json now. A worker may leave anything at these paths,
 * so this neither follows a symlink nor blocks on a FIFO, and reports what it cannot read instead of throwing.
 */
export function observeProviderConfig(dir: string): ProviderConfig {
	return CONFIG_NAMES.map((name) => observeFile(name, join(dir, name)));
}

function observeFile(name: ConfigName, path: string): ConfigFileState {
	const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
	let st: BigIntStats;
	try {
		st = lstatSync(path, { bigint: true });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { name, missing: true };
		return { name, unreadable: errorCode(e) };
	}
	if (!st.isFile()) return { name, notFile: fileKind(st) };
	let fd: number;
	try {
		// The path can change between lstat and open: refuse a symlink and never wait on a FIFO's writer.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (e) {
		return { name, unreadable: errorCode(e) };
	}
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile()) return { name, notFile: fileKind(opened) };
		return {
			name,
			sha256: digest(readFileSync(fd)),
			ino: opened.ino.toString(),
			ctimeNs: opened.ctimeNs.toString(),
		};
	} catch (e) {
		return { name, unreadable: errorCode(e) };
	} finally {
		closeSync(fd);
	}
}

function fileKind(st: BigIntStats): string {
	if (st.isDirectory()) return "directory";
	if (st.isSymbolicLink()) return "symlink";
	if (st.isFIFO()) return "fifo";
	if (st.isSocket()) return "socket";
	if (st.isBlockDevice()) return "block device";
	if (st.isCharacterDevice()) return "character device";
	return "unknown";
}

/**
 * One entry per changed file, naming its first difference: gone, not a regular file, unreadable, bytes, inode, then
 * ctime. band only ever leaves regular, readable files, so a non-regular or unreadable one is always a change.
 */
export function providerConfigChanges(before: ProviderConfig, after: ProviderConfig): string[] {
	const changes: string[] = [];
	for (const name of CONFIG_NAMES) {
		const a = stateOf(before, name);
		const b = stateOf(after, name);
		if ("missing" in b) {
			if (!("missing" in a)) changes.push(`${name}: missing`);
		} else if ("notFile" in b) changes.push(`${name}: not a regular file (${b.notFile})`);
		else if ("unreadable" in b) changes.push(`${name}: unreadable (${b.unreadable})`);
		else if (!("sha256" in a) || a.sha256 !== b.sha256) changes.push(`${name}: bytes changed`);
		else if (a.ino !== b.ino) changes.push(`${name}: replaced (inode changed)`);
		else if (a.ctimeNs !== b.ctimeNs) changes.push(`${name}: rewritten (ctime changed)`);
	}
	return changes;
}

function stateOf(config: ProviderConfig, name: ConfigName): ConfigFileState {
	const state = config.find((s) => s.name === name);
	if (!state) throw new Error(`provider configuration has no ${name}`);
	return state;
}

/** pi 1.1.0 persists the initial prompt only at the first request (session-format.md). */
export function sessionContext(path: string | null): {
	status: "recorded" | "no-system-message" | "unavailable";
	files: ContextFile[];
	detail?: string;
} {
	if (typeof path !== "string" || !path)
		return { status: "unavailable", files: [], detail: "pi did not report a session file" };
	try {
		const lines = readFileSync(path, "utf8").split("\n");
		for (const [i, line] of lines.entries()) {
			if (!line.trim()) continue;
			let entry: { type?: string; message?: { role?: string; sections?: { project_context?: unknown } } } | null;
			try {
				entry = JSON.parse(line);
			} catch {
				throw new Error(`session line ${i + 1}: malformed JSON`);
			}
			if (!entry || typeof entry !== "object" || Array.isArray(entry))
				throw new Error(`session line ${i + 1}: invalid record`);
			if (entry.type !== "message" || entry.message?.role !== "system") continue;
			const sections = entry.message.sections;
			if (!sections || typeof sections !== "object" || Array.isArray(sections))
				throw new Error("system message has invalid sections");
			const section = sections.project_context;
			if (section === undefined) return { status: "recorded", files: [] };
			if (typeof section !== "string") throw new Error("system message has invalid project_context");
			// shortcut: pi's raw wrappers are ambiguous if instruction text imitates file wrappers; use structured metadata when pi exposes it.
			const matches = [
				...section.matchAll(/<project_instructions path="([^\n]+)">\n([\s\S]*?)\n<\/project_instructions>/g),
			];
			if (
				`<project_context>\nProject-specific instructions and guidelines:\n\n${matches.map((m) => m[0]).join("\n\n")}\n</project_context>` !==
					section ||
				!matches.length
			)
				throw new Error("system message has malformed project_context wrappers");
			return {
				status: "recorded",
				files: matches.map((m) => ({ path: m[1], digest: digest(m[2]), source: "session" })),
			};
		}
		return { status: "no-system-message", files: [], detail: "no persisted system message" };
	} catch (error) {
		return { status: "unavailable", files: [], detail: (error as Error).message };
	}
}
