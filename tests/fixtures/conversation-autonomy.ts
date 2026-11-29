// Stands in for `autonomy run`: allocates a run, reports it on fd 3, launches the actor on this process's stdio with the
// envelope's environment, then publishes a disposition. Reads its controls from the directory holding this launcher.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export function runFixtureAutonomy(): void {
	const control = dirname(process.argv[1]);
	const { modelUrl, disposition } = JSON.parse(readFileSync(join(control, "control.json"), "utf8"));
	const args = process.argv.slice(2);
	const count = existsSync(join(control, "count")) ? Number(readFileSync(join(control, "count"), "utf8")) + 1 : 1;
	writeFileSync(join(control, "count"), String(count));
	writeFileSync(join(control, `args-${count}.json`), JSON.stringify(args));
	if (disposition === "refused") process.exit(2);
	if (disposition === "dies") process.exit(143);
	const run = String(count).padStart(32, "0");
	const runDir = join(control, "runs", run);
	const scratch = join(control, "scratch", run);
	const endpoint = join(control, `endpoint-${run}`);
	for (const path of [runDir, join(scratch, "home")]) mkdirSync(path, { recursive: true, mode: 0o700 });
	const report = (line: unknown) => writeSync(3, `${JSON.stringify(line)}\n`);
	report({ run, run_dir: runDir, scratch });
	const actor = args.slice(args.indexOf("--") + 1);
	const child = spawn(actor[0], actor.slice(1), {
		cwd: scratch,
		env: {
			PATH: "/usr/bin",
			HOME: join(scratch, "home"),
			LANG: "C.UTF-8",
			VERIFIABLY_SCRATCH: scratch,
			VERIFIABLY_ENDPOINT: endpoint,
			VERIFIABLY_MODEL_URL: modelUrl,
		},
		stdio: [0, 1, 2],
	});
	child.once("close", () => {
		const exit = { clean: 0, quarantined: 3, unwired: 4 }[disposition as string];
		if (disposition === "lost") process.kill(process.pid, "SIGKILL");
		writeFileSync(join(runDir, "disposition.json"), JSON.stringify({ version: 1, run, disposition }));
		report({ run, disposition, exit });
		process.exit(exit);
	});
}
