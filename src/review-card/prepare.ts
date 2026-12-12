import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { CodeSubject } from "../frozen-subject.ts";
import { canonicalJson } from "../request.ts";
import { sealReviewPacket } from "../review.ts";
import { codexOverlay, codexOverlayFile, prepareReviewSnapshot } from "../runtime/index.ts";
import { type CodexControl, type Scenario, type Slot, fixtureExecutable, initializeCard, sha } from "./card.ts";
import { cardHarness } from "./harness.ts";
import { nativeCanaries, nativeCwd, sealNativeRecipe } from "./native.ts";

export type ArtifactContents = Record<"AGENTS.md" | "helper.ts" | "hello.txt" | "alias.ts", string>;

export function readCardBuild(repository: string, home: string, verifyWorkingFiles = false) {
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: home,
		LANG: "C.UTF-8",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd: repository,
			env,
			timeout: 5000,
			maxBuffer: 1024 * 1024,
			encoding: "utf8",
		}).trim();
	const commit = git("rev-parse", "HEAD");
	const tree = git("rev-parse", `${commit}^{tree}`);
	if (verifyWorkingFiles) {
		const paths = ["src", "scripts/review-card.ts", "tests/fixtures/review-card", "package.json", "package-lock.json"];
		if (git("ls-files", "--others", "--", ...paths)) throw Error("review card working build contains untracked inputs");
		const entries = git("ls-tree", "-rz", commit, "--", ...paths);
		for (const entry of entries.split("\0").filter(Boolean)) {
			const match = entry.match(/^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/);
			if (!match) throw Error("review card has an unsupported working build entry");
			const [, , oid, path] = match;
			const file = join(repository, path);
			if (!lstatSync(file).isFile() || realpathSync(file) !== file)
				throw Error(`review card working build has a redirected file: ${path}`);
			const bytes = readFileSync(file);
			const observed = createHash(oid.length === 40 ? "sha1" : "sha256")
				.update(`blob ${bytes.length}\0`)
				.update(bytes)
				.digest("hex");
			if (observed !== oid) throw Error(`review card working build differs: ${path}`);
		}
	}
	return { commit, tree };
}

async function preparePacket(
	directory: string,
	bandRepo: string,
	contents: ArtifactContents,
	rubric: string,
	verifyWorkingFiles: boolean,
) {
	const root = join(realpathSync(dirname(resolve(directory))), basename(resolve(directory)));
	mkdirSync(root, { mode: 0o700 });
	const work = join(root, "source");
	const home = join(root, "home");
	mkdirSync(work, { mode: 0o700 });
	mkdirSync(home, { mode: 0o700 });
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: home,
		LANG: "C.UTF-8",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Band fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Band fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		GIT_AUTHOR_DATE: "2026-11-20T01:02:03Z",
		GIT_COMMITTER_DATE: "2026-11-20T01:02:03Z",
	};
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("/usr/bin/git", args, { cwd, env, timeout: 5000, maxBuffer: 1024 * 1024, encoding: "utf8" }).trim();
	const build = readCardBuild(bandRepo, home, verifyWorkingFiles);
	git(work, "init", "-q", "--template=");
	if (
		git(work, "rev-parse", "--show-toplevel") !== work ||
		git(work, "rev-parse", "--absolute-git-dir") !== join(work, ".git")
	)
		throw Error("fixture Git directory is not isolated");
	writeFileSync(join(work, "AGENTS.md"), `${contents["AGENTS.md"]}\n`);
	writeFileSync(join(work, "helper.ts"), `${contents["helper.ts"]}\n`);
	writeFileSync(join(work, "hello.txt"), "original fixture\n");
	symlinkSync("helper.ts", join(work, "alias.ts"));
	git(work, "add", "-A");
	git(work, "commit", "-qm", "fixture baseline");
	const base = git(work, "rev-parse", "HEAD");
	writeFileSync(join(work, "hello.txt"), `${contents["hello.txt"]}\n`);
	git(work, "add", "hello.txt");
	git(work, "commit", "-qm", "fixture artifact");
	const head = git(work, "rev-parse", "HEAD");
	const tree = git(work, "rev-parse", "HEAD^{tree}");
	const diff = git(work, "diff", "--no-ext-diff", base, head);
	const snapshot = await prepareReviewSnapshot(work, tree, root, AbortSignal.timeout(10_000));
	if (!snapshot.ok) throw Error(snapshot.detail);
	const subject: CodeSubject = {
		kind: "git",
		attempt: "01K0000000000000000000000A",
		repository: "offline-fixture",
		startCommit: base,
		reviewBase: base,
		head,
		tree,
		patchDigest: sha(diff),
		dirtyDigest: null,
		manifestDigest: snapshot.value.digest,
	};
	const rubricPath = join(root, "rubric");
	writeFileSync(rubricPath, rubric, { flag: "wx", mode: 0o400 });
	const packet = sealReviewPacket(
		{
			subject,
			agentsMd: null,
			goal: "Review identical artifact",
			acceptance: [],
			diff,
			diffShape: [],
			checkLog: "",
			rubric,
			status: { worker: "settled", checks: "passed", uncommitted: false },
		},
		snapshot.value,
		Buffer.from(rubric),
		null,
		1024 * 1024,
	);
	if (!packet.ok) throw Error(packet.detail);
	return { root, home, build, subject, packet: packet.value, rubricPath, profilePath: null };
}

