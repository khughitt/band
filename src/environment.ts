import { constants, accessSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What every child receives from the user's environment, besides PATH (docs/attempts.md#environment). */
export const BASE_ALLOW: readonly string[] = [
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LANGUAGE",
	"LC_ALL",
	"LC_CTYPE",
	"LC_MESSAGES",
	"TZ",
	"TERM",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
];

const FORBIDDEN = [/^HOME$/, /^SSH_AUTH_SOCK$/, /^GH_TOKEN$/, /^GITHUB_TOKEN$/, /^TASKS_/, /^CLAUDE/, /^CODEX_/];

/** Credential injection cannot replace identity, authentication pins or scope transport. */
export function assertCredentialEnv(name: string): void {
	if (
		FORBIDDEN.some((re) => re.test(name)) ||
		/^(PATH|GH_CONFIG_DIR|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/.test(name) ||
		/^GIT_CONFIG_/.test(name)
	)
		throw new Error(`credential environment may not use ${name}`);
}

function pick(base: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const n of names) if (base[n] !== undefined) out[n] = base[n] as string;
	return out;
}

/** band's own calls; with a claim, also the identity tasks keys the claim on. */
export function bandEnv(
	base: NodeJS.ProcessEnv,
	claim?: { attemptId: string; runnerPid: number },
): Record<string, string> {
	const env = pick(base, [...BASE_ALLOW, "PATH"]);
	if (claim) {
		env.TASKS_SESSION = `band:${claim.attemptId}`;
		env.TASKS_SESSION_PID = String(claim.runnerPid);
		env.TASKS_OWNER = "band";
	}
	return env;
}

/** band's own calls to Relay: bandEnv plus Relay's state-directory override (docs/attempts.md#quiet-host-holds). */
export function relayEnv(base: NodeJS.ProcessEnv): Record<string, string> {
	return pick(base, [...BASE_ALLOW, "PATH", "RELAY_STATE_DIR"]);
}

export interface WorkEnvOptions {
	base: NodeJS.ProcessEnv;
	shimDir: string;
	ghConfigDir: string;
	passthrough: Record<string, string | true>;
	extra?: Record<string, string>;
}

/** setup, baseline, checks, worker, reviewer: no claim identity, advisory speed bumps (docs/attempts.md#environment). */
export function workEnv(o: WorkEnvOptions): Record<string, string> {
	const env = pick(o.base, [...BASE_ALLOW, "PI_INSTALL_ROOT"]);
	for (const [name, value] of Object.entries({ ...o.passthrough, ...(o.extra ?? {}) })) {
		if (FORBIDDEN.some((re) => re.test(name))) throw new Error(`the work environment may not pass ${name}`);
		if (value === true) {
			if (o.base[name] !== undefined) env[name] = o.base[name] as string;
		} else env[name] = value;
	}
	env.PATH = `${o.shimDir}:${env.PATH ?? o.base.PATH ?? ""}`;
	Object.assign(env, {
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "core.sshCommand",
		GIT_CONFIG_VALUE_0: "false",
		GIT_CONFIG_KEY_1: "credential.helper",
		GIT_CONFIG_VALUE_1: "",
		GH_CONFIG_DIR: o.ghConfigDir,
	});
	return env;
}

/** systemd-run needs the user-manager variables; the command inside the scope does not get them (docs/attempts.md#environment). */
export function insideScope(argv: string[]): string[] {
	return ["env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", ...argv];
}

export function which(name: string, PATH: string): string {
	for (const dir of PATH.split(":")) {
		if (!dir) continue;
		const candidate = join(dir, name);
		try {
			if (statSync(candidate).isFile()) {
				accessSync(candidate, constants.X_OK);
				return candidate;
			}
		} catch {}
	}
	throw new Error(`${name} is not on PATH`);
}

export function shQuote(s: string): string {
	return `'${s.replaceAll("'", "'\\''")}'`;
}

/** A worker may read tasks but never change them; mutations exit 3 (docs/attempts.md#environment). Advisory: the real binary stays reachable. */
export function writeTasksShim(dir: string, realTasks: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "tasks");
	const script = `#!/bin/sh
# band: read-only tasks for a worker; mutations exit 3.
sub=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -C|--color) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done
case "$sub" in
  show|list|ready|search|check|projects|groups|root|where|resolve|doc|tree|tags|next|graph|lanes|claims)
    exec ${shQuote(realTasks)} "$@" ;;
esac
echo "band: tasks $sub is refused; only read-only tasks commands run in a band attempt" >&2
exit 3
`;
	writeFileSync(path, script, { mode: 0o755 });
	return path;
}
