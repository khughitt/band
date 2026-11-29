import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

const snippet = "Read an indexed snapshot file by its relative read path.";
const name = "snapshot_read";
const parameters = {
	type: "object",
	additionalProperties: false,
	required: ["file_path"],
	properties: {
		file_path: { type: "string" },
		offset: { type: "integer", minimum: 1 },
		limit: { type: "integer", minimum: 1 },
	},
} as const;

type FileRead = {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	parameters: typeof parameters;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: { type: "text"; text: string }[]; details: Record<string, never> }>;
};
type Context = { getSystemPrompt: () => string; ui: { notify: (text: string, level: "info") => void } };
type Pi = {
	registerTool: (tool: FileRead) => void;
	on: (event: "session_start", handler: (event: unknown, ctx: Context) => void) => void;
	getActiveTools: () => string[];
};

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const uid = process.geteuid?.();

function checkedDirectory(path: string, sealed: boolean): void {
	const info = lstatSync(path);
	if (
		!info.isDirectory() ||
		(info.uid !== uid && info.uid !== 0) ||
		(sealed && (info.uid !== uid || (info.mode & 0o222) !== 0)) ||
		((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
	)
		throw new Error("snapshot has an unsafe directory");
}

function inspectAncestors(path: string): void {
	for (let at = path; ; at = dirname(at)) {
		checkedDirectory(at, false);
		if (dirname(at) === at) break;
	}
}

function bytes(path: string): Buffer {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const open = fstatSync(fd);
			const named = lstatSync(path);
			if (
				!open.isFile() ||
				open.nlink !== 1 ||
				open.uid !== uid ||
				(open.mode & 0o222) !== 0 ||
				open.ino !== named.ino ||
				open.dev !== named.dev
			)
				throw new Error("unsafe snapshot file identity");
			return readFileSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		throw new Error("snapshot file is unavailable or unsafe");
	}
}

function loadIndex(root: string | undefined, manifest: string | undefined): Map<string, string> {
	if (
		!root ||
		!manifest ||
		!isAbsolute(root) ||
		!isAbsolute(manifest) ||
		realpathSync(root) !== root ||
		realpathSync(manifest) !== manifest ||
		realpathSync(process.cwd()) !== root
	)
		throw new Error("snapshot root or manifest is missing or disagrees with the session");
	const distance = relative(root, manifest);
	if (distance !== ".." && !distance.startsWith("../"))
		throw new Error("snapshot manifest must be outside readable root");
	inspectAncestors(dirname(manifest));
	inspectAncestors(dirname(root));
	checkedDirectory(root, true);
	checkedDirectory(join(root, "files"), true);
	const index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(manifest))) as {
		schema?: unknown;
		tree?: unknown;
		entries?: { mode: string; readPath?: unknown; sha256?: unknown; blob?: unknown }[];
	};
	if (index.schema !== 1 || typeof index.tree !== "string" || !Array.isArray(index.entries))
		throw new Error("snapshot index has an invalid shape");
	const allow = new Map<string, string>();
	for (const entry of index.entries) {
		if (entry.mode === "160000" && entry.readPath === undefined) continue;
		if (
			typeof entry.blob !== "string" ||
			!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.blob) ||
			entry.readPath !== `files/${entry.blob}.data` ||
			typeof entry.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(entry.sha256)
		)
			throw new Error("snapshot index contains an invalid file");
		const file = entry.readPath as string;
		const existing = allow.get(file);
		if (existing !== undefined && existing !== entry.sha256) throw new Error("snapshot index conflicts");
		allow.set(file, entry.sha256);
	}
	return allow;
}

export default function snapshotRead(pi: Pi): void {
	const root = process.env.BAND_REVIEW_SNAPSHOT_ROOT;
	const manifest = process.env.BAND_REVIEW_SNAPSHOT_MANIFEST;
	const allow = loadIndex(root, manifest);
	if (!root) throw new Error("snapshot root is required");

	pi.registerTool({
		name,
		label: "Read snapshot file",
		description: "Read lines of an indexed snapshot file.",
		promptSnippet: snippet,
		promptGuidelines: ["Use the snapshot index and cite the logical repository path."],
		parameters,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			signal?.throwIfAborted();
			if (
				!params ||
				typeof params !== "object" ||
				Array.isArray(params) ||
				Object.keys(params).some((key) => !Object.hasOwn(parameters.properties, key))
			)
				throw new Error("snapshot read needs a closed parameter object");
			const { file_path, offset = 1, limit = 2000 } = params as Record<string, unknown>;
			const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
			if (!positive(offset)) throw new Error("snapshot line offset must be a positive integer");
			if (!positive(limit)) throw new Error("snapshot line limit must be a positive integer");
			const expected = typeof file_path === "string" ? allow.get(file_path) : undefined;
			if (!expected || typeof file_path !== "string") throw new Error("file path is not indexed");
			checkedDirectory(root, true);
			checkedDirectory(join(root, "files"), true);
			const raw = bytes(join(root, file_path));
			if (hash(raw) !== expected) throw new Error("snapshot file content changed");
			let text: string;
			try {
				text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
				if (text.includes("\0")) throw new Error("binary data");
			} catch {
				throw new Error("unsupported text in snapshot file");
			}
			const lines = text.split("\n");
			if (text.endsWith("\n")) lines.pop();
			return {
				content: [{ type: "text", text: lines.slice(offset - 1, offset - 1 + Math.min(limit, 2000)).join("\n") }],
				details: {},
			};
		},
	});
	pi.on("session_start", (_event, ctx) => {
		const promptVisible = ctx.getSystemPrompt().includes(snippet);
		ctx.ui.notify(JSON.stringify({ kind: "band-snapshot-tools", tools: pi.getActiveTools(), promptVisible }), "info");
	});
}
