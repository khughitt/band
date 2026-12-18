/** Verifies the frozen evidence an attempt retained for one subject: its manifest, Git refs, sealed document or terminal log prefix, and the review and checks bound to it. */
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import type { SourceId } from "../decision.ts";
import { ownedBytes, readDocument } from "../document.ts";
import type { BandEvent } from "../events.ts";
import { parseReview } from "../findings.ts";
import type { Issue, Subject } from "../frozen-subject.ts";
import { canonicalJson } from "../request.ts";
import { projectRounds } from "../revision/projection/index.ts";
import type { Run } from "../tasks-cli.ts";
import { type FrozenEvidence, terminalSubject } from "./resolution.ts";

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({ check, detail, attempt });
/** Git flags that keep a read from fetching, locking, replacing objects or running a monitor. */
export const flags = ["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false"];

/** Reads frozen evidence only; never captures a current checkout or reconstructs an old review. */
export async function frozenEvidence(
	subject: Subject,
	events: BandEvent[],
	root: string,
	source: SourceId,
	d: { attemptsRoot: string; run: Run },
): Promise<FrozenEvidence> {
	const out: FrozenEvidence = {
		subject,
		paths: [],
		findings: [],
		unverified: [],
		reviewBound: false,
		checks: [],
		issues: [],
	};
	const dir = join(d.attemptsRoot, subject.attempt);
	const git = async (...args: string[]) => {
		const result = await d.run("git", [...flags, ...args], root);
		if (result.code !== 0) throw new Error(`Git ${args[0]} could not verify retained evidence`);
		return result.out;
	};
	try {
		if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(subject.attempt)) throw new Error("invalid attempt identity");
		if (subject.kind === "git") {
			const artifact = events.filter((e) => e.type === "artifact" && same(e.subject, subject)).at(-1);
			if (
				!artifact ||
				typeof artifact.manifestPath !== "string" ||
				!/^artifact-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/.test(
					basename(artifact.manifestPath),
				)
			)
				throw new Error("frozen manifest locator unavailable");
			const bytes = ownedBytes(join(dir, basename(artifact.manifestPath)), dir);
			let parsedManifest: unknown;
			try {
				parsedManifest = JSON.parse(bytes.toString("utf8"));
			} catch {
				throw new Error("frozen manifest is not valid JSON");
			}
			if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest))
				throw new Error("manifest must be an object");
			const manifest = parsedManifest as Record<string, unknown>;
			if (
				!manifest ||
				!same(Object.keys(manifest).sort(), ["paths", "retainedRefs", "schema", "subject"]) ||
				manifest.schema !== 1 ||
				!same(manifest.subject, subject) ||
				!Array.isArray(manifest.paths) ||
				manifest.paths.some(
					(p: unknown) => typeof p !== "string" || !p || p.startsWith("/") || p.split("/").includes(".."),
				)
			)
				throw new Error("manifest schema or subject differs");
			const { manifestDigest, ...unsigned } = subject;
			if (
				sha(canonicalJson({ ...manifest, subject: unsigned })) !== manifestDigest ||
				bytes.toString("utf8") !== `${canonicalJson(manifest)}\n`
			)
				throw new Error("manifest digest or canonical bytes differ");
			const objects = [
				["tree", subject.tree, "tree"],
				["head", subject.head, "commit"],
				["start", subject.startCommit, "commit"],
				["review", subject.reviewBase, "commit"],
			];
			const refs = objects.map(([role, id]) => `refs/band/artifacts/${subject.attempt}/${subject.tree}/${role}-${id}`);
			if (!same(manifest.retainedRefs, refs) || !same(artifact.retainedRefs, refs))
				throw new Error("manifest retention references differ");
			for (const [index, [, id, type]] of objects.entries()) {
				const symbolic = await d.run("git", [...flags, "symbolic-ref", "--quiet", "--no-recurse", refs[index]], root);
				if (
					symbolic.code !== 1 ||
					(await git("rev-parse", "--verify", refs[index])).trim() !== id ||
					(await git("cat-file", "-t", id)).trim() !== type
				)
					throw new Error("retained object/ref missing or rebound");
			}
			const paths = (
				await git(
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-renames",
					"--name-only",
					"-z",
					subject.reviewBase,
					subject.tree,
					"--",
				)
			)
				.split("\0")
				.filter(Boolean);
			const patchArgs = [
				"diff",
				"--no-renames",
				"--binary",
				"--unified=3",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				"--submodule=short",
				"--output-indicator-new=+",
				"--output-indicator-old=-",
				"--output-indicator-context= ",
			];
			const patch = await git(...patchArgs, subject.reviewBase, subject.tree, "--");
			const dirty = await git(...patchArgs, subject.head, subject.tree, "--");
			if (
				!same(paths, manifest.paths) ||
				sha(`${patch}\0${paths.join("\0")}`) !== subject.patchDigest ||
				(dirty ? sha(dirty) : null) !== subject.dirtyDigest
			)
				throw new Error("retained tree differs from captured patch/paths/dirty binding");
			if (subject.dirtyDigest === null && (await git("rev-parse", `${subject.head}^{tree}`)).trim() !== subject.tree)
				throw new Error("clean HEAD differs from frozen tree");
			out.paths = paths;
		} else if (subject.kind === "no-artifact") {
			if (
				!events.some((e) => e.type === "terminal-subject" && same(e.subject, subject)) ||
				events.some((e) => ["workspace-intent", "workspace", "artifact"].includes(e.type))
			)
				throw new Error("no-artifact boundary is not established");
			const bytes = ownedBytes(join(dir, "events.jsonl"), dir);
			let end = 0;
			for (const line of bytes.toString("utf8").split("\n")) {
				end += Buffer.byteLength(line) + 1;
				if (JSON.parse(line).type === "ended") break;
			}
			const terminal = terminalSubject(subject.attempt, bytes.subarray(0, end), subject.reason);
			if (!terminal.ok || !same(terminal.value, subject)) throw new Error("terminal log-prefix digest differs");
		} else if (subject.kind === "document") {
			// A sealed file is a document only once its artifact event is durable and round-projected (spec §8).
			const rounds = projectRounds(events, subject.attempt);
			if (!rounds.ok) {
				if (rounds.procedure === "single-pass/1" && rounds.check === "review-evidence-invalid") {
					readDocument(dir, subject, source, {});
				}
				out.issues.push(issue(rounds.check, rounds.detail, subject.attempt));
				return out;
			}
			const round = rounds.rounds.find((r) => r.artifact && same(r.artifact.subject, subject));
			if (!round?.artifact) throw new Error("document artifact event unavailable");
			const createdReq = events.find((e) => e.type === "created")?.request as { id?: string | null } | undefined;
			readDocument(
				dir,
				subject,
				source,
				rounds.procedure === "document-revision/1"
					? {
							requestId: createdReq?.id ?? null,
							revision:
								round.round === 1
									? { round: 1 }
									: {
											round: 2,
											previousDigest: round.artifact.previousDigest ?? "",
											previousReviewDigest: round.artifact.previousReviewDigest ?? "",
										},
						}
					: {},
			);
			out.reviewBound = round.reviewState === "reviewed";
			out.findings.push(...round.findings);
			out.unverified.push(...round.unverified);
			return out;
		} else throw new Error("unsupported external artifact scheme");
	} catch (error) {
		out.issues.push(
			issue(
				"frozen-evidence-unavailable",
				error instanceof Error && !("code" in error) ? error.message : "owned frozen evidence could not be read",
				subject.attempt,
			),
		);
		// A document whose sealed files cannot be read binds no review: its rounds are projected only from intact evidence.
		if (subject.kind === "document") return out;
	}
	for (const event of events.filter((e) => e.type === "review" && e.ok === true && same(e.subject, subject))) {
		const parsed = parseReview(
			`\`\`\`band-review\n${JSON.stringify({ findings: event.findings, unverified: event.unverified, verdict: event.verdict })}\n\`\`\``,
		);
		if (!parsed.ok) {
			out.issues.push(issue("review-evidence-invalid", "bound review payload is malformed", subject.attempt));
			continue;
		}
		const findings = parsed.findings.map((finding, index) => ({
			id: `finding-${sha(canonicalJson({ subject, index, finding }))}`,
			finding,
		}));
		const unverified = parsed.unverified.map((item, index) => ({
			id: `unverified-${sha(canonicalJson({ subject, index, unverified: item }))}`,
			item,
		}));
		if (
			!same(
				event.findingRefs,
				findings.map((f) => f.id),
			) ||
			!same(
				event.unverifiedRefs,
				unverified.map((f) => f.id),
			)
		) {
			out.issues.push(
				issue(
					"review-evidence-invalid",
					"original bound finding/unverified references unavailable or mismatched",
					subject.attempt,
				),
			);
			continue;
		}
		out.reviewBound = true;
		out.findings.push(...findings);
		out.unverified.push(...unverified);
	}
	for (const event of events.filter((e) => e.type === "checks" && same(e.subject, subject))) {
		const exit = event.exit as Record<string, unknown> | undefined;
		if (
			!exit ||
			!(exit.code === null || Number.isInteger(exit.code)) ||
			!(exit.signal === null || typeof exit.signal === "string") ||
			typeof exit.timedOut !== "boolean" ||
			typeof exit.stopped !== "boolean"
		) {
			out.issues.push(issue("checks-evidence-invalid", "bound checks lack a complete exit", subject.attempt));
			continue;
		}
		out.checks.push({
			code: exit.code as number | null,
			signal: exit.signal as string | null,
			timedOut: exit.timedOut,
			stopped: exit.stopped,
			failed: Boolean(exit.error || exit.stopError || exit.leftover),
		});
	}
	return out;
}
