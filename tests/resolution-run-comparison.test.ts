import { expect, it } from "vitest";
import { workflow } from "./helpers/resolution-run.ts";

it("allows an explicit pending comparison at cap two and keeps accepted work counted until fixture integration", async () => {
	const f = await workflow("fresh", true);
	f.cap(2);
	const B = await f.retry();
	expect((await f.inspect()).review.outstanding).toBe(2);
	await f.finish(B);
}, 120_000);
