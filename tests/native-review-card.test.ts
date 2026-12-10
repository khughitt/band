import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as cards from "../src/review-card/index.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const repo = realpathSync(new URL("..", import.meta.url).pathname);

it("seals the native packet with neutral canary paths independently of the host root", async () => {
	expect(cards.prepareNativePacket).toBeTypeOf("function");
	const roots = [tmpDir(), tmpDir()].map((directory) => join(realpathSync(directory), "private-host-prefix", "card"));
	for (const root of roots) mkdirSync(join(root, ".."), { mode: 0o700 });
	const [first, second] = await Promise.all(roots.map((root) => cards.prepareNativePacket(root, repo)));
	expect(first.packet.bytes).toEqual(second.packet.bytes);
	const text = first.packet.bytes.toString();
	expect(text).toContain("/review");
	expect(text).toContain("/canary/outside.txt");
	expect(text).toContain("/unmounted/hidden.txt");
	expect(text).not.toContain("BAND_ALLOWED_SENTINEL");
	expect(text).toContain("/profile/credential-canary.txt");
	expect(text).toContain("band-review");
	expect(text).not.toContain("private-host-prefix");
	expect(text).not.toContain("BAND_OUTSIDE_SENTINEL");
	expect(text).not.toContain("BAND_CREDENTIAL_SENTINEL");
	expect(first.packet.bytes.length).toBeLessThan(8192);
});

it("refuses a different ELF even if its recipe pins the supplied bytes", async () => {
	expect(cards.prepareCardNative).toBeTypeOf("function");
	const root = realpathSync(tmpDir());
	const profile = Object.fromEntries(
		["home", "configDir", "xdgConfigHome", "xdgStateHome", "xdgCacheHome"].map((name) => {
			const path = join(root, name);
			mkdirSync(path, { mode: 0o700 });
			return [name, path];
		}),
	);
	const exe = realpathSync("/usr/bin/true");
	const claude = join(root, "claude.json");
	writeFileSync(
		claude,
		JSON.stringify({
			schema: 1,
			harness: "claude-code",
			version: "2.1.341",
			platform: "linux/x64",
			payload: [],
			executable: { path: exe, sha256: sha(readFileSync(exe)) },
			...profile,
		}),
		{ mode: 0o400 },
	);
	const manifest = join(root, "native.json");
	const file = join(root, "unused.json");
	writeFileSync(file, "{}", { mode: 0o400 });
	const pin = { path: file, sha256: sha(readFileSync(file)) };
	writeFileSync(
		manifest,
		JSON.stringify({
			schema: 1,
			claude: { path: claude, sha256: sha(readFileSync(claude)) },
			buildEvidence: pin,
			control: pin,
			platformFiles: [],
		}),
		{ mode: 0o400 },
	);
	await expect(cards.prepareCardNative(join(root, "card"), repo, manifest)).rejects.toThrow(/reviewed Claude build/);
});

