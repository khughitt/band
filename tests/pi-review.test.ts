import { once } from "node:events";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFile,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Transform } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createAttempt } from "../src/attempts.ts";
import { type PiEntry, loadKind, loadPolicy } from "../src/config.ts";
import { computeGrant } from "../src/grant.ts";
import { canonicalJson } from "../src/request.ts";
import { type Launch, startPiReview } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { FAKE_PI } from "./helpers/fake-pi.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { sha } from "./helpers/review-route.ts";
import { tmpDir } from "./helpers/tmp.ts";

const scenarios = [
	"valid",
	"missing",
	"extra",
	"duplicate",
	"no-snippet",
	"foreign-stats",
	"double-settle",
	"aborted-settle",
	"late-settle",
	"partial-final",
];
const stageFailures = [
	"sidecar",
	"extension",
	"missing-file",
	"writable",
	"symlink",
	"hardlink",
	"unsealed",
	"extra-file",
	"deadline",
	"queued cancellation",
];

function withQueuedSignal<T>(controller: AbortController, launch: () => Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		readFile("/dev/null", (err) => {
			if (err) return reject(err);
			const delivered = once(process, "SIGUSR2").then(() => controller.abort());
			process.kill(process.pid, "SIGUSR2");
			launch()
				.then(async (result) => {
					await delivered;
					return result;
				})
				.then(resolve, reject);
		});
	});
}

