import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { observeProviderConfig, prepareAgentDir, providerConfigChanges } from "../src/agent-dir.ts";
import { which } from "../src/environment.ts";
import type { ProviderRef } from "../src/provider.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { tmpDir } from "./helpers/tmp.ts";

// The pinned launcher finds its install under $HOME, which these runs replace with a temporary one.
const installRoot = process.env.PI_INSTALL_ROOT ?? join(homedir(), ".local/share/pi");

/** Built key by key, never from process.env: pi reads its config, keys and install root from these alone. */
function piEnv(home: string, agentDir: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_INSTALL_ROOT: installRoot,
		HYPER_API_KEY: "fake",
	};
}

function pinnedPi(): string | null {
	let pi: string;
	try {
		pi = which("pi", process.env.PATH ?? "");
	} catch {
		return null;
	}
	const probe = tmpDir("band-pi-version-");
	try {
		const r = spawnSync(pi, ["--version"], {
			cwd: probe,
			env: piEnv(probe, join(probe, "agent")),
			encoding: "utf8",
			timeout: 30_000,
			killSignal: "SIGKILL",
		});
		return r.status === 0 && r.stdout.trim() === "1.1.0" ? pi : null;
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
}
const pi = pinnedPi();

let root = "";
let n = 0;
const fresh = (name: string) => {
	const d = join(root, `${n++}-${name}`);
	mkdirSync(d, { recursive: true });
	return d;
};

function prepared(provider: ProviderRef | null) {
	const key = join(fresh("key"), "key");
	writeFileSync(key, "fake\n");
	const dir = join(fresh("run"), "agent");
	const r = prepareAgentDir(dir, {
		globalInstructions: null,
		credential: { env: "HYPER_API_KEY", file: key },
		provider,
	});
	return { dir, home: fresh("home"), cwd: fresh("cwd"), before: r.providerConfig };
}

/** `promise`, or a rejection naming `what` after `ms`; the timer never outlives the race. */
async function within<T>(promise: Promise<T>, ms: number, what: () => string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(what())), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function listModels(p: ReturnType<typeof prepared>) {
	return spawnSync(pi as string, ["--list-models"], {
		cwd: p.cwd,
		env: piEnv(p.home, p.dir),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 60_000,
		killSignal: "SIGKILL",
	});
}

describe.skipIf(!pi)("the real pi with band's provider configuration (skipped when pi 1.1.0 is not installed)", () => {
	beforeAll(() => {
		root = tmpDir("band-agent-dir-pi-");
	});
	// The seeded files are 0444 in a writable directory, which removal does not need to be able to write.
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const children: ChildProcess[] = [];
	afterEach(() => {
		for (const child of children.splice(0))
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});

	it("pi lists a granted provider from band's models.json and leaves both files untouched", () => {
		const p = prepared(writeProviderRef(fresh("def"), "bandtest", validDefinition()));
		const r = listModels(p);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toMatch(/bandtest\s+m1\b/);
		expect(providerConfigChanges(p.before, observeProviderConfig(p.dir))).toEqual([]);
	});

	it("an RPC start selects the granted model and leaves both files untouched", async () => {
		const p = prepared(writeProviderRef(fresh("def"), "bandtest", validDefinition()));
		const child = spawn(
			pi as string,
			[
				"--mode",
				"rpc",
				"--provider",
				"bandtest",
				"--model",
				"m1",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--session-dir",
				fresh("sessions"),
			],
			{ cwd: p.cwd, env: piEnv(p.home, p.dir), stdio: ["pipe", "pipe", "pipe"] },
		);
		children.push(child);
		let stderr = "";
		child.stderr.on("data", (b: Buffer) => {
			stderr += b.toString();
		});
		const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
		const state = new Promise<{ data?: { model?: { id?: string } } }>((resolve, reject) => {
			let buffered = "";
			child.stdout.on("data", (b: Buffer) => {
				buffered += b.toString();
				for (let i = buffered.indexOf("\n"); i >= 0; i = buffered.indexOf("\n")) {
					const line = buffered.slice(0, i);
					buffered = buffered.slice(i + 1);
					const msg = JSON.parse(line);
					if (msg.type === "response" && msg.id === "1") resolve(msg);
				}
			});
			child.on("exit", (code) => reject(new Error(`pi exited ${code} before answering: ${stderr}`)));
		});
		child.stdin.write(`${JSON.stringify({ type: "get_state", id: "1" })}\n`);
		const response = await within(state, 20_000, () => `no get_state response within 20 s: ${stderr}`);
		expect(response.data?.model?.id).toBe("m1");
		child.stdin.end();
		const code = await within(exited, 10_000, () => `pi did not exit within 10 s of stdin closing: ${stderr}`);
		expect(code, stderr).toBe(0);
		expect(providerConfigChanges(p.before, observeProviderConfig(p.dir))).toEqual([]);
	}, 45_000);

	it("pi starts with band's empty files", () => {
		const p = prepared(null);
		const r = listModels(p);
		expect(r.status, r.stderr).toBe(0);
		expect(providerConfigChanges(p.before, observeProviderConfig(p.dir))).toEqual([]);
	});
});
