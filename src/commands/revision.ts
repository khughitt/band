/** Attended `band resume <attempt>` and `band cancel <attempt>` commands for document-revision/1 attempts. */
import { relayEnv } from "../environment.ts";
import { heldDetail, relayLauncher, reportOf } from "../quiet-host.ts";
import { type RevisionCommandContext, cancelRevisionAttempt, resumeAttempt } from "../revision-lifecycle.ts";

export const REVISION_USAGE = `  band resume <attempt-id>
  band cancel <attempt-id>`;

const ATTEMPT_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** One quiet-host launch spans the whole resume: its claim reacquisition and round 2 (docs/attempts.md#quiet-host-holds). */
export async function revisionResumeMain(
	args: string[],
	ctx: RevisionCommandContext,
): Promise<{ exitCode: number; output: unknown }> {
	if (args.length !== 1 || !ATTEMPT_ID.test(args[0])) {
		return { exitCode: 2, output: { status: "refused", check: "invalid-input", detail: REVISION_USAGE.trim() } };
	}
	const attemptId = args[0];
	const launcher =
		ctx.runDeps?.launch ??
		relayLauncher({ relayBin: ctx.runDeps?.relayBin ?? null, env: relayEnv(ctx.env), pid: process.pid });
	const launch = await launcher.enter(`band resume ${attemptId}`);
	if (launch.state === "held")
		return { exitCode: 7, output: { attemptId, status: "held", detail: heldDetail(launch) } };
	if (launch.state === "refused")
		return { exitCode: 2, output: { attemptId, status: "refused", check: "quiet-host", detail: launch.code } };
	if (launch.state === "cancelled")
		return {
			exitCode: 130,
			output: { attemptId, status: "cancelled", detail: "quiet-host: cancelled during launch admission" },
		};
	let leave: string | undefined;
	let result: { exitCode: number; output: unknown };
	try {
		result = await resumeAttempt(attemptId, ctx);
	} finally {
		leave = await launcher.leave(launch.id);
	}
	return { ...result, output: { ...(result.output as object), launch: reportOf(launch, leave) } };
}

export async function revisionCancelMain(
	args: string[],
	ctx: RevisionCommandContext,
): Promise<{ exitCode: number; output: unknown }> {
	if (args.length !== 1 || !ATTEMPT_ID.test(args[0])) {
		return { exitCode: 2, output: { status: "refused", check: "invalid-input", detail: REVISION_USAGE.trim() } };
	}
	return cancelRevisionAttempt(args[0], ctx);
}
