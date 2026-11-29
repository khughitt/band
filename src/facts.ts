import { captureCommand } from "./capture.ts";

export interface FactEntry {
	fact: string;
	harness: string;
	type: string;
	status: string;
	value: unknown;
	version: string;
}

export const PI_RPC_REQUIRED: { fact: string; includes: string[] }[] = [
	{ fact: "headless-controls", includes: ["prompt", "abort"] },
	{ fact: "usage-reported", includes: ["tokens", "cost"] },
];

const CAPTURE_TIMEOUT_MS = 10_000;

export function harnessFactsReader(
	bin: string,
	env: Record<string, string>,
): (fact: string) => Promise<FactEntry | null> {
	return async (fact) => {
		const r = await captureCommand(bin, ["get", fact, "pi"], env, CAPTURE_TIMEOUT_MS);
		if (r.timedOut)
			throw new Error(
				`harness-facts get ${fact} pi: timed out after ${CAPTURE_TIMEOUT_MS} ms${r.err ? `: ${r.err}` : ""}`,
			);
		if (r.code !== 0) throw new Error(`harness-facts get ${fact} pi: exit ${r.code}: ${(r.err || r.out).trim()}`);
		try {
			return JSON.parse(r.out) as FactEntry;
		} catch (error) {
			throw new Error(
				`harness-facts get ${fact} pi: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
}

/** Required facts must be probed for the installed version; unknown is never defaulted (docs/attempts.md#preflight). */
export async function checkFacts(
	version: string,
	needMcp: boolean,
	read: (fact: string) => Promise<FactEntry | null>,
): Promise<{ ok: true; checked: FactEntry[] } | { ok: false; check: "capability-fact"; detail: string }> {
	const wanted: { fact: string; includes?: string[]; equals?: boolean }[] = [...PI_RPC_REQUIRED];
	if (needMcp) wanted.push({ fact: "mcp-stdio", equals: true });
	const checked: FactEntry[] = [];
	for (const w of wanted) {
		const no = (detail: string) => ({
			ok: false as const,
			check: "capability-fact" as const,
			detail: `${w.fact}: ${detail}`,
		});
		let e: FactEntry | null;
		try {
			e = await read(w.fact);
		} catch (error) {
			return no(`read failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!e) return no("missing");
		if (e.fact !== w.fact) return no("fact identity mismatch");
		if (e.harness !== "pi") return no(`harness ${e.harness}`);
		if (e.type !== (w.includes ? "set" : "boolean")) return no(`type ${e.type}`);
		if (e.status !== "probed") return no(`status ${e.status}`);
		if (e.version !== version) return no(`recorded for ${e.version}, installed ${version}`);
		if (w.includes) {
			const set = Array.isArray(e.value) ? e.value : [];
			const lacking = w.includes.filter((m) => !set.includes(m));
			if (lacking.length > 0) return no(`lacks ${lacking.join(",")}`);
		}
		if (w.equals !== undefined && e.value !== w.equals) return no(`is ${String(e.value)}`);
		checked.push(e);
	}
	return { ok: true, checked };
}

export async function piVersion(
	pi: string,
	env: Record<string, string>,
): Promise<{ ok: true; version: string } | { ok: false; detail: string }> {
	const r = await captureCommand(pi, ["--version"], env, CAPTURE_TIMEOUT_MS);
	const m = r.out.match(/\d+\.\d+\.\d+/);
	if (r.timedOut)
		return {
			ok: false,
			detail: `pi --version: timed out after ${CAPTURE_TIMEOUT_MS} ms${r.err ? `: ${r.err}` : ""}`,
		};
	if (r.code !== 0 || !m)
		return { ok: false, detail: `pi --version: exit ${r.code}: ${(r.err || r.out).trim().slice(-300)}` };
	return { ok: true, version: m[0] };
}
