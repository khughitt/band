import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadManifest, newManifest, saveManifest } from "../scripts/pilot/manifest.ts";
import { parsePortableJson, pilotLocations, portableJson } from "../scripts/pilot/paths.ts";
import { tmpDir } from "./helpers/tmp.ts";

const locations = {
	projects: { p: "/srv/projects/p", nested: "/srv/projects/p/nested" },
	state: "/srv/state/band",
	home: "/srv/operator",
};
function evidence() {
	const m = newManifest(0, new Date("2026-10-15T00:00:00Z"));
	m.keyUsageAtStart = 0;
	m.candidates.push({
		id: "p-1",
		project: "p",
		root: locations.projects.p,
		title: "Fix ${project:p} and $HOME",
		complexity: "low",
		excluded: null,
		screen: { ok: true, reason: "use /srv/projects/p/nested/a" },
		baseline: {
			ok: false,
			detail: 'log "/srv/state/band/pilot/a.log"; /srv/projects/p-other stays',
			retained: "/srv/projects/p/.worktrees/a",
		},
	});
	m.tasks.push({
		id: "p-1",
		project: "p",
		root: locations.projects.p,
		row: 0,
		snapshot: {
			title: "${state}",
			body: "Run cat /srv/projects/p/a; literal ${project:missing} $${state} $HOME; /srv/operator/.config/file",
		},
		admittedAt: m.startedAt,
		base: "base",
		labels: { A: "attempt" },
		judgment: { mergeable: { A: false }, merged: null, note: "/srv/projects/p/a", at: m.startedAt },
		left: null,
		handbackAt: null,
		replaces: null,
	});
	m.attempts.push({
		attemptId: "attempt",
		task: "p-1",
		model: "model",
		audit: {
			verdictSeen: ['cat "/srv/state/band/attempts/a/verdict.json"'],
			namesSeen: ["tasks -C /srv/projects/p show p-1", "${home}"],
		},
		instructions: { worker: true, reviewer: false },
		inclusion: { include: false, reason: "${project:p} /srv/projects/p/a" },
		repair: { at: m.startedAt, reason: "/srv/operator/.config/file" },
	});
	return m;
}

describe("portable pilot persistence", () => {
	it("stores meaningful references and preserves exact origin-host evidence and literal markers", () => {
		const path = join(tmpDir(), "manifest.json");
		const m = evidence();
		saveManifest(path, m, locations);
		const stored = readFileSync(path, "utf8");
		expect(stored).toContain("${project:p}");
		expect(stored).toContain("${state}/pilot/a.log");
		expect(stored).not.toContain("/srv/state/band");
		expect(stored).not.toContain("/srv/operator");
		expect(stored).toContain("/srv/projects/p-other");
		expect(loadManifest(path, locations)).toEqual(m);
		expect(m).toEqual(evidence());
	});

	it("relocates explicit project, state and home references without interpreting literal markers", () => {
		const path = join(tmpDir(), "manifest.json");
		saveManifest(path, evidence(), locations);
		const moved = loadManifest(path, {
			projects: { p: "/new/p", nested: "/new/nested" },
			state: "/new/state",
			home: "/new/home",
		});
		expect(moved.candidates[0].root).toBe("/new/p");
		expect(moved.candidates[0].screen?.reason).toBe("use /new/nested/a");
		expect(moved.candidates[0].baseline?.detail).toBe('log "/new/state/pilot/a.log"; /srv/projects/p-other stays');
		expect(moved.tasks[0].snapshot.body).toBe(
			"Run cat /new/p/a; literal ${project:missing} $${state} $HOME; /new/home/.config/file",
		);
		expect(moved.attempts[0].audit?.verdictSeen).toEqual(['cat "/new/state/attempts/a/verdict.json"']);
	});

	it("fails clearly on unknown references and refuses unmarked raw snapshots", () => {
		const path = join(tmpDir(), "manifest.json");
		saveManifest(path, evidence(), locations);
		expect(() => loadManifest(path, { ...locations, projects: {} })).toThrow(/unknown.*project:p/);
		writeFileSync(path, JSON.stringify(evidence()));
		expect(() => loadManifest(path, locations)).toThrow(/path format/);
	});

	it("renders a records root as a placeholder and keeps project precedence on an equal path", () => {
		const base = { projects: { p0: "/p" }, state: "/s", home: "/h" };
		const value = { a: "/r/x", b: "/p/y" };
		const separate = { ...base, records: "/r" };
		const stored = portableJson(value, separate);
		expect(stored).toContain("${records}/x");
		expect(stored).toContain("${project:p0}/y");
		expect(parsePortableJson(stored, separate)).toEqual(value);
		const equal = { ...base, records: base.projects.p0 };
		const shared = portableJson({ a: "/p/x" }, equal);
		expect(shared).toContain("${project:p0}/x");
		expect(shared).not.toContain("${records}");
		expect(parsePortableJson(shared, equal)).toEqual({ a: "/p/x" });
	});
});

