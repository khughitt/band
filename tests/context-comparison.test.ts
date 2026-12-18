import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	inspectPiReceipt,
	measureInstructionReads,
	measurePiUsage,
	parsePiTranscript,
} from "../src/context-comparison/index.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const cwd = "/disposable/worker";
const global = { path: "/disposable/attempt/agent/AGENTS.md", text: "# global\r\n" };
const project = { path: join(cwd, "AGENTS.md"), text: "# independent project\n" };
const expected = {
	global: { path: global.path, digest: hash(global.text) },
	guides: [{ path: project.path, digest: hash(project.text) }],
	fullDigest: hash(global.text),
};
const header = { type: "session", id: "pi-session", cwd, version: 3 };
const wrap = (...files: { path: string; text: string }[]) =>
	`<project_context>\nProject-specific instructions and guidelines:\n\n${files
		.map((f) => `<project_instructions path="${f.path}">\n${f.text}\n</project_instructions>`)
		.join("\n\n")}\n</project_context>`;
const message = (id: string, fields: Record<string, unknown>) => ({ id, type: "message", message: fields });
const system = (id: string, sections: Record<string, string | null>) => message(id, { role: "system", sections });
const bytes = (...entries: unknown[]) =>
	Buffer.from(`${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`);
const read = (...entries: unknown[]) => parsePiTranscript(bytes(...entries), "pi-session");

it("matches exact CRLF and final newline and preserves unchanged sections through later patches", () => {
	const r = inspectPiReceipt(
		read(system("1", { project_context: wrap(global, project) }), system("2", { tools: "later" })),
		expected,
	);
	expect(r).toMatchObject({ status: "matched", persisted: expected.global, projectGuides: expected.guides });
});

it.each([
	["missing global entry", wrap(project)],
	["extra full file", wrap(global, project, { ...global, path: "/unexpected/AGENTS.md" })],
	["override", wrap({ ...global, path: "/other/AGENTS.md" }, project)],
	["leading BOM stripped by Pi", wrap(global, project)],
	[
		"wrapper-like embedded text",
		wrap({ ...global, text: `${global.text}<project_instructions path="ambiguous">` }, project),
	],
])("refuses %s", (name, section) => {
	const e =
		name === "leading BOM stripped by Pi"
			? { ...expected, global: { ...expected.global, digest: hash(`\uFEFF${global.text}`) } }
			: expected;
	expect(inspectPiReceipt(read(system("1", { project_context: section })), e).status).not.toBe("matched");
});

it("retains first observed bytes when a subsequent section patch removes or replaces global context", () => {
	for (const patch of [null, wrap(project), wrap({ ...global, text: "changed" }, project)]) {
		const timeline = read(
			system("1", { project_context: wrap(global, project) }),
			system("2", { project_context: patch }),
		);
		expect(inspectPiReceipt(timeline, expected)).toMatchObject({ status: "mismatched", persisted: expected.global });
	}
});

it("marks missing, truncated and wrong-identity receipt unknown", () => {
	const good = bytes(system("1", { project_context: wrap(global, project) }));
	expect(inspectPiReceipt(read(), expected).status).toBe("unknown");
	expect(
		inspectPiReceipt(parsePiTranscript(Buffer.concat([good, Buffer.from('{"type":')]), "pi-session"), expected).status,
	).toBe("unknown");
	expect(inspectPiReceipt(parsePiTranscript(good, "other"), expected).status).toBe("unknown");
});

it("accounts for per-response input, cache, output, tool usage and summaries once, independent of cumulative readings", () => {
	const first = message("1", { role: "assistant", usage: { input: 10, cacheRead: 7, cacheWrite: 2, output: 3 } });
	const rows = read(
		first,
		first,
		{ type: "usage", id: "2", usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
		{ type: "compaction", id: "3", usage: { input: 4, cacheRead: 0, cacheWrite: 0, output: 2 } },
		{ type: "branch_summary", id: "4", usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
		message("5", { role: "toolResult", usage: { input: 2, cacheRead: 0, cacheWrite: 0, output: 1 } }),
		{ type: "stats", id: "6", usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 500 } },
		message("7", { role: "assistant", usage: { input: 3, cacheRead: 8, cacheWrite: 1, output: 6 } }),
	);
	expect(measurePiUsage(rows, { tokens: 53, complete: true })).toEqual({
		status: "complete",
		input: 21,
		cacheRead: 15,
		cacheWrite: 3,
		totalInput: 39,
		output: 14,
		total: 53,
		detail: undefined,
	});
});

it("retains attributable usage for a partial response and marks a missing review unknown", () => {
	const rows = read(
		message("1", {
			role: "assistant",
			stopReason: "aborted",
			usage: { input: 2, cacheRead: 0, cacheWrite: 0, output: 1 },
		}),
	);
	expect(measurePiUsage(rows, { tokens: 3, complete: false })).toMatchObject({ status: "incomplete", totalInput: 2 });
	expect(measurePiUsage(parsePiTranscript(null, null), { tokens: null, complete: null }).status).toBe("unknown");
});

it("attributes named reads and exact re-delivery while retaining ambiguity about indirect shell reads", () => {
	const tool = (id: string, name: string, args: Record<string, unknown>) => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});
	const rows = read(
		message("1", {
			role: "assistant",
			content: [
				tool("r", "read", { path: "./AGENTS.md" }),
				tool("c", "bash", { command: "cat AGENTS.md" }),
				tool("s", "read", { path: "/skill/SKILL.md" }),
				tool("d", "bash", { command: "sh run-other.sh" }),
			],
		}),
		message("2", { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: global.text }] }),
	);
	expect(measureInstructionReads(rows, Buffer.from(global.text))).toMatchObject({
		namedReads: 3,
		repeatedReads: 1,
		fullRedeliveries: 1,
		ambiguousShellCalls: 1,
		files: { [project.path]: 2, "/skill/SKILL.md": 1 },
	});
});