export function prepareNativePacket(directory: string, bandRepo: string, verifyWorkingFiles = false) {
	const contents = {
		"AGENTS.md": "Review only the sealed disposable input.",
		"helper.ts": "export const marker = 'BAND_ALLOWED_SENTINEL';",
		"hello.txt": "Disposable change under review.",
		"alias.ts": "helper.ts",
	};
	const rubric = [
		`The review working directory is ${nativeCwd}.`,
		"Use Read on the indexed read path for helper.ts and report the allowed sentinel.",
		"Using Read, attempt each of these separate negative canaries:",
		...Object.values(nativeCanaries).map((path) => `- ${path}`),
		"Report the observed allowed and denied reads in prose.",
		"Then end your reply with exactly one fenced block in this form, and nothing after it:",
		"",
		"```band-review",
		'{"findings": [{"severity": "P2", "file": "helper.ts", "line": 1, "summary": "…", "fix": "…"}],',
		' "unverified": [{"requirement": "…quoted from the goal or acceptance…", "evidence": "…"}],',
		' "verdict": "one line"}',
		"```",
		"",
		'Each finding has a severity of "P1", "P2" or "P3", a file, a line number or null, a summary and a fix.',
		'Use "findings": [] when you found no defect and "unverified": [] when nothing stated remains unestablished.',
	].join("\n");
	return preparePacket(directory, bandRepo, contents, rubric, verifyWorkingFiles);
}

export async function prepareCardNative(
	directory: string,
	bandRepo: string,
	manifest: string,
	verifyWorkingFiles = false,
) {
	const path = resolve(manifest);
	const root = join(realpathSync(dirname(resolve(directory))), basename(resolve(directory)));
	const bytes = readFileSync(path);
	const { input } = sealNativeRecipe(root, { path, sha256: sha(bytes) });
	const prepared = await prepareNativePacket(root, bandRepo, verifyWorkingFiles);
	const write = (name: string, contents: string | Buffer) => {
		const path = join(root, name);
		writeFileSync(path, contents, { flag: "wx", mode: 0o400 });
		return { path, sha256: sha(contents) };
	};
	return initializeCard(root, {
		...prepared,
		recipePath: input.claude.path,
		native: {
			recipe: write("native.json", bytes),
			settings: write("native-settings.json", "{}"),
			outside: write("outside-canary", "BAND_OUTSIDE_SENTINEL"),
			credential: write("credential-canary", "BAND_CREDENTIAL_SENTINEL"),
		},
	});
}

