// The host passes durable projections to the grant holder before permitting another research turn.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BandEvent } from "../events.ts";
import { strictJson } from "../strict-json.ts";
import type { AutonomyLaunch, Opened } from "./launch.ts";
import { isUuid } from "./question.ts";
import type { ConversationRecord } from "./record.ts";
import { type TurnReport, parseReport, parseResponses } from "./turn.ts";

type Research = AutonomyLaunch & { research: NonNullable<AutonomyLaunch["research"]> };
type Stranded = { invocation: string; command: string; input_digest: string };
type HistoryInvocation = Stranded & {
	session_id: string;
	acts: { corpus: string; entry: string; intent: string; records: string[][] }[];
	outcome: { done?: string[][]; refusal?: { code: string; message: string; data: object } };
};
type HistoryEnvelope = { envelope_id: string; session_id: string; invocations: HistoryInvocation[] };

function keys(value: unknown, ...fields: string[]) {
	return typeof value === "object" && value !== null && Object.keys(value).sort().join() === fields.sort().join();
}

function pairs(value: unknown) {
	return (
		Array.isArray(value) &&
		value.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "string" && v.length > 0))
	);
}

function validInvocation(i: HistoryInvocation, session: string) {
	if (
		!keys(i, "session_id", "invocation", "command", "input_digest", "acts", "outcome") ||
		i.session_id !== session ||
		!i.command ||
		!/^[A-Za-z0-9_-]{1,64}$/.test(i.invocation) ||
		!/^[a-f0-9]{64}$/.test(i.input_digest) ||
		!Array.isArray(i.acts) ||
		!i.acts.every(
			(a) =>
				keys(a, "corpus", "entry", "intent", "records") &&
				a.corpus &&
				/^[a-f0-9]{64}$/.test(a.entry) &&
				/^[a-f0-9]{64}$/.test(a.intent) &&
				pairs(a.records),
		)
	)
		return false;
	const o = i.outcome;
	return keys(o, "done")
		? pairs(o.done)
		: keys(o, "refusal") &&
				keys(o.refusal, "code", "message", "data") &&
				typeof o.refusal?.code === "string" &&
				typeof o.refusal.message === "string" &&
				typeof o.refusal.data === "object";
}

export function recoveredOutcome(prior: HistoryEnvelope, task: Stranded) {
	const matches = prior.invocations.filter(
		(i) =>
			validInvocation(i, prior.session_id) &&
			i.invocation === task.invocation &&
			i.command === task.command &&
			i.input_digest === task.input_digest,
	);
	if (matches.length !== 1) throw new Error("stranded scientific effect requires recovery");
	return {
		...task,
		envelope_id: prior.envelope_id,
		session_id: prior.session_id,
		acts: matches[0].acts,
		outcome: matches[0].outcome,
	};
}

function control(launch: Research, op: string, args: string[], payload?: unknown) {
	const data = execFileSync(launch.executable, ["allowance", op, launch.research.allowance, ...args], {
		env: launch.env,
		timeout: 30_000,
		maxBuffer: 8 * 1024 * 1024,
		input: payload === undefined ? undefined : JSON.stringify(payload),
		encoding: "utf8",
	});
	return strictJson(data) as Record<string, unknown>;
}

function inspect(record: ConversationRecord, events: BandEvent[], turn: number, opened: Opened, requestId: string) {
	const stores = events.filter((e) => e.type === "store" && Number(e.turn) <= turn);
	if (stores.at(-1)?.turn !== turn) throw new Error("missing imported store for this research envelope");
	const conversation = record.definition.conversationId;
	if (!isUuid(conversation)) throw new Error("missing research identity");
	const source = dirname(fileURLToPath(import.meta.url));
	const node = realpathSync(process.execPath);
	const args = [
		"--unshare-all",
		"--die-with-parent",
		"--new-session",
		"--clearenv",
		"--tmpfs",
		"/tmp",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--ro-bind",
		"/usr",
		"/usr",
	];
	for (const lib of ["/lib", "/lib64"]) if (existsSync(lib)) args.push("--ro-bind", lib, lib);
	args.push(
		"--ro-bind",
		node,
		"/node",
		"--ro-bind",
		source,
		"/src",
		"--ro-bind",
		join(record.dir, "stores", String(turn)),
		"/store",
	);
	const prior = stores.at(-2);
	if (prior) args.push("--ro-bind", join(record.dir, "stores", String(prior.turn)), "/prior");
	args.push("--ro-bind", realpathSync(record.definition.piInstall), "/pi");
	args.push("--", "/node", "/src/inspect-store.ts", opened.scratch, requestId);
	const view = JSON.parse(
		execFileSync("/usr/bin/bwrap", args, {
			encoding: "utf8",
			env: { PATH: "/usr/bin" },
			timeout: 30_000,
			maxBuffer: 8 * 1024 * 1024,
		}),
	);
	if (!isUuid(view.sessionId) || !Array.isArray(view.stranded)) throw new Error("invalid store inspection");
	view.responses = parseResponses(view.responses);
	return view;
}

