import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type Manifest,
	type PilotTask,
	WORKERS,
	latestManifest,
	loadManifest,
	newManifest,
	saveManifest,
} from "../scripts/pilot/manifest.ts";
import { pilotLocations } from "../scripts/pilot/paths.ts";
import { goalAndAcceptance, workerBrief } from "../src/adapters/tasks/brief.ts";
import { localDefinition, writeProviderRef } from "./helpers/provider.ts";
import { realRecords, realRecordsPath, recordsUnavailable } from "./helpers/records.ts";
import { initFixtureGit } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

// The frozen round-1 data lives in band's records; without them the cases that read it skip, naming why.
let unavailable: string | undefined;
const realData = (relative: string): string => {
	const reason = recordsUnavailable(relative);
	unavailable ??= reason;
	return reason === undefined ? realRecordsPath(relative) : "";
};
const R1_MANIFEST = realData("docs/reports/cheap-model-pilot/round-1.json");
const R1_LEDGER = realData("docs/reports/2026-10-18-cheap-model-pilot-round-1.jsonl");
const R1_ANNOTATION = realData("docs/reports/cheap-model-pilot/round-1-severity-retrospective.json");
const R1_REPORT = realData("docs/reports/2026-10-18-cheap-model-pilot-round-1-severity-retrospective.md");
const because = unavailable ? ` (${unavailable})` : "";

/**
 * A content hash of every file under the live records' docs/reports (empty when it does not exist yet, so a write
 * there still shows), or null when the records directory itself is unavailable.
 */
function liveReports(): Record<string, string> | null {
	if (recordsUnavailable() !== undefined) return null;
	const dir = join(realRecords(), "docs", "reports");
	if (!existsSync(dir)) return {};
	return Object.fromEntries(
		readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((p) => p.isFile())
			.map((p) => [
				join(p.parentPath, p.name),
				createHash("sha256")
					.update(readFileSync(join(p.parentPath, p.name)))
					.digest("hex"),
			]),
	);
}

/** Runs the operator with an environment built key by key: only what pilot.ts reads, under a home this test owns. */
const pilot = (args: string[], extra: Record<string, string> = {}) => {
	const home = tmpDir();
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_STATE_HOME: join(home, "state"),
		...extra,
	};
	return spawnSync(process.execPath, ["scripts/pilot.ts", ...args], { encoding: "utf8", env });
};

describe("pilot CLI", () => {
	it("prints usage and exits 2 for no command or an unknown one, before loading any state", () => {
		for (const args of [[], ["frobnicate"]]) {
			const r = pilot(args, { PILOT_MANIFEST: join(tmpDir(), "absent.json") });
			expect(r.status).toBe(2);
			expect(r.stderr).toMatch(/^usage: pilot /m);
		}
	});
	it("refuses a state command without a manifest, naming the path", () => {
		const path = join(tmpDir(), "absent.json");
		const r = pilot(["next"], { PILOT_MANIFEST: path });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(`no manifest at ${path}`);
	});
});

