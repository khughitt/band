import { type PiTranscript, asObject } from "./transcript.ts";

const fields = ["input", "cacheRead", "cacheWrite", "output"] as const;

/** Usage entries as counted by pinned Pi getSessionStats(). Cumulative RPC totals are only a reconciliation. */
export function measurePiUsage(trace: PiTranscript, terminal: { tokens: number | null; complete: boolean | null }) {
	const counts = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	let count = 0;
	let detail = trace.problem;
	for (const entry of trace.entries) {
		const message = entry.type === "message" ? asObject(entry.message) : null;
		const required = entry.type === "usage" || message?.role === "assistant";
		const value =
			required || ["branch_summary", "compaction"].includes(entry.type as string)
				? (message?.usage ?? entry.usage)
				: message?.role === "toolResult"
					? message.usage
					: undefined;
		if (value === undefined && !required) continue;
		const usage = asObject(value);
		const invalid = fields.some(
			(field) =>
				typeof usage?.[field] !== "number" || !Number.isSafeInteger(usage[field]) || (usage[field] as number) < 0,
		);
		if (invalid || !usage) {
			detail ??= `invalid usage in session entry ${entry.id}`;
			continue;
		}
		for (const field of fields) counts[field] += usage[field] as number;
		count++;
	}
	const totalInput = counts.input + counts.cacheRead + counts.cacheWrite;
	const total = totalInput + counts.output;
	if (terminal.complete !== true) detail ??= "terminal Pi usage is absent or incomplete";
	else if (terminal.tokens !== total) detail ??= "persisted token sum differs from terminal Pi stats";
	const status = count === 0 ? "unknown" : detail ? "incomplete" : "complete";
	return { status, ...counts, totalInput, total, detail };
}
