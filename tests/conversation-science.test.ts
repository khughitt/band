import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recoveredOutcome } from "../src/conversation/governed.ts";
import { createConversation } from "../src/conversation/record.ts";
import { inputDigest, invocation, scienceInputs } from "../src/conversation/science.ts";
import { parseResponses } from "../src/conversation/turn.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("governed research identity", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});
	it("mints a conversation UUID in the private definition before the first envelope", () => {
		const root = tmpDir();
		roots.push(root);
		const dir = join(root, "conversation");
		createConversation(dir, {
			schema: 1,
			piInstall: "/pi",
			modelId: "fixture",
			extensions: [],
			context: { project: null, taskId: null },
			launch: {
				kind: "autonomy",
				executable: "/bin/false",
				tier: "mints",
				routes: [],
				modelRoute: "test",
				deadlineSeconds: 10,
				leaseSeconds: 3,
				toolchain: [],
				env: {},
				research: { allowance: "pool/member", maxTokens: 2048, workflow: "/workflow", expires: 123456789 },
			},
		});
		const def = JSON.parse(readFileSync(join(dir, "definition.json"), "utf8"));
		expect(def.conversationId).toMatch(/^[\da-f-]{36}$/);
		expect(invocation(Number.MAX_SAFE_INTEGER)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
	});
	it("matches the endpoint's canonical default cores and original scratch bytes", () => {
		const inputs = scienceInputs({ command: "run", inputs: { targets: ["a", "é"], entrypoint: "x" } }, "/scratch/r1");
		const bytes = '{"code":"/scratch/r1/analysis","cores":1,"entrypoint":"x","targets":["a","\\u00e9"]}';
		expect(inputDigest(inputs)).toBe(createHash("sha256").update(bytes).digest("hex"));
		expect(() => scienceInputs({ command: "dataset", inputs: {} }, "/scratch")).toThrow();
	});
	it("recovers exactly one completed invocation from the bound writer session", () => {
		const session = "a".repeat(32);
		const task = { invocation: "pi-t17", command: "run", input_digest: "b".repeat(64) };
		const acts = [{ corpus: "corpus", entry: "c".repeat(64), intent: "d".repeat(64), records: [["r", "run:1"]] }];
		const outcome = { done: [["r", "run:1"]] };
		const invocation = { ...task, session_id: session, acts, outcome };
		const prior = { envelope_id: "e".repeat(32), session_id: session, invocations: [invocation] };
		expect(recoveredOutcome(prior, task)).toEqual({
			...task,
			envelope_id: prior.envelope_id,
			session_id: session,
			acts,
			outcome,
		});
		for (const invocations of [
			[],
			[invocation, invocation],
			[{ ...invocation, session_id: "e".repeat(32) }],
			[{ ...invocation, command: "verify" }],
			[{ ...invocation, input_digest: "e".repeat(64) }],
		]) {
			expect(() => recoveredOutcome({ ...prior, invocations }, task)).toThrow("requires recovery");
		}
	});
	it("preserves child claims and uncertainty and rejects fractional counts", () => {
		const root = { conversationId: 1, submissionId: 2, responseId: "r1", usage: null };
		const child = {
			...root,
			conversationId: 7,
			responseId: "r2",
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		};
		expect(parseResponses([root, child])).toEqual([root, child]);
		expect(() => parseResponses([{ ...child, usage: { ...child.usage, output: 0.5 } }])).toThrow();
	});
});