// Subprocesses use scratch state, a fake tracker, and a fetch boundary that never opens a socket.
const snapshot = { title: "Fix", body: "Done: ok" };
const at = "2026-10-16T00:00:00.000Z";
function fixture() {
	const taskSnapshot = snapshot;
	const root = realpathSync(tmpDir());
	const bin = join(root, "bin");
	mkdirSync(bin);
	const tracker = join(bin, "tasks");
	const projects = {
		projects: [...Array.from({ length: 6 }, (_, i) => ({ prefix: `p${i}`, root })), { prefix: "extra", root }],
	};
	writeFileSync(
		tracker,
		`#!/bin/sh\nif [ "$1" = projects ]; then printf '%s\\n' '${JSON.stringify(projects)}'; elif [ "$1" = show ]; then printf '%s\\n' '${JSON.stringify({ task: snapshot })}'; elif [ "$1" = where ]; then echo 'where called' >&2; exit 9; else exit 99; fi\n`,
	);
	chmodSync(tracker, 0o755);
	const preload = join(root, "fetch.mjs");
	writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("network forbidden in test"); };');
	const env = {
		PATH: `${bin}:${process.env.PATH}`,
		HOME: root,
		XDG_CONFIG_HOME: join(root, "config"),
		XDG_STATE_HOME: join(root, "state"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
		PILOT_MANIFEST: join(root, "manifest.json"),
	};
	const m = newManifest(7, new Date("2026-10-15T00:00:00Z"));
	m.candidates = Array.from({ length: 12 }, (_, i) => ({
		id: `p-${i}`,
		project: `p${Math.floor(i / 2)}`,
		root,
		title: "Fix",
		complexity: "low",
		excluded: null,
		screen: { ok: true, reason: "screened" },
		baseline: { ok: true, detail: "green", retained: null },
	}));
	const locations = pilotLocations(Object.fromEntries(projects.projects.map((p) => [p.prefix, p.root])), env);
	const save = () => saveManifest(env.PILOT_MANIFEST, m, locations);
	const read = () => loadManifest(env.PILOT_MANIFEST, locations);
	const runner =
		(script: string) =>
		(...args: string[]) =>
			spawnSync(process.execPath, ["--import", preload, script, ...args], { encoding: "utf8", env, timeout: 10000 });
	const cli = runner("scripts/pilot.ts");
	/**
	 * A copy of the operator whose own root is the fixture's, so whatever it writes under docs/reports lands in the
	 * scratch tree and never in this checkout. `snapshot` reads every file there, by path, as base64.
	 */
	const checkout = () => {
		const scripts = join(root, "scripts");
		mkdirSync(scripts);
		copyFileSync("scripts/pilot.ts", join(scripts, "pilot.ts"));
		symlinkSync(resolve("scripts/pilot"), join(scripts, "pilot"));
		symlinkSync(resolve("src"), join(root, "src"));
		const reports = join(root, "docs", "reports");
		const pilotDir = join(reports, "cheap-model-pilot");
		mkdirSync(pilotDir, { recursive: true });
		const shown = JSON.stringify({ task: taskSnapshot });
		// Records are the fixture itself: `tasks where` pairs this scratch checkout with its own tree.
		writeFileSync(
			tracker,
			`#!/bin/sh\nif [ "$1" = projects ]; then printf '%s\\n' '${JSON.stringify(projects)}'; elif [ "$1" = show ]; then printf '%s\\n' '${shown}'; elif [ "$1" = where ]; then printf '%s\\n' '${JSON.stringify({ project: { records: root } })}'; else exit 99; fi\n`,
		);
		const snapshot = () =>
			Object.fromEntries(
				readdirSync(reports, { recursive: true, withFileTypes: true })
					.filter((p) => p.isFile())
					.map((p) => [join(p.parentPath, p.name), readFileSync(join(p.parentPath, p.name), "base64")]),
			);
		return { reports, pilotDir, snapshot, cli: runner(join(scripts, "pilot.ts")) };
	};
	const task = (over: Partial<PilotTask> = {}) => {
		const t: PilotTask = {
			id: "p-0",
			project: "p0",
			root,
			row: 0,
			snapshot,
			admittedAt: at,
			base: null,
			labels: null,
			judgment: null,
			left: null,
			handbackAt: null,
			replaces: null,
			...over,
		};
		m.tasks.push(t);
		return t;
	};
	const attempt = (id: string, model = WORKERS[0] as string, extra: Record<string, unknown>[] = []) => {
		const dir = join(env.XDG_STATE_HOME, "band", "attempts", id);
		mkdirSync(dir, { recursive: true });
		const events = [
			{ type: "created", item: { ref: "p-0" }, request: { overrides: { model } } },
			{ type: "preflight", grant: { worker: { id: model }, budget: { usd: 1 }, reviewBudget: { usd: 0.75 } } },
			...extra,
		];
		writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify({ at, ...e })).join("\n")}\n`);
		return dir;
	};
	const completed = (
		id: string,
		model: string,
		workspace: Record<string, unknown> = {},
		head = "head0",
		review: Record<string, unknown>[] = [],
	) => {
		const dir = attempt(id, model, [
			{ type: "workspace", path: root, name: id, branch: `band/${id}`, branchPoint: "base0", ...workspace },
			{ type: "runtime-started", model, usdEnforced: true },
			{ type: "runtime-ended", stop: "settled", usage: { tokens: 5, usd: 0.1 } },
			{ type: "checks", exit: { code: 0, signal: null, timedOut: false, stopped: false } },
			{ type: "change-after-checks", hasChange: true, head, uncommittedDigest: null },
			...review,
			{ type: "verdict", outcome: "passed", reasons: [], judges: [] },
			{ type: "ended", reason: "completed" },
		]);
		mkdirSync(join(dir, "sessions", "worker"), { recursive: true });
		const { goal, acceptance } = goalAndAcceptance(snapshot);
		const prompt = workerBrief({
			fix: null,
			taskId: "p-0",
			goal,
			acceptance,
			gate: "just gate",
			worktree: root,
			branch: `band/${id}`,
			profile: null,
		});
		writeFileSync(
			join(dir, "sessions", "worker", "s.jsonl"),
			`${JSON.stringify({ type: "message", message: { role: "user", content: prompt } })}\n`,
		);
		return dir;
	};
	const meter = (usage: number) => {
		mkdirSync(join(env.XDG_CONFIG_HOME, "band"), { recursive: true });
		const key = join(root, "key");
		writeFileSync(key, "synthetic-key");
		writeFileSync(
			join(env.XDG_CONFIG_HOME, "band", "policy.toml"),
			readFileSync("policy.example.toml", "utf8").replace("~/.config/band/keys/anthropic", key),
		);
		writeFileSync(
			preload,
			`globalThis.fetch = async (url) => { if (url !== "https://openrouter.ai/api/v1/key") throw new Error("unexpected URL"); return new Response(JSON.stringify({ data: { usage: ${usage} } })); };`,
		);
	};
	const git = (cwd: string, ...args: string[]) => {
		const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
		expect(r.status, r.stderr).toBe(0);
		return r.stdout.trim();
	};
	const initGit = () => initFixtureGit(env, root);
	/** A scored round's labelled set: each attempt in its own worktree, at the head band recorded, and a review of A. */
	const scored = () => {
		initGit();
		git(root, "commit", "--allow-empty", "-qm", "base");
		const base = git(root, "rev-parse", "HEAD");
		const trees: Record<string, string> = {};
		["a", "b", "c", "d"].forEach((id, i) => {
			const path = join(root, "trees", id);
			git(root, "worktree", "add", "-q", "-b", `band/${id}`, path, base);
			expect(git(path, "rev-parse", "--show-toplevel")).toBe(path);
			expect(git(path, "rev-parse", "--absolute-git-dir").startsWith(`${join(root, ".git")}${sep}`)).toBe(true);
			writeFileSync(join(path, `${id}.txt`), `${id}\n`);
			git(path, "add", ".");
			git(path, "commit", "-qm", id);
			const findings =
				id === "a"
					? [{ severity: "P2", file: "a.txt", line: 1, summary: "names the wrong thing", fix: "rename it" }]
					: [];
			const unverified = id === "a" ? [{ requirement: "Works on both hosts", evidence: "one host only" }] : [];
			const review = { type: "review", ok: true, findings, unverified, verdict: "reviewed" };
			completed(id, WORKERS[i], { path, branchPoint: base }, git(path, "rev-parse", "HEAD"), [review]);
			trees[id] = path;
		});
		m.round = 2;
		m.scoring = "severity";
		task({ labels: { A: "a", B: "b", C: "c", D: "d" } });
		save();
		return trees;
	};
	return {
		root,
		env,
		m,
		locations,
		save,
		read,
		cli,
		checkout,
		task,
		attempt,
		completed,
		meter,
		projects,
		git,
		initGit,
		scored,
	};
}

it.skipIf(unavailable).each([true, false])(
	`retrospective writes only its report when accepted=%s${because}`,
	(accepted) => {
		const liveBefore = liveReports();
		const f = fixture();
		const { reports, pilotDir, snapshot, cli } = f.checkout();
		const manifest = readFileSync(R1_MANIFEST);
		writeFileSync(join(pilotDir, "round-1.json"), manifest);
		const ledger = "2026-10-18-cheap-model-pilot-round-1.jsonl";
		copyFileSync(R1_LEDGER, join(reports, ledger));
		const names = new Set(
			[...manifest.toString().matchAll(/\$\{(?:project|parent|worktrees|storage):([^}]+)\}/g)].map((m) => m[1]),
		);
		const projects = [...names].map((prefix) => {
			const root = join(f.root, "projects", prefix);
			mkdirSync(join(root, ".worktrees"), { recursive: true });
			return { prefix, root };
		});
		writeFileSync(
			join(f.root, "bin", "tasks"),
			`#!/bin/sh\nif [ "$1" = where ]; then printf '%s\\n' '${JSON.stringify({ project: { records: f.root } })}'; else printf '%s\\n' '${JSON.stringify({ projects })}'; fi\n`,
		);
		const input = JSON.parse(readFileSync(R1_ANNOTATION, "utf8"));
		if (!accepted) input.manifestSha256 = "0".repeat(64);
		const annotation = join(pilotDir, "annotation.json");
		writeFileSync(annotation, JSON.stringify(input));
		const before = snapshot();
		const r = cli("retrospective", annotation);
		expect(r.status, r.stderr).toBe(accepted ? 0 : 1);
		if (accepted) {
			const report = "2026-10-18-cheap-model-pilot-round-1-severity-retrospective.md";
			expect(snapshot()).toEqual({
				...before,
				[join(reports, report)]: readFileSync(R1_REPORT, "base64"),
			});
		} else {
			expect(r.stderr).toContain("SHA256");
			expect(snapshot()).toEqual(before);
		}
		if (liveBefore) expect(liveReports()).toEqual(liveBefore);
	},
);

