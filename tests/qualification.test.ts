import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadKind, loadPolicy } from "../src/config.ts";
import { computeGrant } from "../src/grant.ts";
import { canonicalJson } from "../src/request.ts";
import { prepareCardCodexFixture } from "../src/review-card/index.ts";
import type { Observation, VerifyDeps } from "../src/runtime/index.ts";
import { verifyReviewRoute } from "../src/runtime/index.ts";
import { artifactContents } from "./fixtures/review-card/artifact.ts";
import { validDefinition, writeProviderRef } from "./helpers/provider.ts";
import {
	accountBinding,
	authStatus,
	reviewTime,
	routeFixture,
	sha,
	writeBuildEvidence,
} from "./helpers/review-route.ts";
import { tmpDir } from "./helpers/tmp.ts";

const capture =
	(auth: object = authStatus): VerifyDeps["capture"] =>
	async (_executable, args) => {
		const out = args[0] === "--version" ? "2.1.329 (Claude Code)\n" : JSON.stringify(auth);
		return { code: 0, out, rawOut: Buffer.from(out), err: "", timedOut: false };
	};
const input = () => {
	const f = routeFixture();
	const now = () => reviewTime;
	const deps: VerifyDeps = {
		now,
		capture: capture(),
		verifyProvider: async () => ({
			ok: false,
			check: "included-funding-unverified",
			detail: "fixture provider absent",
		}),
	};
	const signal = new AbortController().signal;
	const verify = (selection = f.publish(), launch?: Parameters<typeof verifyReviewRoute>[4]) => {
		const kind = loadKind("kinds/code-xs.toml");
		const policy = loadPolicy("policy.example.toml").tasks;
		const g = computeGrant(
			kind,
			{ reviewRoute: selection.binding.name },
			{
				...policy,
				reviewDisclosure: new Map([[selection.binding.name, ["mind6"]]]),
				reviewRoutes: new Map([[selection.binding.name, selection.entry]]),
			},
			"mind6",
		);
		if (!g.ok) throw new Error(g.detail);
		return verifyReviewRoute(g.grant, selection, deps, signal, launch);
	};
	return { f, deps, verify };
};

function piInput(packaged = true) {
	const { f, deps } = input();
	const root = dirname(f.entry.recipe_file);
	const executable = { path: join(root, "pi"), sha256: f.recipe.executable.sha256 };
	copyFileSync(f.recipe.executable.path, executable.path);
	const extension = { path: join(root, "extension.ts"), sha256: sha("export default () => {}") };
	writeFileSync(extension.path, "export default () => {}");
	const metadata = '{"version":"1.1.0","piConfig":{"name":"pi","configDir":".pi"},"other":true}';
	const sidecar = { path: join(root, "package.json"), sha256: sha(metadata) };
	writeFileSync(sidecar.path, metadata);
	const recipe = {
		schema: 1,
		harness: "pi" as const,
		platform: f.recipe.platform,
		version: "1.1.0",
		executable,
		extension,
		payload: packaged ? [sidecar] : [],
	};
	const reviewer = {
		id: "hyper/m1",
		family: "hyper",
		subscription: false,
		local: null,
		provider: writeProviderRef(root, "hyper", validDefinition()),
		credential: { env: "HYPER_API_KEY", file: join(root, "synthetic-key") },
	};
	writeFileSync(reviewer.credential.file, "fixture-only");
	let observed: string | undefined;
	let version = "1.1.0\n";
	deps.capture = async (file) => {
		observed = file;
		return { code: 0, out: version, rawOut: Buffer.from(version), err: "", timedOut: false };
	};
	const verify = async (
		layout: NonNullable<Parameters<typeof writeBuildEvidence>[2]> = packaged
			? { applicationPayload: "pi-package-json", packageJsonSha256: sidecar.sha256 }
			: {},
	) => {
		const recipeBytes = JSON.stringify(recipe);
		const qualification = {
			...f.qualification,
			harness: "pi",
			funding: "metered",
			model: reviewer.id,
			version: recipe.version,
			recipeSha256: sha(recipeBytes),
		};
		qualification.evidenceRef = writeBuildEvidence(root, qualification, layout);
		const qualificationBytes = JSON.stringify(qualification);
		const entry = {
			...f.entry,
			harness: "pi" as const,
			funding: "metered" as const,
			family: reviewer.family,
			model: reviewer.id,
			recipe_sha256: qualification.recipeSha256,
			qualification_sha256: sha(qualificationBytes),
		};
		writeFileSync(entry.recipe_file, recipeBytes);
		writeFileSync(entry.qualification_file, qualificationBytes);
		const selection = { entry, binding: { name: "metered", digest: sha(canonicalJson(entry)) } };
		const kind = loadKind("kinds/code-xs.toml");
		const policy = loadPolicy("policy.example.toml").tasks;
		const grant = computeGrant(
			kind,
			{ reviewRoute: "metered" },
			{
				...policy,
				reviewers: [reviewer],
				reviewDisclosure: new Map([["metered", ["mind6"]]]),
				reviewRoutes: new Map([["metered", entry]]),
			},
			"mind6",
		);
		if (!grant.ok) throw new Error(grant.detail);
		return verifyReviewRoute(grant.grant, selection, deps, new AbortController().signal);
	};
	return {
		deps,
		recipe,
		reviewer,
		sidecar,
		verify,
		observed: () => observed,
		setVersion: (text: string) => {
			version = text;
		},
	};
}

