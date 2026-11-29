import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { artifactHash, artifactKey } from "../admission/index.ts";

export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export function requireArtifact(condition: unknown, detail: string): asserts condition {
	if (!condition) throw Error(detail);
}

export function object(value: unknown, detail: string): Record<string, unknown> {
	requireArtifact(value !== null && typeof value === "object" && !Array.isArray(value), detail);
	return value as Record<string, unknown>;
}

function readPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!value.includes("\0") &&
		!value.includes("\\") &&
		!value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	);
}

export function readJson(path: string): unknown {
	const stat = lstatSync(path);
	requireArtifact(stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024, "review JSON file is empty or unbounded");
	return JSON.parse(readFileSync(path, "utf8"));
}

function pin(value: unknown) {
	const { path, sha256 } = object(value, "review context pin is missing");
	requireArtifact(typeof path === "string" && isAbsolute(path) && artifactHash(sha256), "invalid review context pin");
	return { path, sha256 };
}

export function pinnedBytes(input: ReturnType<typeof pin>): Buffer {
	const stat = lstatSync(input.path);
	requireArtifact(
		stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024,
		"review context file is empty or unbounded",
	);
	const bytes = readFileSync(input.path);
	requireArtifact(sha256(bytes) === input.sha256, "review context digest differs");
	return bytes;
}

export function decodeSubmission(value: unknown, defaultLead: string) {
	const { work, dispatchKey, team, assignment, expectedNamespace, expectedBindingDigest } = object(
		value,
		"review submission is missing",
	);
	const {
		source,
		invocation,
		tree,
		base,
		repository,
		packet,
		rubric,
		role,
		kindRev,
		flowRev,
		authorityRef,
		requiredReads,
	} = object(work, "review work is missing");
	const oid = (value: unknown): value is string =>
		typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
	requireArtifact(
		artifactKey(dispatchKey) &&
			artifactKey(expectedNamespace) &&
			artifactHash(expectedBindingDigest) &&
			typeof source === "string" &&
			/^[a-z][a-z0-9]*-[a-f0-9]{6}$/.test(source) &&
			artifactKey(invocation) &&
			oid(tree) &&
			oid(base) &&
			tree.length === base.length &&
			typeof repository === "string" &&
			isAbsolute(repository) &&
			artifactHash(kindRev) &&
			artifactHash(flowRev) &&
			artifactKey(authorityRef) &&
			Array.isArray(requiredReads) &&
			requiredReads.length > 0 &&
			requiredReads.every(readPath) &&
			new Set(requiredReads).size === requiredReads.length,
		"invalid source, invocation, frozen tree or required reads",
	);
	const selection = team === undefined ? { lead: defaultLead } : object(team, "review team is invalid");
	const { lead, testEvidenceSpecialist } = selection;
	requireArtifact(
		Object.keys(selection).every((key) => key === "lead" || key === "testEvidenceSpecialist") &&
			artifactKey(lead) &&
			(testEvidenceSpecialist === undefined || artifactKey(testEvidenceSpecialist)),
		"invalid review team selection",
	);
	let effort: { ref: string; level: "medium" | "high" } | null = null;
	if (assignment !== undefined) {
		const { ref, level } = object(assignment, "review assignment is invalid");
		requireArtifact(artifactKey(ref) && (level === "medium" || level === "high"), "invalid review assignment");
		effort = { ref, level };
	}
	return {
		dispatchKey,
		expectedNamespace,
		expectedBindingDigest,
		work: {
			source,
			invocation,
			tree,
			base,
			repository,
			packet: pin(packet),
			rubric: pin(rubric),
			role: pin(role),
			kindRev,
			flowRev,
			authorityRef,
			requiredReads: requiredReads as string[],
		},
		team: { lead, testEvidenceSpecialist },
		assignment: effort,
	};
}

export type Submission = ReturnType<typeof decodeSubmission>;

export function decodeAuthority(value: unknown, key: string, source: string) {
	const {
		invocation,
		dispatchKey,
		source: allowedSource,
		attended,
		deadlineMs,
		launches,
		concurrency,
		maxChargeMicros,
		routes,
		assignment,
		workDigest,
	} = object(value, "attended authority is absent");
	const count = (value: unknown): value is number =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	requireArtifact(
		dispatchKey === key &&
			allowedSource === source &&
			attended === true &&
			artifactKey(invocation) &&
			count(deadlineMs) &&
			count(launches) &&
			count(concurrency) &&
			count(maxChargeMicros) &&
			Array.isArray(routes) &&
			routes.length > 0 &&
			routes.every(artifactKey) &&
			artifactHash(workDigest),
		"authority does not cover an attended invocation for this source and dispatch key",
	);
	let assigned: Submission["assignment"] = null;
	if (assignment !== undefined) {
		const { ref, level } = object(assignment, "attended authority has an invalid assignment");
		requireArtifact(artifactKey(ref) && (level === "medium" || level === "high"), "invalid authorized assignment");
		assigned = { ref, level };
	}
	return {
		invocation,
		dispatchKey,
		source,
		deadlineMs,
		launches,
		concurrency,
		maxChargeMicros,
		routes,
		workDigest,
		assignment: assigned,
	};
}
