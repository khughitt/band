import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { bandRun } from "../src/run.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, authorize, handback, hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

it.each([
	[1, true, false],
	[1, false, true],
	[2, true, true],
	[null, true, true],
] as const)(
	"enforces cap %s with comparison=%s",
	async (cap, comparison, allowed) => {
		const p = await makeProject();
		const id = await addTask(p, "Add hello.txt");
		const { deps, policyPath } = setup(p, hello);
		const first = await run(id, policyPath, deps);
		handback(p, id);
		const grant = await authorize(p, id, deps, first.attemptId as string, { comparison });
		if (cap !== null) setReviewCap(policyPath, cap);
		const result = await bandRun(
			{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
			deps,
		);
		expect(result.ended, result.detail).toBe(allowed ? "completed" : "refused-at-start");
		if (!allowed) {
			expect(result.detail).toContain("review-capacity");
			expect(events(deps, first.attemptId).some((e) => e.type === "retry-consumed")).toBe(false);
		}
	},
	30_000,
);

it("reuses current policy narrowing and assesses different grants independently", async () => {
	const p = await makeProject();
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath } = setup(p, hello);
	const first = await run(id, policyPath, deps);
	handback(p, id);
	const grant = await authorize(p, id, deps, first.attemptId as string);
	const other = await authorize(p, id, deps, first.attemptId as string, {
		grantId: "other-grant",
		reviewMode: "passing",
	});
	expect(other.constraints.reviewMode).not.toBe(grant.constraints.reviewMode);
	writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace("tokens = 1000000", "tokens = 500"));
	const result = await bandRun(
		{ taskId: id, retry: grant.id, policyPath, overrides: {}, signal: new AbortController().signal },
		deps,
	);
	expect(result, result.detail).toMatchObject({ ended: "completed" });
	expect(events(deps, result.attemptId).find((e) => e.type === "preflight" && e.ok)).toMatchObject({
		grant: { budget: { tokens: 500 }, reviewBudget: { tokens: 567 } },
	});
	expect(events(deps, first.attemptId).filter((e) => e.type === "retry-consumed")).toHaveLength(1);
}, 30_000);
