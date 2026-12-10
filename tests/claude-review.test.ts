import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { loadKind, loadPolicy } from "../src/config.ts";
import { computeGrant } from "../src/grant.ts";
import { runRoutedReview } from "../src/review.ts";
import { type Launch, type Qualification, type Recipe, startClaudeReview } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { subjectFixture } from "./helpers/resolution.ts";
import { accountBinding, routeFixture, sha } from "./helpers/review-route.ts";
import { tmpDir } from "./helpers/tmp.ts";

const fake = fileURLToPath(new URL("fixtures/fake-claude.ts", import.meta.url));
function setup(scenario = "success") {
	const route = routeFixture();
	route.recipe.executable = { path: fake, sha256: sha(readFileSync(fake)) };
	route.qualification.executableSha256 = route.recipe.executable.sha256;
	const selection = route.publish();
	const attempt = createAttempt(tmpDir(), {});
	const root = tmpDir();
	const controller = new AbortController();
	const bytes = Buffer.from("packet Ω ".repeat(25_000));
	const policy = loadPolicy("policy.example.toml").tasks;
	policy.workers[0].family = "different-worker";
	const granted = computeGrant(
		loadKind("kinds/code-xs.toml"),
		{ reviewRoute: "included" },
		{
			...policy,
			reviewDisclosure: new Map([["included", ["mind6"]]]),
			reviewRoutes: new Map([["included", selection.entry]]),
		},
		"mind6",
	);
	if (!granted.ok) throw new Error(granted.detail);
	writeFileSync(join(route.recipe.configDir, "scenario"), scenario);
	const input: Launch = {
		verified: {
			selection,
			recipe: route.recipe as Recipe,
			qualification: route.qualification as Qualification,
			loginValidUntil: null,
			observation: {
				accountBinding,
				allowance: "available",
				overflow: "disabled",
				coversPending: true,
				validUntil: route.qualification.funding.validUntil,
			},
			env: { PATH: process.env.PATH ?? "", HOME: route.recipe.home, CLAUDE_CONFIG_DIR: route.recipe.configDir },
		},
		grant: granted.grant,
		attempt,
		requestedId: randomUUID(),
		effort: "medium",
		cwd: root,
		packet: {
			bytes,
			digest: sha(bytes),
			rubricDigest: sha("rubric"),
			profileDigest: null,
			snapshot: {
				root,
				digest: sha("index"),
				manifestPath: join(attempt.dir, "review-snapshot.json"),
				indexText: "index",
			},
		},
		spawner: plainSpawner,
		signal: controller.signal,
		deadlineMs: Date.now() + 5_000,
	};
	const progress: (string | null)[] = [];
	attempt.log.append("review-submit-intent", { requestedId: input.requestedId });
	return { input, progress, controller, route, attempt };
}