it("resolves physical worktree storage separately from logical paths and refuses missing storage", () => {
	const root = tmpDir();
	const storage = tmpDir();
	symlinkSync(storage, join(root, ".worktrees"));
	const env = { HOME: tmpDir(), XDG_STATE_HOME: tmpDir() };
	const locations = pilotLocations({ p: root }, env);
	const original = { logical: `${root}/.worktrees/a/file`, physical: `${storage}/a/file` };
	const saved = portableJson(original, locations);
	expect(saved).toContain("${project:p}/.worktrees/a/file");
	expect(saved).toContain("${worktrees:p}/a/file");
	expect(parsePortableJson(saved, locations)).toEqual(original);
	const moved = tmpDir();
	const movedStorage = tmpDir();
	symlinkSync(movedStorage, join(moved, ".worktrees"));
	expect(parsePortableJson(saved, pilotLocations({ p: moved }, env))).toEqual({
		logical: `${moved}/.worktrees/a/file`,
		physical: `${movedStorage}/a/file`,
	});
	expect(() => parsePortableJson(saved, pilotLocations({ p: tmpDir() }, env))).toThrow(/unknown.*worktrees:p/);
});

it("does not rewrite prefix-adjacent nonpaths and rejects malformed encoded markers", () => {
	const original = {
		text: "prefix/srv/projects/p/a /srv/projects/prefix /srv/projects/p-old /srv/projects/p_a /srv/projects/p.a /srv/projects/p/a ${project:p} $$ $ ${{oops}",
	};
	const saved = portableJson(original, locations);
	expect(parsePortableJson(saved, locations)).toEqual(original);
	const moved = parsePortableJson(saved, { ...locations, projects: { p: "/new/p", nested: "/new/nested" } });
	expect(moved.text).toBe(
		"prefix/srv/projects/p/a /srv/projects/prefix /srv/projects/p-old /srv/projects/p_a /srv/projects/p.a /new/p/a ${project:p} $$ $ ${{oops}",
	);
	expect(() => parsePortableJson('{"pathFormat":"pilot-paths-v1","text":"${broken"}', locations)).toThrow(/malformed/);
});

it("retains each project's identity when project aliases currently share a directory", () => {
	const path = join(tmpDir(), "manifest.json");
	const m = evidence();
	m.candidates.push({ ...m.candidates[0], id: "alias-1", project: "alias" });
	const same = { ...locations, projects: { ...locations.projects, alias: locations.projects.p } };
	saveManifest(path, m, same);
	const moved = loadManifest(path, {
		...locations,
		projects: { p: "/new/p", nested: "/new/nested", alias: "/new/alias" },
	});
	expect(moved.candidates.map((c) => c.root)).toEqual(["/new/p", "/new/alias"]);
});

