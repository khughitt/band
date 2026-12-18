import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	classifySourceNotes,
	noteCursor,
	parseResolutionNote,
	publishSourceDecision,
	readSourceDecisions,
} from "../src/adapters/tasks/resolution.ts";
import { type Decision, type NoteClassification, type NoteCursor, decisionDigest } from "../src/decision.ts";
import { projectResolution } from "../src/resolution/index.ts";
import type { TaskDetail, TaskNote, TasksCli } from "../src/tasks-cli.ts";
import { ATTEMPT, decisionFixture, inputFixture } from "./helpers/resolution.ts";
import { addTask, externalPlan, makeProject, resetProvider } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const display = (d: Decision) =>
	d.actor.kind === "human"
		? d.actor.name.replace(/[\r\n]/g, " ")
		: `${d.actor.harness}${d.actor.model ? `/${d.actor.model}` : ""}`;
const caption = (d: Decision) => `${d.action} on attempt ${d.subject.attempt} by ${display(d)}`;
/** The live projection of the source notes appended after `cursor`, as the latest attempt's created event records it. */
function notesSince(cursor: NoteCursor | null, notes: TaskNote[], noteClasses: NoteClassification[]) {
	const i = inputFixture();
	const attempt = i.store.attempts[0];
	const created = attempt.ok ? attempt.events.find((e) => e.type === "created") : undefined;
	if (!i.task || !created) throw new Error("fixture needs a task and a created event");
	i.task.task.notes = notes;
	i.noteClasses = noteClasses;
	created.noteCursor = cursor ?? undefined;
	return projectResolution(i).notesSince;
}
const typed = (d: Decision, carrier: object) =>
	`band: attempt ${d.subject.attempt} — resolution ${JSON.stringify({ action: d.action, actorDisplay: display(d), id: d.id, ...carrier })}`;

function prepared(d = decisionFixture("accept")) {
	const root = tmpDir();
	const dir = join(root, "tasks", "files", d.source.ref);
	mkdirSync(dir, { recursive: true });
	const bytes = JSON.stringify(d);
	const digest = sha(bytes);
	const name = `${d.id}-${digest}.json`;
	const path = join(dir, name);
	writeFileSync(path, bytes);
	const detail = inputFixture().task as TaskDetail;
	detail.task.id = d.source.ref;
	detail.files = [{ name, path, bytes: Buffer.byteLength(bytes) }];
	detail.task.notes = [
		{ at: d.at, by: "human", text: `attached: ${name} (${Buffer.byteLength(bytes)} bytes): ${caption(d)}` },
	];
	return { root, dir, bytes, digest, name, path, detail, d };
}

function sourceCli(p: ReturnType<typeof prepared>) {
	return { showNoFetch: async () => p.detail, projectRecords: async () => p.root } as unknown as TasksCli;
}

