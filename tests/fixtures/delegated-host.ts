// Transient-service, namespace and grant helpers for the gated delegated-development host rehearsal.
import { type SpawnSyncReturns, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	constants,
	accessSync,
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

export const uid = () => process.getuid?.() ?? -1;

/** The environment every host command starts from: no inherited variable reaches it. */
export function unitEnv(home: string): Record<string, string> {
	return { PATH: "/usr/bin:/bin", HOME: home, LC_ALL: "C", XDG_RUNTIME_DIR: `/run/user/${uid()}`, SHELL: "/bin/sh" };
}

const gitEnv = (home: string) => ({
	PATH: "/usr/bin:/bin",
	HOME: home,
	LC_ALL: "C",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Rehearsal",
	GIT_AUTHOR_EMAIL: "rehearsal@example.invalid",
	GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
	GIT_COMMITTER_NAME: "Rehearsal",
	GIT_COMMITTER_EMAIL: "rehearsal@example.invalid",
	GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
});

export type HostContext = {
	run: string;
	autonomy: string;
	python: string;
	band: string;
	node: string;
	root: string;
	accountHome: string;
	config: string;
	store: string;
	bandState: string;
	bandConfig: string;
	bandCache: string;
	/** A private copy of /etc whose passwd gives the account the disposable home. */
	etc: string;
	repository: string;
	tip: string;
	base: string;
	isolated: boolean;
	calls: { issue: number; report: number };
	stores: string[];
};

/** One disposable root on a disk filesystem: account home, pinned store, Band state and a Git repository. */
export function disposableRoot(parent: string, run: string, tools: { autonomy: string; band: string }): HostContext {
	const root = join(parent, `rehearsal-${run}`);
	mkdirSync(root, { mode: 0o700 });
	const accountHome = join(root, "account-home");
	const config = join(accountHome, ".config", "verifiably-autonomy");
	mkdirSync(join(config, "delegations"), { recursive: true, mode: 0o700 });
	for (let path = config; path !== root; path = dirname(path)) chmodSync(path, 0o700);
	const store = join(root, "store");
	mkdirSync(store, { mode: 0o700 });
	const info = statSync(store);
	writeFileSync(
		join(config, "allowance-storage.json"),
		JSON.stringify({ version: 1, path: store, device: info.dev, inode: info.ino }),
		{ mode: 0o600 },
	);
	const bandHome = join(root, "band-home");
	const [bandState, bandConfig, bandCache] = ["state", "config", "cache"].map((name) => join(bandHome, name));
	for (const path of [bandHome, bandState, bandConfig, bandCache]) mkdirSync(path, { mode: 0o700 });
	const etc = join(root, "etc");
	copyEtc("/etc", etc);
	const lines = readFileSync("/etc/passwd", "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const parts = line.split(":");
			if (parts.length === 7 && parts[2] === String(uid())) parts[5] = accountHome;
			return parts.join(":");
		});
	if (!lines.some((line) => line.split(":")[5] === accountHome)) throw new Error(`uid ${uid()} is not in /etc/passwd`);
	writeFileSync(join(etc, "passwd"), `${lines.join("\n")}\n`, { mode: 0o644 });
	const repository = join(root, "repo");
	mkdirSync(repository);
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd: repository,
			env: gitEnv(root),
			encoding: "utf8",
			timeout: 10_000,
		}).trim();
	git("init", "--template=", "-b", "main");
	if (
		git("rev-parse", "--show-toplevel") !== repository ||
		git("rev-parse", "--absolute-git-dir") !== join(repository, ".git")
	)
		throw new Error("rehearsal repository escaped its directory");
	for (const title of ["base", "later"]) {
		writeFileSync(join(repository, "sample"), title);
		git("add", "sample");
		git("commit", "-m", title);
	}
	return {
		run,
		autonomy: tools.autonomy,
		python: join(dirname(tools.autonomy), "python"),
		band: tools.band,
		node: process.execPath,
		root,
		accountHome,
		config,
		store,
		bandState,
		bandConfig,
		bandCache,
		etc,
		repository,
		tip: git("rev-parse", "refs/heads/main"),
		base: git("rev-parse", "HEAD~"),
		isolated: false,
		calls: { issue: 0, report: 0 },
		stores: [],
	};
}

