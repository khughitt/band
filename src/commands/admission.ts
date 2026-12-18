import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { admissionValue, evidenceDigest, initAdmission } from "../admission/index.ts";
import { readAttemptSummaries } from "../attempts.ts";
import { loadPolicy } from "../config.ts";
import { type ResolveDeps, readResolutions } from "../resolution/index.ts";
import { reviewCapacity } from "../sweep.ts";

/** Bootstrap only on an explicitly quiesced, verified local history. Never reconstruct a pinned namespace. */
export async function initializeSupervised(policyPath: string, d: ResolveDeps) {
	const policy = loadPolicy(policyPath, { bootstrap: true });
	const config = policy.tasks.admission;
	if (!config) throw Error("admission-unconfigured: configure dispatch.admission and review_cap first");
	if (config.stateRoot !== dirname(d.attemptsRoot) || d.attemptsRoot !== join(config.stateRoot, "attempts"))
		throw Error("admission-root: policy and attempt store differ");
	if (!existsSync(d.attemptsRoot)) {
		if (config.namespace || existsSync(join(config.stateRoot, "admission")))
			throw Error("admission-history: restore the existing attempt store");
		let ancestor = config.stateRoot;
		while (!existsSync(ancestor)) ancestor = dirname(ancestor);
		if (realpathSync(ancestor) !== ancestor) throw Error("admission-root: state parent must be canonical");
		mkdirSync(d.attemptsRoot, { recursive: true, mode: 0o700 });
	}
	if (realpathSync(d.attemptsRoot) !== d.attemptsRoot)
		throw Error("admission-root: canonical state and attempts paths required");
	const history = readAttemptSummaries(d.attemptsRoot);
	const directoryIds = readdirSync(d.attemptsRoot, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.sort();
	if (
		history.storeError ||
		history.attempts.some((a) => !a.ok || a.summary.tornTail || !a.summary.ended) ||
		directoryIds.length !== history.attempts.length
	)
		throw Error("admission-history: recover unfinished or unverifiable attempts before cutover");
	const resolutions = await readResolutions(history, d);
	const review = reviewCapacity({ resolutions, storeIssues: [], cap: config.reviewCap });
	if (review.lower_bound) throw Error("admission-history: opening review occupancy unknown");
	const attempts = history.attempts.flatMap((a) =>
		a.ok ? [{ id: a.summary.id, count: a.events.length, digest: evidenceDigest(a.events) }] : [],
	);
	const digest = evidenceDigest(attempts);
	if (evidenceDigest(readAttemptSummaries(d.attemptsRoot)) !== evidenceDigest(history))
		throw Error("admission-stale: attempt history moved during bootstrap");
	return {
		namespace: admissionValue(
			initAdmission(config, policyPath, d.attemptsRoot, {
				history: { record: "opening-attempt-history", digest },
				attempts,
				reviewIds: review.attempts,
			}),
		),
		reviewIds: review.attempts,
	};
}
