import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Attempt } from "./attempts.ts";
import { type Exit, type Spawner, startInScope } from "./scopes.ts";

/** band runs the project's gate itself: observed evidence (docs/attempts.md#checks-and-review). */
export async function runChecks(
	a: Attempt,
	spawner: Spawner,
	wsPath: string,
	env: Record<string, string>,
	wallMs: number,
	signal?: AbortSignal,
): Promise<{ exit: Exit; logPath: string }> {
	const logs = join(a.dir, "logs");
	mkdirSync(logs, { recursive: true });
	const n = a.log.read().events.filter((e) => e.type === "scope" && e.role === "checks").length + 1;
	const logPath = join(logs, `checks-${n}.log`);
	const r = startInScope(a, spawner, "checks", {
		argv: ["just", "gate"],
		env,
		cwd: wsPath,
		timeoutMs: wallMs,
		output: { logPath },
		signal,
	});
	return { exit: await r.done, logPath };
}