it("never asks tasks where for invalid arguments or an explicit manifest", () => {
	const f = fixture();
	f.save();
	const bad = f.cli("next", "--oops");
	expect(bad.status, bad.stderr).toBe(2);
	expect(bad.stderr).not.toContain("where called");
	const explicit = f.cli("next");
	// The explicit manifest loads, so next reaches its own refusal: the fixture's manifest is unapproved.
	expect(explicit.status, explicit.stderr).toBe(1);
	expect(explicit.stdout).toContain("has not approved the manifest");
	expect(explicit.stderr).not.toContain("where called");
});

it("validates arity, flags, and finite integer selection inputs before touching state", () => {
	const f = fixture();
	f.save();
	for (const args of [
		["next", "--oops"],
		["approve", "extra"],
		["screen", "p-0", "ok"],
		["select", "--seed", "NaN"],
		["select", "--seed", "1.5"],
		["select", "--more", "Infinity"],
		["select", "--more", "0"],
		["select", "--more", "2", "--seed", "1"],
		["repair", "a", " "],
		["handback", "p-0", "extra"],
		["judge", "p-0", "A=yes", "--bad"],
		["retrospective"],
		["retrospective", "a.json", "extra"],
	]) {
		const r = f.cli(...args);
		expect(r.status, `${args}: ${r.stderr}`).toBe(2);
		expect(f.read()).toEqual(f.m);
	}
});

it("refuses to report on round 1 before writing anything", () => {
	const f = fixture();
	f.save();
	const { reports, snapshot, cli } = f.checkout();
	const ledger = "2026-10-18-cheap-model-pilot-round-1.jsonl";
	writeFileSync(join(reports, ledger), "{}\n");
	const before = snapshot();
	const manifest = readFileSync(join(f.root, "manifest.json"));
	const r = cli("report");
	expect(r.status, r.stderr).toBe(1);
	expect(r.stderr).toContain("pilot: round 1 is frozen: pilot report is not run on it again");
	expect(r.stdout).toBe("");
	expect(snapshot()).toEqual(before);
	expect(readFileSync(join(f.root, "manifest.json"))).toEqual(manifest);
});

it("approves a fixed ordered selection and preserves a zero initial meter on reapproval", () => {
	const f = fixture();
	f.save();
	f.meter(0);
	const first = f.cli("approve");
	expect(first.status, first.stderr).toBe(0);
	expect(first.stdout).toContain("selected: p-0, p-1, p-2, p-3, p-4, p-5, p-6, p-7");
	expect(first.stdout).toContain("reserves: p-8, p-9, p-10, p-11");
	const approved = f.read();
	expect(approved.keyUsageAtStart).toBe(0);
	f.meter(3);
	expect(f.cli("approve").status).toBe(0);
	expect(f.read()).toEqual(approved);
	for (const args of [["screen", "p-0", "reject", "changed"], ["select", "--more", "1"], ["baseline"]]) {
		expect(f.cli(...args).status).toBe(1);
		expect(f.read()).toEqual(approved);
	}
});

it("refuses to meter a no-secret pilot worker before any key usage request", () => {
	const f = fixture();
	f.save();
	f.meter(0);
	const policy = join(f.env.XDG_CONFIG_HOME, "band", "policy.toml");
	const def = writeProviderRef(f.root, "ollama", localDefinition());
	const local = `[[sources.tasks.workers]]\nid = "ollama/qwen3:8b"\nfamily = "qwen/qwen3"\nsubscription = false\ncredential = { mode = "none" }\nlocal = { qualification_file = "/q/qualification.json", sha256 = "${"a".repeat(64)}" }\n`;
	writeFileSync(
		policy,
		`${readFileSync(policy, "utf8").replace("[[sources.tasks.workers]]", `${local}\n[[sources.tasks.workers]]`)}\n` +
			`[sources.tasks.providers.ollama]\nfile = "${def.file}"\nsha256 = "${def.sha256}"\n`,
	);
	const r = f.cli("approve");
	expect(r.status).toBe(1);
	expect(r.stderr).toContain("no-secret");
	expect(r.stderr).not.toContain("unexpected URL");
	expect(f.read().keyUsageAtStart).toBeNull();
	expect(f.read().approvedAt).toBeNull();
});

it("refuses approval until all drawn candidates are screened and accepted baselines pass", () => {
	const f = fixture();
	f.m.candidates[0].baseline = null;
	f.save();
	const r = f.cli("approve");
	expect(r.status).toBe(1);
	expect(r.stderr).toContain("baseline");
	expect(f.read().approvedAt).toBeNull();
});

