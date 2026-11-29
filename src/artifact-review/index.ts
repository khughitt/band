import { join } from "node:path";
/** Attended artifact review execution and source publication arbitration. */
import { setTimeout as delay } from "node:timers/promises";
import {
	type AdmissionStore,
	type ArtifactAction,
	type ArtifactDispatch,
	type ArtifactFence,
	type Native,
	type Participant,
	type Permit,
	type Publication,
	type Route,
	type StopReason,
	admissionValue,
	artifactExecutionHeld,
	artifactReviewHeld,
	evidenceDigest,
	readAdmission,
	updateArtifactReview,
} from "../admission/index.ts";
import { type Attempt, createAttempt } from "../attempts.ts";
import { writeTasksShim } from "../environment.ts";
import { ulid } from "../ids.ts";
import { canonicalJson } from "../request.ts";
import { badExit } from "../runtime/index.ts";
import type { Exit } from "../scopes.ts";
import { type Submission, decodeAuthority, decodeSubmission, pinnedBytes, requireArtifact } from "./input.ts";
import { artifactAttempts, readOutput, sealOutput } from "./storage.ts";

type RunInput = {
	attempt: Attempt;
	participant: Participant;
	work: Submission["work"];
	packet: Buffer;
	rubric: Buffer;
	role: Buffer;
	tasksShim: string | null;
	specialist: { digest: string; bytes: Buffer } | null;
	signal: AbortSignal;
	deadlineMs: number;
};
export type ArtifactRuntime = {
	resolve(name: string, source: string): Route | Promise<Route>;
	run(
		input: RunInput,
		start: <T>(launch: () => T) => T,
		observe: (native: Native) => void,
	): Promise<{
		native: Native | null;
		output: Buffer | null;
		readPaths: readonly string[];
		specialistDigest: string | null;
		exit: Exit;
		usage: Record<string, unknown>;
		drained: boolean;
	}>;
	drain(row: ArtifactDispatch): Promise<Record<string, unknown>>;
};
export type ArtifactReviewOptions = {
	store: AdmissionStore;
	kindRev?: string;
	defaultLead?: string;
	tasksBin?: string;
	authority?: (ref: string) => unknown;
	runtime?: ArtifactRuntime;
	drain?: ArtifactRuntime["drain"];
	reviewIds?: () => Promise<string[]>;
	now?: () => number;
};

function requireRow(row: ArtifactDispatch | undefined): ArtifactDispatch {
	requireArtifact(row, "artifact review key is absent");
	return row;
}

const journalRace = (check: string) => check === "admission-busy" || check === "admission-stale";

