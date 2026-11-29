import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	discoverRun,
	headerEvidence,
	readDisposition,
	terminalEvidence,
	verifyCandidate,
} from "../src/development/receipts.ts";
import {
	type FixtureDelegation,
	developmentRef,
	fixtureEnvironment,
	fixtureGrantDigest,
	fixturePaths,
	fixtureRecord,
	fixtureRun,
	linkFixtureRecords,
	makeDevelopmentSource,
	publishFixture,
	sha256,
	writeFixtureRecord,
} from "./fixtures/development-receipts.ts";

const roots: string[] = [];
afterEach(() => {
	for (const path of roots.splice(0)) rmSync(path, { recursive: true });
});

function prep(
	format = "sha1",
	disposition: "clean" | "idle" | "quarantined" | "unwired" = "clean",
	delegation?: FixtureDelegation | null,
) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-development-"));
	roots.push(root);
	const source = makeDevelopmentSource(root, format);
	const attempt = join(root, "attempt");
	mkdirSync(attempt, { mode: 0o700 });
	const request = {
		autonomy: "/usr/bin/true",
		repository: source.repository,
		base: source.base,
		deadlineSeconds: 4,
		failAfterBundle: false,
		...(delegation !== undefined ? { delegation } : {}),
	};
	const { directory, scratch } = publishFixture(attempt, request, source, disposition);
	const pin = () => {
		const value = readDisposition(attempt, request, fixtureRun);
		if (value === null) throw new Error("fixture terminal record was not read");
		return value;
	};
	return { root, source, request, attempt, directory, scratch, pin };
}

it.each(["sha1", "sha256"])("reconstructs the recorded %s tip from the two bundles", async (format) => {
	const { root, source, request, attempt, directory, pin } = prep(format);
	const originalRefs = source.git("for-each-ref", "--format=%(refname) %(objectname)");
	const originalFile = readFileSync(source.file);
	const main = source.git("rev-parse", "HEAD");
	const originalPin = pin();
	expect(originalPin.grantSha256).toBe(sha256(readFileSync(join(directory, "grant.json"))));
	const candidateSha = sha256(readFileSync(join(directory, "candidate.json")));
	expect(originalPin.candidateSha256).toBe(candidateSha);
	source.git("update-ref", "refs/heads/main", source.other);
	const movedRefs = originalRefs.replace(`refs/heads/main ${main}`, `refs/heads/main ${source.other}`);
	expect(source.git("for-each-ref", "--format=%(refname) %(objectname)")).toBe(movedRefs);
	expect(readFileSync(source.file)).toEqual(originalFile);
	const moved = join(root, "source moved away");
	if (format === "sha256") renameSync(source.repository, moved);
	await expect(verifyCandidate(attempt, request, originalPin)).resolves.toEqual({
		tip: source.tip,
		sha256: candidateSha,
	});
	if (format === "sha256") renameSync(moved, source.repository);
	expect(source.git("for-each-ref", "--format=%(refname) %(objectname)")).toBe(movedRefs);
	expect(readFileSync(source.file)).toEqual(originalFile);
});

it("verifies a delegated version 2 clean candidate and non-clean dispositions on the unattended path", async () => {
	const delegation = { id: "crew-pool", attempt: "01JDF000000000000000000001", grantDigest: fixtureGrantDigest };
	const { source, request, attempt, directory, pin } = prep("sha1", "clean", delegation);
	expect(discoverRun(attempt, request, false)).toBe(fixtureRun);
	const originalPin = pin();
	const candidateSha = sha256(readFileSync(join(directory, "candidate.json")));
	await expect(verifyCandidate(attempt, request, originalPin)).resolves.toEqual({
		tip: source.tip,
		sha256: candidateSha,
	});

	const quarantined = prep("sha1", "quarantined", delegation);
	writeFixtureRecord(quarantined.directory, "disposition.json", {
		...fixtureRecord(quarantined.directory, "disposition.json"),
		containment_proven: false,
	});
	const quarantinePin = quarantined.pin();
	expect(quarantinePin.disposition).toBe("quarantined");
	await expect(verifyCandidate(quarantined.attempt, quarantined.request, quarantinePin)).rejects.toThrow();
});

