/** Pure projection of document-revision evidence from an attempt's event log: verified rounds and the stored clarification question. */
export {
	detectDocumentProcedure,
	projectRounds,
	reviewEventDigest,
	revisionProposalJsonName,
	revisionProposalMdName,
	revisionRoundPaths,
	uncommittedProposalFiles,
	type ProjectedRound,
	type RoundCapturePaths,
	type RoundProjection,
	type RoundReviewState,
	type UnreviewedDraft,
} from "./rounds.ts";
export { SESSION_ID, type StoredQuestionEvent, isWaitingRevisionHandoff, readRevisionQuestion } from "./question.ts";