export function artifactReview(options: ArtifactReviewOptions) {
	const { store, runtime } = options;
	const { stateRoot } = store.config;
	const now = options.now ?? Date.now;
	const authority = (ref: string, key: string, source: string) =>
		decodeAuthority(options.authority?.(ref), key, source);

	function invalid(row: ArtifactDispatch): StopReason | null {
		if (now() >= row.deadlineMs) return "deadline";
		try {
			return evidenceDigest(authority(row.authorityRef, row.key, row.source)) === row.authorityDigest
				? null
				: "revoked";
		} catch {
			return "revoked";
		}
	}

	async function update(
		key: string,
		decide: (row: ArtifactDispatch | undefined, fence: ArtifactFence | undefined) => ArtifactAction | null,
	) {
		for (let tries = 0; ; tries++) {
			const result = updateArtifactReview(store, key, decide);
			if (result.ok) return result.value;
			if (!journalRace(result.check) || tries >= 60) throw Error(`${result.check}: ${result.detail}`);
			await delay(15);
		}
	}

	async function stateFor(key: string) {
		for (let tries = 0; ; tries++) {
			const result = readAdmission(store);
			if (result.ok) return { row: result.value.artifacts.get(key), fence: result.value.artifactFences.get(key) };
			if (!journalRace(result.check) || tries >= 60) throw Error(`${result.check}: ${result.detail}`);
			await delay(15);
		}
	}

	function specialistEvidence(row: ArtifactDispatch) {
		const specialist = row.children.find((p) => p.slot === "testEvidenceSpecialist");
		if (!specialist) return null;
		const digest = specialist.completion?.outputDigest;
		requireArtifact(
			digest && row.children.at(-1)?.completion?.specialistDigest === digest,
			"artifact review specialist evidence is missing",
		);
		const bytes = readOutput(stateRoot, row.attempt, specialist.slot, digest);
		return { digest, bytes };
	}

	function inspectRow(row: ArtifactDispatch) {
		const lead = row.children.at(-1);
		const digest = lead?.completion?.outputDigest;
		let handoff = null;
		if (digest && lead?.native && (!row.stop || row.permit)) {
			const specialist = specialistEvidence(row);
			handoff = {
				outputDigest: digest,
				native: lead.native,
				harness: lead.route.harness,
				outputBase64: readOutput(stateRoot, row.attempt, "lead", digest).toString("base64"),
				specialist: specialist
					? { digest: specialist.digest, outputBase64: specialist.bytes.toString("base64") }
					: null,
			};
		}
		return {
			status:
				row.publication?.outcome ??
				(row.permit
					? "publishing"
					: row.stop
						? artifactExecutionHeld(row)
							? "draining"
							: "stopped"
						: handoff
							? "sealed"
							: "admitted"),
			...row,
			namespace: store.namespace,
			executionHeld: artifactExecutionHeld(row),
			reviewHeld: artifactReviewHeld(row),
			handoff,
		};
	}

	const inspect = async (key: string) => {
		const { row, fence } = await stateFor(key);
		return row ? inspectRow(row) : (fence ?? { status: "absent", dispatchKey: key, namespace: store.namespace });
	};

	async function drain(row: ArtifactDispatch) {
		if (!artifactExecutionHeld(row)) return row;
		const drainRuntime = runtime?.drain ?? options.drain;
		if (!drainRuntime) return row;
		const evidence = await drainRuntime(row);
		if (evidence.drained !== true) return row;
		return requireRow(
			(
				await update(row.key, (current) =>
					current && artifactExecutionHeld(current) ? { type: "drained", digest: evidenceDigest(evidence) } : null,
				)
			).row,
		);
	}

	async function stop(key: string, reason: StopReason) {
		const { row } = await update(key, (row) => (requireRow(row).stop ? null : { type: "stop", reason }));
		return drain(requireRow(row));
	}

	async function cancel(key: string, namespace: string, bindingDigest: string) {
		requireArtifact(namespace === store.namespace, "artifact review journal namespace differs");
		const { row, fence } = await update(key, (current, stopped) => {
			const bound = current ?? stopped;
			requireArtifact(!bound || bound.bindingDigest === bindingDigest, "artifact review dispatch binding differs");
			if (stopped || current?.stop) return null;
			return current ? { type: "stop", reason: "cancelled" } : { type: "cancelled-before-admission", bindingDigest };
		});
		return fence ?? inspectRow(await drain(requireRow(row)));
	}

	async function execute(
		submission: Omit<Submission, "expectedNamespace" | "expectedBindingDigest">,
		row: ArtifactDispatch,
		context: {
			packet: Buffer;
			rubric: Buffer;
			role: Buffer;
		},
		signal: AbortSignal,
	) {
		if (!runtime) throw Error("artifact review runtime is unavailable");
		const attempt = createAttempt(
			artifactAttempts(stateRoot),
			{
				item: { source: "artifact-review", ref: row.source },
				dispatchKey: row.key,
				bindingDigest: row.bindingDigest,
			},
			row.attempt,
		);
		const cancel = new AbortController();
		const abort = AbortSignal.any([signal, cancel.signal]);
		const watch = async () => {
			try {
				const current = requireRow((await stateFor(row.key)).row);
				const reason = signal.aborted ? "cancelled" : invalid(current);
				if (reason && !current.stop) {
					await update(row.key, (latest) => (requireRow(latest).stop ? null : { type: "stop", reason }));
					cancel.abort();
				} else if (current.stop) cancel.abort();
			} catch (error) {
				cancel.abort(error);
			}
		};
		let watching = false;
		const watcher = setInterval(() => {
			if (watching) return;
			watching = true;
			void watch().finally(() => {
				watching = false;
			});
		}, 100);
		let specialist: RunInput["specialist"] = null;
		try {
			const tasksShim = options.tasksBin ? writeTasksShim(join(attempt.dir, "bin"), options.tasksBin) : null;
			for (const participant of row.participants) {
				const observed: { native?: Native } = {};
				const result = await runtime.run(
					{
						attempt,
						participant,
						work: submission.work,
						...context,
						tasksShim,
						specialist,
						signal: abort,
						deadlineMs: row.deadlineMs,
					},
					<T>(launch: () => T): T => {
						let launched: { value: T } | undefined;
						admissionValue(
							updateArtifactReview(
								store,
								row.key,
								(current) => {
									const state = requireRow(current);
									if (state.stop) return null;
									const reason = signal.aborted ? "cancelled" : invalid(state);
									return reason ? { type: "stop", reason } : { type: "launch", slot: participant.slot };
								},
								() => {
									requireArtifact(!abort.aborted && !invalid(row), "artifact review authority changed before spawn");
									launched = { value: launch() };
								},
							),
						);
						requireArtifact(launched, "artifact review launch was stopped");
						return launched.value;
					},
					(native) => {
						requireArtifact(!observed.native, "more than one native session observed for a participant");
						admissionValue(
							updateArtifactReview(store, row.key, () => ({ type: "native", slot: participant.slot, native })),
						);
						observed.native = native;
					},
				);
				const reads = submission.work.requiredReads.every((path) => result.readPaths.includes(path));
				const authentic =
					observed.native &&
					result.native &&
					canonicalJson(observed.native) === canonicalJson(result.native) &&
					result.native.effort === participant.effort;
				const usable =
					result.drained &&
					!badExit(result.exit) &&
					authentic &&
					reads &&
					result.specialistDigest === (specialist?.digest ?? null) &&
					result.output?.length &&
					result.output.length <= 1024 * 1024 &&
					(!specialist || result.output.includes(specialist.digest, 0, "ascii"));
				const digest =
					result.output?.length && result.output.length <= 1024 * 1024
						? sealOutput(stateRoot, row.attempt, participant.slot, result.output)
						: null;
				attempt.log.append("artifact-participant-result", {
					slot: participant.slot,
					native: result.native,
					reads: result.readPaths,
					exit: result.exit,
					usage: result.usage,
					outputDigest: digest,
					drained: result.drained,
				});
				if (result.drained)
					await update(row.key, () => ({
						type: "completed",
						slot: participant.slot,
						completion: {
							exit: result.exit,
							usage: result.usage,
							readPaths: result.readPaths,
							outputDigest: usable ? digest : null,
							specialistDigest: result.specialistDigest,
						},
					}));
				if (!usable || !digest) throw Error("participant output, required reads or drain could not be authenticated");
				if (participant.slot === "testEvidenceSpecialist")
					specialist = { digest, bytes: readOutput(stateRoot, row.attempt, participant.slot, digest) };
			}
		} catch (error) {
			attempt.log.append("artifact-review-interrupted", { detail: (error as Error).message });
			await stop(row.key, signal.aborted ? "cancelled" : (invalid(row) ?? "participant-failed"));
		} finally {
			clearInterval(watcher);
			attempt.lock.release();
		}
	}

	async function submit(value: unknown, signal: AbortSignal) {
		const { expectedNamespace, expectedBindingDigest, ...submission } = decodeSubmission(
			value,
			options.defaultLead ?? "pi-hyper-readonly",
		);
		requireArtifact(expectedNamespace === store.namespace, "artifact review journal namespace differs");
		const { work, team, dispatchKey: key, assignment } = submission;
		const requestDigest = evidenceDigest(submission);
		const { row: existing, fence } = await stateFor(key);
		if (fence || existing) {
			requireArtifact(
				(fence ?? existing)?.bindingDigest === expectedBindingDigest &&
					(!existing || existing.requestDigest === requestDigest),
				"artifact review dispatch binding differs",
			);
			return fence ?? inspectRow(requireRow(existing));
		}
		requireArtifact(options.kindRev === work.kindRev, "artifact review kind pin differs");
		requireArtifact(runtime, "artifact review has no qualified participant runtime");
		const grant = authority(work.authorityRef, key, work.source);
		requireArtifact(
			grant.invocation === work.invocation && !signal.aborted && now() < grant.deadlineMs,
			"missing or expired attended invocation",
		);
		requireArtifact(grant.workDigest === evidenceDigest(work), "attended authority covers different frozen work");
		requireArtifact(
			canonicalJson(grant.assignment) === canonicalJson(assignment),
			"review assignment is not authorized",
		);
		const names = team.testEvidenceSpecialist ? [team.testEvidenceSpecialist, team.lead] : [team.lead];
		requireArtifact(
			names.every((name) => grant.routes.includes(name)) && grant.launches >= names.length && grant.concurrency >= 1,
			"review team exceeds its attended grant",
		);
		const context = {
			packet: pinnedBytes(work.packet),
			rubric: pinnedBytes(work.rubric),
			role: pinnedBytes(work.role),
		};
		const routes = await Promise.all(names.map((name) => runtime.resolve(name, work.source)));
		const cost = routes.reduce((sum, route) => sum + route.maxChargeMicros, 0);
		requireArtifact(
			Number.isSafeInteger(cost) &&
				cost <= grant.maxChargeMicros &&
				routes.every((route, index) => names[index] === route.name),
			"review charge or route differs from grant",
		);
		const participants: Participant[] = routes.map((route, index) => {
			const lead = index === routes.length - 1;
			return {
				route,
				slot: lead ? "lead" : "testEvidenceSpecialist",
				effort: lead ? (assignment?.level ?? "high") : "high",
			};
		});
		const reviewIds = (await options.reviewIds?.()) ?? [];
		const authorityDigest = evidenceDigest(grant);
		const binding = {
			attempt: ulid(),
			source: work.source,
			requestDigest,
			authorityRef: work.authorityRef,
			authorityDigest,
			bindingDigest: evidenceDigest({ requestDigest, authorityDigest, participants }),
			deadlineMs: grant.deadlineMs,
			participants,
			input: {
				tree: work.tree,
				base: work.base,
				packetDigest: work.packet.sha256,
				roleDigest: work.role.sha256,
				rubricDigest: work.rubric.sha256,
				flowRev: work.flowRev,
				kindRev: work.kindRev,
				invocation: work.invocation,
				assignmentRef: assignment?.ref ?? null,
			},
		};
		requireArtifact(
			binding.bindingDigest === expectedBindingDigest,
			"resolved artifact review binding differs from source",
		);
		const result = await update(key, (current, stopped) => {
			if (stopped) {
				requireArtifact(stopped.bindingDigest === expectedBindingDigest, "artifact review dispatch binding differs");
				return null;
			}
			if (current) {
				requireArtifact(
					current.requestDigest === requestDigest && current.bindingDigest === binding.bindingDigest,
					"artifact review dispatch binding differs",
				);
				return null;
			}
			requireArtifact(
				!signal.aborted &&
					now() < grant.deadlineMs &&
					evidenceDigest(authority(work.authorityRef, key, work.source)) === authorityDigest,
				"attended authority changed during admission",
			);
			return { type: "admitted", binding, reviewIds };
		});
		if (result.fence) return result.fence;
		const row = requireRow(result.row);
		if (result.committed) await execute(submission, row, context, signal);
		return inspectRow(requireRow((await stateFor(key)).row));
	}

	async function permit(key: string, attempt: string, outputDigest: string) {
		const { row } = await update(key, (row) => {
			const current = requireRow(row);
			requireArtifact(current.attempt === attempt, "artifact review attempt differs");
			if (current.permit) requireArtifact(current.permit.outputDigest === outputDigest, "publication output differs");
			if (current.stop) return null;
			const reason = invalid(current);
			if (reason) return { type: "stop", reason };
			if (current.permit) return null;
			readOutput(stateRoot, attempt, "lead", outputDigest);
			specialistEvidence(current);
			return { type: "publishing", outputDigest };
		});
		const current = requireRow(row);
		if (current.stop) await drain(current);
		requireArtifact(current.permit, "publication was stopped before a permit was issued");
		return current.permit;
	}

	async function ack(key: string, permit: Permit, publication: Publication) {
		const { row } = await update(key, (row) => {
			const current = requireRow(row);
			requireArtifact(
				current.permit && canonicalJson(permit) === canonicalJson(current.permit),
				"acknowledgement does not match the durable publication permit",
			);
			if (!current.publication) return { type: "acknowledged", permit, publication };
			requireArtifact(
				canonicalJson(current.publication) === canonicalJson(publication),
				"publication already has another result",
			);
			return null;
		});
		return inspectRow(requireRow(row));
	}

	return { submit, inspect, cancel, permit, ack };
}