/**
 * Copy what this user can read of /etc, without passwd, as Autonomy's _template_etc does. A bind of the whole
 * copy onto /etc leaves no mount point below /etc, which Autonomy's sandbox walk refuses.
 */
function copyEtc(source: string, target: string, top = true): void {
	mkdirSync(target, { mode: 0o755 });
	let names: string[];
	try {
		names = readdirSync(source);
	} catch {
		return;
	}
	for (const name of names) {
		if (top && name === "passwd") continue;
		const from = join(source, name);
		const to = join(target, name);
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(from);
		} catch {
			continue;
		}
		try {
			if (info.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
			else if (info.isDirectory()) {
				accessSync(from, constants.R_OK | constants.X_OK);
				copyEtc(from, to, false);
			} else if (info.isFile()) writeFileSync(to, readFileSync(from), { mode: (info.mode & 0o7777) | 0o400 });
		} catch {
			// What this user cannot read stays out of the copy, as in Autonomy's template.
		}
	}
}

/**
 * A user and mount namespace whose /etc is the private copy, so its passwd gives the account the disposable
 * home and Autonomy resolves its configuration and store there. Ports Autonomy's with_passwd_home.
 */
export function inAccount(ctx: Pick<HostContext, "etc">, argv: string[]): string[] {
	return [
		"/usr/bin/unshare",
		"--map-current-user",
		"--mount",
		"--keep-caps",
		"/usr/bin/sh",
		"-c",
		'mount --bind "$1" /etc && shift && exec /usr/bin/setpriv --inh-caps=-all -- "$@"',
		"sh",
		ctx.etc,
		...argv,
	];
}

/** A transient user service like the one Band runs in. Ports Autonomy's in_delegated_unit. */
export function inUnit(unit: string, argv: string[], properties: string[] = []): string[] {
	return [
		"/usr/bin/systemd-run",
		"--user",
		"--wait",
		"--pipe",
		"--collect",
		"--quiet",
		`--unit=${unit}`,
		"-p",
		"Delegate=memory pids",
		"-p",
		"DelegateSubgroup=main",
		...properties.flatMap((property) => ["-p", property]),
		"--",
		...argv,
	];
}

/** Autonomy run in the account with an explicit environment and nothing inherited. */
function autonomyArgv(ctx: HostContext, args: string[]): string[] {
	return [
		"/usr/bin/env",
		"-i",
		...Object.entries(unitEnv(ctx.accountHome)).map(([k, v]) => `${k}=${v}`),
		ctx.autonomy,
		...args,
	];
}

/** The real Band CLI, with Band's own state under the disposable root. */
export function bandArgv(ctx: HostContext, args: string[]): string[] {
	const env = {
		PATH: `${dirname(ctx.node)}:/usr/bin:/bin`,
		HOME: ctx.accountHome,
		LC_ALL: "C",
		XDG_STATE_HOME: ctx.bandState,
		XDG_CONFIG_HOME: ctx.bandConfig,
		XDG_CACHE_HOME: ctx.bandCache,
	};
	return ["/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ctx.band, "development", ...args];
}

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Run argv under a pseudo-terminal from util-linux `script`, answering one prompt, with stdout kept apart. */
function underTerminal(
	ctx: HostContext,
	argv: string[],
	answer: { after: string; line: string } | null,
	timeoutMs = 20_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const tag = randomBytes(4).toString("hex");
	const out = join(ctx.root, `terminal-${tag}.out`);
	const err = join(ctx.root, `terminal-${tag}.err`);
	const command = `${argv.map(shQuote).join(" ")} >${shQuote(out)} 2>${shQuote(err)}`;
	return new Promise((resolve, reject) => {
		const child = spawn("/usr/bin/script", ["-q", "-e", "-c", command, "/dev/null"], {
			env: unitEnv(ctx.accountHome),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let seen = "";
		let answered = answer === null;
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`terminal command timed out; saw ${JSON.stringify(seen.slice(-300))}`));
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			seen += chunk.toString("utf8");
			if (!answered && answer && seen.includes(answer.after)) {
				answered = true;
				child.stdin.write(`${answer.line}\n`);
			}
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			child.stdin.destroy();
			const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
			resolve({ code, stdout: read(out), stderr: read(err) });
		});
	});
}

