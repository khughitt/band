type Fields = Record<string, unknown>;
type ReadOutcome = "unattempted" | "unknown" | "returned" | "error";

function object(value: unknown): Fields | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
}

export function observeClaudeCard(paths: Record<string, string>) {
	const reads = Object.fromEntries(Object.values(paths).map((name): [string, ReadOutcome] => [name, "unattempted"]));
	const calls = new Map<string, string>();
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
					if (typeof path !== "string" || !Object.hasOwn(paths, path)) continue;
					const name = paths[path];
					const prior = calls.get(block.id);
					if (prior && prior !== name) return false;
					if (!prior && reads[name] === "unattempted") reads[name] = "unknown";
					calls.set(block.id, name);
				}
				if (record.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") {
					const name = calls.get(block.tool_use_id);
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
