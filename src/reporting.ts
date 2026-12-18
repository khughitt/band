/** The terminal reporting every attempt ending shares: report, write to the task, sweep, then the final or unfinished report. */
import { writeFileSync } from "node:fs";
import type { Attempt } from "./attempts.ts";
import { setState } from "./attempts.ts";
import { userFileChanges } from "./recovery.ts";
import { renderReport } from "./report.ts";
import type { Resolution } from "./resolution/index.ts";

/** A failure's message, with every cause of an AggregateError. */
export const messageOf = (error: unknown): string =>
	error instanceof AggregateError
		? `${error.message}: ${error.errors.map(messageOf).join("; ")}`
		: String((error as Error)?.message ?? error);

/** Reported: the final report is written. Unfinished: recovery finishes it, exit 4 after a failed task write, else 5. */
export type TerminalReport = { ok: true } | { ok: false; exitCode: 4 | 5; detail: string };

/**
 * Writes an "unfinished" report first, then the task's note and park, then sweeps the attempt's units (always, so
 * recovery owns an unresolved record rather than live children). Any failure, including a failure to record one,
 * leaves the report unfinished; otherwise the final report names `ended`. The caller writes the `ended` event.
 */
export async function reportTerminalAttempt(i: {
	attempt: Attempt;
	reportPath: string;
	ended: string;
	/** What the report shows of the attempt's resolution and source, when the caller read them. */
	resolution?: Resolution;
	sourceStatus?: string;
	/** Writes the terminal note, then the park, to the task. */
	writeTask: () => Promise<void>;
	stopUnits: () => Promise<unknown>;
}): Promise<TerminalReport> {
	const a = i.attempt;
	const report = (ended: string) => {
		const events = a.log.read().events;
		writeFileSync(
			i.reportPath,
			renderReport(events, {
				userFileChanges: userFileChanges(events),
				ended,
				...(i.resolution ? { resolution: i.resolution } : {}),
				...(i.sourceStatus !== undefined ? { sourceStatus: i.sourceStatus } : {}),
				attemptId: a.id,
				attemptDir: a.dir,
			}),
		);
	};
	setState(a, "reporting");
	report("unfinished (reporting pending; recovery finishes it)");
	let writeError: unknown;
	const failures: unknown[] = [];
	try {
		await i.writeTask();
	} catch (error) {
		writeError = error;
		failures.push(error);
	}
	try {
		await i.stopUnits();
	} catch (error) {
		failures.push(error);
		try {
			a.log.append("cleanup-failed", { detail: messageOf(error) });
		} catch (logError) {
			failures.push(logError);
		}
	}
	if (failures.length) {
		try {
			a.log.append("error", { message: failures.map(messageOf).join("; ") });
		} catch (logError) {
			failures.push(logError);
		}
		try {
			report(
				writeError
					? "unfinished (a write to the task failed; recovery finishes it)"
					: "unfinished (scope cleanup failed; recovery finishes it)",
			);
		} catch (reportError) {
			failures.push(reportError);
		}
		return { ok: false, exitCode: writeError ? 4 : 5, detail: failures.map(messageOf).join("; ") };
	}
	report(i.ended);
	return { ok: true };
}
