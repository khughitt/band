import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { captureArtifact } from "../adapters/tasks/change.ts";
import {
	actorDisplay,
	noteCursor,
	readRegistrationProof,
	readSourceDecisions,
	registrationName,
} from "../adapters/tasks/resolution.ts";
import { type Attempt, createAttempt, isDocumentAttempt } from "../attempts.ts";
import {
	type ArtifactManifest,
	type ObservationInput,
	type RegistrationProof,
	activeDecisions,
	parseObservationIntent,
} from "../decision.ts";
import { EventLog } from "../events.ts";
import type { CodeSubject, Result } from "../frozen-subject.ts";
import { ulid } from "../ids.ts";
import { type LockHandle, tryLock } from "../lock.ts";
import { canonicalJson } from "../request.ts";
import { type Run, TasksCli } from "../tasks-cli.ts";
import { type ResolutionInput, projectResolution } from "./resolution.ts";
import { tryItemLock } from "./store.ts";

export type ObservationDeps = {
	attemptsRoot: string;
	tasksBin: string;
	callerCwd: string;
	env: Record<string, string>;
	run: Run;
};

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const sha = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const fail = (check: string, attempt: string | null = null): Result<never> => ({
	ok: false,
	issues: [{ check, detail: check, attempt }],
});

export function parseObservationInput(value: unknown): Result<ObservationInput> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("observation-input-invalid");
	const { workspace, ...intent } = value as Record<string, unknown>;
	if (
		typeof workspace !== "string" ||
		!isAbsolute(workspace) ||
		resolve(workspace) !== workspace ||
		workspace.includes("\0")
	)
		return fail("workspace-locator-invalid");
	const parsed = parseObservationIntent(intent);
	return parsed.ok ? { ok: true, value: { ...parsed.value, workspace } } : parsed;
}

