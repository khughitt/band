/** What a reviewer reports: findings and unverified items, and the parser of the review reply that carries them. */
import { parseClarificationPrompt } from "./conversation/index.ts";
import { LEVELS, type Level } from "./severity.ts";

export interface Finding {
	severity: Level;
	file: string;
	line: number | null;
	summary: string;
	fix: string;
}
export interface Unverified {
	requirement: string;
	evidence: string;
}
export function isBlockingReview(r: { findings: readonly Finding[]; unverified: readonly Unverified[] }): boolean {
	return r.findings.some((f) => f.severity === "P1" || f.severity === "P2") || r.unverified.length > 0;
}

export function parseReview(
	text: string | null,
	options: { allowClarification?: boolean } = {},
):
	| { ok: true; findings: Finding[]; unverified: Unverified[]; verdict: string; clarification?: string }
	| { ok: false; detail: string } {
	if (!text) return { ok: false, detail: "no reply" };
	const blocks = [...text.matchAll(/```band-review\n([\s\S]*?)\n```/g)];
	if (blocks.length === 0) return { ok: false, detail: "no band-review block" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(blocks[blocks.length - 1][1]);
	} catch (e) {
		return { ok: false, detail: `block is not JSON: ${(e as Error).message}` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return { ok: false, detail: "block is not a JSON object" };
	const data = parsed as {
		findings?: unknown;
		unverified?: unknown;
		verdict?: unknown;
		clarification?: unknown;
	};
	if (!Array.isArray(data.findings) || !Array.isArray(data.unverified) || typeof data.verdict !== "string")
		return { ok: false, detail: "block lacks findings, unverified or verdict" };
	let clarification: string | undefined;
	if (Object.hasOwn(data, "clarification") && data.clarification !== undefined) {
		if (!options.allowClarification) {
			return { ok: false, detail: "clarification is not permitted on this review" };
		}
		if (data.clarification !== null) {
			try {
				clarification = parseClarificationPrompt(data.clarification);
			} catch (error) {
				return { ok: false, detail: `malformed clarification: ${(error as Error).message}` };
			}
		}
	}
	for (const item of data.findings as unknown[]) {
		if (typeof item !== "object" || item === null)
			return { ok: false, detail: `malformed finding ${JSON.stringify(item)}` };
		const f = item as Record<string, unknown>;
		if (
			!(LEVELS as readonly unknown[]).includes(f.severity) ||
			typeof f.file !== "string" ||
			typeof f.summary !== "string" ||
			typeof f.fix !== "string" ||
			!(f.line === null || Number.isInteger(f.line))
		)
			return { ok: false, detail: `malformed finding ${JSON.stringify(f)}` };
	}
	for (const item of data.unverified as unknown[]) {
		if (typeof item !== "object" || item === null)
			return { ok: false, detail: `malformed unverified item ${JSON.stringify(item)}` };
		const u = item as Record<string, unknown>;
		if (typeof u.requirement !== "string" || u.requirement === "" || typeof u.evidence !== "string")
			return { ok: false, detail: `malformed unverified item ${JSON.stringify(u)}` };
	}
	return {
		ok: true,
		findings: data.findings as Finding[],
		unverified: data.unverified as Unverified[],
		verdict: data.verdict,
		...(clarification !== undefined ? { clarification } : {}),
	};
}