it.each(["run.json", "grant.json", "candidate.json", "disposition.json"] as const)(
	"refuses version 1 in %s with no compatibility fallback",
	async (file) => {
		const { directory, attempt, request, pin } = prep();
		const originalPin = pin();
		writeFixtureRecord(directory, file, { ...fixtureRecord(directory, file), version: 1 });
		if (file !== "disposition.json") linkFixtureRecords(directory);
		if (file === "run.json") expect(() => discoverRun(attempt, request, false)).toThrow(/identity/i);
		if (file === "candidate.json") {
			await expect(verifyCandidate(attempt, request, pin())).rejects.toThrow(/identity/i);
		} else {
			expect(() => readDisposition(attempt, request, fixtureRun)).toThrow(/identity/i);
			await expect(verifyCandidate(attempt, request, originalPin)).rejects.toThrow();
		}
	},
);

it.each([undefined, null, 1, "true", false] as const)(
	"refuses missing, non-boolean or clean-false containment_proven (%s)",
	async (value) => {
		const { directory, attempt, request } = prep();
		const { containment_proven: _omitted, ...without } = fixtureRecord(directory, "disposition.json");
		const record = value === undefined ? without : { ...without, containment_proven: value };
		writeFixtureRecord(directory, "disposition.json", record);
		expect(() => readDisposition(attempt, request, fixtureRun)).toThrow(/containment/i);
	},
);

it("treats supervised, mismatched-attempt, mismatched-digest or malformed delegated evidence as ineligible", async () => {
	const expected = { id: "crew-pool", attempt: "01JDF000000000000000000001", grantDigest: fixtureGrantDigest };

	const supervised = prep();
	const unattendedRequest = { ...supervised.request, delegation: expected };
	expect(() => discoverRun(supervised.attempt, unattendedRequest, false)).toThrow(/delegation/i);
	expect(() => readDisposition(supervised.attempt, unattendedRequest, fixtureRun)).toThrow(/delegation/i);
	await expect(verifyCandidate(supervised.attempt, unattendedRequest, supervised.pin())).rejects.toThrow(/delegation/i);

	const delegated = prep("sha1", "clean", expected);
	const supervisedRequest = { ...delegated.request, delegation: null };
	expect(() => discoverRun(delegated.attempt, supervisedRequest, false)).toThrow(/delegation|supervised/i);
	expect(() => readDisposition(delegated.attempt, supervisedRequest, fixtureRun)).toThrow(/delegation|supervised/i);
	await expect(verifyCandidate(delegated.attempt, supervisedRequest, delegated.pin())).rejects.toThrow();

	for (const bad of [
		{ ...expected, attempt: "01JDF000000000000000000002" },
		{ ...expected, grantDigest: "e".repeat(64) },
		{ ...expected, id: "other-pool" },
		{ ...expected, attempt: "bad attempt" },
		{ ...expected, grantDigest: "not-a-digest" },
	]) {
		const wrongRequest = { ...delegated.request, delegation: bad };
		expect(() => discoverRun(delegated.attempt, wrongRequest, false)).toThrow();
		expect(() => readDisposition(delegated.attempt, wrongRequest, fixtureRun)).toThrow();
		await expect(verifyCandidate(delegated.attempt, wrongRequest, delegated.pin())).rejects.toThrow();
	}

	for (const mutateGrant of [
		(grant: Record<string, unknown>) => ({ ...grant, approval: "supervised-invocation" }),
		(grant: Record<string, unknown>) => ({ ...grant, delegation: null }),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: { ...(grant.delegation as Record<string, unknown>), attempt: "01JDF000000000000000000002" },
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: { ...(grant.delegation as Record<string, unknown>), grant_digest: "e".repeat(64) },
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: {
				...(grant.delegation as Record<string, unknown>),
				bounds: { memory_bytes: 512 * 1024 * 1024, swap_bytes: 1, tasks: 64 },
			},
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: {
				...(grant.delegation as Record<string, unknown>),
				bounds: { memory_bytes: 416 * 1024 * 1024 - 1, swap_bytes: 0, tasks: 64 },
			},
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: {
				...(grant.delegation as Record<string, unknown>),
				bounds: { memory_bytes: 512 * 1024 * 1024, swap_bytes: 0, tasks: 15 },
			},
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: { ...(grant.delegation as Record<string, unknown>), ref: "refs/heads/a..b" },
		}),
		(grant: Record<string, unknown>) => ({
			...grant,
			delegation: {
				...(grant.delegation as Record<string, unknown>),
				caller: { ...(grant.delegation as { caller: Record<string, unknown> }).caller, unit: "bad.scope" },
			},
		}),
	]) {
		const broken = prep("sha1", "clean", expected);
		writeFixtureRecord(broken.directory, "grant.json", mutateGrant(fixtureRecord(broken.directory, "grant.json")));
		linkFixtureRecords(broken.directory);
		expect(() => readDisposition(broken.attempt, broken.request, fixtureRun)).toThrow();
	}
});