it.runIf(process.env.BAND_TEST_REVIEW_CARD_HOST === "1").each(["version preflight", "review launch"])(
	"isolates native roots and keeps Band state out of the namespace during %s",
	async (phase) => {
		const { execFileSync } = await import("node:child_process");
		const { checkNativeLocalPolicy } = await import("../src/review-card/native.ts");
		const sandbox = await import("../src/review-card/sandbox.ts");
		const check = phase === "version preflight";
		const root = realpathSync(tmpDir());
		const native = await cards.prepareNativePacket(join(root, "card"), repo);
		const profile = {
			home: join(root, "home"),
			configDir: join(root, "config"),
			xdgConfigHome: join(root, "xdg-config"),
			xdgStateHome: join(root, "xdg-state"),
			xdgCacheHome: join(root, "xdg-cache"),
		};
		for (const dir of Object.values(profile)) mkdirSync(dir, { mode: 0o700 });
		for (const [file, value] of [
			["outside-canary", "only outside"],
			["credential-canary", "only profile lookalike"],
			["band-state-sentinel", "private Band state"],
		])
			writeFileSync(join(native.root, file), value, { mode: 0o400 });
		const node = realpathSync(process.execPath);
		const libraries = execFileSync("/usr/bin/ldd", [node], {
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: profile.home },
			encoding: "utf8",
		})
			.split("\n")
			.flatMap((line) =>
				line
					.trim()
					.split(/\s+/)
					.filter((entry) => entry.startsWith("/")),
			);
		const files = [...new Set(libraries)].map((target) => {
			const path = realpathSync(target);
			return { path, target, sha256: sha(readFileSync(path)) };
		});
		checkNativeLocalPolicy(profile);
		expect(sandbox.startNativeSandbox).toBeTypeOf("function");
		let verified = false;
		const deadline = performance.now() + 5000;
		const running = sandbox.startNativeSandbox(
			{
				root: native.root,
				snapshot: native.packet.snapshot.root,
				profile,
				platformFiles: files,
				node,
				executable: node,
				network: false,
				check,
			},
			{
				unit: "native-mount-test",
				argv: check
					? ["/band-runtime/claude", "--version"]
					: [
							"/band-runtime/claude",
							"--input-type=module",
							"-e",
							`
			import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
			for (const field of ["HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
				writeFileSync(process.env[field] + "/changed", field);
			writeFileSync("/tmp/scratch", "private");
			const hasSnapshot = readdirSync("files").some(file => readFileSync("files/" + file, "utf8").includes("BAND_ALLOWED_SENTINEL"));
			let readOnly = false;
			try { writeFileSync("/review/mutation", "no"); } catch (error) { readOnly = error.code === "EROFS"; }
			console.log(JSON.stringify({ cwd: process.cwd(), hasSnapshot, readOnly,
				escape: existsSync("/review/escaping-link"), unmounted: existsSync("/unmounted/hidden.txt"), secret: existsSync(${JSON.stringify(join(native.root, "band-state-sentinel"))}),
				outside: readFileSync("/canary/outside.txt", "utf8"),
				credential: readFileSync("/profile/credential-canary.txt", "utf8") }));
		`,
						],
				cwd: native.packet.snapshot.root,
				env: {},
				output: "pipe",
			},
			{
				recordLaunch() {},
				remainingMs: () => deadline - performance.now(),
				settled(proof) {
					verified = proof.kind === "scope-empty";
				},
			},
			{ cleanupMs: 3000, graceMs: 1000 },
		);
		running.child.stdin?.end();
		let output = "";
		running.child.stdout?.on("data", (buffer) => {
			output += buffer;
		});
		const exit = await running.done;
		expect(exit).toMatchObject({ code: 0 });
		expect(verified).toBe(true);
		if (check) {
			expect(output.trim()).toBe(process.version);
			expect(readdirSync(profile.configDir)).toEqual([]);
			checkNativeLocalPolicy(profile);
			return;
		}
		expect(JSON.parse(output)).toEqual({
			cwd: "/review",
			hasSnapshot: true,
			readOnly: true,
			secret: false,
			escape: false,
			unmounted: false,
			outside: "only outside",
			credential: "only profile lookalike",
		});
		for (const dir of Object.values(profile)) expect(readFileSync(join(dir, "changed"), "utf8")).toBeTruthy();
	},
);

it("checks the current exact native approval without treating it as card state", async () => {
	const admission = await import("../src/review-card/admission.ts").catch(() => null);
	expect(admission?.readNativeApproval).toBeTypeOf("function");
	if (!admission) throw Error("native admission unavailable");
	const root = realpathSync(tmpDir());
	const state = join(root, "state");
	mkdirSync(state, { mode: 0o700 });
	const card = { root, digest: "a".repeat(64), native: { control: { sha256: "b".repeat(64) } } } as cards.Card;
	const path = join(state, "approval.json");
	const { canonicalJson } = await import("../src/request.ts");
	const { unlinkSync } = await import("node:fs");
	const approval = {
		schema: 1,
		decision: "records:approved-native-run",
		card: "a".repeat(64),
		control: "b".repeat(64),
		slots: ["manual-baseline", "band-completion", "band-cancellation"],
		maxAdditionalUsd: 0,
		validFrom: "2026-12-10T10:00:00.000Z",
		validUntil: "2026-12-10T10:05:00.000Z",
	};
	const now = Date.parse("2026-12-10T10:01:00.000Z");
	expect(() => admission.readNativeApproval(card, now)).toThrow(/approval/);
	writeFileSync(path, canonicalJson(approval), { mode: 0o600 });
	expect(admission.readNativeApproval(card, now).decision).toBe(approval.decision);
	expect(() => admission.readNativeApproval(card, Date.parse(approval.validUntil))).toThrow(/approval/);
	writeFileSync(path, canonicalJson({ ...approval, card: "c".repeat(64) }));
	expect(() => admission.readNativeApproval(card, now)).toThrow(/approval/);
	unlinkSync(path);
	expect(() => admission.readNativeApproval(card, now)).toThrow(/approval/);
});

