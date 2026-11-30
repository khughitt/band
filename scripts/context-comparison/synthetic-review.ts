import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
type ModelReply = { text: string } | { tool: string; input: unknown };

export const UNVERIFIED_FIXTURE_REVIEW = {
	text: '```band-review\n{"findings":[],"unverified":[{"requirement":"Artifact acceptance","evidence":"Synthetic fixture review only"}],"verdict":"synthetic"}\n```',
};

/** Production Band admits credential-backed custom providers over HTTPS and uses OpenAI-compatible streaming. */
export async function scriptedLoopbackModel(dir: string, env: Record<string, string>, replies: ModelReply[]) {
	const cert = join(dir, "loopback-cert.pem");
	const key = join(dir, "loopback-key.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ed25519",
			"-noenc",
			"-days",
			"1",
			"-subj",
			"/CN=band-fixture",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ env, cwd: dir, stdio: "pipe", timeout: 10_000 },
	);
	const calls: unknown[] = [];
	const keys: unknown[] = [];
	const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
		try {
			const chunks: Buffer[] = [];
			let length = 0;
			for await (const chunk of req) {
				length += (chunk as Buffer).length;
				if (length > 2 * 1024 * 1024) {
					res.writeHead(413).end();
					return;
				}
				chunks.push(chunk as Buffer);
			}
			const request = JSON.parse(Buffer.concat(chunks).toString());
			const n = calls.push(request) - 1;
			keys.push(req.headers.authorization?.replace(/^Bearer /, ""));
			const reply = replies[n];
			if (!reply || req.method !== "POST" || req.url !== "/chat/completions") {
				res.writeHead(400).end("unexpected fixture request");
				return;
			}
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const emit = (data: Record<string, unknown>) =>
				res.write(
					`data: ${JSON.stringify({
						id: `chatcmpl-${n}`,
						object: "chat.completion.chunk",
						created: 1,
						model: request.model,
						...data,
					})}\n\n`,
				);
			const call = "tool" in reply;
			const delta = call
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: `call_${n}`,
								type: "function",
								function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
							},
						],
					}
				: { role: "assistant", content: reply.text };
			emit({ choices: [{ index: 0, delta, finish_reason: null }] });
			emit({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] });
			emit({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
			res.end("data: [DONE]\n\n");
		} catch {
			res.destroy();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
		cert,
		calls,
		keys,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
