import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/request.ts";
import {
	fixtureExecutable,
	initializeCard,
	openCard,
	readCardBuild,
	reconcile,
	reserve,
} from "../src/review-card/index.ts";
import { subjectFixture } from "./helpers/resolution.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const exec = promisify(execFile);
const unsafeElf = realpathSync("/usr/bin/true");
const slot = "manual-baseline";
const processId = { pid: 100, startTicks: "20" };
const dead = () => "absent" as const;

function inputs() {
	const root = realpathSync(tmpDir());
	const runtime = join(root, "fixture.ts");
	const files = join(root, "review-data", "files");
	const blob = "a".repeat(40);
	const readPath = `files/${blob}.data`;
	const readable = join(files, `${blob}.data`);
	const subject = subjectFixture();
	if (subject.kind !== "git") throw Error("Git subject fixture required");
	const tree = subject.tree;
	const indexText = JSON.stringify({
		schema: 1,
		tree,
		entries: [{ path: "hello.txt", mode: "100644", blob, readPath, sha256: sha("fixture") }],
	});
	const manifestPath = join(root, "review-snapshot.json");
	mkdirSync(files, { recursive: true, mode: 0o700 });
	writeFileSync(readable, "fixture", { mode: 0o400 });
	chmodSync(files, 0o500);
	chmodSync(join(root, "review-data"), 0o500);
	writeFileSync(manifestPath, indexText, { mode: 0o400 });
	const packetBytes = Buffer.from(`sealed review packet\n${indexText}`);
	const rubric = join(root, "rubric");
	writeFileSync(rubric, "review rubric", { mode: 0o400 });
	const interpreter = realpathSync(process.execPath);
	const module = readFileSync(new URL("fixtures/review-card/claude.ts", import.meta.url));
	const exe = fixtureExecutable(interpreter, module);
	writeFileSync(runtime, exe, { mode: 0o500 });
	const directories = {
		home: join(root, "home"),
		configDir: join(root, "config"),
		xdgConfigHome: join(root, "xdg-config"),
		xdgStateHome: join(root, "xdg-state"),
		xdgCacheHome: join(root, "xdg-cache"),
	};
	for (const directory of Object.values(directories)) mkdirSync(directory, { mode: 0o700 });
	const recipe = {
		schema: 1,
		harness: "claude-code",
		executable: { path: runtime, sha256: sha(exe) },
		payload: [],
		version: "offline-fixture",
		platform: `${process.platform}/${process.arch}`,
		...directories,
	};
	const recipeFile = join(root, "recipe.json");
	const writeRecipe = () => writeFileSync(recipeFile, JSON.stringify(recipe), { mode: 0o600 });
	writeRecipe();
	return {
		root,
		readable,
		recipe,
		writeRecipe,
		prepared: {
			subject,
			build: { commit: "c".repeat(40), tree: "d".repeat(40) },
			packet: {
				bytes: packetBytes,
				digest: sha(packetBytes),
				snapshot: { root: join(root, "review-data"), manifestPath, digest: sha(indexText), indexText },
				rubricDigest: sha("review rubric"),
				profileDigest: null,
			},
			recipePath: recipeFile,
			rubricPath: rubric,
			profilePath: null,
		},
	};
}
function card() {
	const { root, prepared } = inputs();
	return initializeCard(root, prepared);
}

