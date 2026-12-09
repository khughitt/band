// The JSON every development command prints: one attempt's outcome.
import type { LaunchReport } from "../quiet-host.ts";
import type { StartUse } from "./audit.ts";
import type { DevelopmentCandidate, ReceiptPin } from "./receipts.ts";

/** A delegated attempt's accounting: whether it used one of the grant's starts. */
export type DelegationResult = { id: string; grantDigest: string; start: StartUse | "unknown" };

export type DevelopmentResult = {
	attemptId: string | null;
	ended: boolean;
	runId: string | null;
	disposition: ReceiptPin["disposition"] | null;
	eligible: boolean;
	candidate: DevelopmentCandidate | null;
	judgment: "declined" | null;
	reason:
		| "invalid-input"
		| "refused"
		| "not-allocated"
		| "unfinished"
		| "unverifiable"
		| "quarantined"
		| "unwired"
		| "idle"
		| "cancelled"
		| "declined"
		| "held"
		| null;
	detail: string | null;
	delegation: DelegationResult | null;
	/** The run's quiet-host launch, when Relay admitted it or could not tell. */
	launch?: LaunchReport;
};

export function developmentResult(overrides: Partial<DevelopmentResult> = {}): DevelopmentResult {
	return {
		attemptId: null,
		ended: false,
		runId: null,
		disposition: null,
		eligible: false,
		candidate: null,
		judgment: null,
		reason: null,
		detail: null,
		delegation: null,
		...overrides,
	};
}

export const detailOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1024);
