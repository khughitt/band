// The installed effort helper's private tasks command. Its children share the helper's process group.
import { spawnSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { bandEnv } from "../../environment.ts";
import { EventLog } from "../../events.ts";
import { NO_FETCH, type TaskShow } from "../../tasks-cli.ts";
import { assignmentClaimCheckPath, verifyTaskClaim } from "./claim.ts";

import { beginSourceWrite } from "./notes.ts";

const task = /^[a-z][a-z0-9]*-[0-9a-f]{6}$/;
const project = /^[a-z][a-z0-9]*$/;
const note = /^effort: [a-z0-9-]+ — unit [a-z][a-z0-9]*-[0-9a-f]{6} — assigned (medium|high)$/;

async function main(argv: string[]): Promise<number> {
	const [bin, reviewed, attemptId, logPath, path, ...args] = argv;
	const runnerPid = Number(process.env.TASKS_SESSION_PID);
	if (
		!isAbsolute(bin) ||
		!isAbsolute(logPath) ||
		!task.test(reviewed) ||
		!attemptId ||
		process.env.TASKS_SESSION !== `band:${attemptId}` ||
		!Number.isSafeInteger(runnerPid) ||
		runnerPid <= 0
	)
		throw new Error("invalid controller configuration");

	const env = bandEnv({ ...process.env, PATH: path }, { attemptId, runnerPid });
	const read = (args: string[]) => {
		const result = spawnSync(bin, args, {
			env,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			timeout: 10_000,
			killSignal: "SIGKILL",
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`tasks ${args[0]}: ${result.stderr.trim() || `exit ${result.status}`}`);
		return JSON.parse(result.stdout);
	};
	const forward = (args: string[]) => {
		const result = spawnSync(bin, args, { env, stdio: "inherit" });
		if (result.error) throw result.error;
		return result.status ?? 1;
	};
	const [command, id, arg] = args;
	if (args.length === 3 && arg === "--json") {
		if (command === "resolve" && (project.test(id) || task.test(id))) return forward(args);
		if (command === "show" && task.test(id)) return forward(["show", NO_FETCH, id, "--json"]);
	}
	if (command !== "note" || args.length !== 4 || args[3] !== "--json" || !task.test(id) || !note.test(arg))
		throw new Error("refused command or assignment note");
	if (id !== reviewed) {
		if (id.slice(-6) !== reviewed.slice(-6)) throw new Error("assignment note target is outside the reviewed task");
		const resolution = read(["resolve", reviewed, "--json"]);
		const [row] = resolution.results;
		if (
			resolution.warnings?.length ||
			resolution.results.length !== 1 ||
			row?.input !== reviewed ||
			row.status !== "resolved" ||
			row.id !== id
		)
			throw new Error("assignment note target is outside the reviewed task");
	}

	const log = new EventLog(logPath);
	const checking = assignmentClaimCheckPath(log);
	writeFileSync(checking, "", { flag: "wx", mode: 0o600 });
	await verifyTaskClaim({
		read: async () => {
			const show = read(["show", NO_FETCH, id, "--json"]);
			if (show.task?.id !== id) throw new Error("unexpected task identity in claim response");
			return { task: show.task, claim: show.claim ?? null, park: show.park ?? null } as TaskShow;
		},
		attemptId,
		taskId: reviewed,
		canonicalTaskId: id,
		log,
		write: "note",
	});
	const ordinal = beginSourceWrite(log, id, { kind: "note", text: arg });
	unlinkSync(checking);
	if (ordinal === null) return forward(args);
	const reply = read(args);
	if (reply.id !== id || !Array.isArray(reply.warnings) || reply.warnings.length)
		throw Error("effort note publication unconfirmed");
	log.append("reported", { ordinal, ref: id, write: "note", text: arg });
	console.log(JSON.stringify(reply));
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`band effort adapter: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 2;
}
