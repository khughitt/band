import { spawnSync } from "node:child_process";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareAgentDir } from "../src/agent-dir.ts";
import { which } from "../src/environment.ts";
import { type PiEvent, PiSession, piArgv, withinMs } from "../src/runtime/index.ts";
import { plainSpawner } from "../src/scopes.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { sha } from "./helpers/review-route.ts";
import { tmpDir } from "./helpers/tmp.ts";

const installRoot = process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi");
function env(home: string, agent: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		PI_INSTALL_ROOT: installRoot,
		PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1",
		HYPER_API_KEY: "fixture-only",
	};
}

function exactPi(): string | null {
	let executable: string;
	try {
		executable = which("pi", process.env.PATH ?? "");
	} catch {
		return null;
	}
	const home = tmpDir("band-snapshot-pi-probe-");
	try {
		const result = spawnSync(executable, ["--version"], {
			cwd: home,
			env: env(home, join(home, "agent")),
			timeout: 15_000,
			encoding: "utf8",
		});
		return result.status === 0 && result.stdout.trim() === "1.1.0" ? executable : null;
	} finally {
		rmSync(home, { recursive: true });
	}
}
const pi = exactPi();

describe.skipIf(pi === null)("Pi 1.1.0 snapshot extension on the installed RPC loader", () => {
	it("reports the only permitted tool and its effective prompt snippet without a prompt", async () => {
		if (pi === null) throw new Error("missing pinned Pi");
		const home = realpathSync(tmpDir("band-pi-read-home-"));
		const root = realpathSync(tmpDir("band-pi-read-data-"));
		const { mkdirSync, chmodSync } = await import("node:fs");
		const files = join(root, "files");
		mkdirSync(files, { mode: 0o700 });
		const blob = "a".repeat(40);
		const readPath = `files/${blob}.data`;
		writeFileSync(join(root, readPath), "fixture bytes", { mode: 0o400 });
		const manifest = join(home, "review-snapshot.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				schema: 1,
				tree: "b".repeat(40),
				entries: [{ path: "helper.txt", mode: "100644", blob, readPath, sha256: sha("fixture bytes") }],
			}),
			{ mode: 0o400 },
		);
		chmodSync(root, 0o500);
		chmodSync(files, 0o500);
		const agent = join(home, "agent");
		const credential = { env: "HYPER_API_KEY", file: join(home, "key") };
		writeFileSync(credential.file, "fixture-only");
		prepareAgentDir(agent, {
			globalInstructions: null,
			credential,
			provider: writeProviderRef(home, "bandtest", validDefinition()),
		});
		const extension = fileURLToPath(new URL("../src/runtime/snapshot-read.ts", import.meta.url));
		const session = PiSession.start(plainSpawner, {
			unit: "fixture-pi-snapshot",
			cwd: root,
			timeoutMs: 15_000,
			output: "pipe",
			env: { ...env(home, agent), BAND_REVIEW_SNAPSHOT_ROOT: root, BAND_REVIEW_SNAPSHOT_MANIFEST: manifest },
			argv: piArgv({
				pi,
				provider: "bandtest",
				model: "m1",
				thinking: "off",
				tools: ["snapshot_read"],
				sessionDir: join(home, "sessions"),
				extra: ["--no-builtin-tools", "-e", extension, "--no-context-files", "--no-mcp"],
			}),
		});
		const events: PiEvent[] = [];
		session.onEvent((event) => events.push(event));
		try {
			const state = await withinMs(session.state(), 10_000);
			expect(state, JSON.stringify(events)).toMatchObject({ success: true, data: { model: { id: "m1" } } });
			session.running.child.stdin?.end();
			expect(await session.running.done).toMatchObject({ code: 0, timedOut: false, stopped: false });
			expect(
				events.filter((event) => typeof event.message === "string" && event.message.includes("band-snapshot-tools")),
			).toEqual([
				expect.objectContaining({
					message: JSON.stringify({ kind: "band-snapshot-tools", tools: ["snapshot_read"], promptVisible: true }),
				}),
			]);
		} finally {
			await session.running.stop();
			await session.running.done;
			chmodSync(files, 0o700);
			chmodSync(root, 0o700);
			rmSync(root, { recursive: true });
			rmSync(home, { recursive: true });
		}
	});
});
