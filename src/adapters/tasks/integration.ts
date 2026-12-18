import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Decision, DecisionRef, IntegrationObservation, SourceId } from "../../decision.ts";
import type { CodeSubject, Result, Subject } from "../../frozen-subject.ts";
import { canonicalJson } from "../../request.ts";
import { activeDecisions, decisionDigest, parseDecision } from "../../resolution.ts";
import type { Run } from "../../tasks-cli.ts";

type ObserveInput = {
	source: SourceId;
	root: string;
	destinationRef: string;
	subjects: Subject[];
	fixes: { subject: Subject; predecessor: Subject }[];
	decisions: Decision[];
	run: Run;
};
type Mapping = Extract<Decision, { action: "map-integration" }>;
type Boundary = { before: string; after: string };
class ReconciliationRequired extends Error {}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const objectId = (id: string) => {
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) throw new Error("expected immutable Git object id");
	return id;
};
const problem = (attempt: string | null, detail: string, check = "integration-unavailable") => ({
	check,
	detail,
	attempt,
});
const emptyProof = (s: Subject) => ({
	subject: s,
	destination: null,
	landingCommits: [] as string[],
	before: null,
	after: null,
});
const retracted = (active: Decision[], target: Decision) =>
	active.some(
		(d) => d.action === "retract-reconciliation" && d.decisionId === target.id && same(d.subject, target.subject),
	);
const positive = (o: IntegrationObservation) =>
	["observed-ancestry", "confirmed-mapping", "included-via-fix"].includes(o.state);