it.each([
	"run.json",
	"grant.json",
	"disposition.json",
	"walk.json",
	"base.bundle",
	"candidate.json",
	"candidate.bundle",
])("rejects a changed %s despite the previously recorded pin", async (filename) => {
	const { directory, attempt, request, pin } = prep();
	const originalPin = pin();
	appendFileSync(join(directory, filename), " ");
	await expect(verifyCandidate(attempt, request, originalPin)).rejects.toThrow();
});

it.each([
	["run.json", "run", "f".repeat(32)],
	["run.json", "base", "f".repeat(40)],
	["run.json", "deadline_seconds", 6],
	["run.json", "boot_id", "not-a-uuid"],
	["run.json", "delegation", { id: "pool", grant_digest: "d".repeat(64), attempt: "a1" }],
	["grant.json", "route", "example"],
	["grant.json", "allowance", { requests: 1 }],
	["grant.json", "stdio", { stdin: null, stdout: "socket", stderr: "socket" }],
	["grant.json", "scope", { read_only: ["/usr"], denied: ["/tmp"], walk_sha256: "f".repeat(64) }],
	[
		"grant.json",
		"limits",
		{
			deadline_seconds: 4,
			base_bytes: 64 * 1024 * 1024,
			candidate_bytes: 32 * 1024 * 1024,
			actor_fsize_bytes: 64 * 1024 * 1024,
			actor_storage_bytes: 64 * 1024 * 1024,
			actor_storage_inodes: 128 * 1024,
			prepare_seconds: 60,
			receiver_seconds: 30,
			receiver_memory_bytes: 512 * 1024 * 1024,
			receiver_storage_bytes: 256 * 1024 * 1024,
		},
	],
	[
		"grant.json",
		"limits",
		{
			deadline_seconds: 4,
			base_bytes: 64 * 1024 * 1024,
			candidate_bytes: 32 * 1024 * 1024,
			actor_fsize_bytes: 64 * 1024 * 1024,
			actor_storage_bytes: 1024 * 1024 * 1024,
			actor_storage_inodes: 0,
			prepare_seconds: 60,
			receiver_seconds: 30,
			receiver_memory_bytes: 512 * 1024 * 1024,
			receiver_storage_bytes: 256 * 1024 * 1024,
		},
	],
	["candidate.json", "version", 1],
	["candidate.json", "actor_exit", 1],
	["candidate.json", "base_sha256", "f".repeat(64)],
	["grant.json", "base_sha256", "f".repeat(64)],
] as const)("rejects altered %s %s after repairing its outer links", async (file, key, value) => {
	const { directory, attempt, request, pin } = prep();
	writeFixtureRecord(directory, file, { ...fixtureRecord(directory, file), [key]: value });
	linkFixtureRecords(directory);
	await expect(async () => verifyCandidate(attempt, request, pin())).rejects.toThrow();
});