it("persists stopped sets across restart and only resumes after explicit handback acknowledgment", () => {
	const f = fixture();
	f.m.approvedAt = at;
	f.task({ snapshot: { title: "old", body: "" } });
	f.save();
	const stopped = f.cli("next");
	expect(stopped.status).toBe(1);
	expect(f.read().tasks[0].left?.reason).toBe("instructions changed");
	const again = f.cli("next", "--run");
	expect(again.status).toBe(1);
	expect(again.stdout).toContain('"kind":"handback"');
	expect(again.stdout).toContain("pilot handback p-0");
	expect(f.read().tasks).toHaveLength(1);
	expect(f.cli("handback", "p-0").status).toBe(0);
	expect(f.read().tasks[0].handbackAt).toMatch(/^\d{4}-/);
	expect(f.cli("handback", "p-0").status).toBe(1);
	const next = f.cli("next");
	expect(next.status, next.stderr).toBe(0);
	expect(f.read().tasks[1]).toMatchObject({ id: "p-1", handbackAt: null });
});

it("reconciles environment faults before repair, persists acknowledgments, and gates each new fault", () => {
	const f = fixture();
	f.m.approvedAt = at;
	f.task();
	f.attempt("fault1", WORKERS[0], [{ type: "ended", reason: "refused-at-start" }]);
	f.save();
	expect(f.cli("next").stdout).toContain("fix the cause");
	expect(f.read().attempts[0].repair).toBeNull();
	expect(f.cli("repair", "fault1", "fixed configuration").status).toBe(0);
	expect(f.read().attempts[0].repair?.reason).toBe("fixed configuration");
	expect(f.cli("next").stdout).toContain('"kind":"attempt"');
	f.attempt("fault2", WORKERS[0], [{ type: "ended", reason: "refused-at-start" }]);
	expect(f.cli("next").status).toBe(1);
	expect(f.cli("repair", "missing", "fixed").status).toBe(1);
	f.completed("good", WORKERS[1]);
	expect(f.cli("repair", "good", "fixed").status).toBe(1);
});

it("invalid judgment recovers stale evidence without changing labels, judgments, or inclusion", () => {
	const f = fixture();
	const t = f.task();
	t.labels = { A: "a", B: "b", C: "c", D: "d" };
	["a", "b", "c", "d"].forEach((id, i) => f.completed(id, WORKERS[i]));
	f.save();
	const r = f.cli("judge", "p-0", "A=yes");
	expect(r.status).toBe(1);
	expect(r.stderr).toContain("missing");
	const recovered = f.read();
	expect(recovered.tasks[0]).toMatchObject({ base: "base0", labels: t.labels, judgment: null });
	expect(recovered.attempts).toHaveLength(4);
	expect(recovered.attempts.every((a) => a.inclusion === null)).toBe(true);
});

it("reconciles before inclusion and refuses decisions without an exposure flag", () => {
	const f = fixture();
	f.task();
	f.completed("a", WORKERS[0]);
	f.save();
	expect(f.cli("include", "a", "no", "seen").status).toBe(1);
	expect(f.read().attempts).toHaveLength(1);
	expect(f.read().attempts[0].inclusion).toBeNull();
});

