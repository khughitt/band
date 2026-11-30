import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { type PiTranscript, asObject } from "./transcript.ts";

const guideNames = new Set(["AGENTS.md", "CLAUDE.md", "SKILL.md"]);

export function measureInstructionReads(
	trace: PiTranscript,
	full: Buffer,
	options: { resolveSymlinks?: boolean } = {},
) {
	const files = new Map<string, number>();
	const bash = new Set<string>();
	const fullText = full.toString("utf8");
	let namedReads = 0;
	let ambiguousShellCalls = 0;
	let fullRedeliveries = 0;
	for (const entry of trace.entries) {
		if (entry.type !== "message") continue;
		const message = asObject(entry.message);
		if (!Array.isArray(message?.content)) continue;
		if (
			message.role === "toolResult" &&
			typeof message.toolCallId === "string" &&
			message.content.some((block) => {
				const b = asObject(block);
				return b?.type === "text" && typeof b.text === "string" && fullText.length > 0 && b.text.includes(fullText);
			})
		) {
			fullRedeliveries++;
		}
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			const tool = asObject(block);
			if (tool?.type !== "toolCall") continue;
			const args = asObject(tool.arguments);
			let path = tool.name === "read" && typeof args?.path === "string" ? args.path : null;
			if (tool.name === "bash" && typeof args?.command === "string") {
				if (typeof tool.id === "string") bash.add(tool.id);
				const direct = /^cat\s+(?:--\s+)?(?:"([^"$`\\]+)"|'([^']+)'|([^\s;&|<>()$`*?\[\]\\]+))\s*$/.exec(args.command);
				path = direct ? (direct[1] ?? direct[2] ?? direct[3]) : null;
				if (!path) ambiguousShellCalls++;
			}
			if (!path || !trace.cwd || !guideNames.has(basename(path))) continue;
			const absolute = resolve(trace.cwd, path);
			let key = absolute;
			// Controller RPC observations refer to names at execution time. Do not resolve
			// through symlinks the worker could have changed since the call.
			if (options.resolveSymlinks !== false) {
				try {
					key = realpathSync(absolute);
				} catch {}
			}
			files.set(key, (files.get(key) ?? 0) + 1);
			namedReads++;
		}
	}
	return {
		files: Object.fromEntries(files),
		namedReads,
		repeatedReads: namedReads - files.size,
		shellCalls: bash.size,
		fullRedeliveries,
		ambiguousShellCalls,
		detail: trace.problem,
	};
}