const PROBE = [
	"import json",
	"from autonomy.delegation import current_host",
	"from autonomy.allowance import storage",
	"config = current_host().config",
	"print(json.dumps({'config': str(config), 'store': str(storage(config))}))",
].join("\n");

function checkProbe(
	ctx: HostContext,
	context: string,
	result: { code: number | null; stdout: string; stderr: string },
) {
	if (result.code !== 0) throw new Error(`isolation probe failed in ${context}: ${result.stderr.trim().slice(-500)}`);
	const observed = JSON.parse(result.stdout.trim()) as { config: string; store: string };
	if (observed.config !== ctx.config)
		throw new Error(`${context} resolves configuration ${observed.config}, not ${ctx.config}`);
	const [seen, pinned] = [statSync(observed.store), statSync(ctx.store)];
	if (observed.store !== ctx.store || seen.dev !== pinned.dev || seen.ino !== pinned.ino)
		throw new Error(`${context} resolves store ${observed.store}, not the disposable ${ctx.store}`);
}

/**
 * Prove, without side effects, that both contexts the rehearsal uses resolve the disposable configuration and
 * store: the pseudo-terminal context that issues and a transient service like those that launch. With
 * mapping "operator" the private passwd is left out, which must fail.
 */
export async function proveIsolation(ctx: HostContext, mapping: "private" | "operator" = "private"): Promise<void> {
	const probe = [...autonomyArgv(ctx, []).slice(0, -1), ctx.python, "-c", PROBE];
	const wrap = (argv: string[]) => (mapping === "private" ? inAccount(ctx, argv) : argv);
	checkProbe(ctx, "the issuing terminal", await underTerminal(ctx, wrap(probe), null));
	const unit = `band-rehearsal-${ctx.run}-isolation-${mapping}.service`;
	const inside = spawnSync(inUnit(unit, wrap(probe))[0], inUnit(unit, wrap(probe)).slice(1), {
		env: unitEnv(ctx.accountHome),
		encoding: "utf8",
		timeout: 30_000,
	});
	checkProbe(ctx, "a transient service", { code: inside.status, stdout: inside.stdout, stderr: inside.stderr });
	if (mapping === "private") ctx.isolated = true;
}

function requireIsolation(ctx: HostContext) {
	if (!ctx.isolated) throw new Error("the isolation proof has not passed in this process");
}

export type GrantTerms = {
	name: string;
	id: string;
	unit: string;
	actors: Record<string, string[]>;
	starts: number;
	deadlineSeconds?: number;
};

/** Issue a model-free grant in the disposable store with the real `delegation issue`, through a pseudo-terminal. */
export async function issueGrant(ctx: HostContext, terms: GrantTerms): Promise<{ id: string; digest: string }> {
	requireIsolation(ctx);
	const document = {
		kind: "development-delegation.v1",
		delegation_id: terms.id,
		source: "Band host rehearsal",
		expires: Math.floor(Date.now() / 1000) + 3600,
		orchestrator: { name: "band-rehearsal", unit: terms.unit },
		repositories: { repo: { path: ctx.repository, ref: "refs/heads/main" } },
		actors: terms.actors,
		limits: {
			starts: terms.starts,
			deadline_seconds: terms.deadlineSeconds ?? 30,
			writable_bytes: 96 << 20,
			memory_bytes: 416 << 20,
			tasks: 64,
		},
		model: null,
	};
	writeFileSync(join(ctx.config, "delegations", `${terms.name}.json`), `${JSON.stringify(document)}\n`, {
		mode: 0o600,
	});
	ctx.calls.issue += 1;
	const issued = await underTerminal(ctx, inAccount(ctx, autonomyArgv(ctx, ["delegation", "issue", terms.name])), {
		after: "confirm:",
		line: terms.id,
	});
	if (issued.code !== 0) throw new Error(`delegation issue failed: ${issued.stderr.trim().slice(-500)}`);
	const report = issuerReport(ctx, terms.id);
	return { id: terms.id, digest: report.grant_digest as string };
}

export type IssuerDocument = {
	grant_digest: string;
	storage: { path: string; device: number; inode: number };
	closed: string | null;
	starts_left: number;
	starts: Record<string, unknown>[];
};