describe("Claude Code review runtime", () => {
	it("sends the exact packet on stdin and binds one settled native result", async () => {
		const { input, route, progress, attempt } = setup();
		try {
			const started = await startClaudeReview(input, (id) => progress.push(id));
			if (!started.ok) throw new Error(started.detail);
			const result = await started.value.done;
			expect(result).toMatchObject({
				stop: "settled",
				sessionId: input.requestedId,
				model: "claude-sonnet-5-5",
				effort: "medium",
				text: "fixture café",
				acknowledged: null,
				exit: { code: 0 },
				usage: {
					tokens: { value: 21, unit: "tokens", completeness: "complete" },
					listUsd: { value: 0.12, unit: "USD", completeness: "complete" },
					cashUsd: { value: null, completeness: "unknown" },
					quotaDebit: { value: null, completeness: "unknown" },
				},
			});
			expect(progress).toEqual([input.requestedId]);
			expect(readFileSync(join(route.recipe.configDir, "packet"))).toEqual(input.packet.bytes);
			const argv: string[] = JSON.parse(readFileSync(join(route.recipe.configDir, "argv"), "utf8"));
			expect(argv).toEqual([
				"-p",
				"--restricted",
				"--safe-mode",
				"--strict-mcp-config",
				"--tools",
				"Read",
				"--allowedTools",
				"Read",
				"--permission-prompts",
				"none",
				"--disable-slash-commands",
				"--output-format",
				"stream-json",
				"--verbose",
				"--session-id",
				input.requestedId,
				"--model",
				"claude-sonnet-5-5",
				"--effort",
				"medium",
			]);
		} finally {
			attempt.lock.release();
		}
	});

	it.each([
		"foreign",
		"missing-id",
		"missing-init",
		"wrong-model",
		"wrong-effort",
		"assistant-wrong-effort",
		"assistant-null-effort",
		"early-close",
		"malformed",
		"duplicate",
		"truncated",
		"no-result",
		"bad-exit",
		"exhausted",
		"contradictory-exhaustion",
	])("rejects %s without publishable text", async (scenario) => {
		const { input, attempt } = setup(scenario);
		try {
			const started = await startClaudeReview(input, () => {});
			if (!started.ok) throw new Error(started.detail);
			const result = await started.value.done;
			expect(result).toMatchObject({ stop: "errored", text: null });
			if (scenario.endsWith("exhausted") || scenario === "contradictory-exhaustion")
				expect(result.detail).toMatch(/review-allowance-exhausted/);
		} finally {
			attempt.lock.release();
		}
	});

	it.each(["assistant-wrong-effort", "assistant-null-effort"])(
		"counts the tokens of an %s frame before stopping",
		async (scenario) => {
			const { input, attempt } = setup(scenario);
			try {
				const started = await startClaudeReview(input, () => {});
				if (!started.ok) throw new Error(started.detail);
				const result = await started.value.done;
				expect(result).toMatchObject({ stop: "errored", text: null });
				expect(result.usage.tokens).toMatchObject({ value: 12, completeness: "lower-bound" });
			} finally {
				attempt.lock.release();
			}
		},
	);

	it.each([
		["assistant-effort", "medium"],
		["unknown-effort", null],
	])("observes %s from the stdout stream as %s", async (scenario, effort) => {
		const { input, attempt } = setup(scenario);
		try {
			const started = await startClaudeReview(input, () => {});
			if (!started.ok) throw new Error(started.detail);
			expect(await started.value.done).toMatchObject({ stop: "settled", effort, text: "fixture café" });
		} finally {
			attempt.lock.release();
		}
	});

	it.each(["before-id", "hold"])("reaps a cancelled %s run with conservative usage", async (scenario) => {
		const { input, controller, progress, route, attempt } = setup(scenario);
		try {
			const started = await startClaudeReview(input, (id) => progress.push(id));
			if (!started.ok) throw new Error(started.detail);
			const tracked = join(route.recipe.configDir, scenario === "hold" ? "descendant" : "ready");
			await expect.poll(() => existsSync(tracked), { timeout: 2_000 }).toBe(true);
			controller.abort();
			await Promise.all([started.value.stop(), started.value.stop()]);
			const result = await started.value.done;
			expect(result).toMatchObject({ stop: "cancelled", text: null, acknowledged: null });
			expect(result.usage.tokens.completeness).toBe(scenario === "hold" ? "lower-bound" : "unknown");
			expect(progress).toEqual(scenario === "hold" ? [input.requestedId] : []);
			if (scenario === "hold") {
				const pid = Number(readFileSync(tracked, "utf8"));
				const dead = () =>
					!existsSync(`/proc/${pid}/stat`) || readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
				await expect.poll(dead, { timeout: 1_000 }).toBe(true);
			}
		} finally {
			attempt.lock.release();
		}
	});

	it("reaps when the progress callback fails after the native id is confirmed", async () => {
		const { input, attempt } = setup();
		try {
			const started = await startClaudeReview(input, () => {
				throw new Error("durable write refused");
			});
			if (!started.ok) throw new Error(started.detail);
			expect(await started.value.done).toMatchObject({
				stop: "errored",
				text: null,
				detail: "review progress write failed",
			});
		} finally {
			attempt.lock.release();
		}
	});
});

it("refuses another submission after a durable intent without a session acknowledgement", async () => {
	const { input, attempt } = setup();
	try {
		const before = attempt.log.read().events;
		const subject = subjectFixture();
		if (subject.kind !== "git") throw new Error("expected code subject");
		const result = await runRoutedReview(input, subject, { status: "not-attempted" });
		expect(result).toMatchObject({ ok: false, reason: "the attempt's single review submission was already reserved" });
		expect(attempt.log.read().events).toEqual(before);
	} finally {
		attempt.lock.release();
	}
});

it("labels a partial Claude token floor as a lower bound even when the reply settles", async () => {
	const { input, attempt } = setup("partial-usage");
	try {
		const started = await startClaudeReview(input, () => {});
		if (!started.ok) throw new Error(started.detail);
		expect(await started.value.done).toMatchObject({
			stop: "settled",
			usage: { tokens: { value: 12, completeness: "lower-bound" }, listUsd: { completeness: "complete" } },
		});
	} finally {
		attempt.lock.release();
	}
});
