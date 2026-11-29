// What a worker saw of earlier attempts, and whether it got the admitted instructions (records crew/docs/specs/2026-10-15-cheap-model-pilot-design.md, "Comparable attempts on one task"). Advisory evidence.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type TaskText, goalAndAcceptance, instructionMarker } from "../../src/adapters/tasks/brief.ts";
import { requestIdentityTitle } from "../../src/request.ts";

export interface SessionView {
	prompt: string | null;
	texts: string[];
	commands: string[];
}

type Block = { type?: string; text?: string; name?: string; arguments?: Record<string, unknown> };
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? (content as Block[])
					.filter((b) => b.type === "text" && typeof b.text === "string")
					.map((b) => b.text)
					.join("\n")
			: "";

/** The first user message is band's prompt; everything said, run or read after it is what the session saw. */
export function readSession(path: string): SessionView {
	const view: SessionView = { prompt: null, texts: [], commands: [] };
	const lines = readFileSync(path, "utf8").split("\n");
	lines.forEach((raw, i) => {
		if (!raw.trim()) return;
		let entry: { type?: string; message?: { role?: string; content?: unknown } };
		try {
			entry = JSON.parse(raw);
		} catch {
			throw new Error(`${path}:${i + 1}: malformed session line`);
		}
		if (entry.type !== "message" || !entry.message) return;
		const { role, content } = entry.message;
		if (role === "user" && view.prompt === null) {
			view.prompt = textOf(content);
			return;
		}
		if (role === "assistant" && Array.isArray(content)) {
			for (const b of content as Block[]) {
				if (b.type === "text" && b.text) view.texts.push(b.text);
				if (b.type === "toolCall") {
					view.texts.push(JSON.stringify(b.arguments ?? {}));
					if (b.name === "bash" && typeof b.arguments?.command === "string") view.commands.push(b.arguments.command);
				}
			}
			return;
		}
		const text = textOf(content);
		if (text) view.texts.push(text);
	});
	return view;
}

export function sessionFile(attemptDir: string, role: "worker" | "review"): string | null {
	const dir = join(attemptDir, "sessions", role);
	if (!existsSync(dir)) return null;
	const files = readdirSync(dir)
		.filter((f) => f.endsWith(".jsonl"))
		.map((f) => join(dir, f))
		.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
	return files[0] ?? null;
}

export interface Earlier {
	id: string;
	branch: string;
	worktree: string;
}

const VERDICT_TEXT = /(?:band|crew): attempt [0-9A-Z]{26} (— verdict|started)/;
// shortcut: dynamically constructed shell executable names are not parsed; upgrade if exposure detection must become an enforcement boundary.
const TASKS_COMMAND = /(^|[\s;&|(`"'])(?:"[^"]*\/|'[^']*\/|[^'"\s;&|(`]*\/)?tasks(?:"|')?(?=[\s;&|)]|$)/;

/** Verdict seen: band's verdict or start note, or any tasks command. Names seen: an earlier attempt's branch or worktree. */
export function exposure(v: SessionView, earlier: Earlier[]): { verdictSeen: string[]; namesSeen: string[] } {
	const matchingLines = v.texts
		.flatMap((text) => text.split("\n"))
		.filter(
			(line) => VERDICT_TEXT.test(line) || earlier.some((e) => line.includes(e.branch) || line.includes(e.worktree)),
		);
	const verdictSeen = [
		...matchingLines.filter((line) => VERDICT_TEXT.test(line)),
		...v.commands.filter((command) => TASKS_COMMAND.test(command)),
	];
	const namesSeen = matchingLines.filter((line) =>
		earlier.some((e) => line.includes(e.branch) || line.includes(e.worktree)),
	);
	return { verdictSeen, namesSeen };
}

/** Visible snapshot text; the anchored builder digest distinguishes it from matching headings inside task content. */
export function goalBlock(snapshot: TaskText, role: "worker" | "review"): string {
	const { goal, acceptance } = goalAndAcceptance(snapshot);
	const none = role === "worker" ? "- (none stated beyond the goal)" : "(none stated beyond the goal)";
	const acc = acceptance.length ? acceptance.map((a) => `- ${a}`).join("\n") : none;
	const after = role === "worker" ? "## Rules for this attempt" : "## Check log (observed by band)";
	return `## Goal\n\n${goal}\n\n## Acceptance\n\n${acc}\n\n${after}`;
}

export function carries(prompt: string | null, snapshot: TaskText, role: "worker" | "review"): boolean {
	if (prompt === null) return false;
	const { goal, acceptance } = goalAndAcceptance(snapshot);
	const activeMarker = `${instructionMarker(goal, acceptance)}\n`;
	const legacyMarker = activeMarker.replace("band-instructions-sha256:", "crew-instructions-sha256:");
	const activeBlock = goalBlock(snapshot, role);
	const legacyBlock = activeBlock.replace("## Check log (observed by band)", "## Check log (observed by crew)");
	return (
		(prompt.startsWith(activeMarker) || prompt.startsWith(legacyMarker)) &&
		(prompt.includes(activeBlock) || prompt.includes(legacyBlock))
	);
}

/** The live check compares the request identity's title (docs/sweep.md#request-identity) and the body. */
export function sameInstructions(live: TaskText, snapshot: TaskText): boolean {
	return requestIdentityTitle(live) === requestIdentityTitle(snapshot) && live.body === snapshot.body;
}