it("passes the real machine-layout gate after serialization and preserves the raw evidence", () => {
	const root = tmpDir();
	const home = tmpDir();
	const config = join(home, "config");
	mkdirSync(join(config, "tasks"), { recursive: true });
	writeFileSync(
		join(config, "tasks", "projects.toml"),
		`[projects]\np = ${JSON.stringify(join(home, "projects", "p"))}\n`,
	);
	const locations = { projects: { p: join(home, "projects", "p") }, state: join(home, "state", "band"), home };
	const path = join(root, "round-1.json");
	const m = newManifest(0, new Date("2026-10-15T00:00:00Z"));
	m.candidates.push({
		...evidence().candidates[0],
		root: locations.projects.p,
		baseline: { ok: false, detail: `log ${locations.state}/pilot/a.log`, retained: null },
	});
	writeFileSync(path, JSON.stringify(m));
	const command = (bin: string, args: string[]) =>
		spawnSync(bin, args, { cwd: root, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config }, encoding: "utf8" });
	expect(command("git", ["init", "-q"]).status).toBe(0);
	expect(command("git", ["add", "round-1.json"]).status).toBe(0);
	const gate = fileURLToPath(new URL("../tools/ops-check", import.meta.url));
	const red = command("python3", [gate]);
	expect(red.status).toBe(1);
	expect(red.stderr).toContain("machine layout");
	saveManifest(path, m, locations);
	const green = command("python3", [gate]);
	expect(green.status, green.stderr).toBe(0);
	expect(loadManifest(path, locations)).toEqual(m);
});

it("refuses missing project mappings and mismatched operational roots before replacing state", () => {
	const path = join(tmpDir(), "manifest.json");
	const m = evidence();
	saveManifest(path, m, locations);
	const before = readFileSync(path, "utf8");
	m.candidates[0].root = "/elsewhere/p";
	expect(() => saveManifest(path, m, locations)).toThrow(/root does not match/);
	expect(readFileSync(path, "utf8")).toBe(before);
	expect(() => saveManifest(path, evidence(), { ...locations, projects: {} })).toThrow(/unknown pilot project/);
});

it("rejects encoded references placed inside another pathname or word", () => {
	for (const text of ["prefix${project:p}/a", "else/${project:p}/a", "${project:p}suffix"]) {
		expect(() => parsePortableJson(JSON.stringify({ pathFormat: "pilot-paths-v1", text }), locations)).toThrow(
			/path boundary/,
		);
	}
});

it("enforces null titles only on mechanical exclusions without silently discarding source content", () => {
	const path = join(tmpDir(), "manifest.json");
	const m = evidence();
	m.candidates[0].excluded = "declares needs";
	expect(() => saveManifest(path, m, locations)).toThrow(/excluded candidate.*title.*null/);
	m.candidates[0].title = null;
	saveManifest(path, m, locations);
	expect(loadManifest(path, locations)).toEqual(m);
	m.candidates[0].excluded = null;
	expect(() => saveManifest(path, m, locations)).toThrow(/candidate.*title/);
});

it.each(["~", "other+", "pré"])("keeps a root embedded after %s literal when projects relocate", (prefix) => {
	const original = { text: `${prefix}/srv/projects/p/file; cat /srv/projects/p/file` };
	const saved = portableJson(original, locations);
	expect(parsePortableJson(saved, locations)).toEqual(original);
	expect(
		parsePortableJson(saved, { ...locations, projects: { p: "/other/project", nested: "/other/nested" } }),
	).toEqual({
		text: `${prefix}/srv/projects/p/file; cat /other/project/file`,
	});
});

it.each(["~", "other+", "pré"])("rejects a manually embedded reference after %s", (prefix) => {
	const saved = JSON.stringify({ pathFormat: "pilot-paths-v1", text: `${prefix}${"${project:p}"}/file` });
	expect(() => parsePortableJson(saved, locations)).toThrow(/path boundary/);
});

it("relocates paths at explicit command and diagnostic delimiters while preserving literal dollars", () => {
	const original = {
		text: "/srv/projects/p/a\ncat '/srv/projects/p/b' \"/srv/projects/p/c\"; cwd=/srv/projects/p/d; log:/srv/projects/p/e; (/srv/projects/p/f) [/srv/projects/p/g] {/srv/projects/p/h},/srv/projects/p/i </srv/projects/p/j >/srv/projects/p/k |/srv/projects/p/l &/srv/projects/p/m `cat /srv/projects/p/n`; literal ${project:p} $$ $HOME",
	};
	const saved = portableJson(original, locations);
	expect(parsePortableJson(saved, locations)).toEqual(original);
	expect(
		parsePortableJson(saved, { ...locations, projects: { p: "/other/project", nested: "/other/nested" } }),
	).toEqual({
		text: "/other/project/a\ncat '/other/project/b' \"/other/project/c\"; cwd=/other/project/d; log:/other/project/e; (/other/project/f) [/other/project/g] {/other/project/h},/other/project/i </other/project/j >/other/project/k |/other/project/l &/other/project/m `cat /other/project/n`; literal ${project:p} $$ $HOME",
	});
});

