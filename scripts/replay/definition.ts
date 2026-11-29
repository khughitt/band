// The frozen experiment inputs live beside the owner's round-one records.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RecordsUnavailable } from "../../src/records.ts";
import { type ExpectedDefect, type Requirement, sha } from "./model.ts";

export type ControlId = "ena-short-list" | "default-timeout";
export interface ControlDefinition {
	attempt: string;
	task: string;
	file: string;
	method: string;
	before: string;
	after: string;
	summary: string;
	contradictions: readonly { file: string; needle: string; expected: string }[];
}

export interface ReplayDefinition {
	planCommit: string;
	runDirectories: readonly string[];
	oldRubric: string;
	atoms: readonly string[];
	cases: readonly string[];
	caseTask: string;
	clean: string;
	pilot: readonly string[];
	requiredLevels: Record<string, ExpectedDefect["level"]>;
	verification: Record<string, Requirement[]>;
	controls: Record<ControlId, ControlDefinition>;
}

export const REPLAY_DEFINITION = "docs/reports/cheap-model-pilot/round-1-replay-definition.json";
export const REPLAY_DEFINITION_SHA = "f293218b7eb0ee6fc36d04d01e534e045e1c6223ed6c39f02fe229494375ed33";

export function loadReplayDefinition(records: string): ReplayDefinition {
	const path = join(records, REPLAY_DEFINITION);
	let bytes: Buffer;
	try {
		bytes = readFileSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new RecordsUnavailable(`missing ${REPLAY_DEFINITION}`);
		throw error;
	}
	// The pin preserves the exact calibration, approved plan and spend-ledger locations.
	if (sha(bytes) !== REPLAY_DEFINITION_SHA) throw new Error("frozen replay definition digest mismatch");
	return JSON.parse(bytes.toString("utf8")) as ReplayDefinition;
}
