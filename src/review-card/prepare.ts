import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { CodeSubject } from "../resolution-schema.ts";
import { sealReviewPacket } from "../review.ts";
import { prepareReviewSnapshot } from "../runtime/index.ts";
import { type Scenario, type Slot, fixtureExecutable, initializeCard, sha } from "./card.ts";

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

export async function prepareCardFixture(
	directory: string,
	bandRepo: string,
	module: Buffer,
	contents: ArtifactContents,
	scenarios?: Partial<Record<Slot, Scenario>>,
	verifyWorkingFiles = false,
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
	const rubric = "Return a band-review verdict for the saved disposable artifact.";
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
	const interpreter = realpathSync(process.execPath);
	const fixture = fixtureExecutable(interpreter, module);
	const executable = { path: join(root, "fixture.ts"), sha256: sha(fixture) };
	writeFileSync(executable.path, fixture, { flag: "wx", mode: 0o500 });
	const layout = {
		home,
		configDir: join(root, "config"),
		xdgConfigHome: join(root, "xdg-config"),
		xdgStateHome: join(root, "xdg-state"),
		xdgCacheHome: join(root, "xdg-cache"),
	};
	for (const dir of Object.values(layout)) if (dir !== home) mkdirSync(dir, { mode: 0o700 });
	const recipePath = join(root, "recipe.json");
	writeFileSync(
		recipePath,
		JSON.stringify({
			schema: 1,
			harness: "claude-code",
			version: "offline-fixture",
			platform: `${process.platform}/${process.arch}`,
			payload: [],
			executable,
			...layout,
		}),
		{ flag: "wx", mode: 0o400 },
	);
	return initializeCard(root, {
		build,
		subject,
		packet: packet.value,
		recipePath,
		rubricPath,
		profilePath: null,
		scenarios,
	});
}
