import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const fixtureRun = "a".repeat(32);
export const fixtureBootId = "01234567-89ab-4def-8012-3456789abcde";
export const fixtureGrantDigest = "d".repeat(64);
export const developmentRef = "refs/heads/development";
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function fixtureEnvironment(home: string): Record<string, string> {
	return {
		PATH: "/usr/bin:/bin",
		HOME: home,
		LC_ALL: "C",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
	};
}

export function makeDevelopmentSource(root: string, format = "sha1") {
	const repository = join(root, "source with spaces");
	const home = join(root, "fixture-home");
	mkdirSync(repository);
	mkdirSync(home);
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd: repository,
			env: fixtureEnvironment(home),
			encoding: "utf8",
			timeout: 10_000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "--template=", `--object-format=${format}`, "-b", "main");
	if (
		git("rev-parse", "--show-toplevel") !== repository ||
		git("rev-parse", "--absolute-git-dir") !== join(repository, ".git")
	)
		throw new Error("Git fixture escaped its repository");
	const file = join(repository, "source.txt");
	writeFileSync(file, "source bytes\n");
	git("add", "source.txt");
	git("commit", "-m", "base");
	const base = git("rev-parse", "HEAD");
	git("commit", "--allow-empty", "-m", "live main");
	const tree = git("rev-parse", `${base}^{tree}`);
	const other = git("commit-tree", tree, "-m", "unrelated");
	const tip = git("commit-tree", tree, "-p", base, "-m", "candidate");
	git("update-ref", "refs/heads/unrelated", other);
	git("update-ref", "refs/heads/base", base);
	git("update-ref", developmentRef, tip);
	const baseBundle = join(root, "source-base.bundle");
	const candidateBundle = join(root, "source-candidate.bundle");
	git("bundle", "create", baseBundle, "refs/heads/base");
	git("bundle", "create", candidateBundle, `${base}..${developmentRef}`);
	git("update-ref", "-d", developmentRef);
	git("update-ref", "-d", "refs/heads/base");
	return { repository, git, file, base, tip, other, baseBundle, candidateBundle };
}

export type FixtureStorage = { path: string; device: number; inode: number };

export type FixtureDelegation = {
	id?: string;
	attempt: string;
	grantDigest: string;
	storage?: FixtureStorage;
};

export type FixtureRequest = {
	autonomy: string;
	repository: string;
	base: string;
	deadlineSeconds: number;
	failAfterBundle: boolean;
	delegation?: FixtureDelegation | null;
};

const recorded = "2026-11-20T00:00:00Z";
const identity = { version: 2, mode: "development", run: fixtureRun };

export function fixturePaths(attemptDir: string) {
	const state = join(attemptDir, "state", "verifiably-autonomy");
	return {
		state,
		directory: join(state, "runs", fixtureRun),
		scratch: join(attemptDir, "cache", "verifiably-autonomy", "scratch", fixtureRun),
	};
}

export function writeFixtureRecord(directory: string, name: string, record: Record<string, unknown>): string {
	const data = Buffer.from(`${JSON.stringify(record)}\n`);
	writeFileSync(join(directory, name), data, { mode: 0o600 });
	return sha256(data);
}

export function fixtureRecord(directory: string, name: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(directory, name), "utf8"));
}

export function allocateFixture(attemptDir: string, request: FixtureRequest) {
	const { state, directory, scratch } = fixturePaths(attemptDir);
	mkdirSync(state, { recursive: true, mode: 0o700 });
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const delegation = request.delegation
		? {
				id: request.delegation.id ?? "crew-pool",
				grant_digest: request.delegation.grantDigest,
				attempt: request.delegation.attempt,
			}
		: null;
	const runSha = writeFixtureRecord(directory, "run.json", {
		...identity,
		created_at: recorded,
		repository: request.repository,
		base: request.base,
		ref: developmentRef,
		deadline_seconds: request.deadlineSeconds,
		scratch,
		boot_id: fixtureBootId,
		delegation,
	});
	return { directory, scratch, state, runSha };
}