describe("offline review card", () => {
	it("holds one reservation lock across independent processes and burns names across restart", async () => {
		const c = card();
		const held = reserve(c, slot);
		try {
			const source = new URL("../src/review-card/index.ts", import.meta.url).href;
			const script = `import {openCard,reserve} from ${JSON.stringify(source)};
				try { reserve(openCard(process.argv[1], process.argv[2]), "band-completion"); process.exitCode=1; }
				catch (error) { console.log(error.message); }`;
			const child = await exec(process.execPath, ["--input-type=module", "-e", script, c.path, c.digest], {
				env: { PATH: "/usr/bin:/bin", HOME: c.root, LANG: "C.UTF-8" },
			});
			expect(child.stdout).toMatch(/busy/);
		} finally {
			held.close();
		}
		const reloaded = openCard(c.path, c.digest);
		expect(() => reserve(reloaded, "band-completion")).toThrow(/active/);
		expect(reconcile(reloaded, dead)).toMatchObject({ consumed: [slot], active: null });
		expect(() => reserve(reloaded, slot)).toThrow(/consumed/);
		expect(() => reserve(reloaded, "fourth")).toThrow(/reservation name/);
	});

	it("keeps a durable active fence when the old namespace might still exist", () => {
		const c = card();
		const held = reserve(c, slot);
		held.recordSetupIntent();
		held.recordLaunch({
			wrapper: processId,
			init: { pid: 101, startTicks: "21" },
			inner: { pid: 102, startTicks: "22" },
		});
		held.close();
		expect(() => reconcile(c, (identity) => (identity.pid === 101 ? "unknown" : "absent"))).toThrow(/cleanup/);
		expect(() => reserve(openCard(c.path, c.digest), "band-completion")).toThrow(/active/);
		expect(reconcile(c, dead)).toMatchObject({ consumed: [slot], active: null, providerSettlement: "unknown" });
	});

	it("refuses reconciliation when setup might have started without durable process identities", () => {
		const c = card();
		const held = reserve(c, slot);
		held.recordSetupIntent();
		held.close();
		expect(() => reconcile(c, dead)).toThrow(/cleanup/);
		expect(() => reserve(c, "band-completion")).toThrow(/active/);
	});

	it("retains a failed start as consumed after a supervised no-child result", () => {
		const c = card();
		const held = reserve(c, slot);
		held.recordSetupIntent();
		held.settle({ kind: "no-child" });
		held.close();
		expect(reconcile(c, dead)).toMatchObject({ consumed: [slot], active: null });
	});

	it.each(["torn", "replace", "remove-lock"] as const)("refuses journal/lock state change: %s", (mode) => {
		const c = card();
		const state = join(c.root, "state");
		const journal = join(state, "journal.jsonl");
		if (mode === "torn") writeFileSync(journal, "{", { flag: "a" });
		if (mode === "replace") {
			renameSync(journal, `${journal}.old`);
			copyFileSync(`${journal}.old`, journal);
		}
		if (mode === "remove-lock") renameSync(join(state, "lock"), join(state, "old.lock"));
		expect(() => reserve(c, slot)).toThrow();
		expect(() => initializeCard(c.root, inputs().prepared)).toThrow();
	});

	it.each(["ELF", "script"])("rejects a sealed alternate %s with a matching recipe pin", (mode) => {
		const f = inputs();
		const runtime = f.recipe.executable.path;
		chmodSync(runtime, 0o700);
		if (mode === "ELF") copyFileSync(unsafeElf, runtime);
		else writeFileSync(runtime, "#!/usr/bin/false\n");
		chmodSync(runtime, 0o500);
		f.recipe.executable.sha256 = sha(readFileSync(runtime));
		f.writeRecipe();
		expect(() => initializeCard(f.root, f.prepared)).toThrow(/reviewed fixture/);
	});

	it("rejects the changed readable bytes before reserving", () => {
		const f = inputs();
		const c = initializeCard(f.root, f.prepared);
		chmodSync(f.readable, 0o600);
		writeFileSync(f.readable, "different");
		expect(() => reserve(c, slot)).toThrow(/snapshot/);
	});

	it("refuses extra readable files outside the pinned snapshot index", () => {
		const c = card();
		const snapshot = c.packet.snapshot.root;
		chmodSync(snapshot, 0o700);
		writeFileSync(join(snapshot, "unindexed"), "extra bytes");
		chmodSync(snapshot, 0o500);
		expect(() => reserve(c, slot)).toThrow(/snapshot/);
	});

	it.each(["packet", "rubric", "review-snapshot.json"])("refuses a changed input file: %s", (name) => {
		const c = card();
		const path = join(c.root, name);
		chmodSync(path, 0o600);
		writeFileSync(path, "changed");
		chmodSync(path, 0o400);
		expect(() => reserve(c, slot)).toThrow(/review/);
	});

	it("uses a machine-independent absolute-interpreter wrapper", () => {
		const c = card();
		const shebang = readFileSync(c.recipe.executable.path, "utf8").split("\n")[0];
		expect(shebang).toBe(`#!${realpathSync(process.execPath)}`);
	});
});

it("refuses complete reservation suffix loss on the same journal inode", () => {
	const c = card();
	const journal = join(c.root, "state", "journal.jsonl");
	const initial = readFileSync(journal);
	reserve(c, slot).close();
	writeFileSync(journal, initial);
	expect(() => reserve(c, slot)).toThrow(/witness|watermark/);
});

it("refuses a stale host or boot before considering reservations", () => {
	const c = card();
	for (const field of ["host", "bootId"] as const) {
		const json = canonicalJson({ ...c.data, [field]: "stale" });
		chmodSync(c.path, 0o600);
		writeFileSync(c.path, json);
		chmodSync(c.path, 0o400);
		expect(() => openCard(c.path, sha(json))).toThrow(/host\/boot/);
	}
});

it("refuses dirty runtime files even when the commit and tree stay pinned", () => {
	const root = realpathSync(tmpDir());
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: root,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};
	const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: root, env, encoding: "utf8" }).trim();
	git("init", "-q", "--template=");
	expect(git("rev-parse", "--show-toplevel")).toBe(root);
	expect(git("rev-parse", "--absolute-git-dir")).toBe(join(root, ".git"));
	mkdirSync(join(root, "src"));
	const launcher = join(root, "src", "fixture.ts");
	writeFileSync(launcher, "export const version = 1;\n");
	git("add", "src/fixture.ts");
	git("commit", "-qm", "fixture version");
	const build = readCardBuild(root, root, true);
	writeFileSync(launcher, "export const version = 2;\n");
	expect(git("rev-parse", "HEAD")).toBe(build.commit);
	expect(() => readCardBuild(root, root, true)).toThrow(/working|dirty/);
});
