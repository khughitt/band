import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import {
	type Permit,
	type Publication,
	admissionValue,
	artifactHash,
	artifactKey,
	openAdmission,
} from "../admission/index.ts";
import { type ArtifactReviewOptions, artifactReview } from "../artifact-review/index.ts";
import { object, readJson, requireArtifact, sha256 } from "../artifact-review/input.ts";
import { attemptsRoot, openLocked } from "../attempts.ts";
import { loadPolicy } from "../config.ts";
import { bandEnv } from "../environment.ts";
import { requireTrustedReviewDirectory } from "../runtime/review-storage.ts";
import { stopAttemptUnits } from "../scopes.ts";

export const ARTIFACT_REVIEW_USAGE = `band artifact-review submit <request.json>
  band artifact-review inspect <dispatch-key>
  band artifact-review cancel <dispatch-key> <expected-namespace> <expected-binding-digest>
  band artifact-review permit <dispatch-key> <attempt-id> <output-sha256>
  band artifact-review ack <dispatch-key> <source-result.json>`;

export function artifactReviewOptions(policy: string, kindPath: string, env: NodeJS.ProcessEnv): ArtifactReviewOptions {
	const config = loadPolicy(policy).tasks.admission;
	requireArtifact(config, "artifact review requires an initialized admission namespace");
	const store = admissionValue(openAdmission(config, policy, attemptsRoot(env)));
	const kind = readFileSync(kindPath);
	const { name, source, default_lead: defaultLead } = parse(kind.toString("utf8"));
	requireArtifact(
		name === "artifact-review" && source === "flows" && artifactKey(defaultLead),
		"invalid artifact review kind",
	);
	return {
		store,
		kindRev: sha256(kind),
		defaultLead,
		authority(ref) {
			requireArtifact(artifactKey(ref), "invalid authority reference");
			const directory = join(dirname(policy), "artifact-authority");
			requireTrustedReviewDirectory(directory);
			const path = join(directory, `${ref}.json`);
			const stat = lstatSync(path);
			requireArtifact(
				stat.isFile() && stat.uid === process.geteuid?.() && stat.nlink === 1 && (stat.mode & 0o077) === 0,
				"untrusted attended authority",
			);
			return readJson(path);
		},
		async drain(row) {
			const units = await stopAttemptUnits(row.attempt, bandEnv(env));
			// Unit absence during an in-flight spawn is not final drain evidence.
			const attempt = openLocked(join(config.stateRoot, "artifact-attempts"), row.attempt);
			if (!attempt) return { drained: false, units };
			try {
				const confirmed = await stopAttemptUnits(row.attempt, bandEnv(env));
				return { drained: true, units: [...new Set([...units, ...confirmed])].sort() };
			} finally {
				attempt.lock.release();
			}
		},
	};
}

export async function artifactReviewMain(
	argv: string[],
	options: ArtifactReviewOptions,
	signal = new AbortController().signal,
): Promise<{ exitCode: number; output: unknown }> {
	const [command, first, second, third] = argv;
	const review = artifactReview(options);
	try {
		if (command === "submit" && first && argv.length === 2) {
			const output = await review.submit(readJson(first), signal);
			return { exitCode: "stop" in output && output.stop && !output.permit ? 2 : 0, output };
		}
		requireArtifact(artifactKey(first), ARTIFACT_REVIEW_USAGE);
		if (command === "inspect" && argv.length === 2) return { exitCode: 0, output: await review.inspect(first) };
		if (command === "cancel" && artifactKey(second) && artifactHash(third) && argv.length === 4)
			return { exitCode: 0, output: await review.cancel(first, second, third) };
		if (command === "permit" && second && artifactHash(third) && argv.length === 4)
			return { exitCode: 0, output: await review.permit(first, second, third) };
		if (command === "ack" && second && argv.length === 3) {
			const { permit, publication } = object(readJson(second), "source result is missing");
			return { exitCode: 0, output: await review.ack(first, permit as Permit, publication as Publication) };
		}
		throw Error(ARTIFACT_REVIEW_USAGE);
	} catch (error) {
		return { exitCode: 2, output: { status: "refused", detail: (error as Error).message } };
	}
}