export function publishFixture(
	attemptDir: string,
	request: FixtureRequest,
	bundles: { baseBundle: string; candidateBundle: string; tip: string },
	disposition: "clean" | "idle" | "unwired" | "quarantined" = "clean",
) {
	// Like the producer, never rewrite an allocated run header: a reader may be checking it.
	const paths = fixturePaths(attemptDir);
	const header = join(paths.directory, "run.json");
	const { state, directory, scratch, runSha } = existsSync(header)
		? { ...paths, runSha: sha256(readFileSync(header)) }
		: allocateFixture(attemptDir, request);
	const base = readFileSync(bundles.baseBundle);
	const candidate = readFileSync(bundles.candidateBundle);
	writeFileSync(join(directory, "base.bundle"), base, { mode: 0o600 });
	const walk = writeFixtureRecord(directory, "walk.json", {
		trees: [
			{ root: scratch, rules: ["submount", "hardlink", "alias"], entries: 6, skipped: [], seconds: 0.01 },
			{ root: "/usr", rules: ["submount", "alias"], entries: 3, skipped: [], seconds: 0.02 },
		],
		denied_inodes: 4,
		seconds: 0.03,
	});
	const storageBytes = request.delegation ? 96 * 1024 * 1024 : 1024 * 1024 * 1024;
	const storageInodes = 128 * 1024;
	const grantDelegation = request.delegation
		? {
				id: request.delegation.id ?? "crew-pool",
				grant_digest: request.delegation.grantDigest,
				storage: request.delegation.storage ?? { path: join(attemptDir, "delegation-store"), device: 2049, inode: 42 },
				attempt: request.delegation.attempt,
				start: 1,
				repository: "repo",
				actor: "default",
				ref: "refs/heads/main",
				caller: {
					unit: "band-crew.service",
					cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/band-crew.service",
					invocation_id: "0123456789abcdef0123456789abcdef",
				},
				bounds: {
					memory_bytes: 512 * 1024 * 1024,
					swap_bytes: 0,
					tasks: 64,
				},
			}
		: null;
	const grant = writeFixtureRecord(directory, "grant.json", {
		...identity,
		issued_at: recorded,
		run_sha256: runSha,
		approval: request.delegation ? "delegation" : "supervised-invocation",
		delegation: grantDelegation,
		operation: "prepare-git-candidate",
		base_sha256: sha256(base),
		route: null,
		allowance: null,
		scope: { read_only: ["/usr"], denied: [request.repository, state, "/sys/fs/cgroup"], walk_sha256: walk },
		stdio: { stdin: "null", stdout: "socket", stderr: "socket" },
		limits: {
			deadline_seconds: request.deadlineSeconds,
			base_bytes: 64 * 1024 * 1024,
			candidate_bytes: 32 * 1024 * 1024,
			actor_fsize_bytes: 64 * 1024 * 1024,
			actor_storage_bytes: storageBytes,
			actor_storage_inodes: storageInodes,
			prepare_seconds: 60,
			receiver_seconds: 30,
			receiver_memory_bytes: 512 * 1024 * 1024,
			receiver_storage_bytes: 256 * 1024 * 1024,
		},
	});
	let candidateSha: string | null = null;
	let noCandidateSha: string | null = null;
	if (disposition === "idle") {
		const declaration = Buffer.from('{"version": 1, "reason": "nothing to do"}');
		writeFileSync(join(directory, "no-candidate.json"), declaration, { mode: 0o600 });
		noCandidateSha = sha256(declaration);
	} else if (disposition === "clean") {
		writeFileSync(join(directory, "candidate.bundle"), candidate, { mode: 0o600 });
		candidateSha = writeFixtureRecord(directory, "candidate.json", {
			...identity,
			base: request.base,
			ref: developmentRef,
			tip: bundles.tip,
			base_sha256: sha256(base),
			bundle_sha256: sha256(candidate),
			grant_sha256: grant,
			actor_exit: 0,
			closed_at: recorded,
		});
	} else {
		mkdirSync(join(scratch, "outputs"), { recursive: true, mode: 0o700 });
		writeFileSync(join(scratch, "outputs", "candidate.bundle"), candidate, { mode: 0o600 });
	}
	writeFixtureRecord(directory, "disposition.json", {
		...identity,
		disposition,
		findings:
			disposition === "clean" || disposition === "idle"
				? []
				: [{ code: "fixture-refusal", ref: scratch, message: "fixture not clean" }],
		closed_at: recorded,
		grant_sha256: grant,
		candidate_sha256: candidateSha,
		no_candidate_sha256: noCandidateSha,
		containment_proven: true,
	});
	return { directory, scratch };
}

// Preserve deliberately altered fields while repairing the edges that lead to them.
export function linkFixtureRecords(directory: string) {
	const runSha = sha256(readFileSync(join(directory, "run.json")));
	writeFixtureRecord(directory, "grant.json", { ...fixtureRecord(directory, "grant.json"), run_sha256: runSha });
	const grant = sha256(readFileSync(join(directory, "grant.json")));
	const disposition = fixtureRecord(directory, "disposition.json");
	let candidateSha: string | null = null;
	if (disposition.candidate_sha256 !== null) {
		const candidate = fixtureRecord(directory, "candidate.json");
		candidateSha = writeFixtureRecord(directory, "candidate.json", { ...candidate, grant_sha256: grant });
	}
	writeFixtureRecord(directory, "disposition.json", {
		...disposition,
		grant_sha256: grant,
		candidate_sha256: candidateSha,
	});
}