function storageFixture() {
	const base = tmpDir();
	const root = join(base, "source", "p");
	const storage = join(base, "storage", "p");
	mkdirSync(root, { recursive: true });
	mkdirSync(join(storage, ".worktrees"), { recursive: true });
	symlinkSync(join(storage, ".worktrees"), join(root, ".worktrees"));
	const env = { HOME: join(base, "home"), XDG_STATE_HOME: join(base, "state") };
	mkdirSync(env.HOME);
	return { base, root, storage, env, locations: pilotLocations({ p: root }, env) };
}

it("preserves distinct project storage evidence and relocates each resource through its own existing pointer", () => {
	const f = storageFixture();
	const original = {
		text: `cd ${f.storage} && find . -path "./.worktrees/*" -prune; cat ${f.storage}/.worktrees/a/file; cat ${f.root}/README.md; literal ${"${storage:p}"} $$ $HOME`,
	};
	const saved = portableJson(original, f.locations);
	expect(saved).toContain("cd ${storage:p} && find");
	expect(saved).toContain("${worktrees:p}/a/file");
	expect(saved).toContain("${project:p}/README.md");
	expect(parsePortableJson(saved, f.locations)).toEqual(original);
	const moved = storageFixture();
	expect(parsePortableJson(saved, moved.locations)).toEqual({
		text: `cd ${moved.storage} && find . -path "./.worktrees/*" -prune; cat ${moved.storage}/.worktrees/a/file; cat ${moved.root}/README.md; literal ${"${storage:p}"} $$ $HOME`,
	});
	for (const prefix of ["~", "other+", "pré"]) {
		const literal = { text: `${prefix}${f.storage}/file ${f.storage}-other/file` };
		expect(parsePortableJson(portableJson(literal, f.locations), moved.locations)).toEqual(literal);
		expect(() =>
			parsePortableJson(
				JSON.stringify({ pathFormat: "pilot-paths-v1", text: `${prefix}${"${storage:p}"}` }),
				f.locations,
			),
		).toThrow(/path boundary/);
	}
});

it("keeps storage aliases valid and preserves explicit project identity when the aliases relocate separately", () => {
	const f = storageFixture();
	const aliases = pilotLocations({ p: f.root, alias: f.root }, f.env);
	const original = { text: `cd ${f.storage}` };
	expect(parsePortableJson(portableJson(original, aliases), aliases)).toEqual(original);
	const moved = storageFixture();
	const movedAlias = storageFixture();
	const separated = pilotLocations({ p: moved.root, alias: movedAlias.root }, f.env);
	const explicit = JSON.stringify({ pathFormat: "pilot-paths-v1", p: "${storage:p}", alias: "${storage:alias}" });
	expect(parsePortableJson(explicit, separated)).toEqual({ p: moved.storage, alias: movedAlias.storage });
});

it("rejects distinct checkouts claiming the same project storage bucket", () => {
	const f = storageFixture();
	const other = join(f.base, "another-source", "p");
	mkdirSync(other, { recursive: true });
	symlinkSync(join(f.storage, ".worktrees"), join(other, ".worktrees"));
	expect(() => pilotLocations({ p: f.root, other }, f.env)).toThrow(/ambiguous.*storage/);
});

it("prefers the project anchor in-tree but resolves a storage reference after moving storage in-tree", () => {
	const f = storageFixture();
	const root = join(tmpDir(), "p");
	mkdirSync(join(root, ".worktrees"), { recursive: true });
	const local = pilotLocations({ p: root }, f.env);
	expect(portableJson({ text: `cd ${root}` }, local)).toContain("cd ${project:p}");
	expect(parsePortableJson(portableJson({ text: `cd ${f.storage}` }, f.locations), local)).toEqual({
		text: `cd ${root}`,
	});
});

