import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "../../request.ts";
import { type Issue, type Result, parseSubject, portable } from "../../resolution-schema.ts";
import {
	type Actor,
	type Decision,
	type DecisionRef,
	type NoteClassification,
	type NoteCursor,
	type RegistrationProof,
	type RegistrationRef,
	type Resolution,
	type SourceId,
	activeDecisions,
	decisionDigest,
	parseDecision,
	parseObservationIntent,
} from "../../resolution.ts";
import type { TaskDetail, TaskNote, TasksCli } from "../../tasks-cli.ts";

export type PublicationValidator = (d: Decision) => Promise<Result<null>>;
type Envelope = {
	action: string;
	actorDisplay: string;
	id: string;
	decision: Decision | null;
	attachment: { path: string; digest: string } | null;
	retry: DecisionRef | null;
	registration: RegistrationRef | null;
};
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({ check, detail, attempt });
const fail = (detail: string, attempt: string | null = null): Result<never> => ({
	ok: false,
	issues: [issue("resolution-invalid", detail, attempt)],
});
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const attemptPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const decisionName = /^([A-Za-z0-9][A-Za-z0-9_-]*)-([a-f0-9]{64})\.json$/;
export const actorDisplay = (d: { actor: Actor }): string =>
	(d.actor.kind === "human" ? d.actor.name : `${d.actor.harness}${d.actor.model ? `/${d.actor.model}` : ""}`).replace(
		/[\r\n]/g,
		" ",
	);
const caption = (d: Decision) => `${d.action} on attempt ${d.subject.attempt} by ${actorDisplay(d)}`;
const reference = (d: Decision): DecisionRef => ({ attempt: d.subject.attempt, id: d.id, digest: decisionDigest(d) });
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const keys = (v: Record<string, unknown>, wanted: string[]) => same(Object.keys(v).sort(), wanted.sort());
const portableHandle = (path: unknown): path is string =>
	typeof path === "string" &&
	/^tasks\/files\/[a-z][a-z0-9-]*-[a-f0-9]{6}\/[A-Za-z0-9][A-Za-z0-9_-]*-[a-f0-9]{64}\.json$/.test(path);
const displayAgrees = (e: Envelope, d: Decision) =>
	e.id === d.id && e.action === d.action && e.actorDisplay === actorDisplay(d);

/** A typed but invalid envelope is evidence of a problem, never an ordinary instruction. */
export function parseResolutionNote(text: string): Result<Envelope> | null {
	const prefix = /^band: attempt (\S+) — resolution (.*)$/s.exec(text);
	if (!prefix)
		return /^(?:band: attempt .* — resolution(?:\s|$))/.test(text) ? fail("malformed resolution envelope") : null;
	try {
		const v: unknown = JSON.parse(prefix[2]);
		portable(v);
		if (
			!attemptPattern.test(prefix[1]) ||
			!object(v) ||
			typeof v.action !== "string" ||
			typeof v.actorDisplay !== "string" ||
			!v.actorDisplay ||
			typeof v.id !== "string" ||
			!idPattern.test(v.id)
		)
			return fail("invalid resolution identity");
		const carriers = ["decision", "attachment", "retry", "registration"].filter((k) => Object.hasOwn(v, k));
		if (carriers.length !== 1 || !keys(v, ["action", "actorDisplay", "id", carriers[0]]))
			return fail("expected exactly one resolution carrier");
		const e: Envelope = {
			action: v.action,
			actorDisplay: v.actorDisplay,
			id: v.id,
			decision: null,
			attachment: null,
			retry: null,
			registration: null,
		};
		if (carriers[0] === "decision") {
			const parsed = parseDecision(v.decision);
			if (!parsed.ok) return parsed;
			if (["authorize-retry", "revoke-retry"].includes(parsed.value.action))
				return fail("retry records require a local-log reference");
			if (parsed.value.subject.attempt !== prefix[1] || !displayAgrees(e, parsed.value))
				return fail("envelope and decision disagree");
			e.decision = parsed.value;
		} else if (carriers[0] === "attachment") {
			const a = v.attachment;
			if (
				!object(a) ||
				!keys(a, ["path", "digest"]) ||
				!portableHandle(a.path) ||
				typeof a.digest !== "string" ||
				!digestPattern.test(a.digest)
			)
				return fail("invalid attachment reference");
			const name = decisionName.exec(a.path.split("/").at(-1) ?? "");
			if (!name || name[1] !== e.id || name[2] !== a.digest) return fail("attachment identity mismatch");
			e.attachment = { path: a.path, digest: a.digest };
		} else if (carriers[0] === "registration") {
			const r = v.registration;
			if (
				!object(r) ||
				!keys(r, ["operationId", "inputDigest", "subject"]) ||
				r.operationId !== e.id ||
				typeof r.inputDigest !== "string" ||
				!digestPattern.test(r.inputDigest) ||
				e.action !== "register-external-fix"
			)
				return fail("invalid registration reference");
			const subject = parseSubject(r.subject);
			if (!subject.ok || subject.value.kind !== "git" || subject.value.attempt !== prefix[1])
				return fail("registration subject mismatch");
			e.registration = { operationId: e.id, inputDigest: r.inputDigest, subject: subject.value };
		} else {
			const r = v.retry;
			if (
				!["authorize-retry", "revoke-retry"].includes(e.action) ||
				!object(r) ||
				!keys(r, ["attempt", "id", "digest"]) ||
				r.attempt !== prefix[1] ||
				r.id !== e.id ||
				typeof r.digest !== "string" ||
				!digestPattern.test(r.digest)
			)
				return fail("invalid retry reference");
			e.retry = r as DecisionRef;
		}
		return { ok: true, value: e };
	} catch {
		return fail("malformed resolution JSON");
	}
}