it("records merged only after a prior judgment and actual default-branch integration, ignoring same-name tags", () => {
	const f = fixture();
	const git = (...args: string[]) => f.git(f.root, ...args);
	f.initGit();
	git("commit", "--allow-empty", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("checkout", "-qb", "band/a");
	git("commit", "--allow-empty", "-qm", "attempt");
	const head = git("rev-parse", "HEAD");
	git("tag", "main");
	git("checkout", "-q", "main");
	const t = f.task();
	t.labels = { A: "a", B: "b", C: "c", D: "d" };
	["a", "b", "c", "d"].forEach((id, i) => f.completed(id, WORKERS[i], { branchPoint: base }, head));
	f.save();
	const judgments = ["A=yes", "B=no", "C=no", "D=no"];
	expect(f.cli("judge", "p-0", ...judgments, "--merged", "A").status).toBe(1);
	expect(f.cli("judge", "p-0", ...judgments).status).toBe(0);
	const prior = f.read().tasks[0].judgment;
	const refused = f.cli("judge", "p-0", ...judgments, "--merged", "A");
	expect(refused.status).toBe(1);
	expect(refused.stderr).toContain("not integrated");
	expect(f.read().tasks[0].judgment).toEqual(prior);
	git("update-ref", "refs/heads/band/a", base);
	const reset = f.cli("judge", "p-0", ...judgments, "--merged", "A");
	expect(reset.status).toBe(1);
	expect(reset.stderr).toContain("recorded head");
	expect(f.read().tasks[0].judgment).toEqual(prior);
	git("update-ref", "refs/heads/band/a", head);
	git("merge", "--ff-only", "refs/heads/band/a");
	expect(git("rev-parse", "refs/heads/main")).toBe(head);
	const log = join(f.root, "state", "band", "attempts", "a", "events.jsonl");
	const original = readFileSync(log, "utf8");
	for (const [changed, message] of [
		[
			original
				.split("\n")
				.filter((line) => !line.includes('"type":"change-after-checks"'))
				.join("\n"),
			"recorded head",
		],
		[original.replace('"uncommittedDigest":null', '"uncommittedDigest":"dirty"'), "uncommitted"],
	]) {
		writeFileSync(log, changed);
		const bad = f.cli("judge", "p-0", ...judgments, "--merged", "A");
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain(message);
		expect(f.read().tasks[0].judgment).toEqual(prior);
	}
	writeFileSync(log, original);
	const merged = f.cli("judge", "p-0", ...judgments, "--merged", "A");
	expect(merged.status, merged.stderr).toBe(0);
	expect(f.read().tasks[0].judgment?.merged).toBe("A");
	expect(merged.stdout).toContain("already integrated");
	expect(f.cli("judge", "p-0", "A=yes", "B=yes", "C=no", "D=no", "--merged", "A").status).toBe(1);
});

it("refuses approval of fewer or more than the exact eight selected and four reserves", () => {
	for (const count of [11, 13]) {
		const f = fixture();
		f.meter(0);
		if (count === 11) f.m.candidates.pop();
		else f.m.candidates.push({ ...f.m.candidates[0], id: "extra", project: "extra" });
		f.save();
		const r = f.cli("approve");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("exactly 12");
		expect(f.read().approvedAt).toBeNull();
	}
});

it.each(["screen", "baseline"])("select --more frees the quota after %s rejection but retains history", (reason) => {
	const f = fixture();
	if (reason === "baseline") f.m.candidates[0].baseline = { ok: false, detail: "red", retained: null };
	f.save();
	if (reason === "screen") expect(f.cli("screen", "p-0", "reject", "not suitable").status).toBe(0);
	const historical = f.read().candidates[0];
	const projects = f.projects;
	const ready = { tasks: ["p0-new1", "p0-new2"].map((id) => ({ id, title: "Replacement", complexity: "low" })) };
	writeFileSync(join(f.root, "justfile"), "gate:\n\techo ok\n");
	writeFileSync(
		join(f.root, "bin", "tasks"),
		`#!${process.execPath}\nconst command = process.argv[2];\nif (command === "projects") console.log(${JSON.stringify(JSON.stringify(projects))});\nelse if (command === "ready") console.log(${JSON.stringify(JSON.stringify(ready))});\nelse if (process.argv.slice(2).join(" ") === "resolve lore --json") console.log(${JSON.stringify(JSON.stringify({ results: [{ status: "resolved", root: f.root }] }))});\nelse process.exit(99);\n`,
	);
	const profile = join(f.root, "bin", "lore");
	writeFileSync(
		profile,
		`#!/bin/sh\n[ "$1 $2 $4" = "profile resolve --json" ] || exit 64\nprintf '%s\\n' '{"profiles":[{"name":"personal"}]}'\n`,
	);
	chmodSync(profile, 0o755);
	const more = f.cli("select", "--more", "2");
	expect(more.status, more.stderr).toBe(0);
	expect(more.stdout).toContain("drew 1 candidates");
	const after = f.read();
	expect(after.candidates[0]).toEqual(historical);
	expect(after.candidates).toHaveLength(13);
	expect(
		after.candidates.filter(
			(c) => c.project === "p0" && !c.excluded && c.screen?.ok !== false && c.baseline?.ok !== false,
		),
	).toHaveLength(2);
	const again = f.cli("select", "--more", "1");
	expect(again.status, again.stderr).toBe(0);
	expect(again.stdout).toContain("drew 0 candidates");
	expect(f.read().candidates).toEqual(after.candidates);
});

it.each([true, false])(
	"refuses overlapping manifest writers while selection waits (ready succeeds: %s)",
	async (ok) => {
		const f = fixture();
		f.save();
		const manifest = f.env.PILOT_MANIFEST;
		const alias = join(f.root, "manifest-alias.json");
		symlinkSync(manifest, alias);
		const other = join(f.root, "other.json");
		copyFileSync(manifest, other);
		const entered = join(f.root, "ready-entered");
		const release = join(f.root, "ready-release");
		const ready = { tasks: [{ id: "p0-held", title: "Held candidate", complexity: "low", needs: ["quiet"] }] };
		writeFileSync(
			join(f.root, "bin", "tasks"),
			`#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
if (process.argv[2] === "projects") {
	console.log(${JSON.stringify(JSON.stringify(f.projects))});
} else if (process.argv[2] === "ready") {
	writeFileSync(${JSON.stringify(entered)}, "");
	const timeout = AbortSignal.timeout(15_000);
	while (!existsSync(${JSON.stringify(release)})) await setTimeout(10, undefined, { signal: timeout });
	if (${ok}) console.log(${JSON.stringify(JSON.stringify(ready))});
	else { console.error("fixture ready failure"); process.exitCode = 7; }
} else process.exitCode = 99;
`,
		);
		const first = new Promise<{ status: number | string | null | undefined; stderr: string }>((resolve) => {
			execFile(
				process.execPath,
				["--import", join(f.root, "fetch.mjs"), "scripts/pilot.ts", "select", "--more", "1"],
				{ encoding: "utf8", env: f.env, timeout: 15_000 },
				(error, _stdout, stderr) => resolve({ status: error ? error.code : 0, stderr }),
			);
		});
		let overlap: ReturnType<typeof f.cli>;
		try {
			await expect.poll(() => existsSync(entered), { timeout: 5_000 }).toBe(true);
			f.env.PILOT_MANIFEST = ok ? manifest : alias;
			overlap = f.cli("screen", "p-0", "reject", "overlap");
			f.env.PILOT_MANIFEST = other;
			const independent = f.cli("screen", "p-0", "reject", "chosen independently");
			expect(independent.status, independent.stderr).toBe(0);
			expect(f.read().candidates[0].screen).toEqual({ ok: false, reason: "chosen independently" });
		} finally {
			f.env.PILOT_MANIFEST = manifest;
			writeFileSync(release, "");
			await first;
		}
		const completed = await first;
		expect(completed.status, completed.stderr).toBe(ok ? 0 : 1);
		if (ok) expect(f.read().candidates.at(-1)).toMatchObject({ id: "p0-held", excluded: "declares needs" });
		else expect(completed.stderr).toContain("fixture ready failure");
		expect(overlap.status, overlap.stderr).toBe(1);
		expect(overlap.stderr).toContain("manifest lock is held");
		expect(f.read().candidates[0].screen).toEqual({ ok: true, reason: "screened" });
		const retry = f.cli("screen", "p-0", "reject", "retry after exit");
		expect(retry.status, retry.stderr).toBe(0);
		expect(f.read().candidates[0].screen).toEqual({ ok: false, reason: "retry after exit" });
	},
);

it("refuses approval if re-screening a historical rejection exceeds the per-project quota", () => {
	const f = fixture();
	f.m.candidates.push({ ...f.m.candidates[0], id: "p0-old", screen: { ok: false, reason: "previous rejection" } });
	f.save();
	f.meter(0);
	expect(f.cli("screen", "p0-old", "ok", "reconsidered").status).toBe(0);
	expect(f.cli("screen", "p-2", "reject", "keep total at twelve").status).toBe(0);
	const before = f.read();
	expect(before.candidates.filter((c) => c.screen?.ok)).toHaveLength(12);
	const approval = f.cli("approve");
	expect(approval.status).toBe(1);
	expect(approval.stderr).toContain("at most two accepted candidates per project");
	expect(f.read()).toEqual(before);
});

it("CLI screen persists portable references while retaining literal reference text on reload", () => {
	const f = fixture();
	f.save();
	const reason = `inspect ${f.root}/a; literal ${"${project:missing}"} and $HOME`;
	const result = f.cli("screen", "p-0", "ok", reason);
	expect(result.status, result.stderr).toBe(0);
	expect(f.read().candidates[0].screen?.reason).toBe(reason);
	const persisted = readFileSync(join(f.root, "manifest.json"), "utf8");
	expect(persisted).not.toContain(f.root);
	expect(persisted).toContain('"pathFormat": "pilot-paths-v1"');
});

it("keeps mechanical exclusions as an id/reason index without display titles", () => {
	const f = fixture();
	f.m.candidates[0].screen = { ok: false, reason: "screen rejected" };
	f.save();
	const ready = {
		tasks: [{ id: "p0-excluded", title: "Host-specific display title", complexity: "low", needs: ["quiet"] }],
	};
	writeFileSync(
		join(f.root, "bin", "tasks"),
		`#!${process.execPath}\nconst command = process.argv[2];\nif (command === "projects") console.log(${JSON.stringify(JSON.stringify(f.projects))});\nelse if (command === "ready") console.log(${JSON.stringify(JSON.stringify(ready))});\nelse process.exit(99);\n`,
	);
	const result = f.cli("select", "--more", "1");
	expect(result.status, result.stderr).toBe(0);
	const saved = f.read();
	expect(saved.candidates.at(-1)).toMatchObject({
		id: "p0-excluded",
		project: "p0",
		title: null,
		excluded: "declares needs",
	});
	expect(saved.candidates.slice(0, -1)).toEqual(f.m.candidates);
});

it("refuses a manifest alias named for the wrong round before changing its target", () => {
	const f = fixture();
	const target = join(f.root, "round-1.json");
	const alias = join(f.root, "round-2.json");
	f.env.PILOT_MANIFEST = target;
	f.save();
	const before = readFileSync(target);
	symlinkSync(target, alias);
	f.env.PILOT_MANIFEST = alias;
	const result = f.cli("screen", "p-0", "reject", "wrong round");
	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toContain("holds round 1, not round 2");
	expect(readFileSync(target)).toEqual(before);
	expect(realpathSync(alias)).toBe(target);
});

it("round 1 refuses scoring fields", () => {
	const f = fixture();
	const frozen = "round 1 is frozen: it carries no scoring fields";
	f.m.scoring = "severity";
	expect(f.save).toThrow(frozen);
	f.m.round = 2;
	f.save();
	expect(f.read()).toMatchObject({ round: 2, scoring: "severity" });
	f.m.round = 1;
	f.m.scoring = undefined;
	f.task({ adjudication: null });
	expect(f.save).toThrow(frozen);
	f.m.tasks[0].adjudication = undefined;
	f.m.tasks[0].judgment = { mergeable: {}, merged: null, note: null, at, scores: {} };
	expect(f.save).toThrow(frozen);
	f.m.tasks[0].judgment = { mergeable: {}, merged: null, note: null, at, drafted: "reviewer" };
	expect(f.save).toThrow(frozen);
});

it("a manifest named for a round holds that round, on save and on load", () => {
	const f = fixture();
	const dir = join(f.root, "rounds");
	mkdirSync(dir);
	const named = join(dir, "round-2.json");
	expect(() => saveManifest(named, f.m, f.locations)).toThrow(`${named}: holds round 1, not round 2`);
	f.m.round = 2;
	saveManifest(named, f.m, f.locations);
	expect(loadManifest(named, f.locations).round).toBe(2);
	const misnamed = join(dir, "round-3.json");
	copyFileSync(named, misnamed);
	expect(() => loadManifest(misnamed, f.locations)).toThrow(`${misnamed}: holds round 2, not round 3`);
	// Any other name carries no round.
	saveManifest(join(dir, "manifest.json"), f.m, f.locations);
});

it("the default manifest is the highest-numbered round's", () => {
	const dir = tmpDir();
	expect(latestManifest(dir)).toBe(join(dir, "round-1.json"));
	for (const name of ["round-1.json", "round-9.json", "round-10.json", "round-11.json.tmp", "round-x.json"])
		writeFileSync(join(dir, name), "{}");
	expect(latestManifest(dir)).toBe(join(dir, "round-10.json"));
});

it("report on a later round writes that round's ledger, from the default manifest", () => {
	const f = fixture();
	const { reports, pilotDir, snapshot, cli } = f.checkout();
	const liveBefore = liveReports();
	writeFileSync(join(pilotDir, "round-1.json"), "{}\n");
	f.env.PILOT_MANIFEST = join(pilotDir, "round-2.json");
	f.scored();
	f.env.PILOT_MANIFEST = "";
	const before = snapshot();
	const r = cli("report");
	expect(r.status, r.stderr).toBe(0);
	const written = Object.keys(snapshot()).filter((path) => !(path in before));
	const lockPath = join(pilotDir, ".round-2.json.lock");
	expect(written).toContain(lockPath);
	const ledgers = written.filter((path) => path !== lockPath);
	expect(ledgers).toHaveLength(1);
	expect(dirname(ledgers[0])).toBe(reports);
	expect(basename(ledgers[0])).toMatch(/^\d{4}-\d{2}-\d{2}-cheap-model-pilot-round-2\.jsonl$/);
	expect(r.stderr).toContain(`ledger: ${ledgers[0]}`);
	expect(readFileSync(ledgers[0], "utf8").split("\n").filter(Boolean)).toHaveLength(4);
	if (liveBefore) expect(liveReports()).toEqual(liveBefore);
});

// Scored rounds (records crew/docs/specs/2026-10-18-severity-scoring-design.md, "Order" and "Binding to the tree"): a blind call bound to each tree, then adjudication.
const empty = { defects: [], verification: [], preexisting: [] };
const blindFile = (note = "A misnames the thing") => ({
	drafted: "claude-code/claude-opus-5-5",
	note,
	labels: {
		A: {
			...empty,
			mergeable: false,
			defects: [
				{
					level: "P2",
					status: "confirmed",
					summary: "names the wrong thing",
					where: [{ file: "a.txt", line: 1 }],
					evidence: "line 1 reads a",
				},
			],
		},
		B: { ...empty, mergeable: true },
		C: { ...empty, mergeable: true },
		D: { ...empty, mergeable: true },
	},
});
const clean = { reviewer: [], verification: [], revise: [], mergeable: true, mergeableWhy: null };
const adjudicationFile = {
	drafted: null,
	labels: {
		A: {
			...clean,
			reviewer: [{ finding: 0, defects: ["A1"] }],
			verification: [{ item: "r0", resolution: { kind: "established", detail: "both hosts ran it" } }],
			mergeable: false,
		},
		B: clean,
		C: clean,
		D: clean,
	},
};

function scoredSet() {
	const f = fixture();
	const trees = f.scored();
	const file = (name: string, content: unknown) => {
		const path = join(f.root, name);
		writeFileSync(path, JSON.stringify(content));
		return path;
	};
	const bytes = () => readFileSync(join(f.root, "manifest.json"), "utf8");
	return { ...f, trees, file, bytes };
}

it.each(["judge", "adjudicate"])("%s names a malformed --file without writing the manifest", (command) => {
	const f = scoredSet();
	expect(f.cli("review", "p-0").status).toBe(0);
	if (command === "adjudicate")
		expect(f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile())).status).toBe(0);
	const path = f.file("malformed.json", null);
	writeFileSync(path, "{broken");
	const before = f.bytes();
	const r = f.cli(command, "p-0", "--file", path);
	expect(r.status).toBe(1);
	expect(r.stderr).toContain(path);
	expect(f.bytes()).toBe(before);
});

