/** Curation attempts: a bounded record set frozen as input, whose result is a reviewed proposal. */
export { type RecordSet, parseRecordSet } from "./request.ts";
export {
	type FrozenInput,
	type FrozenTask,
	type Recheck,
	type SealedInput,
	freezeInput,
	recheckInput,
} from "./input.ts";
export {
	type Evidence,
	MAX_PROPOSAL_BYTES,
	type Operation,
	type Problem,
	type Proposal,
	type ProposalDocument,
	type ProposalRead,
	type ProposalRecord,
	proposalDocument,
	readProposal,
} from "./proposal.ts";
export {
	PROMPT_HEADROOM,
	type SettledClarificationContext,
	curationBrief,
	curationCriticPacket,
	curationPacket,
	curationRevisionBrief,
	promptFits,
} from "./prompts.ts";
export { renderProposal } from "./render.ts";
export {
	type RevisionAttemptInput,
	type RevisionAttemptOutcome,
	documentAttempt,
	prepareDocument,
	revisionDocumentAttempt,
} from "./attempt.ts";
