import { it } from "vitest";
import { workflow } from "./helpers/resolution-run.ts";

it.each(["fresh", "fix"] as const)(
	"completes operator-owned reject/retry/accept/integrate/close with %s output",
	async (mode) => {
		const f = await workflow(mode);
		f.cap(1);
		const walkthrough = await f.finish(await f.retry());
		if (mode === "fresh") console.log(`TASK10_PORTABLE_WALKTHROUGH ${JSON.stringify(walkthrough)}`);
	},
	120_000,
);
