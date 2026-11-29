import { canonicalJson } from "../request.ts";
import type { Exit } from "../scopes.ts";

export type Slot = "lead" | "testEvidenceSpecialist";
export type StopReason = "cancelled" | "deadline" | "revoked" | "participant-failed";
export type Route = {
	name: string;
	harness: string;
	model: string;
	digest: string;
	maxChargeMicros: number;
};
export type Participant = {
	slot: Slot;
	route: Route;
	effort: "medium" | "high";
};
export type Native = { session: string; model: string; effort: string | null };
export type Completion = {
	exit: Exit;
	usage: Record<string, unknown>;
	readPaths: readonly string[];
	outputDigest: string | null;
	specialistDigest: string | null;
};
export type Publication = { outcome: "published" | "refused"; receiptDigest: string };
export type Permit = {
	namespace: string;
	sequence: number;
	key: string;
	attempt: string;
	bindingDigest: string;
	lead: Native;
	outputDigest: string;
};
export type ArtifactBinding = {
	attempt: string;
	source: string;
	requestDigest: string;
	bindingDigest: string;
	authorityRef: string;
	authorityDigest: string;
	deadlineMs: number;
	input: {
		tree: string;
		base: string;
		packetDigest: string;
		roleDigest: string;
		rubricDigest: string;
		flowRev: string;
		kindRev: string;
		invocation: string;
		assignmentRef: string | null;
	};
	participants: Participant[];
};
type Child = Participant & { started: boolean; native: Native | null; completion: Completion | null };
export type ArtifactDispatch = ArtifactBinding & {
	key: string;
	children: Child[];
	stop: StopReason | null;
	drainDigest: string | null;
	permit: Permit | null;
	publication: Publication | null;
};

export type ArtifactFence = {
	status: "cancelled-before-admission";
	dispatchKey: string;
	bindingDigest: string;
	namespace: string;
	sequence: number;
};

export type ArtifactAction =
	| { type: "admitted"; binding: ArtifactBinding; reviewIds: readonly string[] }
	| { type: "cancelled-before-admission"; bindingDigest: string }
	| { type: "launch"; slot: Slot }
	| { type: "native"; slot: Slot; native: Native }
	| { type: "completed"; slot: Slot; completion: Completion }
	| { type: "stop"; reason: StopReason }
	| { type: "drained"; digest: string }
	| { type: "publishing"; outputDigest: string }
	| { type: "acknowledged"; permit: Permit; publication: Publication };
export type ArtifactEvent = { type: "artifact-review"; key: string; action: ArtifactAction };

export const artifactKey = (key: unknown): key is string =>
	typeof key === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,191}$/.test(key);
export const artifactHash = (digest: unknown): digest is string =>
	typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest);

function requireTransition(condition: unknown, detail: string): asserts condition {
	if (!condition) throw Error(detail);
}

export function artifactExecutionHeld(row: ArtifactDispatch): boolean {
	return (
		!row.drainDigest &&
		row.children.some((child) => (row.stop ? child.started && !child.completion : !child.completion))
	);
}

export function artifactReviewHeld(row: ArtifactDispatch): boolean {
	return !row.publication && (!row.stop || row.permit !== null || artifactExecutionHeld(row));
}

