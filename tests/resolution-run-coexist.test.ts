import { expect, it } from "vitest";
import { workflow } from "./helpers/resolution-run.ts";

it("lets an unrelated pending review coexist with B at cap two without granting integration authority", async () => {
	const f = await workflow();
	f.cap(2);
	const other = await f.occupy();
	const B = await f.retry();
	const pending = await f.inspect();
	expect(pending.review.outstanding).toBe(2);
	expect(pending.source.status).not.toBe("done");
	expect(pending.review.attempts).toEqual(expect.arrayContaining([other.id, B.attemptId]));
	await other.release();
	await f.finish(B);
}, 120_000);
