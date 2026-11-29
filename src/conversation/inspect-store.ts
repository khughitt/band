// Standalone, model-free process in a fresh mount and network namespace. No caller code is loaded.
import { copyFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inputDigest, invocation, scienceInputs } from "./science.ts";
import { lastEntry, responsesAfter } from "./store-view.ts";

const [scratch, requestId] = process.argv.slice(2);
for (const source of ["prior", "store"]) {
	if (source === "prior" && !existsSync("/prior/harness.sqlite")) continue;
	for (const suffix of ["", "-wal"]) {
		const file = `/${source}/harness.sqlite${suffix}`;
		if (existsSync(file)) copyFileSync(file, `/tmp/${source}${suffix}`);
	}
}
const start = existsSync("/tmp/prior") ? lastEntry("/tmp/prior") : 0;
const db = new DatabaseSync("/tmp/store", { readOnly: true });
try {
	const delta = "/pi/node_modules/@earendil-works/chord/dist/delta/index.js";
	const { apply } = await import(delta);
	const doc = (kind: string) => {
		const rows = db
			.prepare(`SELECT r.content, r.kind, r.version FROM document_revisions r JOIN documents d ON r.document_id=d.id
			WHERE d.kind=? AND d.owner_id=1 AND d.retired_at IS NULL ORDER BY r.seq`)
			.all(JSON.stringify(kind));
		if (!rows.length) return null;
		const base = rows.findLastIndex((row) => row.kind === "base");
		if (base < 0 || rows[base].version !== 1) throw new Error("missing supported document base");
		let value = JSON.parse(String(rows[base].content));
		for (const revision of rows.slice(base + 1)) {
			if (revision.kind !== "delta" || revision.version !== 1) throw new Error("unrecognized document revision");
			value = apply(value, JSON.parse(String(revision.content)));
		}
		return value;
	};
	const stranded = [];
	const live = db
		.prepare("SELECT id, record FROM tasks WHERE kind=? AND status != 'terminal'")
		.all(JSON.stringify("pi.tool"));
	for (const task of live) {
		const input = JSON.parse(String(task.record)).input;
		const entry = db.prepare("SELECT record FROM entries WHERE id=?").get(input.assistant);
		const call = JSON.parse(String(entry?.record)).model[0].content.find((c: { id?: string }) => c.id === input.callId);
		if (!call) throw new Error("missing stranded tool arguments");
		if (call.name !== "science_action") continue;
		const command = call.arguments.command;
		if (["run", "assess", "verify"].includes(command))
			stranded.push({
				invocation: invocation(Number(task.id)),
				command,
				input_digest: inputDigest(scienceInputs(call.arguments, scratch)),
			});
	}
	const sessionId = doc("pi.provider")?.sessionId;
	const question = doc("band.question");
	const request = db
		.prepare("SELECT id,status FROM submissions WHERE conversation_id=1 AND request_id=?")
		.get(JSON.stringify(requestId));
	const responses = responsesAfter("/tmp/store", start);
	const liveTasks = db.prepare("SELECT count(*) AS n FROM tasks WHERE status != 'terminal'").get()?.n;
	process.stdout.write(
		JSON.stringify({ sessionId, liveTasks, question, submission: request ?? null, stranded, responses }),
	);
} finally {
	db.close();
}