describe("source resolution carriers", () => {
	it("recognizes the exclusive external registration carrier without turning it into a decision", () => {
		const subject = { ...decisionFixture("accept").subject, repository: "tst" };
		const text = `band: attempt ${ATTEMPT} — resolution ${JSON.stringify({
			action: "register-external-fix",
			actorDisplay: "operator",
			id: "register-A",
			registration: { operationId: "register-A", inputDigest: "a".repeat(64), subject },
		})}`;
		expect(parseResolutionNote(text)).toMatchObject({
			ok: true,
			value: { decision: null, retry: null, registration: { operationId: "register-A", subject } },
		});
		expect(parseResolutionNote(text.replace('"register-external-fix"', '"accept"'))).toMatchObject({ ok: false });
	});
	it("ordinary and malformed typed notes differ; exactly one strict carrier is required", () => {
		expect(parseResolutionNote("ordinary instruction")).toBeNull();
		for (const payload of [
			{},
			{ action: "accept", actorDisplay: "operator", id: "a" },
			{
				action: "accept",
				actorDisplay: "operator",
				id: "a",
				decision: decisionFixture("accept"),
				retry: { attempt: ATTEMPT, id: "a", digest: "a".repeat(64) },
			},
			{
				action: "accept",
				actorDisplay: "operator",
				id: "a",
				attachment: { path: "../escape", digest: "a".repeat(64) },
			},
		]) {
			expect(parseResolutionNote(`band: attempt ${ATTEMPT} — resolution ${JSON.stringify(payload)}`)).toMatchObject({
				ok: false,
			});
		}
		const d = decisionFixture("accept");
		expect(parseResolutionNote(typed(d, { decision: d }))).toMatchObject({
			ok: true,
			value: { decision: d, attachment: null, retry: null },
		});
		expect(parseResolutionNote(typed(d, { decision: { ...d, schema: 2 } }))).toMatchObject({ ok: false });
		expect(parseResolutionNote(typed(d, { decision: d }).replace(ATTEMPT, "01K0000000000000000000000B"))).toMatchObject(
			{ ok: false },
		);
	});
	it("verified human or controller prepared attachments are passive orphans even with stale expectations", async () => {
		const d = { ...decisionFixture("accept"), expectedDecisionIds: ["old-decision"] };
		const p = prepared(d);
		for (const by of ["human", "controller"]) {
			p.detail.task.notes[0].by = by;
			expect(await classifySourceNotes(d.source, p.detail, p.root)).toMatchObject([
				{ kind: "resolution-attachment", decisionId: d.id, orphan: true },
			]);
		}
		expect((await readSourceDecisions(sourceCli(p), d.source)).decisions).toEqual([]);
	});
	it("a typed reference commits exact bytes and judgments survive absent local execution logs", async () => {
		const p = prepared();
		p.detail.task.notes.push({
			at: p.d.at,
			by: "controller",
			text: typed(p.d, { attachment: { path: `tasks/files/${p.d.source.ref}/${p.name}`, digest: p.digest } }),
		});
		const read = await readSourceDecisions(sourceCli(p), p.d.source);
		expect(read.issues).toEqual([]);
		expect(read.decisions).toEqual([p.d]);
		expect(read.noteClasses.map((c) => c.kind)).toEqual(["resolution-attachment", "resolution"]);
		const input = inputFixture();
		input.store = { attempts: [], storeError: null };
		input.decisions = read.decisions;
		expect(projectResolution(input).attempts[0].judgment).toBe("accepted");
		const cursor = noteCursor([]);
		expect(notesSince(cursor, p.detail.task.notes, read.noteClasses)).toMatchObject({
			state: "known",
			count: 2,
			otherCount: 0,
		});
	});
	it.each([
		"tamper",
		"renamed",
		"missing",
		"byte-count",
		"inventory-count",
		"schema",
		"wrong-id",
		"wrong-source",
		"wrong-attempt",
		"inventory-traversal",
		"inventory-absolute",
		"symlink-file",
		"symlink-directory",
	])("refuses %s attachment evidence without granting passivity", async (mode) => {
		const p = prepared();
		if (mode === "tamper") writeFileSync(p.path, "different");
		if (mode === "renamed" || mode === "missing") renameSync(p.path, `${p.path}.old`);
		if (mode === "byte-count")
			p.detail.task.notes[0].text = p.detail.task.notes[0].text.replace(`(${p.bytes.length} bytes)`, "(1 bytes)");
		if (mode === "inventory-count") p.detail.files[0].bytes++;
		if (["schema", "wrong-id", "wrong-source", "wrong-attempt"].includes(mode)) {
			const altered = structuredClone(p.d) as unknown as Record<string, unknown>;
			if (mode === "schema") altered.schema = 2;
			if (mode === "wrong-id") altered.id = "other";
			if (mode === "wrong-source") altered.source = { ...p.d.source, ref: "tst-000000" };
			if (mode === "wrong-attempt") altered.subject = { ...p.d.subject, attempt: "invalid" };
			const bytes = JSON.stringify(altered);
			const digest = sha(bytes);
			const name = `${p.d.id}-${digest}.json`;
			writeFileSync(join(p.dir, name), bytes);
			p.detail.files = [{ name, path: join(p.dir, name), bytes: bytes.length }];
			p.detail.task.notes[0].text = `attached: ${name} (${bytes.length} bytes): ${caption(p.d)}`;
		}
		if (mode === "inventory-traversal") p.detail.files[0].path = join(p.root, "outside.json");
		if (mode === "inventory-absolute") p.detail.files[0].path = "/etc/passwd";
		if (mode === "symlink-file") {
			renameSync(p.path, join(p.root, "outside.json"));
			symlinkSync(join(p.root, "outside.json"), p.path);
		}
		if (mode === "symlink-directory") {
			renameSync(p.dir, join(p.root, "outside"));
			symlinkSync(join(p.root, "outside"), p.dir);
		}
		expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
		expect((await readSourceDecisions(sourceCli(p), p.d.source)).decisions).toEqual([]);
	});
	it("rejects unsafe typed handles before bytes are read, and keeps unrelated attachments ordinary", async () => {
		const p = prepared();
		for (const path of ["../outside.json", "/etc/passwd", `tasks/files/tst-000000/${p.name}`]) {
			p.detail.task.notes.push({
				at: p.d.at,
				by: "human",
				text: typed(p.d, { attachment: { path, digest: p.digest } }),
			});
			expect((await classifySourceNotes(p.d.source, p.detail, p.root)).at(-1)?.kind).toBe("invalid");
			p.detail.task.notes.pop();
		}
		p.detail.task.notes = [
			{ at: p.d.at, by: "human", text: "attached: screenshot.png (42 bytes): accept on attempt anything by human" },
		];
		expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("other");
	});
	it("caption and forged resolution-looking filenames alone prove nothing", async () => {
		const p = prepared();
		p.detail.files = [];
		expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
		p.detail.task.notes[0].text = `attached: fake-${"a".repeat(64)}.json (1 bytes): accept on attempt ${ATTEMPT} by operator`;
		expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
	});
	it("valid decisions remain available alongside missing or conflicting carriers", async () => {
		const p = prepared();
		p.detail.task.notes.push({ at: p.d.at, by: "human", text: typed(p.d, { decision: p.d }) });
		p.detail.task.notes.push({
			at: p.d.at,
			by: "human",
			text: typed(
				{ ...p.d, id: "missing" },
				{ attachment: { path: `tasks/files/${p.d.source.ref}/missing-${p.digest}.json`, digest: p.digest } },
			),
		});
		const read = await readSourceDecisions(sourceCli(p), p.d.source);
		expect(read.decisions).toContainEqual(p.d);
		expect(read.issues.length).toBeGreaterThan(0);
	});
});

