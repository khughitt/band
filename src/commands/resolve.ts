/** `band resolve`: parses its command line and dispatches inspect, reconcile, record and repair to the resolution modules. */
import { constants, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { parseArgs } from "node:util";
import { admissionView, beginAdmissionScan } from "../admission/index.ts";
import { loadPolicy } from "../config.ts";
import type { SourceId } from "../decision.ts";
import { parseObservationInput, recordObservation } from "../external-registration.ts";
import type { Issue } from "../frozen-subject.ts";
import { parseDecision, projectResolution } from "../resolution.ts";
import {
	type ResolveDeps,
	failureExit,
	publicIssues,
	readResolution,
	readResolutions,
	recordDecision,
	repairDecisions,
	resolutionReport,
} from "../resolve.ts";
import { reviewCapacity } from "../sweep.ts";
import { prefixOf } from "../tasks-cli.ts";

export type ResolveMainDeps = ResolveDeps & { reviewCap: number | null; now?: () => number };

const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({ check, detail, attempt });

export async function resolveMain(
	argv: string[],
	dependencies: ResolveMainDeps,
): Promise<{ exitCode: 0 | 1 | 2; output: unknown }> {
	let parsed: ReturnType<typeof parseArgs<{ options: { action: { type: "string" } }; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: argv, allowPositionals: true, options: { action: { type: "string" } } });
	} catch {
		return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
	}
	const d = { ...dependencies, action: parsed.values.action ?? dependencies.action };
	const [command, target, ...extra] = parsed.positionals;
	if (
		!target ||
		target.startsWith("-") ||
		extra.length ||
		!["inspect", "reconcile", "record", "repair"].includes(command)
	)
		return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
	if (command === "record") {
		if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target))
			return { exitCode: 2, output: { issues: [{ check: "resolve-input-invalid" }] } };
		let value: unknown;
		try {
			value = readRecord(target);
		} catch (error) {
			return {
				exitCode: error instanceof SyntaxError ? 2 : 1,
				output: {
					issues: [{ check: error instanceof SyntaxError ? "resolve-input-invalid" : "resolve-input-unavailable" }],
				},
			};
		}
		const decision = parseDecision(value);
		if (value && typeof value === "object" && Object.hasOwn(value, "operation")) {
			const observation = parseObservationInput(value);
			if (!observation.ok) return { exitCode: 2, output: { issues: publicIssues(observation.issues) } };
			const result = await recordObservation(observation.value, d, () => readResolution(observation.value.source, d));
			return result.ok
				? { exitCode: 0, output: result.value }
				: {
						exitCode: failureExit(result.issues),
						output: { issues: publicIssues(result.issues) },
					};
		}
		if (!decision.ok) return { exitCode: 2, output: { issues: publicIssues(decision.issues) } };
		return recordDecision(decision.value, d);
	}
	let source: SourceId;
	try {
		source = { kind: "tasks", project: prefixOf(target), ref: target };
		if (!/^[a-z][a-z0-9-]*-[a-f0-9]{6}$/.test(target)) throw new Error("invalid task id");
	} catch {
		return { exitCode: 2, output: { issues: [{ check: "resolve-source-invalid" }] } };
	}
	if (command === "repair") return repairDecisions(source, d);
	const policyPath = d.retryConfig?.policyPath;
	const config = policyPath && existsSync(policyPath) ? loadPolicy(policyPath).tasks.admission : null;
	const scan = beginAdmissionScan(config, policyPath ?? "", d.attemptsRoot);
	const input = await readResolution(source, d);
	const resolutions = await readResolutions(input.store, d, [projectResolution(input)]);
	const storeIssues = input.store.storeError ? [issue("attempt-store-unreadable", "attempt store unreadable")] : [];
	for (const a of input.store.attempts)
		if (!a.ok) storeIssues.push(issue("read-error", "attempt history unavailable", a.id));
	const review = reviewCapacity({ resolutions, storeIssues, cap: d.reviewCap });
	const admission = admissionView(scan, input.store, review);
	const report = {
		...resolutionReport(input, reviewCapacity({ resolutions, storeIssues, cap: d.reviewCap, admission }), {
			admission,
			nowMs: (d.now ?? Date.now)(),
		}),
		admission,
	};
	return {
		exitCode:
			report.resolution.issues.some(
				(i) =>
					i.check !== "accepted-awaiting-integration" &&
					(i.check !== "note-history-unknown" || report.resolution.attempts.length > 0),
			) ||
			report.resolution.evidence.some((e) => e.issues.length) ||
			storeIssues.length
				? 1
				: 0,
		output: report,
	};
}

function readRecord(path: string): unknown {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new SyntaxError("record must be a regular file");
		const bytes = Buffer.alloc(1024 * 1024 + 1);
		let size = 0;
		while (size < bytes.length) {
			const n = readSync(fd, bytes, size, bytes.length - size, null);
			if (n === 0) break;
			size += n;
		}
		if (size > 1024 * 1024) throw new SyntaxError("record exceeds 1 MiB");
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
		} catch {
			throw new SyntaxError("record is not UTF8");
		}
		return JSON.parse(text);
	} finally {
		closeSync(fd);
	}
}
