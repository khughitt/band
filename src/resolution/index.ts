/** Attempt resolution: projection, validation, retry storage, frozen evidence, external registration and resolution I/O. */
export { type ObservationDeps, parseObservationInput, recordObservation } from "./external-registration.ts";
export {
	type AttemptResolution,
	type FrozenEvidence,
	type Resolution,
	type ResolutionInput,
	type RetryAssessment,
	type RetryState,
	type ReviewFact,
	checkClaimedAdmission,
	checkRetry,
	classifyRetryReasons,
	observationDigest,
	projectResolution,
	terminalSubject,
	touched,
	validateContinuation,
	verifyEvidenceRestoration,
} from "./resolution.ts";
export {
	type ResolutionReport,
	type ResolveDeps,
	failureExit,
	publicIssues,
	publicationCapability,
	readResolution,
	readResolutions,
	recordDecision,
	repairDecisions,
	resolutionReport,
} from "./resolve.ts";
export {
	consumeRetry,
	itemLockPath,
	readRetryRecords,
	recordRetryDecision,
	repairPublication,
	tryItemLock,
} from "./store.ts";
export { validateDecision } from "./validation.ts";