it("rejects duplicate keys and malformed UTF-8 before trusting the terminal record", () => {
	const { directory, request, attempt } = prep();
	const file = join(directory, "disposition.json");
	const valid = readFileSync(file);
	writeFileSync(file, valid.toString().replace('"version":2', '"version":2,"ver\\u0073ion":2'));
	expect(() => readDisposition(attempt, request, fixtureRun)).toThrow(/duplicate/i);
	writeFileSync(file, Buffer.concat([valid, Buffer.from([0xff])]));
	expect(() => readDisposition(attempt, request, fixtureRun)).toThrow();
});

it("waits for the private run header only during allocation and refuses multiple runs", () => {
	const { request, attempt, directory } = prep();
	unlinkSync(join(directory, "run.json"));
	expect(discoverRun(attempt, request, true)).toBeNull();
	expect(() => discoverRun(attempt, request, false)).toThrow();
	mkdirSync(join(fixturePaths(attempt).state, "runs", "b".repeat(32)), { mode: 0o700 });
	expect(() => discoverRun(attempt, request, true)).toThrow(/multiple|ambiguous/i);
});

it("rejects a redirected protected directory", () => {
	const { root, attempt, request } = prep();
	const state = join(attempt, "state");
	const elsewhere = join(root, "redirected");
	renameSync(state, elsewhere);
	symlinkSync(elsewhere, state);
	expect(() => discoverRun(attempt, request, false)).toThrow();
	expect(() => readDisposition(attempt, request, fixtureRun)).toThrow();
});

it.each(["symlink", "hardlink", "fifo", "oversize"])("refuses a %s protected input", async (kind) => {
	const { root, directory, request, attempt, pin } = prep();
	const originalPin = pin();
	const file = join(directory, "candidate.bundle");
	const other = join(root, "elsewhere");
	renameSync(file, other);
	if (kind === "symlink") symlinkSync(other, file);
	if (kind === "hardlink") linkSync(other, file);
	if (kind === "fifo") execFileSync("/usr/bin/mkfifo", [file], { env: fixtureEnvironment(root), timeout: 2_000 });
	if (kind === "oversize") {
		writeFileSync(file, "");
		truncateSync(file, 32 * 1024 * 1024 + 1);
	}
	await expect(verifyCandidate(attempt, request, originalPin)).rejects.toThrow();
});

it("refuses a changed path even when the previous pin and old bytes remain", async () => {
	const { root, directory, attempt, request, pin } = prep();
	const originalPin = pin();
	const file = join(directory, "candidate.bundle");
	const old = join(root, "old-bundle");
	renameSync(file, old);
	writeFileSync(file, "replacement");
	await expect(verifyCandidate(attempt, request, originalPin)).rejects.toThrow();
	expect(readFileSync(old).length).toBeGreaterThan(0);
});

it("refuses replacement during a descriptor read even when the replacement bytes match", () => {
	const { root, directory } = prep();
	const file = join(directory, "candidate.bundle");
	const script = [
		'import fs from "node:fs";',
		'import { syncBuiltinESMExports } from "node:module";',
		"const [file, saved, reader] = process.argv.slice(1);",
		"const original = fs.readSync;",
		"let replaced = false;",
		"fs.readSync = (fd, ...args) => {",
		"  const count = original(fd, ...args);",
		'  if (!replaced && fs.readlinkSync("/proc/self/fd/" + fd) === file) {',
		"    replaced = true;",
		"    fs.renameSync(file, saved);",
		"    fs.copyFileSync(saved, file);",
		"  }",
		"  return count;",
		"};",
		"syncBuiltinESMExports();",
		"const { readOwnedBytes } = await import(reader);",
		"try { readOwnedBytes(file, 1024 * 1024); }",
		"catch (error) {",
		"  if (replaced && /changed during read/.test(String(error))) process.exit(0);",
		"  throw error;",
		"}",
		'throw new Error("reader accepted a replaced file");',
	].join("\n");
	expect(() =>
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				script,
				file,
				join(root, "saved-bundle"),
				new URL("../src/development/receipts.ts", import.meta.url).href,
			],
			{ env: fixtureEnvironment(root), timeout: 5_000 },
		),
	).not.toThrow();
});

