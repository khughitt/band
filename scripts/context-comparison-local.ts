/** A Bubblewrap spawner that gives each local-model trial actor only its own mounts and route. */
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Spawner, plainSpawner } from "../src/scopes.ts";
import { type ActorRoute, type ActorRoutes, actorProxy } from "./context-comparison/socket.ts";

/** The fake key a local fixture reviewer must present; it opens nothing outside the loopback fixture. */
export const LOOPBACK_TEST_KEY = "band-context-rehearsal-fake";

const actorEnv = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"TZ",
	"TERM",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"GH_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_INSTALL_ROOT",
	"PI_OFFLINE",
	"PYTHONDONTWRITEBYTECODE",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"GIT_CONFIG_KEY_1",
	"GIT_CONFIG_VALUE_1",
];
/** Give each actor only its own mounts and, for model roles, one fixed network route. */
export function privateLocalSpawner(i: {
	writable: string[];
	readonly: string[];
	reviewerCert?: string;
	project?: string;
	actorHome?: string;
	attemptsRoot?: string;
	routes?: ActorRoutes;
	qualificationRoute?: ActorRoute;
}): Spawner {
	const mounts = [
		...i.writable.map((path) => ({ path, flag: "--bind" })),
		...i.readonly.map((path) => ({ path, flag: "--ro-bind" })),
	];
	if (mounts.some(({ path }) => !isAbsolute(path) || path === "/" || resolve(path) !== path))
		throw Error("local actor mounts must be explicit non-root paths");
	return (spec) => {
		const env: Record<string, string> = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		for (const name of actorEnv) if (spec.env[name] !== undefined) env[name] = spec.env[name];
		const review = spec.unit.includes("-review-");
		const worker = spec.unit.includes("-worker-");
		const route = review ? i.routes?.reviewer : worker ? i.routes?.worker : i.qualificationRoute;
		const runtime: string[] = [];
		if (i.actorHome) {
			const home = join(i.actorHome, review ? "review" : worker ? "worker" : "tools");
			mkdirSync(home, { mode: 0o700, recursive: true });
			env.HOME = home;
			for (const [name, location] of Object.entries({
				XDG_CONFIG_HOME: "config",
				XDG_DATA_HOME: "data",
				XDG_STATE_HOME: "state",
				XDG_CACHE_HOME: "cache",
				GH_CONFIG_DIR: "gh",
			}))
				env[name] = join(home, location);
			runtime.push("--bind", home, home);
		}
		if (i.attemptsRoot) {
			const isRuntimePath = (name: string, kind: string) =>
				resolve(name) === name && dirname(name).startsWith(`${i.attemptsRoot}/`) && name.endsWith(`/${kind}`);
			const shim = env.PATH?.split(":")[0];
			if (shim && isRuntimePath(shim, "shim")) runtime.push("--ro-bind", shim, shim);
			if (worker || review) {
				const agent = env.PI_CODING_AGENT_DIR;
				const sessions = spec.argv[spec.argv.indexOf("--session-dir") + 1];
				if (
					!agent ||
					!isRuntimePath(agent, review ? "review-agent" : "agent") ||
					!sessions ||
					!isRuntimePath(sessions, review ? "sessions/review" : "sessions/worker")
				)
					throw Error("actor runtime paths escape its attempt");
				runtime.push("--bind", agent, agent, "--bind", sessions, sessions);
			}
		}
		if (review) {
			if (spec.env.FAKE_KEY !== LOOPBACK_TEST_KEY || !i.reviewerCert)
				throw Error("local fixture reviewer requires its fake key");
			env.FAKE_KEY = LOOPBACK_TEST_KEY;
			env.NODE_EXTRA_CA_CERTS = i.reviewerCert;
		}
		const gitfile = i.project && dirname(spec.cwd) === join(i.project, ".worktrees") ? join(spec.cwd, ".git") : null;
		return plainSpawner({
			...spec,
			env,
			argv: [
				"/usr/bin/bwrap",
				"--unshare-user",
				"--unshare-pid",
				"--unshare-net",
				"--die-with-parent",
				"--dev",
				"/dev",
				"--tmpfs",
				"/tmp",
				"--ro-bind",
				"/usr",
				"/usr",
				"--symlink",
				"usr/bin",
				"/bin",
				"--symlink",
				"usr/lib",
				"/lib",
				"--symlink",
				"usr/lib",
				"/lib64",
				"--ro-bind-try",
				"/etc/ld.so.cache",
				"/etc/ld.so.cache",
				...mounts.flatMap(({ path, flag }) => [flag, path, path]),
				...(gitfile ? ["--ro-bind", gitfile, gitfile] : []),
				...runtime,
				...(route ? ["--ro-bind", route.path, "/pair-route.sock"] : []),
				"--chdir",
				spec.cwd,
				"--",
				...(route ? ["/usr/bin/node", "--input-type=module", "-e", actorProxy, "--", String(route.port)] : []),
				...spec.argv,
			],
		});
	};
}