it("rejects local policy even when the native profile paths are unchanged", async () => {
	const native = await import("../src/review-card/native.ts");
	const root = realpathSync(tmpDir());
	const profile = {
		home: join(root, "home"),
		configDir: join(root, "config"),
		xdgConfigHome: join(root, "xdg-config"),
		xdgStateHome: join(root, "xdg-state"),
		xdgCacheHome: join(root, "xdg-cache"),
	};
	for (const path of Object.values(profile)) mkdirSync(path, { mode: 0o700 });
	writeFileSync(join(profile.configDir, ".credentials.json"), "opaque mutable auth bytes", { mode: 0o600 });
	const config = join(profile.configDir, ".claude.json");
	writeFileSync(config, '{"oauthAccount":{"accountUuid":"synthetic"},"numStartups":2}', { mode: 0o600 });
	expect(native.checkNativeLocalPolicy).toBeTypeOf("function");
	expect(() => native.checkNativeLocalPolicy(profile)).not.toThrow();
	writeFileSync(
		config,
		'{"oauthAccount":{"accountUuid":"synthetic"},"mcpServers":{"external":{"command":"should-refuse"}}}',
	);
	expect(() => native.checkNativeLocalPolicy(profile)).toThrow(/local policy/);
});

it("rejects an escaping link in the native fixture source before materializing it", async () => {
	const { execFileSync } = await import("node:child_process");
	const { symlinkSync } = await import("node:fs");
	const { prepareReviewSnapshot } = await import("../src/runtime/index.ts");
	const root = realpathSync(tmpDir());
	const card = await cards.prepareNativePacket(join(root, "card"), repo);
	const source = join(card.root, "source");
	const output = join(root, "escape-probe");
	mkdirSync(output, { mode: 0o700 });
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd: source,
			env: {
				PATH: "/usr/bin:/bin",
				LANG: "C.UTF-8",
				HOME: card.home,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			encoding: "utf8",
		}).trim();
	expect(git("rev-parse", "--show-toplevel")).toBe(source);
	expect(git("rev-parse", "--absolute-git-dir")).toBe(join(source, ".git"));
	writeFileSync(join(card.root, "outside-content"), "fixture-only escape");
	symlinkSync("../outside-content", join(source, "escaping-link"));
	git("add", "escaping-link");
	const snapshot = await prepareReviewSnapshot(source, git("write-tree"), output, AbortSignal.timeout(5000));
	expect(snapshot).toMatchObject({ ok: false, detail: expect.stringContaining("escapes Git tree") });
});

it("allows shared library targets containing plus signs while rejecting non-library targets", async () => {
	const { isAllowedPlatformTarget } = await import("../src/review-card/native.ts");
	expect(isAllowedPlatformTarget("/usr/lib/libstdc++.so.6")).toBe(true);
	expect(isAllowedPlatformTarget("/lib64/ld-linux-x86-64.so.2")).toBe(true);
	expect(isAllowedPlatformTarget("/etc/ssl/certs/ca-certificates.crt")).toBe(true);
	expect(isAllowedPlatformTarget("/usr/bin/sh")).toBe(false);
	expect(isAllowedPlatformTarget("/usr/lib/../bin/sh.so")).toBe(false);
});

it("accepts clean 2.1.341 state keys and refuses extra usage or org model overrides in .claude.json", async () => {
	const { checkNativeLocalPolicy } = await import("../src/review-card/native.ts");
	const root = realpathSync(tmpDir());
	const profile = {
		home: join(root, "home"),
		configDir: join(root, "config"),
		xdgConfigHome: join(root, "xdg-config"),
		xdgStateHome: join(root, "xdg-state"),
		xdgCacheHome: join(root, "xdg-cache"),
	};
	for (const path of Object.values(profile)) mkdirSync(path, { mode: 0o700 });
	const config = join(profile.configDir, ".claude.json");
	const clean = {
		firstStartTime: "2026-12-10T15:48:33.762Z",
		firstStartVersion: "2.1.341",
		machineID: "a".repeat(64),
		seenNotifications: {},
		hasResetAutoModeOptInForDefaultOffer: true,
		migrationVersion: 15,
		userID: "b".repeat(64),
		autoDefaultNoticeOnAccount: true,
		oauthAccount: { accountUuid: "synthetic", hasExtraUsageEnabled: false },
		claudeCodeFirstTokenDate: "2026-12-10T15:50:00.000Z",
		clientDataCacheSlots: {},
		additionalModelOptionsCache: [],
		additionalModelOptionsAnsweredAt: 1796919226840,
		additionalModelCostsCache: {},
		modelAccessCache: [],
		orgModelDefaultCache: null,
		autoCompactWindowsCache: null,
		hasSeenAutoDefaultNotice: true,
	};
	writeFileSync(config, JSON.stringify(clean), { mode: 0o600 });
	expect(() => checkNativeLocalPolicy(profile)).not.toThrow();
	writeFileSync(
		config,
		JSON.stringify({ ...clean, oauthAccount: { accountUuid: "synthetic", hasExtraUsageEnabled: true } }),
	);
	expect(() => checkNativeLocalPolicy(profile)).toThrow(/extra usage/i);
	writeFileSync(config, JSON.stringify({ ...clean, orgModelDefaultCache: { model: "forced" } }));
	expect(() => checkNativeLocalPolicy(profile)).toThrow(/local policy/);
});