/** The issuer's report, asked in the account. Every report records the store it names. */
export function issuerReport(ctx: HostContext, id: string, attempt?: string): IssuerDocument {
	requireIsolation(ctx);
	ctx.calls.report += 1;
	const args = ["delegation", "report", id, ...(attempt ? ["--attempt", attempt] : [])];
	const argv = inAccount(ctx, autonomyArgv(ctx, args));
	const result = spawnSync(argv[0], argv.slice(1), {
		env: unitEnv(ctx.accountHome),
		encoding: "utf8",
		timeout: 30_000,
	});
	if (result.status !== 0) throw new Error(`delegation report failed: ${result.stderr.trim().slice(-500)}`);
	const report = JSON.parse(result.stdout) as IssuerDocument;
	ctx.stores.push(report.storage.path);
	return report;
}

/** Revoke a grant in the account, outside any unit. */
export function revokeGrant(ctx: HostContext, id: string): SpawnSyncReturns<string> {
	requireIsolation(ctx);
	const argv = inAccount(ctx, autonomyArgv(ctx, ["delegation", "revoke", id]));
	return spawnSync(argv[0], argv.slice(1), { env: unitEnv(ctx.accountHome), encoding: "utf8", timeout: 30_000 });
}

/** A digest over every worktree file's bytes and every ref: Git status can miss a change to a dirty file. */
export function sourceSnapshot(repository: string, home: string): string {
	const hash = createHash("sha256");
	const walk = (directory: string) => {
		for (const name of readdirSync(directory).sort()) {
			const path = join(directory, name);
			if (path === join(repository, ".git")) continue;
			const info = lstatSync(path);
			if (info.isDirectory()) walk(path);
			else hash.update(`${relative(repository, path)}\0${info.mode}\0`).update(readFileSync(path));
		}
	};
	walk(repository);
	hash.update(
		execFileSync("/usr/bin/git", ["for-each-ref", "--format=%(refname) %(objectname)"], {
			cwd: repository,
			env: gitEnv(home),
			encoding: "utf8",
		}),
	);
	return hash.digest("hex");
}

/** The loaded units of this rehearsal run, and only this run. */
export function rehearsalUnits(run: string): string[] {
	const listed = spawnSync(
		"/usr/bin/systemctl",
		["--user", "--no-pager", "list-units", "--all", "--plain", "--no-legend", `band-rehearsal-${run}-*`],
		{ env: unitEnv("/"), encoding: "utf8", timeout: 10_000 },
	);
	return listed.stdout
		.split("\n")
		.map((line) => line.trim().split(/\s+/)[0])
		.filter((unit) => unit?.startsWith(`band-rehearsal-${run}-`));
}

/** Stop the units of this run only; never a unit of another run. */
export function stopRehearsalUnits(run: string): void {
	for (const unit of rehearsalUnits(run))
		spawnSync("/usr/bin/systemctl", ["--user", "--no-pager", "stop", "--", unit], {
			env: unitEnv("/"),
			timeout: 15_000,
		});
}

/** Whether a unit is still known to the user manager. */
export function unitLoaded(unit: string): boolean {
	const shown = spawnSync(
		"/usr/bin/systemctl",
		["--user", "--no-pager", "show", "-p", "LoadState,ActiveState", "--value", "--", unit],
		{
			env: unitEnv("/"),
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	const [load, active] = shown.stdout.trim().split("\n");
	return load === "loaded" && active !== "inactive";
}

/** The cgroup directory of a running unit. */
export function unitCgroup(unit: string): string | null {
	const shown = spawnSync(
		"/usr/bin/systemctl",
		["--user", "--no-pager", "show", "-p", "ControlGroup", "--value", "--", unit],
		{
			env: unitEnv("/"),
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	const path = shown.stdout.trim();
	return path ? join("/sys/fs/cgroup", path) : null;
}

/** A listing with modification times, to show a directory was left untouched. */
export function treeListing(path: string): string {
	if (!existsSync(path)) return "absent";
	const lines: string[] = [];
	const walk = (directory: string) => {
		for (const name of readdirSync(directory).sort()) {
			const entry = join(directory, name);
			const info = lstatSync(entry, { bigint: true });
			lines.push(`${relative(path, entry)} ${info.mode} ${info.size} ${info.mtimeNs}`);
			if (info.isDirectory()) walk(entry);
		}
	};
	const top = lstatSync(path, { bigint: true });
	lines.push(`. ${top.mode} ${top.mtimeNs}`);
	walk(path);
	return lines.join("\n");
}