export const registrationName = (r: RegistrationRef) => `registration-${r.operationId}-${r.inputDigest}.json`;

/** Source-owned proof binds every portable semantic field; it establishes no execution claim. */
export async function readRegistrationProof(
	source: SourceId,
	detail: TaskDetail,
	recordsRoot: string,
	ref: RegistrationRef | string,
): Promise<Result<RegistrationProof>> {
	try {
		const name = typeof ref === "string" ? ref : registrationName(ref);
		if (!/^registration-[A-Za-z0-9][A-Za-z0-9_-]*-[a-f0-9]{64}\.json$/.test(name))
			return fail("invalid registration proof filename");
		const files = detail.files.filter((f) => f.name === name);
		if (files.length !== 1 || !sourceValid(source, detail))
			return fail("registration proof inventory missing or ambiguous");
		const file = files[0];
		const root = await realpath(recordsRoot);
		const dir = join(root, "tasks", "files", source.ref);
		if (
			(await realpath(dir)) !== dir ||
			![join(dir, name), join(resolve(recordsRoot), "tasks", "files", source.ref, name)].includes(file.path)
		)
			return fail("registration proof escapes source records");
		const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		let bytes: Buffer;
		try {
			if (!(await handle.stat()).isFile() || (await realpath(`/proc/self/fd/${handle.fd}`)) !== join(dir, name))
				return fail("registration proof is not an owned regular file");
			bytes = await handle.readFile();
		} finally {
			await handle.close();
		}
		if (
			file.bytes !== bytes.length ||
			!detail.task.notes.some((n) =>
				new RegExp(`^attached: ${name.replaceAll(".", "\\.")} \\(${bytes.length} bytes\\)(?:: |$)`).test(n.text),
			)
		)
			return fail("registration proof ledger missing or mismatched");
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const proof: unknown = JSON.parse(text);
		portable(proof);
		if (
			!object(proof) ||
			!keys(proof, ["schema", "intent", "subject", "manifest"]) ||
			proof.schema !== 1 ||
			text !== canonicalJson(proof)
		)
			return fail("registration proof schema or canonical encoding invalid");
		const intent = parseObservationIntent(proof.intent);
		const s = parseSubject(proof.subject);
		if (
			!intent.ok ||
			intent.value.operation !== "register-external-fix" ||
			!s.ok ||
			s.value.kind !== "git" ||
			!same(intent.value.source, source)
		)
			return fail("registration intent/source/subject/digest mismatch");
		const reference = {
			operationId: intent.value.id,
			inputDigest: hash(canonicalJson(intent.value)),
			subject: s.value,
		};
		if (name !== registrationName(reference) || (typeof ref !== "string" && !same(ref, reference)))
			return fail("registration intent/source/subject/digest mismatch");
		const manifest = proof.manifest;
		if (
			!object(manifest) ||
			!keys(manifest, ["schema", "subject", "paths", "retainedRefs"]) ||
			manifest.schema !== 1 ||
			!same(manifest.subject, s.value) ||
			!Array.isArray(manifest.paths) ||
			manifest.paths.some((p) => typeof p !== "string" || !p || p.startsWith("/") || p.split("/").includes(".."))
		)
			return fail("registration manifest invalid");
		const subject = s.value;
		const { manifestDigest, ...unsigned } = subject;
		if (hash(canonicalJson({ ...manifest, subject: unsigned })) !== manifestDigest)
			return fail("registration manifest digest mismatch");
		const refs = [
			["tree", s.value.tree],
			["head", s.value.head],
			["start", s.value.startCommit],
			["review", s.value.reviewBase],
		].map(([role, id]) => `refs/band/artifacts/${subject.attempt}/${subject.tree}/${role}-${id}`);
		if (
			!same(manifest.retainedRefs, refs) ||
			s.value.repository !== source.project ||
			s.value.startCommit !== intent.value.subject.head ||
			s.value.reviewBase !== intent.value.reviewBase
		)
			return fail("registration manifest retention or base binding mismatch");
		return { ok: true, value: proof as RegistrationProof };
	} catch {
		return fail("registration proof unavailable or malformed");
	}
}

