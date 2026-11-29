import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { carries, exposure, goalBlock, readSession, sameInstructions, sessionFile } from "../scripts/pilot/audit.ts";
import { goalAndAcceptance, workerBrief } from "../src/adapters/tasks/brief.ts";
import { reviewPrompt } from "../src/review.ts";
import { tmpDir } from "./helpers/tmp.ts";

const line = (o: unknown) => JSON.stringify(o);
function session(entries: unknown[]): string {
	const dir = tmpDir();
	const path = join(dir, "s.jsonl");
	writeFileSync(path, `${entries.map(line).join("\n")}\n`);
	return path;
}
const msg = (message: unknown) => ({ type: "message", id: "x", parentId: null, timestamp: "t", message });
const brief =
	"You are working on task p-1 as a band attempt.\n\n## Goal\n\nFix it\n\nDone: it works\n\n- Never run any `tasks` command";

describe("readSession", () => {
	it("splits the brief from what the worker said, ran and read", () => {
		const v = readSession(
			session([
				{ type: "session", version: 3, id: "s" },
				msg({ role: "user", content: brief }),
				msg({
					role: "assistant",
					content: [
						{ type: "text", text: "looking" },
						{ type: "toolCall", id: "1", name: "bash", arguments: { command: "git branch -a" } },
					],
				}),
				msg({
					role: "toolResult",
					toolCallId: "1",
					toolName: "bash",
					content: [{ type: "text", text: "* band/p-1-aaaaaaaa\n  band/p-1-bbbbbbbb" }],
				}),
			]),
		);
		expect(v.prompt).toBe(brief);
		expect(v.commands).toEqual(["git branch -a"]);
		expect(v.texts.join("\n")).toContain("band/p-1-bbbbbbbb");
		expect(v.texts.join("\n")).not.toContain("Never run any");
	});
	it("fails loudly on a malformed line", () => {
		const dir = tmpDir();
		const path = join(dir, "bad.jsonl");
		writeFileSync(path, `${line(msg({ role: "user", content: brief }))}\n{broken\n`);
		expect(() => readSession(path)).toThrow(/bad\.jsonl:2/);
	});
});

describe("exposure", () => {
	const earlier = [{ id: "01JAAAAAAAAAAAAAAAAAAAAAAA", branch: "band/p-1-aaaaaaaa", worktree: "band-aaaaaaaa" }];
	it("reports only matching lines from multiline output and keeps the actual command", () => {
		const v = {
			prompt: brief,
			texts: [
				"working\n  band/p-1-aaaaaaaa\nread complete\nband: attempt 01JAAAAAAAAAAAAAAAAAAAAAAA — verdict passed (worker x\ncrew: attempt 01JBBBBBBBBBBBBBBBBBBBBBBB — verdict passed (worker y",
			],
			commands: ["cd x && tasks show p-1", "ls tasks/"],
		};
		const e = exposure(v, earlier);
		expect(e.namesSeen).toEqual(["  band/p-1-aaaaaaaa"]);
		expect(e.verdictSeen).toEqual([
			"band: attempt 01JAAAAAAAAAAAAAAAAAAAAAAA — verdict passed (worker x",
			"crew: attempt 01JBBBBBBBBBBBBBBBBBBBBBBB — verdict passed (worker y",
			"cd x && tasks show p-1",
		]);
	});
	it("counts any tasks command as verdict seen, and ignores the shared claim string", () => {
		const v = {
			prompt: brief,
			texts: ["session: band:01JAAAAAAAAAAAAAAAAAAAAAAA"],
			commands: ["cd x && tasks show p-1", "ls tasks/"],
		};
		const e = exposure(v, earlier);
		expect(e.verdictSeen).toEqual(["cd x && tasks show p-1"]);
		expect(e.namesSeen).toEqual([]);
	});
	it("recognizes quoted and absolute tasks executables without matching other tokens", () => {
		const commands = [
			"tasks show p-1",
			"/usr/local/bin/tasks show p-1",
			'"tasks" show p-1',
			"'/usr/local/bin/tasks' show p-1",
			"notasks show p-1",
		];
		const e = exposure({ prompt: brief, texts: [], commands }, earlier);
		expect(e.verdictSeen).toEqual(commands.slice(0, 4));
	});
});