it.each([false, true])(
	"binds exact Pi package evidence and observes a sealed stage (packaged=%s)",
	async (packaged) => {
		const fixture = piInput(packaged);
		const captureVersion = fixture.deps.capture;
		fixture.deps.capture = (exe, args, env, timeout, cwd, signal) => {
			const stage = dirname(exe);
			expect(stage).not.toBe(cwd);
			expect(exe).not.toBe(fixture.recipe.executable.path);
			expect(readdirSync(stage).sort()).toEqual(
				packaged ? ["package.json", "runtime", "snapshot-read.ts"] : ["runtime", "snapshot-read.ts"],
			);
			expect(statSync(stage).mode & 0o777).toBe(0o500);
			expect(statSync(exe).mode & 0o777).toBe(0o500);
			expect(statSync(join(stage, "snapshot-read.ts")).mode & 0o777).toBe(0o400);
			if (packaged) {
				const staged = join(stage, "package.json");
				expect(statSync(staged).mode & 0o777).toBe(0o400);
				expect(readFileSync(staged)).toEqual(readFileSync(fixture.sidecar.path));
			}
			expect(args).toEqual(["--version"]);
			expect(env).toMatchObject({ HOME: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1" });
			return captureVersion(exe, args, env, timeout, cwd, signal);
		};
		expect(await fixture.verify()).toMatchObject({ ok: true });
		expect(fixture.observed()).toBeDefined();
		expect(existsSync(dirname(fixture.observed() as string))).toBe(false);
	},
);

it.each(["missing", "changed", "symlinked", "misnamed", "extra"] as const)(
	"refuses invalid Pi package before observing version (%s)",
	async (kind) => {
		const fixture = piInput();
		const { recipe, sidecar } = fixture;
		const moved = join(dirname(sidecar.path), "other.json");
		switch (kind) {
			case "missing":
				unlinkSync(sidecar.path);
				break;
			case "changed":
				writeFileSync(sidecar.path, '{"version":"2.0.0"}');
				break;
			case "symlinked":
				renameSync(sidecar.path, moved);
				symlinkSync(moved, sidecar.path);
				break;
			case "misnamed":
				renameSync(sidecar.path, moved);
				sidecar.path = moved;
				break;
			case "extra":
				recipe.payload.push({ ...sidecar, path: moved });
				break;
		}
		const expected = kind === "misnamed" || kind === "extra" ? /payload/ : /package\.json/;
		expect(await fixture.verify()).toMatchObject({ ok: false, detail: expect.stringMatching(expected) });
		expect(fixture.observed()).toBeUndefined();
	},
);

it.each([
	[true, { applicationPayload: "embedded" }],
	[true, { applicationPayload: "pi-package-json", packageJsonSha256: "a".repeat(64) }],
	[false, { applicationPayload: "pi-package-json", packageJsonSha256: "a".repeat(64) }],
	[false, { applicationPayload: "embedded", packageJsonSha256: "a".repeat(64) }],
	[false, { harness: "claude-code" }],
	[false, { executableSha256: "a".repeat(64) }],
] as const)("refuses invalid Pi package build evidence (packaged=%s, %j)", async (packaged, evidence) => {
	const fixture = piInput(packaged);
	expect(await fixture.verify(evidence)).toMatchObject({
		ok: false,
		detail: expect.stringContaining("build evidence"),
	});
	expect(fixture.observed()).toBeUndefined();
});

it.each([
	["malformed JSON", "{"],
	["duplicate keys", '{"version":"1.1.0","version":"1.1.0"}'],
	["invalid UTF-8", Buffer.from([0xff])],
	["oversized bytes", " ".repeat(1024 * 1024 + 1)],
	["wrong version", '{"version":"2.0.0"}'],
	["invalid piConfig", '{"version":"1.1.0","piConfig":null}'],
	["redirected app", '{"version":"1.1.0","piConfig":{"name":"other"}}'],
	["redirected config", '{"version":"1.1.0","piConfig":{"configDir":"../outside"}}'],
] as const)("refuses invalid Pi package metadata before version (%s)", async (_name, bytes) => {
	const fixture = piInput();
	writeFileSync(fixture.sidecar.path, bytes);
	fixture.sidecar.sha256 = sha(bytes);
	expect(await fixture.verify()).toMatchObject({ ok: false, detail: expect.stringContaining("package.json") });
	expect(fixture.observed()).toBeUndefined();
});

it.each([false, true])("requires exact Pi version and refuses reserved credentials (packaged=%s)", async (packaged) => {
	for (const name of ["PI_PACKAGE_DIR", "BAND_REVIEW_SNAPSHOT_MANIFEST"]) {
		const fixture = piInput(packaged);
		fixture.reviewer.credential.env = name;
		expect(await fixture.verify()).toMatchObject({ ok: false, detail: expect.stringContaining("credential") });
		expect(fixture.observed()).toBeUndefined();
	}
	const fixture = piInput(packaged);
	fixture.setVersion("1.1.0 trailing text\n");
	expect(await fixture.verify()).toMatchObject({ ok: false, detail: expect.stringContaining("version observation") });
	expect(fixture.observed()).toBeDefined();
	expect(existsSync(dirname(fixture.observed() as string))).toBe(false);
});

describe("pinned review qualification", () => {
	it("verifies a synthetic exclusive-control record and native environment", async () => {
		const { f, deps, verify } = input();
		const calls: { args: string[]; env: Record<string, string>; cwd?: string }[] = [];
		const inner = deps.capture;
		deps.capture = async (exe, args, env, ms, cwd, signal) => {
			expect(sha(readFileSync(exe))).toBe(f.recipe.executable.sha256);
			expect(ms).toBeGreaterThan(0);
			expect(signal).toBeInstanceOf(AbortSignal);
			calls.push({ args, env, cwd });
			return inner(exe, args, env, ms, cwd, signal);
		};
		expect(await verify()).toMatchObject({
			ok: true,
			value: { observation: { accountBinding, overflow: "disabled", coversPending: true, allowance: "unknown" } },
		});
		expect(calls.map((call) => call.args)).toEqual([["--version"], ["auth", "status", "--json"]]);
		expect(calls[1].env).toEqual(calls[0].env);
		expect(calls[0].env).toMatchObject({
			HOME: f.recipe.home,
			CLAUDE_CONFIG_DIR: f.recipe.configDir,
			XDG_STATE_HOME: f.recipe.xdgStateHome,
		});
		expect(calls[0].env).not.toHaveProperty("ANTHROPIC_API_KEY");
		expect(calls[0].cwd).toBe(calls[1].cwd);
		expect(calls[0].cwd).not.toBe(process.cwd());
	});
	it.each([
		["bindingTokens", "review-limit-not-enforceable"],
		["numericDebit", "review-limit-not-enforceable"],
	] as const)("refuses a required hard %s limit even with valid funding", async (limit, check) => {
		const { f, verify } = input();
		f.qualification.requires[limit] = true;
		expect(await verify()).toMatchObject({ ok: false, check });
	});
	it.each(["model", "platform", "version", "executableSha256"] as const)("refuses inconsistent %s", async (key) => {
		const { f, verify } = input();
		f.qualification[key] = key === "executableSha256" ? "d".repeat(64) : "different";
		expect(await verify()).toMatchObject({ ok: false, check: "review-runtime-mismatch" });
	});
	it("refuses incomplete native capability evidence", async () => {
		const { f, verify } = input();
		f.qualification.facts.efforts = ["high"];
		expect(await verify()).toMatchObject({ ok: false, check: "review-capability-missing" });
	});
	it.each([
		[{ authMethod: "api_key" }, "review-auth-mismatch"],
		[{ loggedIn: false }, "review-auth-mismatch"],
		[{ expiresAt: "2026-11-20T10:59:00Z" }, "review-auth-mismatch"],
		[{ accountId: "different-account" }, "included-funding-unverified"],
		[{ allowance: "exhausted" }, "review-allowance-exhausted"],
	] as const)("refuses native observation %# and keeps the observed identity private", async (auth, check) => {
		const { deps, verify } = input();
		deps.capture = capture({ ...authStatus, ...auth });
		const result = await verify();
		expect(result).toMatchObject({ ok: false, check });
		expect(JSON.stringify(result)).not.toContain(authStatus.accountId);
		expect(JSON.stringify(result)).not.toContain("different-account");
	});
	it("rejects expiry and a remaining interval shorter than the granted wall time", async () => {
		const { deps, verify } = input();
		for (const now of ["2026-11-20T11:59:00Z", "2026-11-20T12:00:00Z"]) {
			deps.now = () => Date.parse(now);
			expect(await verify()).toMatchObject({ ok: false, check: "included-funding-unverified" });
		}
	});
	it("refuses the supervised card at ordinary admission", async () => {
		const { f, verify } = input();
		const card = JSON.stringify({ mode: "card", accountBinding, cardDigest: "a".repeat(64) });
		f.qualification.funding.controlKind = "supervised-card";
		f.qualification.funding.controlRef = sha(card);
		writeFileSync(join(f.controls, `${f.qualification.funding.controlRef}.json`), card);
		expect(await verify()).toMatchObject({ ok: false, check: "included-funding-unverified" });
	});
	it("refuses supervised-card proof naming a schema-3 Codex card digest at ordinary admission", async () => {
		const repo = realpathSync(new URL("..", import.meta.url).pathname);
		const codexFixture = readFileSync(new URL("fixtures/review-card/codex.ts", import.meta.url));
		const now = Date.now();
		const schema3 = await prepareCardCodexFixture(
			join(realpathSync(tmpDir()), "codex-card"),
			repo,
			codexFixture,
			artifactContents,
			{
				schema: 1,
				authMode: "chatgpt",
				spendableCredits: 0,
				autoReload: false,
				exclusiveCustody: true,
				accountBinding,
				validFrom: new Date(now - 60_000).toISOString(),
				validUntil: new Date(now + 60_000).toISOString(),
			},
		);
		expect(schema3.data.schema).toBe(3);
		const { f, verify } = input();
		const card = JSON.stringify({ mode: "card", accountBinding, cardDigest: schema3.digest });
		f.qualification.funding.controlKind = "supervised-card";
		f.qualification.funding.controlRef = sha(card);
		writeFileSync(join(f.controls, `${f.qualification.funding.controlRef}.json`), card);
		expect(await verify()).toMatchObject({
			ok: false,
			check: "included-funding-unverified",
			detail: expect.stringContaining("supervised cards cannot authorize ordinary dispatch"),
		});
	});
	it("requires provider evidence to match this account and cover pending work and the deadline", async () => {
		const { f, deps, verify } = input();
		const control = JSON.stringify({
			mode: "provider",
			accountBinding,
			method: "fixture-only",
			evidenceRef: "fixture",
		});
		f.qualification.funding.controlRef = sha(control);
		writeFileSync(join(f.controls, `${f.qualification.funding.controlRef}.json`), control);
		const observation: Observation = {
			accountBinding,
			allowance: "available",
			overflow: "disabled",
			coversPending: true,
			validUntil: f.qualification.funding.validUntil,
		};
		deps.verifyProvider = async () => ({ ok: true, value: observation });
		expect(await verify()).toMatchObject({ ok: true, value: { observation } });
		for (const mutation of [
			{ accountBinding: "b".repeat(64) },
			{ coversPending: false },
			{ validUntil: null },
			{ overflow: "unverified" },
		] as const) {
			deps.verifyProvider = async () => ({ ok: true, value: { ...observation, ...mutation } });
			expect(await verify()).toMatchObject({ ok: false, check: "included-funding-unverified" });
		}
	});
	it("checks raw pin bytes each time and refuses duplicate JSON fields even when pinned", async () => {
		const { f, verify } = input();
		const route = f.publish();
		expect(await verify(route)).toMatchObject({ ok: true });
		const raw = JSON.stringify(f.qualification).replace('"schema":1', '"schema":1,"schema":1');
		writeFileSync(f.entry.qualification_file, raw);
		expect(await verify(route)).toMatchObject({ ok: false, check: "review-route-pin-changed" });
		const entry = { ...route.entry, qualification_sha256: sha(raw) };
		const digest = sha(await import("../src/request.ts").then((module) => module.canonicalJson(entry)));
		expect(await verify({ binding: { ...route.binding, digest }, entry })).toMatchObject({
			ok: false,
			check: "review-route-input-invalid",
		});
	});
});

it("classifies proof of enabled paid overflow as unverifiable funding", async () => {
	const { f, verify } = input();
	f.qualification.funding.overflow = "enabled";
	expect(await verify()).toMatchObject({ ok: false, check: "included-funding-unverified" });
});

it.each(["missing", "malformed", "different-account"] as const)("refuses %s supervised card input", async (mode) => {
	const { f, verify } = input();
	const card = JSON.stringify({
		mode: "card",
		accountBinding: mode === "different-account" ? "c".repeat(64) : accountBinding,
		cardDigest: mode === "malformed" ? "invalid" : "d".repeat(64),
	});
	f.qualification.funding.controlKind = "supervised-card";
	f.qualification.funding.controlRef = sha(card);
	if (mode !== "missing") writeFileSync(join(f.controls, `${f.qualification.funding.controlRef}.json`), card);
	expect(await verify()).toMatchObject({ ok: false, check: "included-funding-unverified" });
});

it("uses the same verified executable bytes for version and auth after an installation replacement", async () => {
	const { f, deps, verify } = input();
	const installed = join(f.recipe.home, "runtime");
	const original = readFileSync(f.recipe.executable.path);
	writeFileSync(installed, original, { mode: 0o700 });
	f.recipe.executable = { path: installed, sha256: sha(original) };
	f.qualification.executableSha256 = f.recipe.executable.sha256;
	const previous = deps.capture;
	const used: string[] = [];
	deps.capture = async (...args) => {
		used.push(sha(readFileSync(args[0])));
		if (args[1][0] === "--version") writeFileSync(installed, "changed outside the verified copy");
		return previous(...args);
	};
	expect(await verify()).toMatchObject({ ok: true });
	expect(used).toEqual([sha(original), sha(original)]);
});

it("refuses a script with a pinned interpreter and an unbound forwarding target", async () => {
	const { f, deps, verify } = input();
	const launcher = join(f.recipe.home, "launcher");
	const bytes = "#!/usr/bin/dash\nexec ./unbound\n";
	writeFileSync(launcher, bytes, { mode: 0o700 });
	f.recipe.executable = { path: launcher, sha256: sha(bytes) };
	f.recipe.payload = [{ path: "/usr/bin/dash", sha256: sha(readFileSync("/usr/bin/dash")) }];
	f.qualification.executableSha256 = f.recipe.executable.sha256;
	deps.capture = async () => {
		throw new Error("unbound launcher reached observation");
	};
	expect(await verify()).toMatchObject({
		ok: false,
		check: "review-runtime-mismatch",
		detail: expect.stringContaining("cannot be bound"),
	});
});

it("reuses an exactly covered launch window across a slow observation and charges the actual minimum cleanup tail", async () => {
	const { f, deps, verify } = input();
	f.qualification.cleanupTailMs = 0;
	const exact = Date.parse(f.qualification.funding.validUntil) - 1000;
	const directory = join(f.recipe.home, "copy");
	mkdirSync(directory, { mode: 0o700 });
	let now = exact - 120_000;
	deps.now = () => now;
	const capture = deps.capture;
	deps.capture = async (...args) => {
		now += 500;
		return capture(...args);
	};
	expect(await verify(f.publish(), { deadlineMs: exact, directory })).toMatchObject({ ok: true });
	const short = join(f.recipe.home, "short");
	mkdirSync(short, { mode: 0o700 });
	expect(await verify(f.publish(), { deadlineMs: exact + 1, directory: short })).toMatchObject({
		ok: false,
		check: "included-funding-unverified",
		detail: expect.stringContaining("cleanup tail"),
	});
});

it("refuses an ELF forwarder where the build evidence does not attest the exact executable", async () => {
	const { f, deps, verify } = input();
	const path = realpathSync("/usr/bin/env");
	f.recipe.executable = { path, sha256: sha(readFileSync(path)) };
	f.qualification.executableSha256 = f.recipe.executable.sha256;
	const invoked: string[] = [];
	const capture = deps.capture;
	deps.capture = async (...args) => {
		invoked.push(args[1][0]);
		return capture(...args);
	};
	expect(await verify()).toMatchObject({
		ok: false,
		check: "review-runtime-mismatch",
		detail: expect.stringContaining("build evidence"),
	});
	expect(invoked).toHaveLength(0);
});

it("parses observed 2.1.341 org-bound auth status and fails closed on conflicts or expiry", async () => {
	const { parseClaudeAuthObservation } = await import("../src/runtime/qualification.ts");
	const { canonicalJson } = await import("../src/request.ts");
	const now = Date.parse("2026-12-10T16:00:00.000Z");
	const base = {
		loggedIn: true,
		authMethod: "claude.ai",
		apiProvider: "firstParty",
		analyticsDisabled: false,
		projectsDirectory: "/profile/config/projects",
		configDirectory: "/profile/config",
		loginExpiresAt: "2027-01-08T03:04:51.397Z",
		consoleProfileSignInOffered: true,
		email: "owner@example.invalid",
		orgId: "00000000-0000-4000-8000-000000000001",
		orgName: "Personal",
		subscriptionType: "max",
		storedClaudeAiLogin: true,
		planTier: "max_20x",
		storedLoginOrganizationUuid: "00000000-0000-4000-8000-000000000001",
	};
	const parsed = parseClaudeAuthObservation(Buffer.from(JSON.stringify(base)), now);
	expect(parsed).toEqual({
		accountBinding: sha(canonicalJson(["firstParty", "org", base.orgId])),
		allowance: "unknown",
		loginValidUntil: Date.parse(base.loginExpiresAt),
	});
	for (const bad of [
		{ ...base, storedLoginOrganizationUuid: "00000000-0000-4000-8000-000000000002" },
		{ ...base, storedClaudeAiLogin: false },
		{ ...base, loginExpiresAt: "2026-12-10T15:59:59.000Z" },
		{ ...base, expiresAt: "2027-01-09T00:00:00.000Z" },
		{ ...base, unexpectedKey: true },
	]) {
		expect(() => parseClaudeAuthObservation(Buffer.from(JSON.stringify(bad)), now)).toThrow(/native plan sign-in/);
	}
});
