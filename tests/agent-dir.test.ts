import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	observeProviderConfig,
	prepareAgentDir,
	providerConfigChanges,
	readCredentialEnv,
	sessionContext,
} from "../src/agent-dir.ts";
import { localDefinition, validDefinition, writeProviderRef } from "./helpers/provider.ts";
import { tmpDir } from "./helpers/tmp.ts";

describe("prepareAgentDir", () => {
	it("copies the global instructions with their digest and reads the credential into an env var", () => {
		const src = join(tmpDir(), "AGENTS.md");
		writeFileSync(src, "# global\n");
		const key = join(tmpDir(), "key");
		writeFileSync(key, "secret\n");
		const dir = join(tmpDir(), "agent");
		const r = prepareAgentDir(dir, {
			globalInstructions: src,
			credential: { env: "ANTHROPIC_API_KEY", file: key },
			provider: null,
		});
		expect(lstatSync(join(dir, "AGENTS.md")).isSymbolicLink()).toBe(false);
		expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# global\n");
		expect(r.contextFiles[0]).toMatchObject({ path: join(dir, "AGENTS.md"), source: "copied" });
		expect(r.credentialEnv).toEqual({ ANTHROPIC_API_KEY: "secret" });
	});
	it("refuses a missing credential file", () => {
		expect(() =>
			prepareAgentDir(join(tmpDir(), "a"), {
				globalInstructions: null,
				credential: { env: "K", file: "/nonexistent" },
				provider: null,
			}),
		).toThrow(/credential/);
	});
});

