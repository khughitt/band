import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePortableJson } from "../scripts/pilot/paths.ts";
import { type LedgerRow, tables } from "../scripts/pilot/report.ts";
import { realRecordsPath, recordsUnavailable } from "./helpers/records.ts";

// The frozen round-1 data lives in band's records; without them the case skips, naming why.
let unavailable: string | undefined;
const records = (relative: string): string => {
	const reason = recordsUnavailable(relative);
	unavailable ??= reason;
	return reason === undefined ? realRecordsPath(relative) : "";
};
const JSONL = records("docs/reports/2026-10-18-cheap-model-pilot-round-1.jsonl");
const REPORT = records("docs/reports/2026-10-18-cheap-model-pilot-round-1.md");
const locations = { projects: {}, storage: {}, state: "/state", home: "/home" };

/** Test-only: lifts a frozen schema-1 row to the schema-2 shape; round 1 carried no reviewer facts. */
function convert(old: Record<string, unknown>): LedgerRow {
	const { findings, ...rest } = old as { findings: { Critical: number; Important: number; Minor: number } };
	const row = rest as Record<string, unknown>;
	return {
		...row,
		schema: 2,
		reviewer: row.review === "judged" ? { P1: findings.Critical, P2: findings.Important, P3: findings.Minor } : null,
		unverified: null,
		reviewerModel: null,
		reviewerThinking: null,
		workerStop: row.end === "completed" ? "settled" : "limit:tokens",
		uncommitted: null,
		mergeableBlind: row.mergeable,
		score: null,
		scoreReason: null,
		retained: false,
	} as unknown as LedgerRow;
}

/** The table under a `### title` heading in the frozen report, heading included. */
function section(md: string, title: string): string {
	const start = md.indexOf(`### ${title}`);
	const end = md.indexOf("\n\n", md.indexOf("| --- |", start));
	return md.slice(start, end);
}

describe("round 1", () => {
	it.skipIf(unavailable)(
		`round-1 ledger reproduces the frozen decision tables and 18/24${unavailable ? ` (${unavailable})` : ""}`,
		() => {
			const rows = readFileSync(JSONL, "utf8")
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => convert(parsePortableJson(line, locations)));
			const out = tables(rows, { catalog: 3.263456672, key: 3.46189905 });
			const md = readFileSync(REPORT, "utf8");
			for (const title of ["All valid attempts", "Flagged attempts excluded", "As the person decided"])
				expect(out).toContain(section(md, title));
			expect(out).toContain("continuity (round-1 population): agreement 18/24 (75%)");
		},
	);
});