it("does not infer storage from missing or arbitrarily named worktree targets", () => {
	const base = tmpDir();
	const env = { HOME: join(base, "home"), XDG_STATE_HOME: join(base, "state") };
	const encoded = JSON.stringify({ pathFormat: "pilot-paths-v1", text: "${storage:p}" });
	for (const target of [null, join(base, "arbitrary"), join(base, "wrong-project", ".worktrees")]) {
		const root = join(tmpDir(), "p");
		mkdirSync(root);
		if (target) {
			mkdirSync(target, { recursive: true });
			symlinkSync(target, join(root, ".worktrees"));
		}
		const context = pilotLocations({ p: root }, env);
		expect(() => parsePortableJson(encoded, context)).toThrow(/unknown.*storage:p/);
		expect(parsePortableJson(portableJson({ text: `cd ${base}` }, context), context)).toEqual({ text: `cd ${base}` });
	}
});

it.each(["HOME", "WORK_ROOT"])("does not promote the broad %s directory to project storage", (name) => {
	const f = storageFixture();
	const context = pilotLocations({ p: f.root }, { ...f.env, [name]: f.storage });
	expect(() =>
		parsePortableJson(JSON.stringify({ pathFormat: "pilot-paths-v1", text: "${storage:p}" }), context),
	).toThrow(/unknown.*storage:p/);
});

it("does not promote the operating system temporary directory even for a matching checkout name", () => {
	const f = storageFixture();
	vi.stubEnv("TMPDIR", f.storage);
	try {
		const context = pilotLocations({ p: f.root }, f.env);
		expect(() =>
			parsePortableJson(JSON.stringify({ pathFormat: "pilot-paths-v1", text: "${storage:p}" }), context),
		).toThrow(/unknown.*storage:p/);
	} finally {
		vi.unstubAllEnvs();
	}
});

it.each(["storage", "parent"])(
	"passes real hygiene for a %s-directory audit command without changing the manifest evidence",
	(kind) => {
		const f = storageFixture();
		const root = tmpDir();
		const config = join(f.base, "config");
		mkdirSync(join(config, "tasks"), { recursive: true });
		writeFileSync(join(config, "tasks", "projects.toml"), `[projects]\np = ${JSON.stringify(f.root)}\n`);
		const m = evidence();
		m.candidates[0].root = f.root;
		m.tasks[0].root = f.root;
		const commandText =
			kind === "parent"
				? `ls ${dirname(f.root)} | head -0`
				: `cd ${f.storage} && find . -path "./.worktrees/*" -prune -o -name "README.md" -type f -print | head -10`;
		m.attempts[0].audit = { verdictSeen: [commandText], namesSeen: [] };
		m.attempts[0].inclusion = null;
		const path = join(root, "round-1.json");
		writeFileSync(path, JSON.stringify(m));
		const command = (bin: string, args: string[]) =>
			spawnSync(bin, args, {
				cwd: root,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: f.env.HOME,
					XDG_STATE_HOME: f.env.XDG_STATE_HOME,
					XDG_CONFIG_HOME: config,
					WORK_ROOT: join(f.base, "storage"),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
				encoding: "utf8",
			});
		expect(command("git", ["init", "-q"]).status).toBe(0);
		expect(command("git", ["rev-parse", "--show-toplevel"]).stdout.trim()).toBe(root);
		expect(command("git", ["rev-parse", "--absolute-git-dir"]).stdout.trim()).toBe(join(root, ".git"));
		expect(command("git", ["add", "round-1.json"]).status).toBe(0);
		const gate = fileURLToPath(new URL("../tools/ops-check", import.meta.url));
		const red = command("python3", [gate]);
		expect(red.status, red.stderr).toBe(1);
		expect(red.stderr).toContain(kind === "parent" ? "parent of a registered checkout" : "WORK_ROOT");
		saveManifest(path, m, f.locations);
		const green = command("python3", [gate]);
		expect(green.status, green.stderr).toBe(0);
		expect(loadManifest(path, f.locations)).toEqual(m);
		if (kind === "parent") {
			m.attempts[0].audit.verdictSeen = [`ls ${dirname(f.root)}/unknown`];
			saveManifest(path, m, f.locations);
			const unknown = command("python3", [gate]);
			expect(unknown.status).toBe(1);
			expect(unknown.stderr).toContain("parent of a registered checkout");
		}
	},
);

