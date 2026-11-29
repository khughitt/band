import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const active = new Set<{ child: ReturnType<typeof spawn>; closed: Promise<void> }>();
async function stopAll(signal: NodeJS.Signals) {
	for (const entry of active) entry.child.kill("SIGTERM");
	await Promise.all([...active].map((entry) => entry.closed));
	process.kill(process.pid, signal);
}
const term = () => {
	void stopAll("SIGTERM");
};
const interrupt = () => {
	void stopAll("SIGINT");
};

/** Each reply is a barrier: the child retains its locks until the next explicit command. */
export function attemptProcess(env: Record<string, string>) {
	const child = spawn(process.execPath, [fileURLToPath(new URL("../fixtures/attempt-locks.ts", import.meta.url))], {
		env: {
			PATH: env.PATH,
			HOME: env.HOME,
			USER: "fixture",
			XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
			XDG_STATE_HOME: env.XDG_STATE_HOME,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.on("data", (b) => {
		stderr += b;
	});
	if (active.size === 0) {
		process.once("SIGTERM", term);
		process.once("SIGINT", interrupt);
	}
	const entry = { child, closed };
	active.add(entry);
	return {
		async call(command: object): Promise<unknown> {
			return new Promise((resolve, reject) => {
				const timeout = setTimeout(() => {
					child.kill("SIGKILL");
					reject(new Error(`fixture timeout: ${stderr}`));
				}, 10000);
				const onClose = () => {
					clearTimeout(timeout);
					reject(new Error(`fixture exited: ${stderr}`));
				};
				child.once("close", onClose);
				lines.once("line", (line) => {
					clearTimeout(timeout);
					child.off("close", onClose);
					const reply = JSON.parse(line);
					if (reply.error) reject(new Error(reply.error));
					else resolve(reply.result);
				});
				child.stdin.write(`${JSON.stringify(command)}\n`);
			});
		},
		async crash() {
			child.kill("SIGKILL");
			await closed;
		},
		async stop() {
			child.stdin.end();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			await closed;
			lines.close();
			active.delete(entry);
			if (active.size === 0) {
				process.off("SIGTERM", term);
				process.off("SIGINT", interrupt);
			}
		},
	};
}