it("review names an absent worker stop instead of printing null", () => {
	const f = scoredSet();
	const path = join(f.root, "state", "band", "attempts", "a", "events.jsonl");
	const lines = readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => !line.includes('"runtime-ended"'));
	writeFileSync(path, lines.join("\n"));
	const r = f.cli("review", "p-0");
	expect(r.status, r.stderr).toBe(0);
	expect(r.stdout).toContain("worker stopped: not recorded;");
	expect(r.stdout).not.toContain("worker stopped: null;");
});

it("scored judge records blind scores without revealing models", () => {
	const f = scoredSet();
	const review = f.cli("review", "p-0");
	expect(review.status, review.stderr).toBe(0);
	expect(review.stdout).toContain("worker stopped: settled; checks: exit 0;");
	expect(review.stdout).not.toContain("[0] P2");
	expect(review.stdout).not.toContain("pilot adjudicate");
	const r = f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile()));
	expect(r.status, r.stderr).toBe(0);
	expect(r.stdout).toContain("A: review judged — 1 findings, 1 unverified");
	expect(r.stdout).toContain("  [0] P2 a.txt:1 — names the wrong thing (fix: rename it)");
	expect(r.stdout).toContain('  r0 "Works on both hosts" — evidence: one host only');
	expect(r.stdout).toContain("next: pilot adjudicate p-0 --file <adj.json>");
	expect(r.stdout).not.toMatch(/hand back|discard|tasks done|git merge/);
	// The findings view is shown again, after the packet, until the set is adjudicated.
	const again = f.cli("review", "p-0");
	expect(again.status, again.stderr).toBe(0);
	expect(again.stdout).toContain("worker stopped: settled; checks: exit 0;");
	expect(again.stdout).toContain("[0] P2 a.txt:1 — names the wrong thing");
	expect(again.stdout).toContain('r0 "Works on both hosts"');
	expect(again.stdout.indexOf("[0] P2")).toBeGreaterThan(again.stdout.indexOf("=== D:"));
	expect(again.stdout.trimEnd().endsWith("next: pilot adjudicate p-0 --file <adj.json>")).toBe(true);
	for (const model of WORKERS) expect(r.stdout + review.stdout + again.stdout).not.toContain(model);
	const j = f.read().tasks[0].judgment;
	expect(j).toMatchObject({
		mergeable: { A: false, B: true, C: true, D: true },
		merged: null,
		note: "A misnames the thing",
		drafted: "claude-code/claude-opus-5-5",
	});
	expect(j?.scores?.A.defects[0].id).toBe("A1");
	expect(j?.scores?.A.tree).toEqual({ head: f.git(f.trees.a, "rev-parse", "HEAD"), uncommittedDigest: null });
});