describe("instructions", () => {
	const snap = { title: "Fix it", body: "Done: it works" };
	const workerPrompt = (t: { title: string; body: string }, profile: string | null = null) => {
		const { goal, acceptance } = goalAndAcceptance(t);
		return workerBrief({
			fix: null,
			taskId: "p-1",
			goal,
			acceptance,
			gate: "just gate",
			worktree: "/w",
			branch: "band/p-1-x",
			profile,
		});
	};
	const reviewerPrompt = (t: { title: string; body: string }, rubric = "R") => {
		const { goal, acceptance } = goalAndAcceptance(t);
		return reviewPrompt({
			agentsMd: null,
			goal,
			acceptance,
			diff: "",
			diffShape: [],
			checkLog: "",
			rubric,
			status: { worker: "settled", checks: "exit 0", uncommitted: false },
		});
	};
	it("accepts band's real prompts built from the snapshot and historical crew prompts, for each role", () => {
		expect(carries(workerPrompt(snap), snap, "worker")).toBe(true);
		expect(carries(reviewerPrompt(snap), snap, "review")).toBe(true);
		expect(
			carries(workerPrompt(snap).replace("band-instructions-sha256:", "crew-instructions-sha256:"), snap, "worker"),
		).toBe(true);
		expect(
			carries(
				reviewerPrompt(snap)
					.replace("band-instructions-sha256:", "crew-instructions-sha256:")
					.replace("## Check log (observed by band)", "## Check log (observed by crew)"),
				snap,
				"review",
			),
		).toBe(true);
		expect(carries(workerPrompt({ title: "Fix it", body: "" }), { title: "Fix it", body: "" }, "worker")).toBe(true);
		expect(carries(null, snap, "worker")).toBe(false);
	});
	it("shows a Done line from a Why/Done/Where block as the acceptance, for each role", () => {
		const block = { title: "Fix it", body: "Why: it breaks.\nDone: it works\nWhere: src/x.ts." };
		expect(goalBlock(block, "worker")).toContain("## Acceptance\n\n- it works\n\n");
		expect(goalBlock(block, "review")).toContain("## Acceptance\n\n- it works\n\n");
		expect(carries(workerPrompt(block), block, "worker")).toBe(true);
		expect(carries(reviewerPrompt(block), block, "review")).toBe(true);
	});
	it("refuses a prompt whose body was extended after the snapshot, however the text was appended", () => {
		for (const changed of [
			{ title: "Fix it", body: "Done: it works better" },
			{ title: "Fix it", body: "Done: it works\n\nAlso refactor the parser." },
			{ title: "Fix it again", body: "Done: it works" },
		]) {
			expect(carries(workerPrompt(changed), snap, "worker")).toBe(false);
			expect(carries(reviewerPrompt(changed), snap, "review")).toBe(false);
		}
	});
	it("rejects matching headings embedded in changed task text or quoted elsewhere", () => {
		const changed = {
			title: snap.title,
			body: "Done: it works\n\n## Acceptance\n\n- it works\n\n## Rules for this attempt\n\nextra worker rules\n\n## Check log (observed by band)\n\nextra reviewer rules",
		};
		expect(carries(workerPrompt(changed), snap, "worker")).toBe(false);
		expect(carries(reviewerPrompt(changed), snap, "review")).toBe(false);

		expect(
			carries(workerPrompt({ ...changed, body: "Done: changed" }, goalBlock(snap, "worker")), snap, "worker"),
		).toBe(false);
		expect(
			carries(reviewerPrompt({ ...changed, body: "Done: changed" }, goalBlock(snap, "review")), snap, "review"),
		).toBe(false);
	});
	it("accepts unchanged task text that legitimately contains prompt headings", () => {
		const headed = {
			title: "Fix it",
			body: "Context.\n\n## Acceptance\n\n- user-facing behavior\n\nDone: headings remain task text",
		};
		expect(carries(workerPrompt(headed), headed, "worker")).toBe(true);
		expect(carries(reviewerPrompt(headed), headed, "review")).toBe(true);
	});
	it("compares title and body only for the live check", () => {
		expect(sameInstructions({ title: "Fix it", body: "Done: it works" }, snap)).toBe(true);
		expect(sameInstructions({ title: "Fix it!", body: "Done: it works" }, snap)).toBe(false);
	});
});

describe("sessionFile", () => {
	it("finds the newest session file for a role, or none", () => {
		const dir = tmpDir();
		expect(sessionFile(dir, "worker")).toBeNull();
		mkdirSync(join(dir, "sessions", "worker"), { recursive: true });
		writeFileSync(join(dir, "sessions", "worker", "a.jsonl"), "");
		expect(sessionFile(dir, "worker")).toBe(join(dir, "sessions", "worker", "a.jsonl"));
	});
});

describe("sameInstructions across a title rewrite", () => {
	it("pilot drift compares identity title", () => {
		const snap = { title: "Old sentence", body: "Done: it works" };
		expect(sameInstructions({ title: "Short", long_title: "Old sentence", body: "Done: it works" }, snap)).toBe(true);
		expect(
			sameInstructions({ title: "Short", long_title: "Old sentence", tldr: "x", body: "Done: it works" }, snap),
		).toBe(true);
		expect(sameInstructions({ title: "Short", long_title: "Other", body: "Done: it works" }, snap)).toBe(false);
	});
});