function durableFile(path: string, text: string) {
	const fd = openSync(path, "w", 0o600);
	try {
		writeFileSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	const dir = openSync(resolve(path, ".."), "r");
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
}

/** Concrete operator observation, never a worker execution. Exact replay is the only resume operation. */
export async function recordObservation(
	input: ObservationInput,
	d: ObservationDeps,
	read: () => Promise<ResolutionInput>,
): Promise<Result<{ attempt: string; subject: CodeSubject }>> {
	const { workspace, ...intent } = input;
	if (input.source.kind !== "tasks") return fail("source-unsupported");
	let item: LockHandle | null = null;
	const held: LockHandle[] = [];
	try {
		item = tryItemLock(d.attemptsRoot, input.source);
		if (!item) return fail("item-locked");
		let snapshot = await read();
		// Capture and registration bind Git objects to an attempt; a document kind's attempt has none (spec §7).
		const named = input.operation === "register-external-fix" ? input.subject.attempt : input.attempt;
		if (snapshot.store.attempts.some((a) => a.ok && a.summary.id === named && isDocumentAttempt(a.events)))
			return fail("observation-unsupported", named);
		const operations = snapshot.store.attempts.filter(
			(a) =>
				a.ok &&
				a.summary.ref === input.source.ref &&
				a.summary.project === input.source.project &&
				(a.events.find((e) => e.type === "created")?.registration as { operationId?: unknown } | undefined)
					?.operationId === input.id,
		);
		if (operations.length > 1) return fail("registration-operation-conflict");
		const prior = operations[0];
		const created = prior?.ok ? prior.events.find((e) => e.type === "created") : undefined;
		if (created && !same((created.registration as { localIntent?: unknown }).localIntent, input))
			return fail("registration-operation-conflict");
		const attemptId = input.operation === "capture-artifact" ? input.attempt : prior?.ok ? prior.summary.id : ulid();
		const subjectAttempt = input.operation === "register-external-fix" ? input.subject.attempt : input.attempt;
		const ids = [...new Set([subjectAttempt, attemptId])].sort();
		let a: Attempt | undefined;
		const registry = new TasksCli({ bin: d.tasksBin, cwd: d.callerCwd, env: d.env });
		const root = await registry.projectRoot(input.source.project);
		const recordsRoot = await registry.projectRecords(input.source.project);
		const tasks = new TasksCli({ bin: d.tasksBin, cwd: root, env: d.env });
		for (const id of ids) {
			if (id === attemptId && !prior && input.operation === "register-external-fix") continue;
			const dir = join(d.attemptsRoot, id);
			if (!existsSync(dir)) return fail("attempt-evidence-unavailable", id);
			const lock = tryLock(join(dir, "lock"));
			if (!lock) return fail("attempt-locked", id);
			held.push(lock);
			if (id === attemptId) a = { id, dir, lock, log: new EventLog(join(dir, "events.jsonl")) };
		}
		if (!prior && input.operation === "register-external-fix" && ids.at(-1) !== attemptId)
			return fail("registration-lock-order-refused");
		snapshot = await read();
		const source = await readSourceDecisions(tasks, input.source);
		if (source.decisions.some((d) => d.id === input.id) || source.retryRefs.some((d) => d.id === input.id))
			return fail("registration-operation-conflict", attemptId);
		const committed = source.registrations.find((r) => r.reference.operationId === input.id);
		if (committed && (!same(committed.proof.intent, intent) || committed.reference.subject.attempt !== attemptId))
			return fail("registration-operation-conflict", attemptId);
		if (a?.log.read().events.some((e) => e.type === "ended") && input.operation === "register-external-fix") {
			if (!committed) return fail("registration-source-evidence-unavailable", attemptId);
			const evidence = snapshot.evidence.find((e) => same(e.subject, committed.reference.subject));
			return evidence && evidence.issues.length === 0
				? { ok: true, value: { attempt: attemptId, subject: committed.reference.subject } }
				: fail("frozen-evidence-unavailable", attemptId);
		}
		if (source.issues.length) return { ok: false, issues: source.issues };
		if (
			!same(
				activeDecisions(source.decisions)
					.active.map((d) => d.id)
					.sort(),
				input.expectedDecisionIds,
			)
		)
			return fail("source-expectations-stale", attemptId);
		if (snapshot.request.id === null || input.request.id === null || snapshot.request.id !== input.request.id)
			return fail("request-mismatch", attemptId);
		if (snapshot.task?.claim) return fail("workspace-ownership-uncertain", attemptId);
		const old = projectResolution(snapshot).attempts.find((a) => a.id === subjectAttempt);
		if (!old || old.ended === null) return fail("unfinished-attempt", subjectAttempt);
		const physicalWorkspace = realpathSync(workspace);
		for (const candidate of snapshot.store.attempts)
			if (candidate.ok && candidate.summary.id !== attemptId) {
				const events = candidate.events;
				const uncertain =
					!candidate.summary.ended ||
					(events.some((e) => e.type === "workspace-intent") &&
						!events.some((e) => e.type === "workspace-result" && e.ok === true));
				if (!uncertain) continue;
				for (const event of events.filter((e) => ["workspace", "workspace-intent"].includes(e.type))) {
					if (typeof event.path !== "string" || !isAbsolute(event.path))
						return fail("workspace-ownership-uncertain", candidate.summary.id);
					let recordedWorkspace: string;
					try {
						recordedWorkspace = realpathSync(event.path);
					} catch {
						return fail("workspace-ownership-uncertain", candidate.summary.id);
					}
					if (recordedWorkspace === physicalWorkspace)
						return fail("workspace-ownership-uncertain", candidate.summary.id);
				}
			}
		const git = async (path: string, ...args: string[]) => {
			const r = await d.run(
				"git",
				["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
				path,
			);
			if (r.code !== 0) throw new Error("workspace Git evidence unavailable");
			return r.out.trim();
		};
		if (
			(await git(physicalWorkspace, "rev-parse", "--show-toplevel")) !== physicalWorkspace ||
			(await git(physicalWorkspace, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
				(await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"))
		)
			return fail("workspace-repository-mismatch", attemptId);
		const startCommit = input.operation === "register-external-fix" ? input.subject.head : input.startCommit;
		if (input.operation === "register-external-fix") {
			const evidence = snapshot.evidence.find((e) => same(e.subject, input.subject));
			if (!evidence || evidence.issues.length) return fail("frozen-evidence-unavailable", subjectAttempt);
			if (
				input.fix.findingIds.some((id) => !evidence.findings.some((f) => f.id === id)) ||
				input.fix.unverifiedIds.some((id) => !evidence.unverified.some((u) => u.id === id))
			)
				return fail("fix-evidence-invalid", subjectAttempt);
			if ((await git(root, "rev-parse", `${input.subject.head}^{tree}`)) !== input.subject.tree)
				return fail("fix-tree-mismatch", subjectAttempt);
			const ancestor = await d.run(
				"git",
				["merge-base", "--is-ancestor", input.subject.head, "HEAD"],
				physicalWorkspace,
			);
			if (ancestor.code !== 0) return fail("fix-base-mismatch", subjectAttempt);
		} else {
			if (
				old.subject?.kind === "git" &&
				(old.subject.startCommit !== input.startCommit || old.subject.reviewBase !== input.reviewBase)
			)
				return fail("capture-base-mismatch", subjectAttempt);
			const priorWorkspace = old.agentEvidence.find((e) => e.type === "workspace");
			if (
				priorWorkspace &&
				(priorWorkspace.branchPoint !== input.startCommit ||
					(priorWorkspace.reviewBase !== undefined && priorWorkspace.reviewBase !== input.reviewBase))
			)
				return fail("capture-base-mismatch", subjectAttempt);
			const created = old.agentEvidence.find((e) => e.type === "created");
			if (
				(created?.startCommit !== undefined && created.startCommit !== input.startCommit) ||
				(created?.reviewBase !== undefined && created.reviewBase !== input.reviewBase)
			)
				return fail("capture-base-mismatch", subjectAttempt);
			for (const [base, tip] of [
				[input.reviewBase, input.startCommit],
				[input.startCommit, "HEAD"],
			]) {
				if ((await git(physicalWorkspace, "cat-file", "-t", base)) !== "commit")
					return fail("capture-base-mismatch", subjectAttempt);
				const ancestry = await d.run(
					"git",
					["--no-lazy-fetch", "--no-replace-objects", "merge-base", "--is-ancestor", base, tip],
					physicalWorkspace,
				);
				if (ancestry.code === 1) return fail("capture-base-mismatch", subjectAttempt);
				if (ancestry.code !== 0) return fail("frozen-evidence-unavailable", subjectAttempt);
			}
			const replay = old.agentEvidence.find((e) => e.type === "artifact-captured" && e.operationId === input.id);
			if (replay) {
				if (!same(replay.intent, input)) return fail("capture-operation-conflict", subjectAttempt);
				return { ok: true, value: { attempt: attemptId, subject: replay.subject as CodeSubject } };
			}
		}
		if (!a) {
			if (input.operation !== "register-external-fix") return fail("attempt-evidence-unavailable", attemptId);
			a = createAttempt(
				d.attemptsRoot,
				{
					origin: "external",
					item: { source: input.source.kind, ref: input.source.ref },
					project: input.source.project,
					root,
					request: { id: input.request.id, idReason: input.request.reason },
					noteCursor: noteCursor(source.detail.task.notes),
					registration: { operationId: input.id, inputDigest: sha(intent), intent, localIntent: input },
					fix: input.fix,
					fixes: { attempt: input.subject.attempt, revision: input.subject.head },
				},
				attemptId,
			);
			held.push(a.lock);
		}
		let events = a.log.read().events;
		let subject = events.filter((e) => e.type === "artifact").at(-1)?.subject as CodeSubject | undefined;
		if (input.operation === "capture-artifact") subject = undefined;
		if (!subject) {
			const captured = await captureArtifact({
				a,
				source: input.source,
				startCommit,
				reviewBase: input.reviewBase,
				run: d.run,
				ws: {
					path: physicalWorkspace,
					name: "external",
					branch: await git(physicalWorkspace, "symbolic-ref", "--short", "HEAD"),
					branchPoint: startCommit,
					reviewBase: input.reviewBase,
					defaultBranch: "",
				},
			});
			if (!captured.ok) return captured;
			subject = captured.value.subject;
		}
		const checked = await read();
		const evidence = checked.evidence.find((e) => same(e.subject, subject));
		if (!evidence || evidence.issues.length) return fail("frozen-evidence-unavailable", attemptId);
		if (input.operation === "capture-artifact") {
			a.log.append("artifact-captured", { operationId: input.id, intent: input, subject });
			return { ok: true, value: { attempt: attemptId, subject } };
		}
		const reference = { operationId: input.id, inputDigest: sha(intent), subject };
		const artifact = a.log
			.read()
			.events.filter((e) => e.type === "artifact" && same(e.subject, subject))
			.at(-1);
		if (!artifact) return fail("frozen-evidence-unavailable", attemptId);
		const manifest: ArtifactManifest = {
			schema: 1,
			subject,
			paths: evidence.paths,
			retainedRefs: artifact.retainedRefs as string[],
		};
		const proof: RegistrationProof = {
			schema: 1,
			intent: intent as RegistrationProof["intent"],
			subject,
			manifest,
		};
		const name = registrationName(reference);
		const path = join(a.dir, name);
		durableFile(path, canonicalJson(proof));
		let detail = await tasks.showNoFetch(input.source.ref);
		if (!detail.files.some((f) => f.name === name))
			await tasks.attach(input.source.ref, path, name, `external registration ${input.id}`);
		detail = await tasks.showNoFetch(input.source.ref);
		const verified = await readRegistrationProof(input.source, detail, recordsRoot, reference);
		if (!verified.ok) return verified;
		const latest = await read();
		const currentSource = await readSourceDecisions(tasks, input.source);
		if (currentSource.issues.length) return { ok: false, issues: currentSource.issues };
		if (
			!same(
				activeDecisions(currentSource.decisions)
					.active.map((d) => d.id)
					.sort(),
				input.expectedDecisionIds,
			)
		)
			return fail("source-expectations-stale", attemptId);
		if (
			latest.request.id !== input.request.id ||
			latest.task?.claim ||
			latest.issues.some((i) => i.check === "source-changed")
		)
			return fail("source-changed", attemptId);
		const text = `band: attempt ${attemptId} — resolution ${JSON.stringify({ action: input.operation, actorDisplay: actorDisplay(input), id: input.id, registration: reference })}`;
		if (!detail.task.notes.some((n) => n.text === text)) await tasks.note(input.source.ref, text);
		const confirmed = await readSourceDecisions(tasks, input.source);
		if (
			confirmed.issues.length ||
			!confirmed.registrations.some((r) => same(r.reference, reference) && same(r.proof, proof))
		)
			return fail("registration-note-unconfirmed", attemptId);
		events = a.log.read().events;
		if (!events.some((e) => e.type === "reported" && e.origin === "external" && e.text === text))
			a.log.append("reported", { write: "note", ref: input.source.ref, text, origin: "external" });
		durableFile(
			join(a.dir, "attempt-report.md"),
			`# External artifact observation\n\nRegistration: ${input.id}\n\nSubject: ${canonicalJson(subject)}\n\nFix provenance: ${canonicalJson(input.fix)}\n\nNo execution verdict was produced. Human judgment is a separate source decision.\n`,
		);
		a.log.append("ended", { reason: "external-registered" });
		return { ok: true, value: { attempt: attemptId, subject } };
	} catch {
		return fail("external-observation-unavailable");
	} finally {
		for (const lock of held.reverse()) lock.release();
		item?.release();
	}
}
