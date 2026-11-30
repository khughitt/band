/** Validate the recorded host grant and own the outer namespace and canary until teardown. */
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { sha256 } from "../local-proof.ts";

const gatePath = "lore/docs/notes/2026-11-29-band-worker-context-local-host-card.md";
const [cardFile, expected, decision] = process.argv.slice(2);
if (!cardFile || !expected || !decision || process.argv.length !== 5) throw Error("usage: launch CARD SHA256 DECISION");
const bytes = readFileSync(cardFile);
if (sha256(bytes) !== expected) throw Error("run card differs from requested bytes");
const card = JSON.parse(bytes.toString()) as {
	band: { root: string };
	lore: { root: string };
	tasks: { path: string };
	recordsRoot: string;
	outsideCanaryPort: number;
	store: string;
	modelView: string;
};
const home = process.env.HOME;
if (!home) throw Error("operator needs the registered tasks environment");
const hostEnv: Record<string, string> = { HOME: home, PATH: "/usr/bin" };
for (const key of ["USER", "XDG_CONFIG_HOME", "XDG_STATE_HOME"])
	if (process.env[key] !== undefined) hostEnv[key] = process.env[key] as string;
const output = execFileSync(card.tasks.path, ["show", "lore-4b5fd0", "--json"], {
	cwd: card.lore.root,
	env: hostEnv,
	encoding: "utf8",
	timeout: 10_000,
});
const task = JSON.parse(output) as {
	decisions: {
		id: string;
		state: string;
		subject: { repo: string; path: string; commit: string };
		resolution: { id: string; data: { outcome: string; source: string } } | null;
	}[];
};
const grant = task.decisions.find((entry) => entry.id === decision);
if (
	grant?.state !== "resolved" ||
	grant.subject.repo !== "records" ||
	grant.subject.path !== gatePath ||
	!/^[a-f0-9]{40}$/.test(grant.subject.commit) ||
	grant.resolution?.data.outcome !== "accept" ||
	grant.resolution.data.source !== "direct"
)
	throw Error("no accepted local host grant for this card");
const approved = execFileSync("/usr/bin/git", ["show", `${grant.subject.commit}:${gatePath}`], {
	cwd: card.recordsRoot,
	env: hostEnv,
	encoding: "utf8",
	timeout: 10_000,
});
if (!approved.split("\n").includes(`Card SHA-256: ${expected}`))
	throw Error("host grant names a different card digest");

const port = card.outsideCanaryPort;
if (!Number.isInteger(port) || port !== 25179) throw Error("unexpected outside canary port");
const parent = realpathSync(dirname(card.store));
const bandRoot = realpathSync(card.band.root);
const outside = createServer((_req, res) => res.end("band-owned-outside-canary"));
await new Promise<void>((resolve, reject) => {
	outside.once("error", reject);
	outside.listen(port, "127.0.0.1", resolve);
});
try {
	const canary = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
	if ((await canary.text()) !== "band-owned-outside-canary") throw Error("host canary failed");
	const devices = ["/dev/nvidia0", "/dev/nvidiactl", "/dev/nvidia-uvm"];
	const child = spawn(
		"/usr/bin/timeout",
		[
			"--signal=TERM",
			"--kill-after=5s",
			"1195s",
			"/usr/bin/bwrap",
			"--unshare-user",
			"--unshare-net",
			"--unshare-pid",
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			"--proc",
			"/proc",
			"--dev",
			"/dev",
			"--tmpfs",
			"/tmp",
			...devices.flatMap((p) => ["--dev-bind", p, p]),
			"--bind",
			parent,
			parent,
			"--ro-bind",
			card.modelView,
			card.modelView,
			"--chdir",
			bandRoot,
			"--",
			"/usr/bin/node",
			join(bandRoot, "scripts/context-comparison/live-run.ts"),
			realpathSync(cardFile),
			expected,
			grant.resolution.id,
		],
		{ env: { PATH: "/usr/bin" }, stdio: ["ignore", "inherit", "inherit"] },
	);
	const stop = () => child.kill("SIGTERM");
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const status = await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => resolve(code ?? 1));
		});
		process.exitCode = status;
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
} finally {
	outside.closeAllConnections();
	await new Promise<void>((resolve) => outside.close(() => resolve()));
}
