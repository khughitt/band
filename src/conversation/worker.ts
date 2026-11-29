// One pi-durable turn over a streamed-in store. Runs directly or as the actor of an autonomy run.
import { randomUUID } from "node:crypto";
import { closeSync, cpSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AskedQuestion,
	QUESTION_LIFETIME_MS,
	type QuestionState,
	answerRequestId,
	answerText,
	close,
	initialState,
	parseAnswer,
	parseAsk,
	settle,
} from "./question.ts";
import { type ScienceArgs, invocation, scienceCommands, scienceRequest } from "./science.ts";
import { lastEntry, responsesAfter } from "./store-view.ts";
import { STORE_FILES, type TurnHeader, type TurnReport, readFrame } from "./turn.ts";

let stopping = false;
let abortRoot: (() => Promise<void>) | undefined;
let interrupted: Promise<void> | undefined;
process.on("SIGTERM", () => {
	stopping = true;
	if (abortRoot && !interrupted) {
		interrupted = abortRoot();
		interrupted.catch(() => {});
	}
});

const PLACEHOLDER_KEY = "band-placeholder";

const ASK_DESCRIPTION =
	"Ask the person a question and end this turn. Use it alone: the answer arrives later as a new message, possibly hours later. One question can be open at a time.";

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

/** Lands the store whole, so a turn killed mid-transfer leaves nothing to import. */
function landStore(scratch: string, parts: ReadonlyMap<string, Buffer>): string {
	const staged = join(scratch, "conversation.staged");
	const directory = join(scratch, "conversation");
	mkdirSync(staged, { mode: 0o700 });
	for (const [name, bytes] of parts) {
		const fd = openSync(join(staged, name), "wx", 0o600);
		for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset);
		fsyncSync(fd);
		closeSync(fd);
	}
	renameSync(staged, directory);
	return join(directory, STORE_FILES[0]);
}

async function loadPi(installRoot: string) {
	const parentURL = pathToFileURL(join(installRoot, "package.json")).href;
	registerHooks({
		resolve(specifier, context, next) {
			return next(specifier, specifier.startsWith("@earendil-works/") ? { ...context, parentURL } : context);
		},
	});
	// The pinned install is located at run time, so its modules stay untyped here.
	const load = (specifier: string) => import(specifier);
	return {
		chord: await load("@earendil-works/chord/context"),
		models: await load("@earendil-works/pi-ai/models"),
		anthropic: await load("@earendil-works/pi-ai/api/anthropic-messages.lazy"),
		catalog: await load("@earendil-works/pi-ai/providers/anthropic.models"),
		schema: (await load("@earendil-works/pi-ai")).Type,
		durable: await load("@earendil-works/pi-durable"),
		sqlite: await load("@earendil-works/pi-durable/storage/sqlite/node"),
	};
}

