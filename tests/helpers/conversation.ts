import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type ModelReply =
	| { text: string; hold?: boolean }
	| { tool: string; input: unknown; also?: { tool: string; input: unknown } };
type Message = { role: string; content: string | { type: string; text?: string }[] };
export type ModelCall = { messages: Message[]; tools?: { name: string }[] };

export function callText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("");
}

/** A scripted loopback Anthropic endpoint. An unscripted request is answered 400 and recorded in `calls`. */
export async function scriptedModel(replies: ModelReply[]) {
	const calls: ModelCall[] = [];
	const keys: unknown[] = [];
	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const index = calls.push(body) - 1;
		keys.push(req.headers["x-api-key"]);
		const reply = replies[index];
		if (!reply) {
			res.writeHead(400).end();
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const emit = (type: string, fields: object = {}) =>
			res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
		emit("message_start", {
			message: {
				type: "message",
				id: `msg_${index}`,
				role: "assistant",
				model: body.model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 1 },
			},
		});
		if ("tool" in reply)
			[reply, ...(reply.also ? [reply.also] : [])].forEach(({ tool, input }, at) => {
				const block = { type: "tool_use", id: `toolu_${index}_${at}`, name: tool, input: {} };
				emit("content_block_start", { index: at, content_block: block });
				const delta = { type: "input_json_delta", partial_json: JSON.stringify(input) };
				emit("content_block_delta", { index: at, delta });
				emit("content_block_stop", { index: at });
			});
		else {
			emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			emit("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply.text } });
			if (reply.hold) return;
			emit("content_block_stop", { index: 0 });
		}
		const stop = "tool" in reply ? "tool_use" : "end_turn";
		emit("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
		emit("message_stop");
		res.end();
	};
	const server = createServer((req, res) => {
		handle(req, res).catch(() => res.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		calls,
		keys,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