function gitReader(root: string, run: Run) {
	const flags = ["--no-lazy-fetch", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false"];

	const command = async (...args: string[]) => {
		const r = await run("git", [...flags, ...args], root);
		if (r.code !== 0) throw new Error(`git ${args[0]}: exit ${r.code}: ${r.err.trim()}`);
		return r.out;
	};
	const ancestor = async (a: string, b: string) => {
		const r = await run("git", [...flags, "merge-base", "--is-ancestor", objectId(a), objectId(b)], root);
		if (r.code === 0) return true;
		if (r.code === 1) return false;
		throw new Error(`git merge-base: exit ${r.code}: ${r.err.trim()}`);
	};
	const object = async (id: string, type: "commit" | "tree") => {
		if ((await command("cat-file", "-t", objectId(id))).trim() !== type)
			throw new Error(`expected ${type} object ${id}`);
	};
	const subject = async (s: CodeSubject) => {
		if ((await command("rev-parse", "--is-shallow-repository")).trim() !== "false")
			throw new Error("complete immutable Git history is unavailable");
		for (const id of new Set([s.head, s.startCommit, s.reviewBase])) await object(id, "commit");
		await object(s.tree, "tree");
		if (s.dirtyDigest === null && (await command("rev-parse", `${s.head}^{tree}`)).trim() !== s.tree)
			throw new Error("clean commit tree differs from captured tree");
	};
	const paths = async (a: string, b: string) =>
		(
			await command(
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--name-only",
				"--no-renames",
				"-z",
				objectId(a),
				objectId(b),
				"--",
			)
		)
			.split("\0")
			.filter(Boolean);
	return { command, ancestor, object, subject, paths };
}

/** Source mappings assert correspondence; these reads prove immutable objects and destination reachability only. */
export async function observeIntegration(i: ObserveInput): Promise<IntegrationObservation[]> {
	const git = gitReader(i.root, i.run);
	const key = (s: Subject) => canonicalJson(s);
	const history = activeDecisions(i.decisions.filter((d) => same(d.source, i.source)));
	const active = history.active;
	const observations = new Map<string, IntegrationObservation>();
	const boundaries = new Map<string, Boundary>();
	let tip: string;
	try {
		if (!i.destinationRef.startsWith("refs/")) throw new Error("destination must be a full named ref");
		await git.command("check-ref-format", i.destinationRef);
		tip = (await git.command("rev-parse", "--verify", `${i.destinationRef}^{commit}`)).trim();
		await git.object(tip, "commit");
	} catch (error) {
		// A document never depends on the destination, so its unreadability is no issue of the document's.
		return i.subjects.map((s) => ({
			...emptyProof(s),
			attempt: s.attempt,
			state: s.kind === "no-artifact" || s.kind === "document" ? "not-applicable" : "unknown",
			evidence: [],
			creditedAttempt: null,
			issues: s.kind === "document" ? [] : [problem(s.attempt, (error as Error).message)],
		}));
	}
	const fail = (
		s: Subject,
		detail: string,
		state: "unknown" | "stale" = "unknown",
		reconciliation = false,
	): IntegrationObservation => ({
		...emptyProof(s),
		attempt: s.attempt,
		state,
		evidence: [],
		creditedAttempt: null,
		issues: [
			problem(s.attempt, detail, reconciliation ? "integration-reconciliation-required" : "integration-unavailable"),
		],
	});
	const accepted = (s: Subject, id?: string | null) => {
		const judgments = active.filter(
			(d) => same(d.subject, s) && ["accept", "request-changes", "defer"].includes(d.action),
		);
		return (
			!history.conflicts.has(s.attempt) &&
			judgments.length === 1 &&
			judgments[0].action === "accept" &&
			(id === undefined || judgments[0].id === id)
		);
	};
	const verifyMapping = async (s: CodeSubject, m: Mapping): Promise<IntegrationObservation> => {
		if (retracted(active, m)) throw new ReconciliationRequired("integration mapping has an active source retraction");
		if (m.destination.repository !== s.repository || m.destination.ref !== i.destinationRef)
			throw new ReconciliationRequired("mapping destination differs from requested destination");
		for (const id of [m.destination.commit, m.before, m.after, ...m.landingCommits]) await git.object(id, "commit");
		if (!(await git.ancestor(m.destination.commit, tip)))
			return fail(s, "recorded destination is no longer reachable", "stale", true);
		if (
			m.before === m.after ||
			!(await git.ancestor(m.before, m.after)) ||
			!(await git.ancestor(m.after, m.destination.commit))
		)
			throw new ReconciliationRequired("mapping has no valid before/after landing boundary");
		if (!m.landingCommits.length || new Set(m.landingCommits).size !== m.landingCommits.length)
			throw new ReconciliationRequired("mapping requires distinct landing commits");
		for (const id of m.landingCommits)
			if (!(await git.ancestor(id, m.after)) || (await git.ancestor(id, m.before)))
				throw new ReconciliationRequired("mapping landing range is not introduced at the recorded boundary");
		const landing = m.landingSubject;
		if (
			landing.kind !== "git" ||
			landing.repository !== s.repository ||
			landing.dirtyDigest !== null ||
			landing.head !== m.after ||
			!m.landingCommits.includes(landing.head)
		)
			throw new ReconciliationRequired("mapping needs exact clean landing subject at after boundary");
		await git.subject(landing);
		if (!(await git.paths(landing.reviewBase, landing.tree)).length)
			throw new ReconciliationRequired("unchanged landing is not an integrated artifact");
		if ((landing.tree !== s.tree || s.dirtyDigest !== null) && !accepted(landing, m.landingAcceptanceId))
			throw new ReconciliationRequired("changed or formerly dirty landing needs its own exact acceptance");
		boundaries.set(key(s), { before: m.before, after: m.after });
		return {
			...emptyProof(s),
			destination: { repository: s.repository, ref: i.destinationRef, commit: tip },
			landingCommits: m.landingCommits,
			before: m.before,
			after: m.after,
			attempt: s.attempt,
			state: "confirmed-mapping",
			creditedAttempt: null,
			evidence: [
				`destination:${s.repository}:${i.destinationRef}`,
				`mapping:${m.id}`,
				`asserted-by:${canonicalJson(m.actor)}`,
				`before:${m.before}`,
				`after:${m.after}`,
				...m.landingCommits.map((id) => `landing:${id}`),
			],
			issues: [],
		};
	};
	let firstParents: string[][] | null = null;
	const introducingBoundary = async (s: CodeSubject): Promise<Boundary | null> => {
		firstParents ??= (await git.command("rev-list", "--first-parent", "--parents", tip))
			.trim()
			.split("\n")
			.map((line) => line.split(" "));
		for (const [commit, ...parents] of firstParents) {
			if (commit === s.head) return { before: parents[0] ?? s.reviewBase, after: commit };
			if (parents.length < 2 || !(await git.ancestor(s.head, commit)) || (await git.ancestor(s.head, parents[0])))
				continue;
			if (parents.length !== 2 || !(await git.ancestor(s.head, parents[1]))) return null;
			return { before: parents[0], after: commit };
		}
		return null;
	};
	for (const s of i.subjects) {
		if (observations.has(key(s))) {
			observations.set(key(s), fail(s, "duplicate exact subject"));
			continue;
		}
		if (s.kind !== "git") {
			observations.set(
				key(s),
				s.kind === "no-artifact" || s.kind === "document"
					? {
							...emptyProof(s),
							attempt: s.attempt,
							state: "not-applicable",
							evidence: [],
							creditedAttempt: null,
							issues: [],
						}
					: fail(s, "unsupported non-code integration scheme"),
			);
			continue;
		}
		try {
			if (s.repository !== i.source.project) throw new Error("subject repository differs from source project");
			if (history.conflicts.has(s.attempt)) throw new Error("source decision correction conflict");
			await git.subject(s);
			const deliverablePaths = await git.paths(s.reviewBase, s.tree);
			const actualChanges = deliverablePaths.length > 0;
			const mappings = active.filter(
				(d): d is Mapping => d.action === "map-integration" && same(d.subject, s) && !retracted(active, d),
			);
			if (mappings.length > 1) throw new ReconciliationRequired("competing integration mappings");
			if (mappings.length === 1 && actualChanges) {
				observations.set(key(s), await verifyMapping(s, mappings[0]));
				continue;
			}
			const reached = s.dirtyDigest === null && actualChanges && (await git.ancestor(s.head, tip));
			if (reached) {
				const boundary = await introducingBoundary(s);
				const changed = boundary ? await git.paths(s.tree, boundary.after) : [];
				const introduced = boundary ? await git.paths(boundary.before, boundary.after) : [];
				if (
					!boundary ||
					changed.some((path) => deliverablePaths.includes(path)) ||
					introduced.some((path) => !deliverablePaths.includes(path))
				) {
					observations.set(key(s), {
						...fail(
							s,
							"reachable subject needs explicit landing mapping and changed-landing acceptance",
							"unknown",
							true,
						),
						destination: { repository: s.repository, ref: i.destinationRef, commit: tip },
						landingCommits: boundary ? [boundary.after] : [],
						before: boundary?.before ?? null,
						after: boundary?.after ?? null,
						evidence: [`reachable:${s.head}`],
					});
					continue;
				}
			}
			observations.set(key(s), {
				...emptyProof(s),
				destination: { repository: s.repository, ref: i.destinationRef, commit: tip },
				landingCommits: reached ? [s.head] : [],
				after: reached ? s.head : null,
				attempt: s.attempt,
				state: reached ? "observed-ancestry" : "not-observed",
				creditedAttempt: null,
				evidence: [`destination:${s.repository}:${i.destinationRef}`, ...(reached ? [`landing:${s.head}`] : [])],
				issues: [],
			});
		} catch (error) {
			observations.set(key(s), fail(s, (error as Error).message, "unknown", error instanceof ReconciliationRequired));
		}
	}
	const subjects = new Map(i.subjects.map((s) => [key(s), s]));
	// Only verified declared links participate; ancestry by itself never supplies fix lineage.
	const children = new Map<string, Subject[]>();
	const invalid = new Set<string>();
	const predecessorByChild = new Map<string, string>();
	for (const link of i.fixes) {
		if (
			!same(subjects.get(key(link.subject)), link.subject) ||
			!same(subjects.get(key(link.predecessor)), link.predecessor) ||
			link.subject.attempt === link.predecessor.attempt
		) {
			invalid.add(key(link.predecessor));
			continue;
		}
		const prior = predecessorByChild.get(key(link.subject));
		if (prior !== undefined && prior !== key(link.predecessor)) {
			invalid.add(key(link.subject));
			invalid.add(prior);
			invalid.add(key(link.predecessor));
		}
		predecessorByChild.set(key(link.subject), key(link.predecessor));
		const current = children.get(key(link.predecessor)) ?? [];
		if (!current.some((s) => same(s, link.subject))) children.set(key(link.predecessor), [...current, link.subject]);
	}
	const autoBoundary = async (s: CodeSubject): Promise<Boundary | null> => {
		const candidates: Boundary[] = [];
		const lines = (await git.command("rev-list", "--first-parent", "--parents", tip)).trim().split("\n");
		for (const line of lines) {
			const [commit, ...parents] = line.split(" ");
			if (parents.length < 2) continue;
			if (await git.ancestor(s.head, parents[0])) continue;
			const through = [];
			for (const parent of parents.slice(1)) if (await git.ancestor(s.head, parent)) through.push(parent);
			if (!through.length) continue;
			if (parents.length !== 2 || through.length !== 1) return null;
			candidates.push({ before: parents[0], after: commit });
		}
		return candidates.length === 1 ? candidates[0] : null;
	};
	for (const a of i.subjects) {
		if (a.kind !== "git") continue;
		const chain: Subject[] = [];
		let cursor: Subject = a;
		const seen = new Set<string>([key(a)]);
		let broken = invalid.has(key(a));
		while (children.has(key(cursor))) {
			const next: Subject[] = children.get(key(cursor)) ?? [];
			if (next.length !== 1 || seen.has(key(next[0])) || invalid.has(key(next[0]))) {
				broken = true;
				break;
			}
			cursor = next[0];
			seen.add(key(cursor));
			chain.push(cursor);
		}
		if (!chain.length && !broken) continue;
		const own = observations.get(key(a));
		if (
			!own ||
			own.state === "stale" ||
			own.state === "not-applicable" ||
			(own.state === "unknown" && !own.evidence.includes(`reachable:${a.head}`))
		)
			continue;
		if (broken) {
			observations.set(key(a), fail(a, "ambiguous or cyclic declared fix lineage"));
			continue;
		}
		const integrated = chain.filter((s) => {
			const o = observations.get(key(s));
			return o && positive(o) && accepted(s);
		});
		let b = integrated.at(-1);
		if (!b || b.kind !== "git") {
			if (
				own.state === "not-observed" ||
				own.state === "confirmed-mapping" ||
				chain.every((member) => observations.get(key(member))?.state === "not-observed")
			)
				continue;
			observations.set(key(a), fail(a, "declared fix has no accepted observed deliverable", "unknown", true));
			continue;
		}
		try {
			let boundary = boundaries.get(key(b)) ?? (await autoBoundary(b));
			for (const earlier of integrated.slice(0, -1).reverse()) {
				if (earlier.kind !== "git") throw new Error("fix lineage contains a non-code subject");
				const prior = boundaries.get(key(earlier)) ?? (await autoBoundary(earlier));
				if (prior && boundary && (await git.ancestor(prior.after, boundary.before))) {
					b = earlier;
					boundary = prior;
				}
			}
			if (!boundary)
				throw new ReconciliationRequired("fix integration boundary is unknown; provide an explicit source mapping");
			// A source-proved prior landing stays independent even when it was squashed.
			const ownBoundary = boundaries.get(key(a)) ?? (accepted(a) ? await autoBoundary(a) : null);
			if (ownBoundary && (await git.ancestor(ownBoundary.after, boundary.before))) continue;
			for (const member of [a, ...chain.slice(0, chain.indexOf(b) + 1)]) {
				if (member.kind !== "git") throw new Error("fix lineage contains a non-code subject");
				await git.subject(member);
			}
			if (await git.ancestor(a.head, boundary.before)) {
				throw new ReconciliationRequired(
					"predecessor was reachable before the fix boundary; independent integration is unresolved",
				);
			}
			if (await git.ancestor(b.head, boundary.before)) throw new Error("boundary did not introduce the accepted fix");
			if (!boundaries.has(key(b))) {
				if (!(await git.ancestor(b.head, boundary.after))) throw new Error("fix is not reachable after boundary");
				for (const s of [a, ...chain.slice(0, chain.indexOf(b))]) {
					if (s.kind !== "git" || s.dirtyDigest !== null || !(await git.ancestor(s.head, b.head)))
						throw new Error("Git does not prove the declared fix chain was introduced");
				}
			}
			const credited = observations.get(key(b));
			observations.set(key(a), {
				...emptyProof(a),
				destination: credited?.destination ?? null,
				landingCommits: credited?.landingCommits ?? [],
				before: boundary.before,
				after: boundary.after,
				attempt: a.attempt,
				state: "included-via-fix",
				creditedAttempt: b.attempt,
				evidence: [
					...(credited?.evidence ?? []),
					`before:${boundary.before}`,
					`after:${boundary.after}`,
					`included:${a.head}`,
				],
				issues: [],
			});
		} catch (error) {
			observations.set(key(a), fail(a, (error as Error).message, "unknown", error instanceof ReconciliationRequired));
		}
	}
	return i.subjects.map((s) => observations.get(key(s)) ?? fail(s, "missing observation"));
}

type FreshnessInput = {
	root: string;
	recordsRoot: string;
	trackerDir: string;
	before: string;
	after: string;
	subject: Subject | null;
	run: Run;
};
export type FreshnessProof = { before: string; after: string; commits: { id: string; paths: string[] }[] };
/** Carries only observation freshness; it never edits the subject or an authorized start commit. */
export async function checkFreshness(i: FreshnessInput): Promise<Result<FreshnessProof>> {
	try {
		const git = gitReader(i.root, i.run);
		if (i.subject !== null && i.subject.kind !== "git") throw new Error("tracker shortcut requires a Git deliverable");
		const root = await realpath(i.root);
		const records = await realpath(i.recordsRoot);
		const tracker = resolve(i.trackerDir);
		if (tracker !== join(resolve(i.recordsRoot), "tasks"))
			throw new Error("tracker allowance must be the established tasks subtree, not records root");
		if ((await lstat(tracker)).isSymbolicLink() || (await realpath(tracker)) !== join(records, "tasks"))
			throw new Error("tracker layout is symlinked or changed");
		const inside = relative(root, await realpath(tracker));
		if (!inside || inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside))
			throw new Error("tracker data is outside code repository");
		const prefix = `${inside.split(sep).join("/")}/`;
		const belongs = (path: string) => path.startsWith(prefix);
		if ((await git.command("status", "--porcelain=v1", "-z", "--untracked-files=all")).length)
			throw new Error("destination has uncommitted changes");
		if ((await git.command("rev-parse", "--verify", "HEAD")).trim() !== i.after)
			throw new Error("checked-out destination differs from requested after commit");
		await git.object(i.before, "commit");
		await git.object(i.after, "commit");
		if (i.subject) await git.subject(i.subject);
		if (!(await git.ancestor(i.before, i.after))) throw new Error("destination was rewritten");
		if (i.subject && (await git.paths(i.subject.reviewBase, i.subject.tree)).some(belongs))
			throw new Error("reviewed deliverable touches tracker data");
		const commits: FreshnessProof["commits"] = [];
		const ids = (await git.command("rev-list", "--reverse", `${i.before}..${i.after}`))
			.trim()
			.split("\n")
			.filter(Boolean);
		let previous = i.before;
		for (const id of [i.before, ...ids]) {
			const entries = (await git.command("ls-tree", "-r", "-z", objectId(id), "--", inside))
				.split("\0")
				.filter(Boolean);
			if (!entries.length || entries.some((e) => !/^100(644|755) blob /.test(e)))
				throw new Error("tracker layout is missing or contains symlinks/submodules");
			if (id === i.before) continue;
			const parents = (await git.command("rev-list", "--parents", "-n", "1", id)).trim().split(" ");
			if (parents.length !== 2 || parents[1] !== previous)
				throw new Error("tracker freshness requires a linear non-merge chain");
			const paths = await git.paths(previous, id);
			if (paths.some((p) => !belongs(p) || p === `${prefix}.config.toml`))
				throw new Error("intervening commit changes deliverable or tracker layout");
			commits.push({ id, paths });
			previous = id;
		}
		if (
			(await git.command("rev-parse", "--verify", "HEAD")).trim() !== i.after ||
			(await git.command("status", "--porcelain=v1", "-z", "--untracked-files=all")).length
		)
			throw new Error("destination moved or became dirty during tracker freshness proof");
		return { ok: true, value: { before: i.before, after: i.after, commits } };
	} catch (error) {
		return {
			ok: false,
			issues: [problem(i.subject?.attempt ?? null, (error as Error).message, "reconciliation-stale")],
		};
	}
}

