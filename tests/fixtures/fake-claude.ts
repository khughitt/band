#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { type ReadFixture, proveReads } from "./review-reads.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => argv[argv.indexOf(name) + 1];
const config = process.env.CLAUDE_CONFIG_DIR;
if (!config) throw new Error("fixture requires private CLAUDE_CONFIG_DIR");
if (argv[0] === "--version") {
	console.log("2.1.329 (Claude Code)");
	process.exit(0);
}
if (argv[0] === "auth") {
	console.log(
		JSON.stringify({
			loggedIn: true,
			authMethod: "claude.ai",
			apiProvider: "firstParty",
			accountId: "test-native-account",
			subscriptionType: "max",
		}),
	);
	process.exit(0);
}
const scenarioFile = join(config, "scenario");
const scenario = existsSync(scenarioFile) ? readFileSync(scenarioFile, "utf8").trim() : "success";
const session_id = flag("--session-id");
const model = flag("--model");
const effort = flag("--effort");
const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (scenario === "early-close") {
	closeSync(0);
	process.exitCode = 1;
} else if (scenario === "before-id") {
	writeFileSync(join(config, "ready"), "before-id");
	await new Promise<void>(() => setInterval(() => {}, 60_000));
} else {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	const packet = Buffer.concat(chunks);
	writeFileSync(join(config, "packet"), packet);
	writeFileSync(join(config, "argv"), JSON.stringify(argv));
	if (scenario === "malformed") process.stdout.write("{not-json}\n");
	if (scenario !== "missing-init")
		write({
			type: "system",
			subtype: "init",
			session_id: scenario === "foreign" ? "other" : scenario === "missing-id" ? undefined : session_id,
			model: scenario === "wrong-model" ? "other" : model,
			tools: ["Read"],
		});
	const other = effort === "high" ? "medium" : "high";
	if (scenario.startsWith("assistant-"))
		write({
			type: "assistant",
			session_id,
			effort: scenario === "assistant-wrong-effort" ? other : scenario === "assistant-null-effort" ? null : effort,
			message: { id: "effort", model, usage: { input_tokens: 11, output_tokens: 1 } },
		});
	if (scenario !== "unknown-effort" && !scenario.startsWith("assistant-"))
		write({
			type: "api-request",
			session_id,
			output_config: { effort: scenario === "wrong-effort" ? other : effort },
		});
	if (scenario === "hold") {
		const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},60000)"], {
			env: { HOME: process.env.HOME ?? config, PATH: process.env.PATH ?? "/usr/bin:/bin" },
			cwd: config,
			stdio: "ignore",
		});
		write({
			type: "assistant",
			session_id,
			message: { id: "partial", model, usage: { input_tokens: 11, output_tokens: 1 } },
		});
		writeFileSync(join(config, "descendant"), String(child.pid));
		await new Promise<void>(() => setInterval(() => {}, 60_000));
	}
	const replyFile = join(config, "reply");
	let reply = existsSync(replyFile) ? readFileSync(replyFile, "utf8") : "fixture café";
	const reads = join(config, "reads");
	if (existsSync(reads)) {
		const spec = JSON.parse(readFileSync(reads, "utf8")) as ReadFixture;
		const cwd = realpathSync(process.cwd());
		const ok = await proveReads(
			packet,
			spec,
			(path) => {
				const distance = relative(cwd, path);
				if (
					!isAbsolute(path) ||
					!distance ||
					distance === ".." ||
					distance.startsWith("../") ||
					realpathSync(path) !== path
				)
					throw new Error("fixture restricted Read refused");
				const content = readFileSync(path, "utf8");
				return content.endsWith("\n") ? content.slice(0, -1) : content;
			},
			true,
		);
		if (!ok) reply = "fixture reads did not match the pinned bytes";
	}
	if (scenario === "partial-usage") {
		write({
			type: "assistant",
			session_id,
			message: { id: "known-usage", model, usage: { input_tokens: 11, output_tokens: 1 } },
		});
	}
	const result = {
		type: "result",
		subtype: scenario === "exhausted" ? "error_during_execution" : "success",
		session_id,
		is_error: scenario === "exhausted",
		terminal_reason:
			scenario === "exhausted" || scenario === "contradictory-exhaustion"
				? "included_allowance_exhausted"
				: "completed",
		result: reply,
		...(scenario === "partial-usage"
			? {}
			: { usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 } }),
		total_cost_usd: 0.12,
		modelUsage: { [model]: { costUSD: 0.12, costBasis: "list" } },
	};
	if (scenario === "truncated") process.stdout.write(JSON.stringify(result).slice(0, -3));
	else if (scenario !== "no-result") {
		const encoded = Buffer.from(`${JSON.stringify(result)}\n`);
		const split = Math.max(1, encoded.indexOf(Buffer.from("é")) + 1);
		process.stdout.write(encoded.subarray(0, split));
		await new Promise((resolve) => setTimeout(resolve, 5));
		process.stdout.write(encoded.subarray(split));
		if (scenario === "duplicate") write(result);
	}
	if (scenario === "bad-exit") process.exitCode = 1;
}
