/** References the journal and its revision launches both record: digested evidence and an admitted reservation. */
export type EvidenceRef = { record: string; digest: string };
export type ReservationRef = { namespace: string; attempt: string; sequence: number };
export type SettlementProof = { execution: EvidenceRef | null; review: EvidenceRef | null };
