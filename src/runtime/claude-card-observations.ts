import { canonicalJson } from "../request.ts";

type Fields = Record<string, unknown>;
type ReadOutcome = "unattempted" | "unknown" | "returned" | "error";

function object(value: unknown): Fields | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
}

export function observeClaudeCard(paths: Record<string, string>) {
	const reads = Object.fromEntries(Object.values(paths).map((name): [string, ReadOutcome] => [name, "unattempted"]));
	const calls = new Map<string, { path: string; name?: string; result?: string }>();
	return {
		record(record: Fields): boolean {
			if (record.type !== "assistant" && record.type !== "user") return true;
			const content = object(record.message)?.content;
			if (!Array.isArray(content)) return true;
			for (const item of content) {
				const block = object(item);
				if (record.type === "assistant" && block?.type === "tool_use") {
					if (block.name !== "Read" || typeof block.id !== "string") return false;
					const path = object(block.input)?.file_path;
					if (typeof path !== "string") return false;
					const prior = calls.get(block.id);
					if (prior) {
						if (prior.path !== path) return false;
						continue;
					}
					const name = Object.hasOwn(paths, path) ? paths[path] : undefined;
					calls.set(block.id, { path, name });
					if (name && reads[name] === "unattempted") reads[name] = "unknown";
				}
				if (record.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") {
					const call = calls.get(block.tool_use_id);
					if (!call) continue;
					const result = canonicalJson({ error: block.is_error, content: block.content });
					if (call.result !== undefined && call.result !== result) return false;
					call.result = result;
					const name = call.name;
					if (!name) continue;
					if (block.is_error === true && reads[name] !== "returned") reads[name] = "error";
					if (block.is_error !== true && (typeof block.content === "string" || Array.isArray(block.content)))
						reads[name] = "returned";
				}
			}
			return true;
		},
		receipt(submitted: boolean) {
			return {
				source: "owned Claude Code stream",
				reads,
				context: {
					packet: submitted ? "sent" : "unknown",
					role: "unknown",
					profile: "unknown",
					ambient: "unknown",
				},
			};
		},
	};
}