type NoIntegrationInput = {
	source: SourceId;
	decision: Extract<Decision, { action: "not-integrated" }>;
	decisions: Decision[];
	subject: Subject;
	root: string;
	recordsRoot: string;
	trackerDir: string;
	destinationRef: string;
	observation: IntegrationObservation;
	run: Run;
};
export type NoIntegrationProof = {
	reference: DecisionRef;
	assertedDestination: { repository: string; ref: string; commit: string };
	freshness: FreshnessProof;
};
export async function checkNoIntegration(i: NoIntegrationInput): Promise<Result<NoIntegrationProof>> {
	try {
		const history = activeDecisions(i.decisions.filter((d) => same(d.source, i.source)));
		const selected = history.active.filter((d) => d.id === i.decision.id);
		if (selected.length !== 1 || !same(selected[0], i.decision) || history.conflicts.has(i.subject.attempt))
			throw new Error("no-integration assertion is not the exact active source decision");
		if (retracted(history.active, i.decision))
			throw new Error("no-integration assertion has an active source retraction");
		const parsed = parseDecision(i.decision);
		if (!parsed.ok) throw new Error("no-integration assertion is malformed");
		const d = i.decision;
		const o = i.observation;
		if (
			!same(d.source, i.source) ||
			!same(d.subject, i.subject) ||
			i.subject.kind !== "git" ||
			d.destination.repository !== i.subject.repository ||
			d.destination.repository !== i.source.project ||
			d.destination.ref !== i.destinationRef
		)
			throw new Error("no-integration source, subject or destination binding differs");
		const competing = history.active.filter(
			(other) => other.action === "not-integrated" && same(other.subject, i.subject),
		);
		if (competing.length !== 1) throw new Error("conflicting no-integration assertions need an explicit correction");
		if (!d.sourceState.trim() || !d.scopeExamined.length || d.scopeExamined.some((scope) => !scope.trim()))
			throw new Error("no-integration assertion needs historical source state and examined scope");
		if (
			o.attempt !== i.subject.attempt ||
			!same(o.subject, i.subject) ||
			o.state !== "not-observed" ||
			o.issues.length ||
			!o.destination ||
			o.destination.repository !== d.destination.repository ||
			o.destination.ref !== i.destinationRef ||
			o.landingCommits.length ||
			o.before !== null ||
			o.after !== null
		)
			throw new Error("current exact observation does not support a no-integration reconciliation");
		const git = gitReader(i.root, i.run);
		await git.command("check-ref-format", i.destinationRef);
		const current = async () => (await git.command("rev-parse", "--verify", `${i.destinationRef}^{commit}`)).trim();
		if ((await current()) !== o.destination.commit) throw new Error("named destination moved after observation");
		let freshness: Result<FreshnessProof>;
		if (d.destination.commit === o.destination.commit) {
			await git.object(d.destination.commit, "commit");
			await git.subject(i.subject);
			if (
				(await git.command("rev-parse", "--verify", "HEAD")).trim() !== o.destination.commit ||
				(await git.command("status", "--porcelain=v1", "-z", "--untracked-files=all")).length
			)
				throw new Error("destination is dirty or no longer checked out at the observation");
			freshness = { ok: true, value: { before: d.destination.commit, after: o.destination.commit, commits: [] } };
		} else
			freshness = await checkFreshness({
				root: i.root,
				recordsRoot: i.recordsRoot,
				trackerDir: i.trackerDir,
				before: d.destination.commit,
				after: o.destination.commit,
				subject: i.subject,
				run: i.run,
			});
		if (!freshness.ok) return freshness;
		if ((await current()) !== o.destination.commit)
			throw new Error("named destination moved during freshness validation");
		return {
			ok: true,
			value: {
				reference: { attempt: i.subject.attempt, id: d.id, digest: decisionDigest(d) },
				assertedDestination: d.destination,
				freshness: freshness.value,
			},
		};
	} catch (error) {
		return { ok: false, issues: [problem(i.subject.attempt, (error as Error).message, "no-integration-invalid")] };
	}
}