it("gives no candidate for quarantine or an unpublished disposition with a complete scratch bundle", async () => {
	const { directory, scratch, request, attempt, pin } = prep("sha1", "quarantined");
	const quarantine = pin();
	expect(quarantine.candidateSha256).toBeNull();
	expect(readFileSync(join(scratch, "outputs", "candidate.bundle")).length).toBeGreaterThan(0);
	await expect(verifyCandidate(attempt, request, quarantine)).rejects.toThrow();
	unlinkSync(join(directory, "disposition.json"));
	expect(readDisposition(attempt, request, fixtureRun)).toBeNull();
});

it.each([
	"extra-ref",
	"duplicate-ref",
	"wrong-base",
	"duplicate-base",
	"wrong-format",
	"bad-pack",
	"wrong-tip",
	"equal-tip",
	"unrelated-tip",
])("rejects a valid digest chain with %s handoff data", async (kind) => {
	const { directory, attempt, request, source, pin } = prep();
	const file = join(directory, "candidate.bundle");
	const bytes = readFileSync(file);
	const end = bytes.indexOf("\n\n");
	let header = bytes.subarray(0, end).toString();
	let pack = bytes.subarray(end + 2);
	const advert = `${source.tip} ${developmentRef}`;
	const prerequisite = `-${source.base} base`;
	let tip = source.tip;
	if (kind === "extra-ref") header += `\n${source.tip} refs/heads/extra`;
	if (kind === "duplicate-ref") header += `\n${advert}`;
	if (kind === "wrong-base") header = header.replace(prerequisite, `-${source.other} unrelated`);
	if (kind === "duplicate-base") header = header.replace(prerequisite, `${prerequisite}\n${prerequisite}`);
	if (kind === "wrong-format") header = header.replace("# v2 git bundle", "# v3 git bundle\n@object-format=sha256");
	if (kind === "bad-pack") pack = Buffer.from("damaged pack");
	if (kind === "wrong-tip") tip = source.other;
	if (kind === "equal-tip") {
		tip = source.base;
		header = header.replace(advert, `${tip} ${developmentRef}`);
	}
	if (kind === "unrelated-tip") {
		tip = source.other;
		const path = join(directory, "unrelated.bundle");
		source.git("update-ref", developmentRef, tip);
		source.git("bundle", "create", path, developmentRef);
		source.git("update-ref", "-d", developmentRef);
		const unrelated = readFileSync(path);
		pack = unrelated.subarray(unrelated.indexOf("\n\n") + 2);
		header = header.replace(advert, `${tip} ${developmentRef}`);
	}
	const changed = Buffer.concat([Buffer.from(`${header}\n\n`), pack]);
	writeFileSync(file, changed);
	writeFixtureRecord(directory, "candidate.json", {
		...fixtureRecord(directory, "candidate.json"),
		tip,
		bundle_sha256: sha256(changed),
	});
	linkFixtureRecords(directory);
	await expect(verifyCandidate(attempt, request, pin())).rejects.toThrow();
});

it("accepts a grant containing the real stdio class strings", async () => {
	const { directory, attempt, request, source, pin } = prep();
	const grant = fixtureRecord(directory, "grant.json");
	writeFixtureRecord(directory, "grant.json", {
		...grant,
		stdio: { stdin: "null", stdout: "socket", stderr: "socket" },
	});
	linkFixtureRecords(directory);
	await expect(verifyCandidate(attempt, request, pin())).resolves.toMatchObject({ tip: source.tip });
});

