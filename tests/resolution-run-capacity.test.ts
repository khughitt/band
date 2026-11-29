import { expect, it } from "vitest";
import { workflow } from "./helpers/resolution-run.ts";
import { events } from "./helpers/run.ts";

it("refuses B0 at cap zero before claim and consumes the same R only for B1", async () => {
	const f = await workflow();
	f.cap(0);
	const B0 = await f.retry();
	expect(B0).toMatchObject({ ended: "refused-at-start" });
	expect(events(f.deps, B0.attemptId).some((e) => e.type === "claiming")).toBe(false);
	f.assertUnused();
	f.cap(1);
	const B1 = await f.retry();
	expect(B1.attemptId).not.toBe(B0.attemptId);
	await f.finish(B1);
}, 120_000);