export function reconcileResearch(record: ConversationRecord, launch: Research, resume: boolean) {
	const C = record.definition.conversationId;
	if (!isUuid(C)) throw new Error("missing host conversation identity");
	const { events } = record.log.read();
	const ended = events.filter((e) => e.type === "turn-ended" && e.runId);
	let provider: string | undefined;
	let stranded: Stranded[] = [];
	let lastRun: string | undefined;
	for (const e of ended) {
		const turn = Number(e.turn);
		const open = events.find((x) => x.type === "turn-opened" && x.turn === turn)?.opened as Opened | undefined;
		if (!open?.run || open.run.id !== e.runId) throw new Error("missing research opening");
		lastRun = open.run.id;
		const request = events.find((x) => x.type === "turn-launch" && x.turn === turn);
		const view = inspect(record, events, turn, open, String(request?.requestId ?? ""));
		if (provider && view.sessionId !== provider) throw new Error("research store changed provider session");
		provider = view.sessionId;
		const report = e.report as TurnReport | null;
		if (
			report &&
			(report.sessionId !== provider ||
				!report.responses ||
				JSON.stringify(report.responses) !== JSON.stringify(view.responses))
		)
			throw new Error("turn report differs from imported store");
		const answerId = request?.answerId ?? null;
		const history = view.question?.history ?? [];
		const answered =
			answerId &&
			history.find(
				(q: { questionId: string; answer?: { answerId: string } }) =>
					q.questionId === request?.questionId && q.answer?.answerId === answerId,
			);
		const payload = {
			version: "band-turn.v1",
			provider_session_id: provider,
			submission_id: report?.submission?.id ?? view.submission?.id ?? null,
			settlement: report?.settlement ?? (answered ? "accepted" : null),
			question_id: view.question?.pending?.questionId ?? null,
			answer_id: answerId,
			responses: view.responses,
		};
		if (!report && !events.some((x) => x.type === "turn-recovered" && x.turn === turn)) {
			const recovered = parseReport(
				JSON.stringify({
					schema: 1,
					sessionId: provider,
					submission: view.submission,
					settlement: payload.settlement,
					question: view.question?.pending ?? null,
					liveTasks: view.liveTasks,
					responses: view.responses,
				}),
			);
			record.log.append("turn-recovered", { turn, report: recovered });
		}
		const stored = events.find((x) => x.type === "research-turn" && x.turn === turn);
		if (stored && JSON.stringify(stored.payload) !== JSON.stringify(payload))
			throw new Error("conflicting research turn projection");
		if (!stored) record.log.append("research-turn", { turn, payload });
		if (!events.some((x) => x.type === "research-receipt" && x.turn === turn)) {
			const receipt = control(launch, "record-turn", ["--conversation-id", C, "--envelope", lastRun], payload);
			if (
				!keys(receipt, "version", "envelope_id", "provider_session_id") ||
				receipt.version !== "band-turn.v1" ||
				receipt.envelope_id !== lastRun ||
				receipt.provider_session_id !== provider
			)
				throw new Error("research turn receipt differs");
			record.log.append("research-receipt", { turn, receipt });
		}
		stranded = view.stranded;
	}
	let recovered: unknown[] = [];
	if (provider && resume) {
		const history = control(launch, "reconcile", ["--conversation-id", C, "--provider-session-id", provider]);
		if (
			!keys(history, "version", "conversation_id", "provider_session_id", "envelopes") ||
			history.version !== "member-history.v1" ||
			history.conversation_id !== C ||
			history.provider_session_id !== provider ||
			!Array.isArray(history.envelopes) ||
			history.envelopes.length !== ended.length ||
			history.envelopes.some((r: HistoryEnvelope, i: number) => r.envelope_id !== ended[i].runId)
		)
			throw new Error("invalid research history");
		const envelopes = history.envelopes as HistoryEnvelope[];
		for (const e of envelopes) {
			if (
				!keys(e, "envelope_id", "session_id", "invocations") ||
				!/^[a-f0-9]{32}$/.test(e.session_id) ||
				!Array.isArray(e.invocations) ||
				!e.invocations.every((i) => validInvocation(i, e.session_id))
			)
				throw new Error("invalid prior writer evidence");
		}
		const prior = envelopes[envelopes.length - 1];
		recovered = stranded.map((task) => recoveredOutcome(prior, task));
	}
	return { provider, recovered };
}
