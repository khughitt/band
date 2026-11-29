// A governed write as a science tool would make it: it exists only where the envelope set an endpoint.
import { appendFileSync } from "node:fs";

export default ({ durable, Type }) =>
	durable.defineExtension({
		name: "fixture-science",
		tools: [
			durable.defineTool({
				name: "consult_child",
				description: "Make a scripted child submission.",
				parameters: Type.Object({}),
				replay: "unsafe",
				async execute(_args, api, ctx) {
					const child = await api.commit(
						(tx) => tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } }),
						ctx,
					);
					const handle = await api.conversation(child.id, ctx);
					const input = await handle.submit({ type: "input", requestId: "consult", content: "Answer once." }, ctx);
					await input.wait(ctx);
					return { content: [{ type: "text", text: "Child answered." }] };
				},
			}),
			durable.defineTool({
				name: "governed_write",
				description: "Record a claim.",
				parameters: Type.Object({ claim: Type.String() }),
				replay: "unsafe",
				async execute({ claim }, api) {
					appendFileSync(
						process.env.VERIFIABLY_ENDPOINT,
						`${JSON.stringify({ claim, invocation: `pi-t${api.taskId}` })}\n`,
					);
					return { content: [{ type: "text", text: "recorded" }] };
				},
			}),
		],
	});