describe("source note cursors", () => {
	it("hashes every ordered full note including author and detects edits/deletion/reorder/old cursors", () => {
		const notes = [
			{ at: "one", by: "human", text: "first" },
			{ at: "two", by: "controller", text: "second" },
		];
		const c = noteCursor(notes);
		expect(notesSince(c, [...notes, { at: "three", by: "band", text: "third" }], [])).toMatchObject({
			state: "known",
			count: 1,
			otherCount: 1,
		});
		for (const changed of [
			notes.slice(1),
			[notes[1], notes[0]],
			[{ ...notes[0], by: "other" }, notes[1]],
			[{ ...notes[0], text: "edited" }, notes[1]],
		])
			expect(notesSince(c, changed, [])).toMatchObject({ state: "unknown", count: null, otherCount: null });
		expect(notesSince(null, notes, []).state).toBe("unknown");
		expect(notesSince({ ...c, count: 99 }, notes, []).state).toBe("unknown");
	});
});

describe("publication", () => {
	const allow = async () => ({ ok: true as const, value: null });
	async function project() {
		const p = await makeProject();
		const ext = externalPlan(p);
		const id = await addTask(p, "Frozen decision", [
			"--process",
			"direct",
			"--size",
			"xs",
			"--complexity",
			"low",
			...ext.flags,
		]);
		resetProvider(ext.sentinel);
		const d = { ...decisionFixture("accept"), source: { kind: "tasks", project: p.prefix, ref: id } };
		return { ...p, id, d, sentinel: ext.sentinel };
	}
	it("publishes ordinary full decisions as two notes and never runs a document provider", async () => {
		const p = await project();
		const before = await p.tasks.showNoFetch(p.id);
		const cursor = noteCursor(before.task.notes);
		const result = await publishSourceDecision(p.tasks, p.d, allow);
		expect(result).toEqual({ ok: true, value: { attempt: ATTEMPT, id: p.d.id, digest: decisionDigest(p.d) } });
		const read = await readSourceDecisions(p.tasks, p.d.source);
		expect(read.decisions).toEqual([p.d]);
		expect(read.noteClasses.slice(-2).map((c) => c.kind)).toEqual(["resolution-attachment", "resolution"]);
		const after = await p.tasks.showNoFetch(p.id);
		expect(notesSince(cursor, after.task.notes, read.noteClasses)).toMatchObject({ count: 2, otherCount: 0 });
		expect(after.task.notes.slice(-2).every((n) => n.by !== "band")).toBe(true);
		expect(after.task.notes.at(-1)?.text).toContain('"action":"accept","actorDisplay":"operator","id":');
		expect(existsSync(p.sentinel)).toBe(false);
	});
	it("refused authority/evidence and stale expectations leave source entirely unchanged", async () => {
		const p = await project();
		const before = await p.tasks.showNoFetch(p.id);
		const deny = async () => ({
			ok: false as const,
			issues: [{ check: "authority-missing", detail: "No scoped instruction", attempt: ATTEMPT }],
		});
		expect(await publishSourceDecision(p.tasks, p.d, deny)).toMatchObject({ ok: false });
		expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
		expect(await publishSourceDecision(p.tasks, { ...p.d, expectedDecisionIds: ["stale"] }, allow)).toMatchObject({
			ok: false,
		});
		expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
	});
	it.each(["authorize-retry", "revoke-retry"])(
		"refuses a matching %s index as source-decision replay without writing",
		async (action) => {
			const p = await project();
			const retry = { attempt: ATTEMPT, id: p.d.id, digest: decisionDigest(p.d) };
			await p.tasks.note(
				p.id,
				`band: attempt ${ATTEMPT} — resolution ${JSON.stringify({ action, actorDisplay: "operator", id: p.d.id, retry })}`,
			);
			const before = await p.tasks.showNoFetch(p.id);
			expect(await publishSourceDecision(p.tasks, p.d, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
			const read = await readSourceDecisions(p.tasks, p.d.source);
			expect(read.decisions).toEqual([]);
			expect(read.retryRefs).toEqual([retry]);
			expect(existsSync(p.sentinel)).toBe(false);
		},
	);
	it("same-id identical committed replay precedes stale expectations and unavailable evidence", async () => {
		const p = await project();
		expect((await publishSourceDecision(p.tasks, p.d, allow)).ok).toBe(true);
		const correction = {
			...p.d,
			id: "reject-A",
			action: "request-changes" as const,
			replaces: p.d.id,
			expectedDecisionIds: [p.d.id],
		};
		expect((await publishSourceDecision(p.tasks, correction, allow)).ok).toBe(true);
		const before = await p.tasks.showNoFetch(p.id);
		const deny = async () => ({
			ok: false as const,
			issues: [{ check: "missing", detail: "frozen objects absent", attempt: ATTEMPT }],
		});
		expect((await publishSourceDecision(p.tasks, p.d, deny)).ok).toBe(true);
		expect(await publishSourceDecision(p.tasks, { ...p.d, reason: "conflicting same id" }, allow)).toMatchObject({
			ok: false,
		});
		expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
	});
	it("recovers prepared attachment without duplicate notes and verifies exact generated caption", async () => {
		const p = await project();
		p.d.actor = { kind: "human", name: "operator\nname" };
		const original = p.tasks.note.bind(p.tasks);
		p.tasks.note = async () => {
			throw new Error("crash before typed note");
		};
		await expect(publishSourceDecision(p.tasks, p.d, allow)).rejects.toThrow("crash");
		const preparedRead = await readSourceDecisions(p.tasks, p.d.source);
		expect(preparedRead.decisions).toEqual([]);
		expect(preparedRead.noteClasses.at(-1)).toMatchObject({ kind: "resolution-attachment", orphan: true });
		p.tasks.note = original;
		expect((await publishSourceDecision(p.tasks, p.d, allow)).ok).toBe(true);
		const detail = await p.tasks.showNoFetch(p.id);
		expect(detail.files).toHaveLength(1);
		expect(detail.task.notes.filter((n) => n.text.startsWith("attached:"))).toHaveLength(1);
		expect(detail.task.notes.find((n) => n.text.startsWith("attached:"))?.text).toContain(
			`accept on attempt ${ATTEMPT} by operator name`,
		);
	});
	it.each(["reason", "authorityRef", "evidence"])(
		"refuses embedded host locators in %s before writing",
		async (field) => {
			const p = await project();
			const d = structuredClone(p.d);
			if (field === "reason") d.reason = "read /home/private/secret";
			if (field === "authorityRef") d.authorityRef = "instruction file:///host/token";
			if (field === "evidence")
				d.dispositions = [
					{ findingId: "finding-a", outcome: "fixed", evidence: ["look /tmp/private-proof"], reason: "fixed" },
				];
			const before = await p.tasks.showNoFetch(p.id);
			expect(await publishSourceDecision(p.tasks, d, allow)).toMatchObject({ ok: false });
			expect(await p.tasks.showNoFetch(p.id)).toEqual(before);
		},
	);
});

describe("hostile source evidence", () => {
	it("an invalid typed reference cannot turn a prepared attachment into a committed one", async () => {
		const p = prepared();
		p.detail.task.notes.push({
			at: p.d.at,
			by: "human",
			text: typed(p.d, { attachment: { path: `tasks/files/${p.d.source.ref}/${p.name}`, digest: p.digest } }).replace(
				'"actorDisplay":"operator"',
				'"actorDisplay":"forged"',
			),
		});
		const classes = await classifySourceNotes(p.d.source, p.detail, p.root);
		expect(classes).toMatchObject([{ kind: "resolution-attachment", orphan: true }, { kind: "invalid" }]);
		expect((await readSourceDecisions(sourceCli(p), p.d.source)).decisions).toEqual([]);
	});
	it("unreadable payloads and malformed attachment-note lookalikes never become passive", async () => {
		const p = prepared();
		chmodSync(p.path, 0);
		try {
			expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
		} finally {
			chmodSync(p.path, 0o600);
		}
		for (const text of [
			`attached: ${p.name} (garbage bytes): ${caption(p.d)}`,
			`attached: ${p.name} (123): ${caption(p.d)}`,
		]) {
			p.detail.task.notes[0].text = text;
			expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
		}
	});
	it("inline carrier display and retry indexes reject host locators too", () => {
		const d = decisionFixture("accept");
		for (const text of [
			typed(d, { decision: d }).replace('"actorDisplay":"operator"', '"actorDisplay":"read /home/host/private"'),
			typed(decisionFixture("authorize-retry"), {
				retry: { attempt: ATTEMPT, id: d.id, digest: "a".repeat(64) },
			}).replace('"actorDisplay":"operator"', '"actorDisplay":"read /home/host/private"'),
		])
			expect(parseResolutionNote(text)).toMatchObject({ ok: false });
	});
	it("source collection rejects a wrong empty source instead of treating an empty history as authority", async () => {
		const p = prepared();
		p.detail.task.notes = [];
		expect(
			(await readSourceDecisions(sourceCli(p), { ...p.d.source, project: "wrong" })).issues.length,
		).toBeGreaterThan(0);
	});
	it("valid prepared bytes remain passive regardless of a human's presentation caption", async () => {
		const p = prepared();
		p.detail.task.notes[0].text = p.detail.task.notes[0].text.replace(caption(p.d), "Saved for discussion");
		expect(await classifySourceNotes(p.d.source, p.detail, p.root)).toMatchObject([
			{ kind: "resolution-attachment", orphan: true },
		]);
	});
});

describe("prepared publication verification", () => {
	it("verifies attachment bytes and band's generated caption before writing its typed reference", async () => {
		for (const fault of ["bytes", "caption"]) {
			const p = await makeProject();
			const id = await addTask(p, "Verify prepared bytes");
			const d = { ...decisionFixture("accept"), source: { kind: "tasks", project: p.prefix, ref: id } };
			const attach = p.tasks.attach.bind(p.tasks);
			p.tasks.attach = async (...args) => {
				const result = await attach(
					args[0],
					args[1],
					args[2],
					fault === "caption" ? "different generated caption" : args[3],
				);
				if (fault === "bytes") writeFileSync(result.path, "tampered");
				return result;
			};
			const result = await publishSourceDecision(p.tasks, d, async () => ({ ok: true, value: null }));
			expect(result).toMatchObject({ ok: false });
			expect((await p.tasks.showNoFetch(id)).task.notes.some((n) => n.text.includes("— resolution"))).toBe(false);
		}
	});
});

describe("attachment ledger binding", () => {
	it("typed reference cannot commit an attachment whose ledger count disagrees", async () => {
		const p = prepared();
		p.detail.task.notes[0].text = p.detail.task.notes[0].text.replace(
			`(${Buffer.byteLength(p.bytes)} bytes)`,
			"(1 bytes)",
		);
		p.detail.task.notes.push({
			at: p.d.at,
			by: "controller",
			text: typed(p.d, { attachment: { path: `tasks/files/${p.d.source.ref}/${p.name}`, digest: p.digest } }),
		});
		expect((await readSourceDecisions(sourceCli(p), p.d.source)).decisions).toEqual([]);
	});
});

describe("publication revalidation", () => {
	it("revalidates after preparation and refuses a new typed note when authority is withdrawn", async () => {
		const p = await makeProject();
		const id = await addTask(p, "Revalidate decision");
		const d = { ...decisionFixture("accept"), source: { kind: "tasks", project: p.prefix, ref: id } };
		let calls = 0;
		const validate = async () =>
			++calls === 1
				? { ok: true as const, value: null }
				: {
						ok: false as const,
						issues: [
							{ check: "authority-withdrawn", detail: "Instruction withdrawn after preparation", attempt: ATTEMPT },
						],
					};
		expect(await publishSourceDecision(p.tasks, d, validate)).toMatchObject({ ok: false });
		const read = await readSourceDecisions(p.tasks, d.source);
		expect(read.decisions).toEqual([]);
		expect(read.noteClasses.at(-1)).toMatchObject({ kind: "resolution-attachment", orphan: true });
	});
});

describe("exact attachment encoding", () => {
	it("rejects invalid UTF-8 rather than silently replacing decision bytes", async () => {
		const p = prepared();
		const bytes = Buffer.from(p.bytes);
		bytes[bytes.indexOf("Scoped")] = 0xff;
		const digest = sha(bytes);
		const name = `${p.d.id}-${digest}.json`;
		const path = join(p.dir, name);
		writeFileSync(path, bytes);
		p.detail.files = [{ name, path, bytes: bytes.length }];
		p.detail.task.notes[0].text = `attached: ${name} (${bytes.length} bytes): ${caption(p.d)}`;
		expect((await classifySourceNotes(p.d.source, p.detail, p.root))[0].kind).toBe("invalid");
	});
});