function sourceValid(s: SourceId, detail: TaskDetail): boolean {
	return (
		s.kind === "tasks" &&
		/^[a-z][a-z0-9-]*$/.test(s.project) &&
		new RegExp(`^${s.project}-[a-f0-9]{6}$`).test(s.ref) &&
		detail.task.id === s.ref
	);
}
const inside = (root: string, path: string) =>
	path === root ||
	(!relative(root, path).startsWith(`..${sep}`) && relative(root, path) !== ".." && !isAbsolute(relative(root, path)));

/** Inventory is a locator only. Validate its containment before opening attachment bytes. */
async function attachmentDecision(
	source: SourceId,
	detail: TaskDetail,
	recordsRoot: string,
	name: string,
): Promise<Result<Decision>> {
	const match = decisionName.exec(name);
	if (!match || !sourceValid(source, detail)) return fail("attachment source or filename mismatch");
	const inventory = detail.files.filter((f) => f.name === name);
	if (inventory.length !== 1) return fail("attachment missing or ambiguous in source inventory");
	const file = inventory[0];
	try {
		const root = await realpath(recordsRoot);
		const expected = join(root, "tasks", "files", source.ref);
		const dir = await realpath(expected);
		if (!inside(expected, dir) || !isAbsolute(file.path)) return fail("attachment directory escapes task records");
		const supplied = resolve(file.path);
		// The inventory must name this task's exact handle, through either spelling of the records root.
		if (
			supplied !== join(resolve(recordsRoot), "tasks", "files", source.ref, name) &&
			supplied !== join(expected, name)
		)
			return fail("attachment inventory path disagrees with task handle");
		const actual = await realpath(supplied);
		if (!inside(dir, actual)) return fail("attachment symlink escapes task directory");
		const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		let bytes: Buffer;
		try {
			// Check the opened file too: a renamed parent or swapped symlink must not widen the read.
			if (!inside(dir, await realpath(`/proc/self/fd/${handle.fd}`)) || !(await handle.stat()).isFile())
				return fail("opened attachment escaped task directory or is not a regular file");
			bytes = await handle.readFile();
		} finally {
			await handle.close();
		}
		if (bytes.length !== file.bytes || !Number.isSafeInteger(file.bytes) || hash(bytes) !== match[2])
			return fail("attachment length or digest mismatch");
		const parsed = parseDecision(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
		if (!parsed.ok) return parsed;
		const d = parsed.value;
		if (d.id !== match[1] || !same(d.source, source) || ["authorize-retry", "revoke-retry"].includes(d.action))
			return fail("attachment payload source or id mismatch");
		return parsed;
	} catch {
		return fail("attachment evidence unavailable or unreadable");
	}
}

/** All source readers use this classifier, including passive orphan preparation notes. */
export async function classifySourceNotes(
	source: SourceId,
	detail: TaskDetail,
	recordsRoot: string,
): Promise<NoteClassification[]> {
	const result: NoteClassification[] = [];
	const committedNames = new Set<string>();
	for (const [index, n] of detail.task.notes.entries()) {
		const c: NoteClassification = { index, kind: "other", decisionId: null, orphan: false, issues: [] };
		const parsed = parseResolutionNote(n.text);
		if (parsed !== null) {
			if (!parsed.ok) {
				c.kind = "invalid";
				c.issues = parsed.issues;
			} else {
				const e = parsed.value;
				let error: Result<never> | null = null;
				if (!sourceValid(source, detail)) error = fail("source binding mismatch");
				else if (e.decision && !same(e.decision.source, source)) error = fail("decision names another source");
				else if (e.registration) {
					const proof = await readRegistrationProof(source, detail, recordsRoot, e.registration);
					if (!proof.ok) error = proof;
					else if (actorDisplay(proof.value.intent) !== e.actorDisplay)
						error = fail("registration actor display differs");
				} else if (e.attachment) {
					const name = e.attachment.path.split("/").at(-1) as string;
					if (e.attachment.path !== `tasks/files/${source.ref}/${name}`)
						error = fail("attachment handle names another task");
					else {
						const d = await attachmentDecision(source, detail, recordsRoot, name);
						if (!d.ok) error = d;
						else if (d.value.subject.attempt !== /^band: attempt (\S+)/.exec(n.text)?.[1] || !displayAgrees(e, d.value))
							error = fail("attachment envelope and payload disagree");
					}
				}
				if (error && !error.ok) {
					c.kind = "invalid";
					c.issues = error.issues;
				} else {
					c.kind = "resolution";
					c.decisionId = e.id;
					if (e.attachment) committedNames.add(e.attachment.path.split("/").at(-1) as string);
					if (e.registration) committedNames.add(registrationName(e.registration));
				}
			}
		} else {
			const attached = /^attached: (\S+) \((\d+) bytes\)(?:: (.*))?$/.exec(n.text);
			if (attached?.[1].startsWith("registration-")) {
				const file = detail.files.find((f) => f.name === attached[1]);
				const proof = await readRegistrationProof(source, detail, recordsRoot, attached[1]);
				if (!proof.ok || Number(attached[2]) !== file?.bytes) {
					c.kind = "invalid";
					c.issues = proof.ok ? [issue("resolution-invalid", "registration byte count mismatch")] : proof.issues;
				} else {
					c.kind = "resolution-attachment";
					c.decisionId = proof.value.intent.id;
				}
			} else if (attached && decisionName.test(attached[1])) {
				const d = await attachmentDecision(source, detail, recordsRoot, attached[1]);
				const file = detail.files.find((f) => f.name === attached[1]);
				if (!d.ok || Number(attached[2]) !== file?.bytes) {
					c.kind = "invalid";
					c.issues = d.ok ? [issue("resolution-invalid", "attachment note byte count mismatch")] : d.issues;
				} else {
					c.kind = "resolution-attachment";
					c.decisionId = d.value.id;
					c.orphan = !committedNames.has(attached[1]);
				}
			} else if (decisionName.test(/^attached: (\S+)/.exec(n.text)?.[1] ?? "")) {
				c.kind = "invalid";
				c.issues = [issue("resolution-invalid", "malformed resolution attachment note")];
			} else if (/^band: attempt \S+ (?:started|claimed|working)/.test(n.text)) c.kind = "execution";
		}
		result.push(c);
	}
	const verifiedNames = new Set(
		result
			.filter((c) => c.kind === "resolution-attachment")
			.map((c) => /^attached: (\S+)/.exec(detail.task.notes[c.index].text)?.[1]),
	);
	for (const c of result.filter((c) => c.kind === "resolution")) {
		const parsed = parseResolutionNote(detail.task.notes[c.index].text);
		const attachment = parsed?.ok ? parsed.value.attachment : null;
		if (attachment && !verifiedNames.has(attachment.path.split("/").at(-1))) {
			c.kind = "invalid";
			c.issues = [issue("resolution-invalid", "attachment reference lacks a verified attachment ledger note")];
			committedNames.delete(attachment.path.split("/").at(-1) as string);
		}
	}
	for (const c of result.filter((c) => c.kind === "resolution-attachment")) {
		const name = /^attached: (\S+)/.exec(detail.task.notes[c.index].text)?.[1] as string;
		c.orphan = !committedNames.has(name);
	}
	return result;
}

export async function readSourceDecisions(
	tasks: TasksCli,
	source: SourceId,
	readTask = () => tasks.showNoFetch(source.ref),
): Promise<{
	detail: TaskDetail;
	decisions: Decision[];
	retryRefs: DecisionRef[];
	registrations: { reference: RegistrationRef; proof: RegistrationProof }[];
	noteClasses: NoteClassification[];
	issues: Issue[];
}> {
	const detail = await readTask();
	const root = await tasks.projectRecords(source.project);
	const noteClasses = await classifySourceNotes(source, detail, root);
	const issues = noteClasses.flatMap((c) => c.issues);
	if (!sourceValid(source, detail)) issues.push(issue("resolution-invalid", "source/task binding mismatch"));
	const decisions: Decision[] = [];
	const retryRefs: DecisionRef[] = [];
	const registrations: { reference: RegistrationRef; proof: RegistrationProof }[] = [];
	for (const c of noteClasses.filter((c) => c.kind === "resolution")) {
		const parsed = parseResolutionNote(detail.task.notes[c.index].text);
		if (!parsed?.ok) continue;
		const e = parsed.value;
		if (e.registration) {
			const proof = await readRegistrationProof(source, detail, root, e.registration);
			if (!proof.ok) issues.push(...proof.issues);
			else registrations.push({ reference: e.registration, proof: proof.value });
			continue;
		}
		if (e.retry) {
			if (!retryRefs.some((r) => same(r, e.retry))) retryRefs.push(e.retry);
			continue;
		}
		let d = e.decision;
		if (e.attachment) {
			const read = await attachmentDecision(source, detail, root, e.attachment.path.split("/").at(-1) as string);
			if (!read.ok) {
				issues.push(...read.issues);
				continue;
			}
			d = read.value;
		}
		if (d && !decisions.some((existing) => same(existing, d))) decisions.push(d);
	}
	issues.push(...activeDecisions(decisions).issues);
	const refs = new Map<string, DecisionRef>();
	for (const r of retryRefs) {
		const old = refs.get(r.id);
		if (old && !same(old, r))
			issues.push(issue("decision-conflict", "different retry references share an id", r.attempt));
		else refs.set(r.id, r);
	}
	for (const r of registrations)
		if (
			decisions.some((d) => d.id === r.reference.operationId) ||
			retryRefs.some((d) => d.id === r.reference.operationId) ||
			registrations.some((other) => other.reference.operationId === r.reference.operationId && !same(other, r))
		)
			issues.push(
				issue("decision-conflict", "registration operation id has conflicting proofs", r.reference.subject.attempt),
			);
	return { detail, decisions, retryRefs, registrations, noteClasses, issues };
}

export function noteCursor(notes: TaskNote[]): NoteCursor {
	return { count: notes.length, digest: hash(canonicalJson(notes)) };
}
export function notesSince(
	cursor: NoteCursor | null,
	notes: TaskNote[],
	classes: NoteClassification[],
): Resolution["notesSince"] {
	if (
		!cursor ||
		!Number.isSafeInteger(cursor.count) ||
		cursor.count < 0 ||
		cursor.count > notes.length ||
		noteCursor(notes.slice(0, cursor.count)).digest !== cursor.digest
	)
		return { state: "unknown", count: null, notes: [], classifications: [], otherCount: null };
	const appended = notes.slice(cursor.count);
	const classifications = classes.filter((c) => c.index >= cursor.count && c.index < notes.length);
	const passive = new Set(
		classifications.filter((c) => c.kind === "resolution" || c.kind === "resolution-attachment").map((c) => c.index),
	);
	return {
		state: "known",
		count: appended.length,
		notes: appended,
		classifications,
		otherCount: appended.length - passive.size,
	};
}

/** Replays precede expectation checks; every new write still needs current evidence and authority. */
export async function validatePublication(
	tasks: TasksCli,
	d: Decision,
	validate: PublicationValidator,
): Promise<Result<{ reference: DecisionRef; replay: boolean }>> {
	const parsed = parseDecision(d);
	if (!parsed.ok) return parsed;
	const ref = reference(d);
	const source = await readSourceDecisions(tasks, d.source);
	const committed = source.decisions.filter((p) => p.id === d.id);
	const indexes = source.retryRefs.filter((p) => p.id === d.id);
	if (source.registrations.some((r) => r.reference.operationId === d.id))
		return fail("registration id cannot commit a decision", d.subject.attempt);
	if (indexes.length && d.action !== "authorize-retry" && d.action !== "revoke-retry")
		return fail("retry index cannot commit a source-owned decision", d.subject.attempt);
	if (committed.some((p) => !same(p, d)) || indexes.some((p) => !same(p, ref)))
		return fail("same decision id has a conflicting committed payload", d.subject.attempt);
	if (committed.some((p) => same(p, d))) return { ok: true, value: { reference: ref, replay: true } };
	if (source.issues.length) return { ok: false, issues: source.issues };
	const active = activeDecisions(source.decisions);
	const ids = active.active.map((p) => p.id).sort();
	if (!same(ids, d.expectedDecisionIds)) return fail("expected active source decisions are stale", d.subject.attempt);
	if (d.replaces !== null && !ids.includes(d.replaces))
		return fail("replaced decision is not active", d.subject.attempt);
	const candidate = activeDecisions([...source.decisions, d]);
	if (candidate.issues.length) return { ok: false, issues: candidate.issues };
	const approved = await validate(d);
	if (!approved.ok) return approved;
	return { ok: true, value: { reference: ref, replay: indexes.some((p) => same(p, ref)) } };
}

export async function publishSourceDecision(
	tasks: TasksCli,
	d: Decision,
	validate: PublicationValidator,
): Promise<Result<DecisionRef>> {
	if (["authorize-retry", "revoke-retry"].includes(d.action))
		return fail("retry publication requires authoritative local logging", d.subject.attempt);
	const checked = await validatePublication(tasks, d, validate);
	if (!checked.ok) return checked;
	if (checked.value.replay) return { ok: true, value: checked.value.reference };
	const bytes = canonicalJson(d);
	let carrier: object;
	if (Buffer.byteLength(bytes, "utf8") <= 256) carrier = { decision: d };
	else {
		const digest = hash(bytes);
		const name = `${d.id}-${digest}.json`;
		const detail = await tasks.showNoFetch(d.source.ref);
		if (detail.files.some((f) => f.name === name)) {
			const found = await attachmentDecision(d.source, detail, await tasks.projectRecords(d.source.project), name);
			if (!found.ok || !same(found.value, d)) return found.ok ? fail("prepared attachment differs") : found;
		} else {
			const dir = await mkdtemp(join(tmpdir(), "band-decision-"));
			try {
				const path = join(dir, name);
				await writeFile(path, bytes, { mode: 0o600 });
				await tasks.attach(d.source.ref, path, name, caption(d));
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
			const prepared = await tasks.showNoFetch(d.source.ref);
			const verified = await attachmentDecision(d.source, prepared, await tasks.projectRecords(d.source.project), name);
			if (!verified.ok) return verified;
			const expectedNote = `attached: ${name} (${Buffer.byteLength(bytes, "utf8")} bytes): ${caption(d)}`;
			if (!same(verified.value, d) || !prepared.task.notes.some((n) => n.text === expectedNote))
				return fail("generated attachment caption or payload was not verified", d.subject.attempt);
		}
		carrier = { attachment: { path: `tasks/files/${d.source.ref}/${name}`, digest } };
	}
	const current = await validatePublication(tasks, d, validate);
	if (!current.ok) return current;
	if (current.value.replay) return { ok: true, value: current.value.reference };
	const envelope = { action: d.action, actorDisplay: actorDisplay(d), id: d.id, ...carrier };
	await tasks.note(d.source.ref, `band: attempt ${d.subject.attempt} — resolution ${JSON.stringify(envelope)}`);
	const reread = await readSourceDecisions(tasks, d.source);
	if (!reread.decisions.some((p) => same(p, d)) || reread.issues.length)
		return {
			ok: false,
			issues: [
				...reread.issues,
				issue("publication-unconfirmed", "source decision was not verified", d.subject.attempt),
			],
		};
	return { ok: true, value: checked.value.reference };
}