async function runTurn(header: TurnHeader, store: ReadonlyMap<string, Buffer>): Promise<TurnReport> {
	const scratch = required("VERIFIABLY_SCRATCH");
	const baseUrl = required("VERIFIABLY_MODEL_URL");
	const database = landStore(scratch, store);
	const pi = await loadPi(header.piInstall);
	const { durable, schema: Type } = pi;
	const context = pi.chord.BACKGROUND_CONTEXT;

	const models = pi.models.createModels();
	models.setProvider(
		pi.models.createProvider({
			id: "anthropic",
			name: "Model route",
			baseUrl,
			// The route holds the credential. Nothing here can.
			auth: {
				apiKey: {
					name: "Placeholder",
					login: async () => ({ type: "api_key", key: PLACEHOLDER_KEY }),
					resolve: async () => ({ auth: { apiKey: PLACEHOLDER_KEY }, source: "band" }),
				},
			},
			models: Object.values(pi.catalog.ANTHROPIC_MODELS).map((model) => ({
				...(model as object),
				...(header.maxTokens ? { maxTokens: header.maxTokens } : {}),
				baseUrl,
			})),
			api: pi.anthropic.anthropicMessagesApi(),
		}),
	);

	const questions = durable.defineDoc({
		kind: "band.question",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: initialState,
	});
	const ask = durable.defineTool({
		name: "ask_question",
		description: ASK_DESCRIPTION,
		parameters: Type.Object({
			class: Type.Optional(Type.Union([Type.Literal("clarification"), Type.Literal("authorization")])),
			items: Type.Array(
				Type.Object({
					id: Type.String({ description: "lowercase letters, digits and hyphens" }),
					header: Type.String({ maxLength: 16 }),
					prompt: Type.String({ maxLength: 1000 }),
					type: Type.Union(["boolean", "single", "multi", "text"].map((name) => Type.Literal(name))),
					options: Type.Optional(
						Type.Array(
							Type.Object({
								id: Type.String(),
								label: Type.String({ maxLength: 80 }),
								description: Type.Optional(Type.String({ maxLength: 400 })),
							}),
						),
					),
					recommended: Type.Optional(Type.String()),
					allowOther: Type.Optional(Type.Boolean()),
				}),
				{ minItems: 1, maxItems: 4 },
			),
		}),
		// Only the document commit has an effect, and a rerun finds its own question by task.
		replay: "safe",
		// biome-ignore lint/suspicious/noExplicitAny: pi-durable is loaded from the pinned install
		async execute(args: unknown, api: any, ctx: unknown) {
			const asked = parseAsk(args);
			// biome-ignore lint/suspicious/noExplicitAny: as above
			await api.commit(async (tx: any) => {
				const state: QuestionState = await tx.doc(questions, api.conversationId);
				if ([state.pending, ...state.history].some((question) => question?.taskId === api.taskId)) return;
				if (state.pending) throw new Error("a question is already open; end the turn and wait for its answer");
				const askedAt = Date.now();
				state.pending = {
					questionId: randomUUID(),
					...asked,
					taskId: api.taskId,
					askedAt,
					expiresAt: askedAt + QUESTION_LIFETIME_MS,
				};
			}, ctx);
			return {
				content: [{ type: "text", text: "Question recorded. The answer arrives as a later message." }],
				control: { terminate: true },
			};
		},
	});

	const registry = durable.createRegistry();
	registry.install(durable.defineExtension({ name: "band-question", docs: [questions], tools: [ask] }));
	if (header.science) {
		const research = header.science;
		cpSync(research.workflow, join(scratch, "analysis"), { recursive: true, errorOnExist: true, force: false });
		const action = durable.defineTool({
			name: "science_action",
			description: "Call the bound Science endpoint. The worker supplies the staged code directory for run and verify.",
			parameters: Type.Object({
				command: Type.Union(scienceCommands.map((name) => Type.Literal(name))),
				inputs: Type.Record(Type.String(), Type.Union([Type.String(), Type.Integer(), Type.Array(Type.String())])),
			}),
			replay: "unsafe",
			async execute(args: ScienceArgs, api: { taskId: number }) {
				const reply = await scienceRequest(args, invocation(api.taskId));
				return { content: [{ type: "text", text: JSON.stringify(reply) }] };
			},
		});
		registry.install(durable.defineExtension({ name: "band-science", tools: [action] }));
	}
	for (const path of header.extensions) {
		const { default: extension } = await import(pathToFileURL(path).href);
		registry.install(extension({ durable, Type }));
	}

	const harness = await durable.Harness.open(
		await pi.sqlite.openNodeSqliteStorage(database),
		{ models, registry, settings: { retry: { maxRetries: 0 } } },
		context,
	);
	try {
		const firstEntry = lastEntry(database);
		const agent = { model: { provider: "anthropic", modelId: header.modelId } };
		const root = await harness.root(context, { agent });
		abortRoot = () => root.abort(context);
		if (stopping) interrupted = abortRoot();
		const { request, closed } = header;
		if (closed.length)
			// biome-ignore lint/suspicious/noExplicitAny: as above
			await root.commit(async (tx: any) => close(await tx.doc(questions, root.id), closed, Date.now()), context);
		let settlement: TurnReport["settlement"] = null;
		let input: { requestId: string; content: string } | null = null;
		if (request.kind === "answer") {
			// biome-ignore lint/suspicious/noExplicitAny: as above
			const result = await root.commit(async (tx: any) => {
				const state: QuestionState = await tx.doc(questions, root.id);
				const outcome = settle(state, request.questionId, request.answer, Date.now());
				const asked = state.history.find((question) => question.questionId === request.questionId);
				return { outcome, asked: asked ? (JSON.parse(JSON.stringify(asked)) as AskedQuestion) : null };
			}, context);
			settlement = result.outcome;
			if (result.asked && (settlement === "accepted" || settlement === "replayed"))
				input = {
					requestId: answerRequestId(request.questionId),
					content: answerText(result.asked, parseAnswer(result.asked, request.answer)),
				};
		} else if (request.kind === "input") input = { requestId: request.requestId, content: request.content };

		// A rejected answer starts no work, not even a run an earlier process left unfinished.
		if (!stopping && settlement !== "already-settled" && settlement !== "unknown") {
			if (header.science?.recovered.length) {
				const evidence = JSON.stringify(header.science.recovered);
				// Queue the recorded outcomes before resume can schedule new model work.
				await root.submit(
					{
						type: "input",
						requestId: `reconcile:${header.science.recovered.map((r) => (r as { invocation: string }).invocation).join(",")}`,
						content: `Recorded Science outcomes: ${evidence}`,
					},
					context,
				);
			}
			if (!stopping) {
				harness.resume();
				await root.waitForIdle(context);
			}
		}
		let submission: TurnReport["submission"] = null;
		if (input && !stopping) {
			const submitted = await root.submit({ type: "input", ...input }, context);
			const { status } = await submitted.wait(context);
			await root.waitForIdle(context);
			submission = { id: submitted.id, status };
		}
		// The document exists only once something has touched it.
		await interrupted;
		const state: QuestionState = (await harness.snapshot(questions, root.id, context)) ?? initialState();
		return {
			schema: 1,
			settlement,
			submission,
			question: state.pending,
			sessionId: (await harness.snapshot(durable.ProviderDoc, root.id, context)).sessionId,
			responses: responsesAfter(database, firstEntry),
			liveTasks: (await harness.inspect(context)).tasks.length,
		};
	} finally {
		abortRoot = undefined;
		try {
			await interrupted;
		} finally {
			await harness.close(context);
		}
	}
}

const { header, store } = await readFrame(process.stdin);
// The controller holds stdin open for the whole turn, so its end means the controller is gone.
process.stdin.on("end", () => process.exit(75));
process.stdin.resume();
const report = await runTurn(header, store);
process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