it.each(["no-scratch", "no-hardlink", "invalid-tree", "empty-scratch", "skipped-root"])(
	"refuses a digest-consistent %s walk",
	async (kind) => {
		const { directory, scratch, attempt, request, pin } = prep();
		const tree = {
			root: scratch,
			rules: ["submount", "hardlink", "alias"],
			entries: 3,
			skipped: [] as string[],
			seconds: 0.01,
		};
		if (kind === "no-hardlink") tree.rules = ["submount", "alias"];
		if (kind === "invalid-tree") tree.entries = -1;
		if (kind === "empty-scratch") tree.entries = 0;
		if (kind === "skipped-root") tree.skipped = [scratch];
		const digest = writeFixtureRecord(directory, "walk.json", {
			trees: kind === "no-scratch" ? [] : [tree],
			denied_inodes: 4,
			seconds: 0.02,
		});
		const grant = fixtureRecord(directory, "grant.json");
		writeFixtureRecord(directory, "grant.json", {
			...grant,
			scope: { ...(grant.scope as Record<string, unknown>), walk_sha256: digest },
		});
		linkFixtureRecords(directory);
		await expect(verifyCandidate(attempt, request, pin())).rejects.toThrow(/walk/);
	},
);

it("reads an idle verdict as terminal and gives no candidate", async () => {
	const delegation = { id: "crew-pool", attempt: "01JDF000000000000000000001", grantDigest: fixtureGrantDigest };
	for (const request of [undefined, delegation]) {
		const { directory, attempt, request: fixtureRequest, pin } = prep("sha1", "idle", request);
		const idle = pin();
		expect(idle).toMatchObject({ disposition: "idle", candidateSha256: null });
		expect(idle.grantSha256).toBe(sha256(readFileSync(join(directory, "grant.json"))));
		await expect(verifyCandidate(attempt, fixtureRequest, idle)).rejects.toThrow(/clean terminal pin/);
	}
});

it.each([
	"findings",
	"containment",
	"candidate",
	"no-declaration",
	"grant",
	"foreign-declaration",
	"absent-field",
] as const)("refuses a damaged idle verdict (%s)", (damage) => {
	const { directory, attempt, request } = prep("sha1", damage === "foreign-declaration" ? "quarantined" : "idle");
	const record = fixtureRecord(directory, "disposition.json");
	const { no_candidate_sha256: _absent, ...withoutField } = record;
	const changed =
		damage === "absent-field"
			? withoutField
			: damage === "findings"
				? { ...record, findings: [{ code: "x", ref: "y", message: "z" }] }
				: damage === "containment"
					? { ...record, containment_proven: false }
					: damage === "candidate"
						? { ...record, candidate_sha256: "3".repeat(64) }
						: damage === "no-declaration"
							? { ...record, no_candidate_sha256: null }
							: damage === "grant"
								? { ...record, grant_sha256: null }
								: { ...record, no_candidate_sha256: "4".repeat(64) };
	writeFixtureRecord(directory, "disposition.json", changed);
	expect(() => readDisposition(attempt, request, fixtureRun)).toThrow();
});

const pinnedStore = { path: "/home/operator/.local/state/verifiably-autonomy/delegations/a", device: 2049, inode: 42 };
const otherStore = { path: "/home/operator/.local/state/verifiably-autonomy/delegations/b", device: 2049, inode: 43 };
const delegated = (storage = pinnedStore) => ({
	id: "crew-pool",
	attempt: "01JDF000000000000000000001",
	grantDigest: fixtureGrantDigest,
	storage,
});

it("verifies a delegated verdict whose grant names the pinned store", () => {
	const { attempt, request, pin } = prep("sha1", "clean", delegated());
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({ kind: "verified", pin: pin() });
});

it("reports the other store when grant.json names one", () => {
	const { attempt, request } = prep("sha1", "clean", delegated(otherStore));
	const evidence = terminalEvidence(attempt, { ...request, delegation: delegated() }, fixtureRun);
	expect(evidence).toEqual({ kind: "invalid", detail: expect.stringContaining(otherStore.path), otherStore });
});