it("relocates only the exact named checkout parent and preserves unrelated descendants", () => {
	const original = {
		command: "ls /srv/projects | head -0; cat /srv/projects/p/a /srv/projects/p/nested/b",
		unknown: "/srv/projects/unknown /srv/projects/ /srv/projects/../other /srv/projects-other",
		literal: "${parent:p} $${parent:p} $HOME ~ /srv/projects",
	};
	const saved = portableJson(original, locations);
	expect(JSON.parse(saved).command).toBe("ls ${parent:p} | head -0; cat ${project:p}/a ${project:nested}/b");
	expect(parsePortableJson(saved, locations)).toEqual(original);
	expect(parsePortableJson(saved, { ...locations, projects: { p: "/relocated/p", nested: "/nested/new" } })).toEqual({
		command: "ls /relocated | head -0; cat /relocated/p/a /nested/new/b",
		unknown: original.unknown,
		literal: "${parent:p} $${parent:p} $HOME ~ /relocated",
	});
});

it("resolves explicit parent aliases independently while existing anchors win equal paths", () => {
	const context = {
		...locations,
		projects: { p: "/srv/projects/p", alias: "/srv/projects/p", nested: "/srv/projects/p/nested" },
	};
	const explicit = JSON.stringify({ pathFormat: "pilot-paths-v1", p: "${parent:p}", alias: "${parent:alias}" });
	expect(parsePortableJson(explicit, context)).toEqual({ p: "/srv/projects", alias: "/srv/projects" });
	expect(parsePortableJson(explicit, { ...context, projects: { p: "/first/p", alias: "/second/p" } })).toEqual({
		p: "/first",
		alias: "/second",
	});
	expect(JSON.parse(portableJson({ text: "/srv/projects" }, context)).text).toBe("${parent:alias}");
	for (const [name, extra] of [
		["project:parent", { projects: { ...context.projects, parent: "/srv/projects" } }],
		["worktrees:p", { worktrees: { p: "/srv/projects" } }],
		["storage:p", { storage: { p: "/srv/projects" } }],
		["home", { home: "/srv/projects" }],
		["state", { state: "/srv/projects" }],
	] as const) {
		expect(JSON.parse(portableJson({ text: "/srv/projects" }, { ...context, ...extra })).text).toBe(`\${${name}}`);
	}
});

it("refuses suffixes and missing or unsupported identities on exact parent references", () => {
	const stored = (text: string) => JSON.stringify({ pathFormat: "pilot-paths-v1", text });
	for (const suffix of ["/", "/unknown", "/../p", "//", "/p"]) {
		expect(() => parsePortableJson(stored(`\${parent:p}${suffix}`), locations)).toThrow(/parent.*suffix|path boundary/);
	}
	expect(() => parsePortableJson(stored("${parent:missing}"), locations)).toThrow(/unknown.*parent:missing/);
	expect(() => parsePortableJson(stored("${parent:p}"), { ...locations, projects: {} })).toThrow(/unknown.*parent:p/);
	expect(() => parsePortableJson(stored("${parent:p}"), { ...locations, projects: { p: "/p" } })).toThrow(
		/unknown.*parent:p/,
	);
	expect(() => parsePortableJson(stored("${parent:p"), locations)).toThrow(/malformed/);
});

