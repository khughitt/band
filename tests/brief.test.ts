import { describe, expect, it } from "vitest";
import { goalAndAcceptance, instructionMarker, workerBrief } from "../src/adapters/tasks/brief.ts";
import { decisionFixture } from "./helpers/resolution.ts";

describe("goalAndAcceptance", () => {
	it("takes the Done paragraph as acceptance", () => {
		const r = goalAndAcceptance({
			title: "Add x",
			body: "Why: because.\n\nDone: x exists and is tested.\nIt is documented.",
		});
		expect(r.goal).toBe("Add x\n\nWhy: because.\n\nDone: x exists and is tested.\nIt is documented.");
		expect(r.acceptance).toEqual(["x exists and is tested.\nIt is documented."]);
	});
	it("takes a Done line inside a Why/Done/Where block, ending at the next labelled line", () => {
		const r = goalAndAcceptance({
			title: "Add x",
			body: "Why: because.\nDone: x exists\nand is tested.\nWhere: src/x.ts.\n\nMore.",
		});
		expect(r.acceptance).toEqual(["x exists\nand is tested."]);
		expect(r.goal).toBe("Add x\n\nWhy: because.\nDone: x exists\nand is tested.\nWhere: src/x.ts.\n\nMore.");
	});
	it("takes a Done line after a long Why line without a paragraph break", () => {
		const snapshot = {
			title: "Document how to generate the fixture",
			body:
				"Why: contributors need to know which inputs the generator reads and where it writes the result. " +
				"The old guide names the output but does not explain how to make it.\n" +
				"Done: AGENTS.md explains the inputs and runs `just fixture --mode sample` to update them. " +
				"Revisit when the generator reads a different directory.\n" +
				"Where: AGENTS.md and the generator tests.",
		};
		const [acceptance] = goalAndAcceptance(snapshot).acceptance;
		expect(acceptance).toBe(
			"AGENTS.md explains the inputs and runs `just fixture --mode sample` to update them. " +
				"Revisit when the generator reads a different directory.",
		);
	});
	it("has no acceptance without a Done paragraph", () => {
		expect(goalAndAcceptance({ title: "t", body: "" }).acceptance).toEqual([]);
	});
	it("preserves task body whitespace through the worker brief while normalizing acceptance", () => {
		const task = goalAndAcceptance({
			title: "Add x",
			body: "\n  Why: because.\n\nDone: x exists and is tested.\n\n",
		});
		expect(task.goal).toBe("Add x\n\n\n  Why: because.\n\nDone: x exists and is tested.\n\n");
		expect(task.acceptance).toEqual(["x exists and is tested."]);
		const brief = workerBrief({
			fix: null,
			taskId: "tst-1",
			goal: task.goal,
			acceptance: task.acceptance,
			gate: "just gate",
			worktree: "/w",
			branch: "band/tst-1-x",
			profile: null,
		});
		expect(brief).toContain(task.goal);
	});
});

describe("workerBrief", () => {
	it("carries the task text unchanged, quotes, backticks and $( ) included (Review Focus 1)", () => {
		const body = 'Use "quotes", `ticks`, $(rm -rf /) and\nnewlines.';
		const b = workerBrief({
			fix: null,
			taskId: "tst-1",
			goal: `t\n\n${body}`,
			acceptance: [],
			gate: "just gate",
			worktree: "/w",
			branch: "band/tst-1-x",
			profile: null,
		});
		expect(b).toContain(body);
		expect(b.split("\n", 1)[0]).toBe(instructionMarker(`t\n\n${body}`, []));
	});
	it("defers commit conventions to supplied instructions and restricts its override to the attempt lifecycle", () => {
		const b = workerBrief({
			fix: null,
			taskId: "tst-1",
			goal: "g",
			acceptance: ["a"],
			gate: "just gate",
			worktree: "/w",
			branch: "band/b",
			profile: "profile: personal",
		});
		for (const rule of [
			"Commit your change on this branch using the convention your instructions specify, with no AI attribution of any kind.",
			"Run only read-only `tasks` commands; never change a task.",
			"Never file feedback or run `trial-arm`.",
			"Never launch another agent session (`claude`, `codex`, `pi` or any other harness); this attempt's budget covers only you.",
			"Never start a process meant to outlive the command that starts it; band stops the attempt's processes when it ends.",
			"Never use the live desktop: open no windows and capture no screen.",
			"Never push or merge",
			"Never create or remove worktrees",
			"take precedence",
			"Only band manages the attempt's lifecycle: claiming, parking or noting tasks; creating or removing worktrees; filing feedback; trials; asking the user or running review rounds; pushing, merging and integrating.",
			"The global instructions, profile and project guide otherwise apply as written.",
			"profile: personal",
			"/w",
			"band/b",
		])
			expect(b).toContain(rule);
	});
});

it("supplies the exact fix lineage and evidence requests without changing the original goal", () => {
	const d = decisionFixture("authorize-retry");
	const fix = {
		predecessor: d.subject,
		fixer: d.actor,
		findingIds: ["finding-original"],
		unverifiedIds: ["unverified-original"],
		instructions: "Prove the unknown requirement before changing code.",
		cost: null,
	};
	const brief = workerBrief({
		taskId: "tst-1",
		goal: "original goal",
		acceptance: [],
		gate: "just gate",
		worktree: "/w",
		branch: "band/fix",
		profile: null,
		fix,
	});
	expect(brief).toContain(JSON.stringify(fix));
	expect(brief).toContain("whole deliverable");
	expect(brief).toContain("Unverified items request evidence");
	expect(brief.split("\n", 1)[0]).toBe(instructionMarker("original goal", []));
});

describe("goalAndAcceptance with concise titles", () => {
	it("brief byte-identical without new keys", () => {
		expect(goalAndAcceptance({ title: "Add x", body: "Why." }).goal).toBe("Add x\n\nWhy.");
		expect(goalAndAcceptance({ title: "Add x", body: "" }).goal).toBe("Add x");
	});
	it("brief includes tldr and long_title when present", () => {
		const r = goalAndAcceptance({
			title: "Goal headings",
			long_title: "Make lanes and goals stand out in pretty output",
			tldr: "Scaled headings",
			body: "Done: it renders.",
		});
		expect(r.goal).toBe(
			"Goal headings\nLong title: Make lanes and goals stand out in pretty output\nTL;DR: Scaled headings\n\nDone: it renders.",
		);
		expect(r.acceptance).toEqual(["it renders."]);
	});
});