describe("no secret file is opened", () => {
	it("returns an empty credential environment for the explicit none mode", () => {
		expect(readCredentialEnv({ mode: "none" })).toEqual({});
	});
	it("provisions a local provider with no credential env and the same read-only seeded files", () => {
		const def = localDefinition();
		const ref = writeProviderRef(tmpDir(), "ollama", def);
		const dir = join(tmpDir(), "agent");
		const r = prepareAgentDir(dir, { globalInstructions: null, credential: { mode: "none" }, provider: ref });
		expect(r.credentialEnv).toEqual({});
		expect(JSON.parse(readFileSync(join(dir, "models.json"), "utf8"))).toEqual({ providers: { ollama: def } });
		expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe("{}");
		for (const name of ["models.json", "auth.json"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o444);
		expect(r.providerConfig).toEqual(observeProviderConfig(dir));
	});
});

describe("provider configuration", () => {
	const root = tmpDir("band-agent-dir-");
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	let n = 0;
	const fresh = () => {
		const d = join(root, String(n++));
		mkdirSync(d);
		return d;
	};
	const credential = () => {
		const file = join(fresh(), "key");
		writeFileSync(file, "secret\n");
		return { env: "HYPER_API_KEY", file };
	};
	const prepare = (provider: Parameters<typeof prepareAgentDir>[1]["provider"]) => {
		const dir = join(fresh(), "agent");
		return { dir, ...prepareAgentDir(dir, { globalInstructions: null, credential: credential(), provider }) };
	};
	const mode = (path: string) => statSync(path).mode & 0o777;

	it("seeds empty provider configuration for a built-in provider", () => {
		const r = prepare(null);
		expect(readFileSync(join(r.dir, "models.json"), "utf8")).toBe('{"providers":{}}');
		expect(readFileSync(join(r.dir, "auth.json"), "utf8")).toBe("{}");
		expect(mode(join(r.dir, "models.json"))).toBe(0o444);
		expect(mode(join(r.dir, "auth.json"))).toBe(0o444);
		expect(r.providerConfig).toEqual(observeProviderConfig(r.dir));
		expect(r.providerConfig.map((s) => s.name)).toEqual(["models.json", "auth.json"]);
	});

	it("writes only the granted provider", () => {
		const r = prepare(writeProviderRef(fresh(), "hyper", validDefinition()));
		expect(JSON.parse(readFileSync(join(r.dir, "models.json"), "utf8"))).toEqual({
			providers: { hyper: validDefinition() },
		});
		expect(r.credentialEnv).toEqual({ HYPER_API_KEY: "secret" });
	});

	it("refuses a definition whose bytes changed since the policy loaded", () => {
		const ref = writeProviderRef(fresh(), "hyper", validDefinition());
		writeFileSync(ref.file, JSON.stringify({ ...validDefinition(), baseUrl: "https://other.example/v1" }));
		const dir = join(fresh(), "agent");
		expect(() => prepareAgentDir(dir, { globalInstructions: null, credential: credential(), provider: ref })).toThrow(
			/does not match/,
		);
		expect(existsSync(join(dir, "models.json"))).toBe(false);
	});

	it("refuses an agent directory that already holds provider configuration", () => {
		const dir = join(fresh(), "agent");
		mkdirSync(dir);
		writeFileSync(join(dir, "models.json"), '{"providers":{}}');
		expect(() => prepareAgentDir(dir, { globalInstructions: null, credential: credential(), provider: null })).toThrow(
			/EEXIST/,
		);
	});

	describe("providerConfigChanges", () => {
		it("is empty when the files are untouched", () => {
			const r = prepare(null);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([]);
		});
		it("reports a deleted file as missing", () => {
			const r = prepare(null);
			rmSync(join(r.dir, "auth.json"));
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual(["auth.json: missing"]);
		});
		it("reports changed bytes", () => {
			const r = prepare(null);
			const path = join(r.dir, "models.json");
			chmodSync(path, 0o644);
			writeFileSync(path, '{"providers":{},"modelOverrides":{}}');
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"models.json: bytes changed",
			]);
		});
		it("reports a file renamed over the original with identical bytes as replaced", () => {
			const r = prepare(null);
			const path = join(r.dir, "models.json");
			const next = join(r.dir, "models.json.new");
			writeFileSync(next, readFileSync(path));
			renameSync(next, path);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"models.json: replaced (inode changed)",
			]);
		});
		it("reports the same bytes written in place as rewritten", () => {
			const r = prepare(null);
			const path = join(r.dir, "auth.json");
			chmodSync(path, 0o644);
			writeFileSync(path, "{}");
			chmodSync(path, 0o444);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"auth.json: rewritten (ctime changed)",
			]);
		});
		// A worker can leave any kind of file at these paths; observing them must neither block nor throw.
		it("reports a FIFO in place of models.json without opening it for a blocking read", () => {
			const r = prepare(null);
			const path = join(r.dir, "models.json");
			rmSync(path);
			const made = spawnSync("mkfifo", [path], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
			expect(made.status, String(made.stderr)).toBe(0);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"models.json: not a regular file (fifo)",
			]);
		});
		it("reports a directory in place of models.json", () => {
			const r = prepare(null);
			const path = join(r.dir, "models.json");
			rmSync(path);
			mkdirSync(path);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"models.json: not a regular file (directory)",
			]);
		});
		it("reports a symlink in place of models.json without following it", () => {
			const r = prepare(null);
			const path = join(r.dir, "models.json");
			const copy = join(r.dir, "elsewhere.json");
			writeFileSync(copy, readFileSync(path));
			rmSync(path);
			symlinkSync(copy, path);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"models.json: not a regular file (symlink)",
			]);
		});
		it.skipIf(process.getuid?.() === 0)("reports a regular file it cannot read as unreadable", () => {
			const r = prepare(null);
			chmodSync(join(r.dir, "auth.json"), 0o000);
			expect(providerConfigChanges(r.providerConfig, observeProviderConfig(r.dir))).toEqual([
				"auth.json: unreadable (EACCES)",
			]);
		});
	});
});