it("reports an absent verdict beside a verified header", () => {
	const { attempt, request, directory } = prep("sha1", "clean", delegated());
	unlinkSync(join(directory, "disposition.json"));
	expect(headerEvidence(attempt, request)).toEqual({ kind: "verified", runId: fixtureRun });
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({ kind: "absent" });
});

it.each(["disposition.json", "grant.json"])("reports an invalid verdict for a damaged %s", (name) => {
	const { attempt, request, directory } = prep("sha1", "clean", delegated());
	appendFileSync(join(directory, name), "x");
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({
		kind: "invalid",
		detail: expect.any(String),
		otherStore: null,
	});
});

it("leaves a damaged candidate.json to verifyCandidate", async () => {
	const { attempt, request, directory, pin } = prep("sha1", "clean", delegated());
	const recorded = pin();
	appendFileSync(join(directory, "candidate.json"), " ");
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({ kind: "verified", pin: recorded });
	await expect(verifyCandidate(attempt, request, recorded)).rejects.toThrow(/candidate/);
});

it("still verifies a non-clean verdict that has no grant receipt", () => {
	const { attempt, request, directory } = prep("sha1", "quarantined", delegated());
	unlinkSync(join(directory, "grant.json"));
	writeFixtureRecord(directory, "disposition.json", {
		...fixtureRecord(directory, "disposition.json"),
		grant_sha256: null,
	});
	const evidence = terminalEvidence(attempt, request, fixtureRun);
	expect(evidence).toMatchObject({ kind: "verified", pin: { disposition: "quarantined", grantSha256: null } });
});

it("classifies the header without throwing", () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "band-development-"));
	roots.push(root);
	const empty = join(root, "attempt");
	mkdirSync(empty, { mode: 0o700 });
	const { request } = prep("sha1", "clean", delegated());
	expect(headerEvidence(empty, request)).toEqual({ kind: "none" });
	const fixture = prep("sha1", "clean", delegated());
	expect(headerEvidence(fixture.attempt, fixture.request)).toEqual({ kind: "verified", runId: fixtureRun });
	const another = { ...fixture.request, delegation: { ...delegated(), attempt: "01JDF000000000000000000002" } };
	expect(headerEvidence(fixture.attempt, another)).toMatchObject({ kind: "invalid" });
	const digest = { ...fixture.request, delegation: { ...delegated(), grantDigest: "e".repeat(64) } };
	expect(headerEvidence(fixture.attempt, digest)).toMatchObject({ kind: "invalid" });
	mkdirSync(join(fixturePaths(fixture.attempt).state, "runs", "b".repeat(32)), { mode: 0o700 });
	expect(headerEvidence(fixture.attempt, fixture.request)).toMatchObject({ kind: "invalid", detail: /ambiguous/ });
});

it("answers for a deleted header", () => {
	const { attempt, request, directory } = prep("sha1", "clean", delegated());
	unlinkSync(join(directory, "run.json"));
	expect(["invalid", "none"]).toContain(headerEvidence(attempt, request).kind);
	expect(terminalEvidence(attempt, request, fixtureRun)).toMatchObject({ kind: "invalid", otherStore: null });
	unlinkSync(join(directory, "disposition.json"));
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({ kind: "absent" });
	rmSync(directory, { recursive: true });
	expect(headerEvidence(attempt, request)).toEqual({ kind: "none" });
	expect(terminalEvidence(attempt, request, fixtureRun)).toEqual({ kind: "absent" });
});

it("rejects a pinned-store mismatch in readDisposition and verifyCandidate", async () => {
	const { attempt, request } = prep("sha1", "clean", delegated(otherStore));
	const recorded = readDisposition(attempt, request, fixtureRun);
	if (!recorded) throw new Error("expected a verdict");
	const pinned = { ...request, delegation: delegated() };
	expect(() => readDisposition(attempt, pinned, fixtureRun)).toThrow(/store/);
	await expect(verifyCandidate(attempt, pinned, recorded)).rejects.toThrow(/store/);
	expect(() => discoverRun(attempt, pinned, false)).not.toThrow();
});