describe("explicit Pi review startup", () => {
	it.each([...scenarios, ...stageFailures])("Pi stage before review scope (%s)", async (snapshotMarker) => {
		const cwd = tmpDir("band-pi-snapshot-");
		const attempt = createAttempt(tmpDir(), {});
		const script = join(attempt.dir, "pi-script");
		const promptMarker = join(attempt.dir, "pi-prompted");
		const stage = join(attempt.dir, "install");
		const executable = join(stage, "runtime");
		const extension = join(stage, "snapshot-read.ts");
		const stageFailure = stageFailures.includes(snapshotMarker);
		mkdirSync(stage, { mode: 0o700 });
		copyFileSync(FAKE_PI, executable);
		chmodSync(executable, 0o500);
		writeFileSync(extension, "export default () => {}", { mode: 0o400 });
		const payload = [];
		if (stageFailure) {
			const path = join(stage, "package.json");
			const metadata = '{"version":"1.1.0"}';
			writeFileSync(path, metadata, { mode: 0o400 });
			payload.push({ path, sha256: sha(metadata) });
		}
		writeFileSync(
			script,
			JSON.stringify({
				snapshotMarker,
				foreignStats: snapshotMarker === "foreign-stats",
				duplicateSettled: snapshotMarker === "double-settle",
				aborted: snapshotMarker === "aborted-settle",
				promptMarker,
				turns: [{ tokens: 5, cost: 0.01 }],
				finalText: "settled",
			}),
		);
		const entry: PiEntry = {
			harness: "pi",
			funding: "metered",
			model: "hyper/m1",
			family: "hyper",
			recipe_file: "/fixture/recipe",
			recipe_sha256: "a".repeat(64),
			qualification_file: "/fixture/qualification",
			qualification_sha256: "b".repeat(64),
		};
		const selection = { entry, binding: { name: "metered", digest: sha(canonicalJson(entry)) } };
		const policy = loadPolicy("policy.example.toml").tasks;
		const key = join(attempt.dir, "fake-key");
		writeFileSync(key, "synthetic\n");
		const reviewer = {
			id: entry.model,
			family: entry.family,
			credential: { env: "HYPER_API_KEY", file: key },
			provider: writeProviderRef(attempt.dir, "hyper", validDefinition()),
			subscription: false,
			local: null,
		};
		const granted = computeGrant(
			loadKind("kinds/code-xs.toml"),
			{ reviewRoute: "metered" },
			{
				...policy,
				reviewers: [reviewer],
				reviewDisclosure: new Map([["metered", ["mind6"]]]),
				reviewRoutes: new Map([["metered", entry]]),
			},
			"mind6",
		);
		if (!granted.ok) throw new Error(granted.detail);
		const bytes = Buffer.from("fixture packet");
		const seen: (string | null)[] = [];
		const controller = new AbortController();
		let spawns = 0;
		let piOffline: string | undefined;
		const input: Launch = {
			grant: granted.grant,
			attempt,
			cwd,
			deadlineMs: Date.now() + 5_000,
			packet: {
				bytes,
				digest: sha(bytes),
				rubricDigest: sha("fixture"),
				profileDigest: null,
				snapshot: {
					root: cwd,
					manifestPath: join(attempt.dir, "manifest"),
					indexText: "index",
					digest: sha("index"),
				},
			},
			effort: "high",
			requestedId: null,
			signal: controller.signal,
			verified: {
				selection,
				recipe: {
					schema: 1,
					harness: "pi",
					platform: "fixture",
					version: "1.1.0",
					payload,
					executable: { path: executable, sha256: sha(readFileSync(executable)) },
					extension: { path: extension, sha256: sha(readFileSync(extension)) },
				},
				qualification: {
					schema: 1,
					harness: "pi",
					funding: "metered",
					platform: "fixture",
					version: "1.1.0",
					recipeSha256: entry.recipe_sha256,
					executableSha256: "a".repeat(64),
					model: entry.model,
					facts: {
						efforts: ["medium", "high"],
						readConfined: true,
						contextIsolated: true,
						nativeIdentity: true,
						completion: true,
						cancellation: true,
						cleanup: true,
					},
					requires: { bindingTokens: false, numericDebit: false },
					maxPacketBytes: 4096,
					cleanupTailMs: 750,
					evidenceRef: "fixture",
				},
				loginValidUntil: null,
				observation: {
					accountBinding: null,
					allowance: "unknown",
					overflow: "unverified",
					coversPending: false,
					validUntil: null,
				},
				env: { PATH: process.env.PATH ?? "", FAKE_PI_SCRIPT: script },
			},
			spawner: (spec) => {
				spawns++;
				if (stageFailure) throw new Error("rejected fixture reached the spawner");
				piOffline = spec.env.PI_OFFLINE;
				expect(spec.argv[0]).toBe(executable);
				const running = plainSpawner({ ...spec, argv: [FAKE_PI, ...spec.argv.slice(1)] });
				if (snapshotMarker === "late-settle" || snapshotMarker === "partial-final") {
					const chunk =
						snapshotMarker === "late-settle"
							? `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`
							: '{"type":"agent_settled"';
					const output = running.child.stdout?.pipe(
						new Transform({
							transform(chunk, _encoding, done) {
								done(null, chunk);
							},
							flush(done) {
								setTimeout(() => done(null, chunk), 80);
							},
						}),
					);
					Object.defineProperty(running.child, "stdout", { value: output });
				}
				return running;
			},
		};
		attempt.log.append("review-submit-intent", {});
		const clock = snapshotMarker === "deadline" ? vi.spyOn(Date, "now") : undefined;
		const timers = stageFailure ? vi.spyOn(globalThis, "setTimeout") : undefined;
		try {
			switch (snapshotMarker) {
				case "sidecar": {
					const path = join(stage, "package.json");
					unlinkSync(path);
					writeFileSync(path, '{"version":"9.0.0"}', { mode: 0o400 });
					break;
				}
				case "extension":
					unlinkSync(extension);
					writeFileSync(extension, "export default () => 1", { mode: 0o400 });
					break;
				case "missing-file":
					unlinkSync(extension);
					break;
				case "writable":
					chmodSync(extension, 0o600);
					break;
				case "symlink": {
					const target = join(attempt.dir, "outside-extension.ts");
					copyFileSync(extension, target);
					unlinkSync(extension);
					symlinkSync(target, extension);
					break;
				}
				case "hardlink":
					linkSync(extension, join(attempt.dir, "outside-link.ts"));
					break;
				case "extra-file":
					writeFileSync(join(stage, "extra"), "unexpected");
					break;
				case "deadline":
					clock?.mockReturnValueOnce(input.deadlineMs - 1).mockReturnValue(input.deadlineMs);
					break;
			}
			if (snapshotMarker !== "unsealed") chmodSync(stage, 0o500);
			const launch = () => startPiReview(input, (id) => seen.push(id));
			const start = await (snapshotMarker === "queued cancellation" ? withQueuedSignal(controller, launch) : launch());
			if (stageFailure) {
				const detail =
					snapshotMarker === "deadline"
						? "deadline"
						: snapshotMarker === "queued cancellation"
							? "cancelled"
							: "staged Pi";
				expect(start).toMatchObject({ ok: false, detail: expect.stringContaining(detail) });
				expect(spawns).toBe(0);
				expect(attempt.log.read().events.filter((event) => event.type === "scope")).toHaveLength(0);
				expect(timers).not.toHaveBeenCalled();
				return;
			}
			if (!start.ok) throw new Error(start.detail);
			const result = await start.value.done;
			expect(piOffline).toBe("1");
			const prompted = !["missing", "extra", "duplicate", "no-snippet"].includes(snapshotMarker);
			if (snapshotMarker === "valid") {
				expect(result).toMatchObject({ stop: "settled", model: "hyper/m1", effort: "high", text: "settled" });
			} else {
				expect(result).toMatchObject({ stop: "errored", text: null });
			}
			expect(seen).toEqual(prompted ? ["fake-session"] : []);
			expect(existsSync(promptMarker)).toBe(prompted);
		} finally {
			clock?.mockRestore();
			timers?.mockRestore();
			chmodSync(stage, 0o700);
			attempt.lock.release();
		}
	});
});