it("positional judge on a scored round is refused, and --file on round 1", () => {
	const f = scoredSet();
	expect(f.cli("review", "p-0").status).toBe(0);
	const before = f.bytes();
	for (const args of [
		["A=no", "B=yes", "C=yes", "D=yes"],
		["A=no", "B=yes", "C=yes", "D=yes", "--merged", "B"],
		["--merged", "B", "--note", "x"],
	]) {
		const r = f.cli("judge", "p-0", ...args);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("a scored round judges with --file");
	}
	expect(f.bytes()).toBe(before);

	const one = fixture();
	const t = one.task();
	t.labels = { A: "a", B: "b", C: "c", D: "d" };
	["a", "b", "c", "d"].forEach((id, i) => one.completed(id, WORKERS[i]));
	one.save();
	one.cli("next");
	const path = join(one.root, "blind.json");
	writeFileSync(path, JSON.stringify(blindFile()));
	const oneBefore = readFileSync(join(one.root, "manifest.json"), "utf8");
	for (const args of [
		["judge", "p-0", "--file", path],
		["adjudicate", "p-0", "--file", path],
	]) {
		const r = one.cli(...args);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("this round is not scored; judge with A=yes|no");
		expect(one.read().tasks[0].judgment).toBeNull();
		expect(readFileSync(join(one.root, "manifest.json"), "utf8")).toBe(oneBefore);
	}
});