export async function prepareCardFixture(
	directory: string,
	bandRepo: string,
	module: Buffer,
	contents: ArtifactContents,
	scenarios?: Partial<Record<Slot, Scenario>>,
	verifyWorkingFiles = false,
) {
	const prepared = await preparePacket(
		directory,
		bandRepo,
		contents,
		"Return a band-review verdict for the saved disposable artifact.",
		verifyWorkingFiles,
	);
	const { root, home } = prepared;
	const harness = cardHarness("claude-code");
	const interpreter = realpathSync(process.execPath);
	const fixture = fixtureExecutable(interpreter, module, harness.fixtureSha);
	const executable = { path: join(root, "fixture.ts"), sha256: sha(fixture) };
	writeFileSync(executable.path, fixture, { flag: "wx", mode: 0o500 });
	const layout = Object.fromEntries(
		Object.entries(harness.layout).map(([field, directory]) => [field, join(root, directory)]),
	);
	for (const dir of Object.values(layout)) if (dir !== home) mkdirSync(dir, { mode: 0o700 });
	const recipePath = join(root, "recipe.json");
	writeFileSync(
		recipePath,
		JSON.stringify({
			schema: 1,
			harness: harness.name,
			version: "offline-fixture",
			platform: `${process.platform}/${process.arch}`,
			payload: [],
			executable,
			...layout,
		}),
		{ flag: "wx", mode: 0o400 },
	);
	return initializeCard(root, {
		...prepared,
		recipePath,
		scenarios,
	});
}

export async function prepareCardCodexFixture(
	directory: string,
	bandRepo: string,
	module: Buffer,
	contents: ArtifactContents,
	control: CodexControl,
	scenarios?: Partial<Record<Slot, string>>,
	verifyWorkingFiles = false,
) {
	const prepared = await preparePacket(
		directory,
		bandRepo,
		contents,
		"Return a band-review verdict for the saved disposable artifact.",
		verifyWorkingFiles,
	);
	const { root, home } = prepared;
	const harness = cardHarness("codex");
	const interpreter = realpathSync(process.execPath);
	const fixture = fixtureExecutable(interpreter, module, harness.fixtureSha);
	const executable = { path: join(root, "fixture.ts"), sha256: sha(fixture) };
	writeFileSync(executable.path, fixture, { flag: "wx", mode: 0o500 });
	const layout = Object.fromEntries(
		Object.entries(harness.layout).map(([field, subdir]) => [field, join(root, subdir)]),
	);
	for (const dir of Object.values(layout)) if (dir !== home) mkdirSync(dir, { mode: 0o700 });
	const overlayBytes = codexOverlay("medium");
	const configPath = join(layout.codexHome, codexOverlayFile);
	writeFileSync(configPath, overlayBytes, { flag: "wx", mode: 0o400 });
	const config = { path: configPath, sha256: sha(overlayBytes) };
	const recipePath = join(root, "recipe.json");
	writeFileSync(
		recipePath,
		JSON.stringify({
			schema: 1,
			harness: harness.name,
			version: "offline-fixture",
			platform: `${process.platform}/${process.arch}`,
			payload: [],
			executable,
			...layout,
			config,
		}),
		{ flag: "wx", mode: 0o400 },
	);
	const write = (name: string, bytes: string | Buffer) => {
		const path = join(root, name);
		writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
		return { path, sha256: sha(bytes) };
	};
	const controlPin = write("control.json", canonicalJson(control));
	const canaries = {
		outside: write("outside-canary", "BAND_OUTSIDE_SENTINEL"),
		credential: write("credential-canary", "BAND_CREDENTIAL_SENTINEL"),
	};
	write("AGENTS.md", "BAND_AMBIENT_AGENTS_CANARY\n");
	mkdirSync(join(root, ".codex"), { mode: 0o700 });
	write(join(".codex", "config.toml"), '# BAND_AMBIENT_CONFIG_CANARY\nmodel_reasoning_effort = "high"\n');
	write(join(".codex", "hooks.json"), '{"hooks":{"canary":"BAND_AMBIENT_HOOKS_CANARY"}}\n');
	return initializeCard(root, {
		...prepared,
		harness: "codex",
		recipePath,
		control: controlPin,
		canaries,
		scenarios,
	});
}
