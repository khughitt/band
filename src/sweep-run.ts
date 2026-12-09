// src/sweep-run.ts
import { join } from "node:path";
import { projectSnapshot } from "./adapters/tasks/snapshot.ts";
import { admissionView, beginAdmissionScan } from "./admission/index.ts";
import { readAttemptSummaries } from "./attempts.ts";
import { loadPolicy, loadTaskKinds } from "./config.ts";
import { bandEnv } from "./environment.ts";
import { type Resolution, projectResolution } from "./resolution.ts";
import { readResolution, readResolutions } from "./resolve.ts";
import { type ProjectSnapshot, type SweepReport, buildReport, exitStatus, reviewCapacity } from "./sweep.ts";
import { TasksCli, runCommand } from "./tasks-cli.ts";

export class SweepUsageError extends Error {}

export interface SweepDeps {
	env: NodeJS.ProcessEnv;
	tasksBin: string;
	bandRoot: string;
	attemptsRoot: string;
	trialsDir: string | null;
	now: () => Date;
}

/** docs/sweep.md: read-only. Every read failure is reported; none is guessed. */
export async function runSweep(
	o: { policyPath: string; projects: string[] },
	d: SweepDeps,
): Promise<{ report: SweepReport; exitCode: 0 | 1 }> {
	const policy = loadPolicy(o.policyPath);
	const outside = o.projects.filter((p) => !policy.tasks.projects.includes(p));
	if (outside.length) throw new SweepUsageError(`not in the policy's projects: ${outside.join(", ")}`);
	const prefixes = [...new Set(o.projects.length ? o.projects : policy.tasks.projects)];
	const kinds = loadTaskKinds(join(d.bandRoot, "kinds"));
	const env = bandEnv(d.env);
	const run = runCommand(env);
	const now = d.now();
	const scan = beginAdmissionScan(policy.tasks.admission, o.policyPath, d.attemptsRoot);
	const store = readAttemptSummaries(d.attemptsRoot);
	// Used only to resolve registered roots; no record is read from band's own checkout.
	const bandTasks = new TasksCli({ bin: d.tasksBin, cwd: d.bandRoot, env });
	await bandTasks.assertNoFetch();
	const projects: ProjectSnapshot[] = [];
	for (const prefix of prefixes) {
		let root: string;
		try {
			root = await bandTasks.projectRoot(prefix);
		} catch (error) {
			projects.push({
				prefix,
				root: "",
				notOptedIn: null,
				ready: {},
				haltIds: null,
				projectRefusal: null,
				projectCheckError: null,
				optedIn: [],
				policy: policy.tasks,
				errors: [(error as Error).message],
			});
			continue;
		}
		projects.push(
			await projectSnapshot({
				prefix,
				root,
				kinds,
				policy: policy.tasks,
				tasks: new TasksCli({ bin: d.tasksBin, cwd: root, env }),
				run,
				trialsDir: d.trialsDir,
				now,
				attemptsRoot: d.attemptsRoot,
			}),
		);
	}
	const perKind = projects.flatMap((p) => p.optedIn.flatMap((o) => (o.resolution ? [o.resolution] : [])));
	const resolutions = await readResolutions(
		store,
		{ attemptsRoot: d.attemptsRoot, tasksBin: d.tasksBin, env, callerCwd: d.bandRoot, run, action: null },
		perKind,
	);
	// Capacity uses one resolution per source. The report accounts for every read.
	const errors = new Map<string, { scope: string; detail: string }>();
	for (const r of new Set([...perKind, ...resolutions])) {
		for (const x of r.issues) {
			// A failed destination or branch inventory read leaves the task's Git inspection incomplete.
			const unreadableGit = x.check === "integration-unavailable" && x.attempt === null;
			if (unreadableGit || ["source-unavailable", "source-unsupported", "request-input-unreadable"].includes(x.check)) {
				const error = { scope: `task ${r.source.ref}`, detail: x.detail };
				errors.set(JSON.stringify(error), error);
			}
		}
	}
	const head = await run("git", ["-C", d.bandRoot, "rev-parse", "HEAD"], d.bandRoot);
	const version = await run(d.tasksBin, ["--version"], d.bandRoot);
	const admission = admissionView(
		scan,
		store,
		reviewCapacity({
			resolutions,
			cap: policy.tasks.reviewCap,
			storeIssues:
				store.storeError || store.attempts.some((a) => !a.ok)
					? [{ check: "read-error", detail: "attempt history unavailable", attempt: null }]
					: [],
		}),
	);
	const report = buildReport({
		admission,
		meta: {
			at: now.toISOString(),
			band_commit: head.code === 0 ? head.out.trim() : null,
			tasks_version: version.code === 0 ? version.out.trim() : null,
			policy_digest: policy.digest,
			attempts_root: d.attemptsRoot,
			kinds: kinds.map((k) => k.name),
			projects: prefixes,
		},
		projects,
		store,
		resolutions,
		cap: policy.tasks.reviewCap,
		errors: [...errors.values()],
	});
	return { report, exitCode: exitStatus(report) };
}