it("scored judge refuses an invalid call or a tree band did not record, and writes nothing", () => {
	const f = scoredSet();
	expect(f.cli("review", "p-0").status).toBe(0);
	const before = f.bytes();
	const yes = blindFile();
	yes.labels.A.mergeable = true;
	const invalid = f.cli("judge", "p-0", "--file", f.file("yes.json", yes));
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toContain("A: mergeable yes with a confirmed P2 (A1)");
	writeFileSync(join(f.trees.b, "late.txt"), "after band looked\n");
	const moved = f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile()));
	expect(moved.status).toBe(1);
	expect(moved.stderr).toContain("B: the worktree no longer matches band's last recorded change");
	expect(f.bytes()).toBe(before);
});

it("a second blind judgment is refused and leaves the manifest unchanged", () => {
	const f = scoredSet();
	expect(f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile())).status).toBe(0);
	const before = f.bytes();
	const again = f.cli("judge", "p-0", "--file", f.file("again.json", blindFile("a different note")));
	expect(again.status).toBe(1);
	expect(again.stderr).toContain("p-0: already judged blind; later changes belong in adjudicate");
	expect(f.bytes()).toBe(before);
});

it.each(["edited", "committed"])("adjudicate refuses a tree %s after judge", (change) => {
	const f = scoredSet();
	expect(f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile())).status).toBe(0);
	const before = f.bytes();
	writeFileSync(join(f.trees.a, "edited.txt"), "edited after judge\n");
	if (change === "committed") {
		f.git(f.trees.a, "add", "edited.txt");
		f.git(f.trees.a, "commit", "-qm", "later change");
	}
	const r = f.cli("adjudicate", "p-0", "--file", f.file("adj.json", adjudicationFile));
	expect(r.status).toBe(1);
	expect(r.stderr).toContain("A: the tree moved since judge");
	expect(f.bytes()).toBe(before);
});

it("adjudicate reveals models and records merged only for a final yes", () => {
	const f = scoredSet();
	expect(f.cli("review", "p-0").status).toBe(0);
	const adj = f.file("adj.json", adjudicationFile);
	const before = f.bytes();
	const early = f.cli("adjudicate", "p-0", "--file", adj);
	expect(early.status).toBe(1);
	expect(early.stderr).toContain("p-0: judge blind with --file first");
	expect(f.bytes()).toBe(before);
	expect(f.cli("judge", "p-0", "--file", f.file("blind.json", blindFile())).status).toBe(0);
	const judged = f.bytes();
	const unadjudicated = f.cli("judge", "p-0", "--merged", "B");
	expect(unadjudicated.status).toBe(1);
	expect(unadjudicated.stderr).toContain("p-0: adjudicate before recording integration");
	expect(f.bytes()).toBe(judged);

	const r = f.cli("adjudicate", "p-0", "--file", adj);
	expect(r.status, r.stderr).toBe(0);
	WORKERS.forEach((model, i) => expect(r.stdout).toContain(`${"ABCD"[i]}: ${model} — review judged`));
	expect(r.stdout).toContain("pilot judge p-0 --merged <label>");
	const adjudicated = f.read().tasks[0];
	expect(adjudicated.adjudication?.labels.A).toMatchObject({
		mergeable: false,
		reviewer: [{ finding: 0, defects: ["A1"] }],
	});
	expect(adjudicated.adjudication?.at).toMatch(/^\d{4}-/);
	expect(f.cli("review", "p-0").stdout).not.toContain("pilot adjudicate");
	const twice = f.cli("adjudicate", "p-0", "--file", adj);
	expect(twice.status).toBe(1);
	expect(twice.stderr).toContain("p-0: already adjudicated");

	const no = f.cli("judge", "p-0", "--merged", "A");
	expect(no.status).toBe(1);
	expect(no.stderr).toContain("--merged A: only a label whose final call is mergeable can be recorded as merged");
	const unintegrated = f.cli("judge", "p-0", "--merged", "B");
	expect(unintegrated.status).toBe(1);
	expect(unintegrated.stderr).toContain("not integrated");
	expect(f.read().tasks[0]).toEqual(adjudicated);
	f.git(f.root, "merge", "--ff-only", "-q", "refs/heads/band/b");
	const merged = f.cli("judge", "p-0", "--merged", "B");
	expect(merged.status, merged.stderr).toBe(0);
	expect(merged.stdout).toContain("B's branch already integrated");
	const final = f.read().tasks[0];
	expect(final.judgment).toEqual({ ...adjudicated.judgment, merged: "B" });
	expect(final.adjudication).toEqual(adjudicated.adjudication);
	const changed = f.cli("judge", "p-0", "--merged", "C");
	expect(changed.status).toBe(1);
	expect(changed.stderr).toContain("completed integration cannot be cleared or changed");
});

it.each([true, false])("pilot live reads require no-fetch (supported: %s)", (supported) => {
	const f = fixture();
	f.m.approvedAt = at;
	f.save();
	const tracker = join(f.root, "bin", "tasks");
	const sentinel = join(f.root, "fetching-read");
	const original = readFileSync(tracker, "utf8");
	writeFileSync(
		tracker,
		original.replace(
			"#!/bin/sh\n",
			`#!/bin/sh
if [ "$1" = show ]; then
  if [ "$2" = --no-fetch ]; then
    ${supported ? ":" : `echo "error: unexpected argument '--no-fetch' found" >&2; exit 2`}
  else
    touch '${sentinel}'
  fi
fi
`,
		),
	);
	const r = f.cli("next");
	if (supported) {
		expect(r.status, r.stderr).toBe(0);
		expect(f.read().tasks[0].snapshot).toEqual(snapshot);
	} else {
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("unexpected argument '--no-fetch'");
		expect(f.read().tasks).toEqual([]);
	}
	expect(existsSync(sentinel)).toBe(false);
});

it("refuses pilot next --run for touched history despite manifest approval and repair acknowledgment", () => {
	const f = fixture();
	f.m.approvedAt = at;
	f.task({ base: "base0" });
	f.attempt("touched", WORKERS[0], [{ type: "claimed" }, { type: "ended", reason: "refused-at-start" }]);
	f.save();
	expect(f.cli("repair", "touched", "fixed environment").status).toBe(0);
	const next = f.cli("next", "--run");
	expect(next.status).toBe(1);
	expect(next.stdout).toContain("retry-authorization-required");
	expect(f.read().attempts).toHaveLength(1);
});