describe("sessionContext", () => {
	it.each([
		{ text: "not-json secret-sentinel", detail: "session line 1: malformed JSON" },
		{ text: "null", detail: "session line 1: invalid record" },
		{
			text: JSON.stringify({ type: "message", message: { role: "system", sections: null } }),
			detail: "system message has invalid sections",
		},
		{
			text: JSON.stringify({ type: "message", message: { role: "system", sections: { project_context: 3 } } }),
			detail: "system message has invalid project_context",
		},
		{
			text: JSON.stringify({
				type: "message",
				message: { role: "system", sections: { project_context: "secret-sentinel malformed wrapper" } },
			}),
			detail: "system message has malformed project_context wrappers",
		},
	])("reports unavailable evidence without leaking session contents: $detail", ({ text, detail }) => {
		const path = join(tmpDir(), "session.jsonl");
		writeFileSync(path, `${text}\n`);
		const result = sessionContext(path);
		expect(result).toEqual({ status: "unavailable", files: [], detail });
		expect(JSON.stringify(result)).not.toContain("secret-sentinel");
	});
	it("distinguishes an empty context from a session without a system message", () => {
		const path = join(tmpDir(), "session.jsonl");
		writeFileSync(path, `${JSON.stringify({ type: "message", message: { role: "system", sections: {} } })}\n`);
		expect(sessionContext(path)).toEqual({ status: "recorded", files: [] });
		writeFileSync(path, '{"type":"session"}\n');
		expect(sessionContext(path)).toMatchObject({ status: "no-system-message", files: [] });
	});
	it("records every included file with the digest of its persisted text", () => {
		const path = join(tmpDir(), "session.jsonl");
		writeFileSync(
			path,
			`${JSON.stringify({
				type: "message",
				message: {
					role: "system",
					sections: {
						project_context:
							'<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/first.md">\n# loaded\n\n</project_instructions>\n\n<project_instructions path="/second.md">\n# old\n\n</project_instructions>\n</project_context>',
					},
				},
			})}\n`,
		);
		expect(sessionContext(path)).toEqual({
			status: "recorded",
			files: [
				{
					path: "/first.md",
					digest: "e90e320e590a06bf32d7759072cf802927fce78de08f3bfefc67c1aa8074fcda",
					source: "session",
				},
				{
					path: "/second.md",
					digest: "51b504a673e6f1060fcf27c4f9b7908f1a51646255dcdfadbef91d7a03e1d5a6",
					source: "session",
				},
			],
		});
	});
	it("rejects a non-string RPC session reference before reading it as a file descriptor", () => {
		expect(sessionContext({} as unknown as string)).toEqual({
			status: "unavailable",
			files: [],
			detail: "pi did not report a session file",
		});
	});
	it("reports missing session references and unreadable files explicitly", () => {
		expect(sessionContext(null)).toMatchObject({
			status: "unavailable",
			files: [],
			detail: "pi did not report a session file",
		});
		const path = join(tmpDir(), "missing.jsonl");
		expect(sessionContext(path)).toMatchObject({ status: "unavailable", files: [] });
		expect(sessionContext(path).detail).toContain("ENOENT");
	});
});

describe("credential environment boundary", () => {
	it.each([
		"HOME",
		"PATH",
		"TASKS_SESSION",
		"TASKS_SESSION_PID",
		"TASKS_OWNER",
		"GH_TOKEN",
		"GITHUB_TOKEN",
		"SSH_AUTH_SOCK",
		"CLAUDECODE",
		"CODEX_THREAD_ID",
		"GH_CONFIG_DIR",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_KEY_0",
		"GIT_CONFIG_GLOBAL",
		"XDG_RUNTIME_DIR",
		"DBUS_SESSION_BUS_ADDRESS",
	])("rejects %s before credential reads or instruction/agent writes", (env) => {
		const dir = join(tmpDir(), "agent");
		const missing = join(tmpDir(), "never-read");
		expect(() =>
			prepareAgentDir(dir, { globalInstructions: missing, credential: { env, file: missing }, provider: null }),
		).toThrow(`credential environment may not use ${env}`);
		expect(existsSync(dir)).toBe(false);
	});
});
