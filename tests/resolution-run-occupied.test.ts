import { expect, it } from "vitest";
import { workflow } from "./helpers/resolution-run.ts";

it("preserves R at occupied cap one, then admits the same R after the unrelated review resolves", async () => {
	const f = await workflow();
	f.cap(2);
	const other = await f.occupy();
	f.cap(1);
	const refused = await f.retry();
	expect(refused.detail).toContain("review-capacity");
	f.assertUnused();
	await other.release();
	await f.finish(await f.retry());
}, 120_000);