it("uses the same explicit delimiters for exact parents while preserving embedded literal paths", () => {
	const moved = { ...locations, projects: { p: "/relocated/p" } };
	for (const before of ["", " ", "'", '"', "`", "(", "[", "{", ",", ":", ";", "=", "<", ">", "|", "&"]) {
		for (const after of ["", " ", "'", '"', "`", ")", "]", "}", ",", ":", ";"]) {
			const original = { text: `${before}/srv/projects${after}` };
			const saved = portableJson(original, locations);
			expect(parsePortableJson(saved, locations)).toEqual(original);
			expect(parsePortableJson(saved, moved)).toEqual({ text: `${before}/relocated${after}` });
		}
	}
	for (const [before, after] of [
		["~", ""],
		["other+", ""],
		["pré", ""],
		["", "-other"],
		["", "/unknown"],
	]) {
		const original = { text: `${before}/srv/projects${after}` };
		expect(parsePortableJson(portableJson(original, locations), moved)).toEqual(original);
		expect(() =>
			parsePortableJson(
				JSON.stringify({ pathFormat: "pilot-paths-v1", text: `${before}\${parent:p}${after}` }),
				locations,
			),
		).toThrow(/path boundary|parent.*suffix/);
	}
});

it.each([
	["/srv/projects//p", "/srv/projects"],
	["/srv/projects///p", "/srv/projects"],
	["/srv//projects/p", "/srv//projects"],
	["/p", null],
	["//p", null],
	["///p", null],
])("preserves existing project and state references for root spelling %s", (root, parent) => {
	const context = { ...locations, projects: { p: root } };
	const original = { project: `${root}/a`, state: "/srv/state/band/log" };
	const existing = JSON.stringify({ pathFormat: "pilot-paths-v1", project: "${project:p}/a", state: "${state}/log" });
	expect(parsePortableJson(existing, context)).toEqual(original);
	const saved = portableJson(original, context);
	expect(JSON.parse(saved)).toEqual(JSON.parse(existing));
	expect(parsePortableJson(saved, context)).toEqual(original);
	const parentToken = JSON.stringify({ pathFormat: "pilot-paths-v1", text: "${parent:p}" });
	if (parent === null) {
		expect(() => parsePortableJson(parentToken, context)).toThrow(/unknown.*parent:p/);
		expect(parsePortableJson(portableJson({ text: "/ // ///" }, context), context)).toEqual({ text: "/ // ///" });
	} else {
		const savedParent = portableJson({ text: parent }, context);
		expect(JSON.parse(savedParent).text).toBe("${parent:p}");
		expect(parsePortableJson(parentToken, context)).toEqual({ text: parent });
		expect(parsePortableJson(savedParent, { ...context, projects: { p: "/moved//p" } })).toEqual({ text: "/moved" });
		const literal = { text: `${parent}/ ${parent}// ${parent}/unknown` };
		expect(parsePortableJson(portableJson(literal, context), { ...context, projects: { p: "/moved//p" } })).toEqual(
			literal,
		);
		expect(() =>
			parsePortableJson(JSON.stringify({ pathFormat: "pilot-paths-v1", text: "${parent:p}/" }), context),
		).toThrow(/path boundary/);
	}
});

it("resolves historical crew anchors while encoding active paths as band", () => {
	const base = tmpDir();
	const root = join(base, "source", "band");
	const storage = join(base, "storage", "band");
	mkdirSync(root, { recursive: true });
	mkdirSync(join(storage, ".worktrees"), { recursive: true });
	symlinkSync(join(storage, ".worktrees"), join(root, ".worktrees"));
	const env = { HOME: join(base, "home"), XDG_STATE_HOME: join(base, "state") };
	mkdirSync(env.HOME);
	const loc = pilotLocations({ band: root }, env);
	const encoded = JSON.stringify({
		pathFormat: "pilot-paths-v1",
		a: "${project:crew}/x",
		b: "${storage:crew}/y",
		c: "${worktrees:crew}/z",
	});
	expect(parsePortableJson(encoded, loc)).toEqual({
		a: `${root}/x`,
		b: `${storage}/y`,
		c: `${storage}/.worktrees/z`,
	});
	const active = portableJson({ a: `${root}/x`, b: `${storage}/y`, c: `${storage}/.worktrees/z` }, loc);
	expect(active).toContain('"${project:band}/x"');
	expect(active).toContain('"${storage:band}/y"');
	expect(active).toContain('"${worktrees:band}/z"');
	expect(active).not.toContain("${project:crew}");
	expect(active).not.toContain("${storage:crew}");
	expect(active).not.toContain("${worktrees:crew}");
});