export function applyArtifact(
	rows: Map<string, ArtifactDispatch>,
	fences: Map<string, ArtifactFence>,
	{ key, action }: ArtifactEvent,
	namespace: string,
	sequence: number,
): void {
	requireTransition(artifactKey(key), "invalid artifact review key");
	const row = rows.get(key);
	requireTransition(!fences.has(key), "artifact review key was cancelled before admission");
	if (action.type === "cancelled-before-admission") {
		requireTransition(!row && artifactHash(action.bindingDigest), "invalid pre-admission cancellation");
		fences.set(key, {
			status: action.type,
			dispatchKey: key,
			bindingDigest: action.bindingDigest,
			namespace,
			sequence,
		});
		return;
	}
	if (action.type === "admitted") {
		const { binding } = action;
		const slots = binding.participants.map((p) => p.slot).join(",");
		requireTransition(
			!row &&
				/^[0-9A-HJKMNP-TV-Z]{26}$/.test(binding.attempt) &&
				!Array.from(rows.values()).some((r) => r.attempt === binding.attempt) &&
				/^[a-z][a-z0-9]*-[a-f0-9]{6}$/.test(binding.source) &&
				artifactKey(binding.authorityRef) &&
				[binding.requestDigest, binding.bindingDigest, binding.authorityDigest].every(artifactHash) &&
				[
					binding.input.packetDigest,
					binding.input.roleDigest,
					binding.input.rubricDigest,
					binding.input.flowRev,
					binding.input.kindRev,
				].every(artifactHash) &&
				Number.isSafeInteger(binding.deadlineMs) &&
				binding.deadlineMs > 0 &&
				(slots === "lead" || slots === "testEvidenceSpecialist,lead") &&
				binding.participants.every(
					({ route, effort }) =>
						artifactKey(route.name) &&
						artifactKey(route.harness) &&
						!!route.model &&
						artifactHash(route.digest) &&
						Number.isSafeInteger(route.maxChargeMicros) &&
						route.maxChargeMicros >= 0 &&
						(effort === "medium" || effort === "high"),
				),
			"invalid or duplicate artifact review admission",
		);
		rows.set(key, {
			...binding,
			key,
			children: binding.participants.map((p) => ({ ...p, started: false, native: null, completion: null })),
			stop: null,
			drainDigest: null,
			permit: null,
			publication: null,
		});
		return;
	}
	requireTransition(row, "artifact review key is absent");
	switch (action.type) {
		case "launch":
		case "native":
		case "completed": {
			const index = row.children.findIndex((child) => child.slot === action.slot);
			requireTransition(index !== -1, "unknown artifact review participant");
			const child = { ...row.children[index] };
			if (action.type === "launch") {
				requireTransition(
					!row.stop &&
						!child.started &&
						row.children.slice(0, index).every((previous) => previous.completion?.outputDigest),
					"artifact review participant cannot launch",
				);
				child.started = true;
			} else if (action.type === "native") {
				requireTransition(
					child.started &&
						!child.native &&
						!child.completion &&
						!!action.native.session &&
						action.native.model === child.route.model &&
						!row.children.some(
							(other) => other.route.harness === child.route.harness && other.native?.session === action.native.session,
						),
					"artifact review native identity differs",
				);
				child.native = action.native;
			} else {
				const { completion } = action;
				const specialist =
					row.children[0].slot === "testEvidenceSpecialist" && action.slot === "lead"
						? row.children[0].completion?.outputDigest
						: null;
				requireTransition(
					child.started &&
						!child.completion &&
						(completion.outputDigest === null ||
							(child.native && artifactHash(completion.outputDigest) && completion.specialistDigest === specialist)),
					"artifact review completion lacks matching native or specialist evidence",
				);
				child.completion = completion;
			}
			const children = row.children.slice();
			children[index] = child;
			rows.set(key, { ...row, children });
			return;
		}
		case "stop":
			requireTransition(
				!row.stop && ["cancelled", "deadline", "revoked", "participant-failed"].includes(action.reason),
				"invalid artifact review stop",
			);
			rows.set(key, { ...row, stop: action.reason });
			return;
		case "drained":
			requireTransition(row.stop && !row.drainDigest && artifactHash(action.digest), "invalid artifact review drain");
			rows.set(key, { ...row, drainDigest: action.digest });
			return;
		case "publishing": {
			const lead = row.children.at(-1);
			requireTransition(
				!row.stop &&
					!row.permit &&
					!artifactExecutionHeld(row) &&
					lead?.native &&
					artifactHash(action.outputDigest) &&
					lead.completion?.outputDigest === action.outputDigest,
				"artifact review output cannot be permitted",
			);
			rows.set(key, {
				...row,
				permit: {
					namespace,
					sequence,
					key,
					attempt: row.attempt,
					bindingDigest: row.bindingDigest,
					lead: lead.native,
					outputDigest: action.outputDigest,
				},
			});
			return;
		}
		case "acknowledged":
			requireTransition(
				row.permit &&
					!row.publication &&
					canonicalJson(action.permit) === canonicalJson(row.permit) &&
					["published", "refused"].includes(action.publication.outcome) &&
					artifactHash(action.publication.receiptDigest),
				"artifact review acknowledgement differs from its permit",
			);
			rows.set(key, { ...row, publication: action.publication });
			return;
		default:
			throw Error("unknown artifact review journal action");
	}
}
