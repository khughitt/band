// Portable frozen subjects and shared resolution schema validation.
export type Subject =
	| {
			kind: "git";
			attempt: string;
			repository: string;
			startCommit: string;
			reviewBase: string;
			head: string;
			tree: string;
			patchDigest: string;
			dirtyDigest: string | null;
			manifestDigest: string;
	  }
	| { kind: "no-artifact"; attempt: string; terminalDigest: string; reason: string }
	| { kind: "external"; attempt: string; reference: string; revision: string; digest: string }
	| { kind: "document"; attempt: string; format: string; inputDigest: string; digest: string };
export type UnknownSubject = { kind: "unknown"; attempt: string };
export type CodeSubject = Extract<Subject, { kind: "git" }>;
/** A sealed attempt-owned document and the frozen input it was made from (spec §7). */
export type DocumentSubject = Extract<Subject, { kind: "document" }>;
export type Issue = { check: string; detail: string; attempt: string | null };
export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

export type Validator = (value: unknown, path: string) => void;
type Data = Record<string, unknown>;
export const invalid = (path: string, expected: string): never => {
	throw new Error(`${path}: ${expected}`);
};
export const string: Validator = (v, p) => {
	if (typeof v !== "string" || !v.trim()) invalid(p, "expected nonempty string");
};
export const matches =
	(pattern: RegExp, label: string): Validator =>
	(v, p) => {
		string(v, p);
		if (!pattern.test(v as string)) invalid(p, label);
	};
export const attemptId = matches(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "expected canonical attempt ULID");
export const digest = matches(/^[a-f0-9]{64}$/, "expected SHA-256 digest");
export const commit = matches(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/, "expected full Git object id");
const format = matches(/^[a-z][a-z0-9-]*\/[1-9][0-9]*$/, "expected versioned document format");
export const nullable =
	(check: Validator): Validator =>
	(v, p) => {
		if (v !== null) check(v, p);
	};
export const oneOf =
	(...values: unknown[]): Validator =>
	(v, p) => {
		if (!values.includes(v)) invalid(p, "unexpected value");
	};
export function object(v: unknown, p: string): Data {
	if (
		v === null ||
		typeof v !== "object" ||
		Array.isArray(v) ||
		(Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
	)
		invalid(p, "expected JSON object");
	return v as Data;
}
export function fields(v: unknown, p: string, checks: Record<string, Validator>): Data {
	const d = object(v, p);
	if (Object.keys(d).some((key) => !Object.hasOwn(checks, key))) invalid(p, "unknown field");
	for (const [key, check] of Object.entries(checks)) check(d[key], `${p}.${key}`);
	return d;
}

export function subject(v: unknown, p: string, unknown = false): void {
	const d = object(v, p);
	if (unknown && d.kind === "unknown") fields(d, p, { kind: oneOf("unknown"), attempt: attemptId });
	else if (d.kind === "git")
		fields(d, p, {
			kind: oneOf("git"),
			attempt: attemptId,
			repository: string,
			startCommit: commit,
			reviewBase: commit,
			head: commit,
			tree: commit,
			patchDigest: digest,
			dirtyDigest: nullable(digest),
			manifestDigest: digest,
		});
	else if (d.kind === "no-artifact")
		fields(d, p, { kind: oneOf("no-artifact"), attempt: attemptId, terminalDigest: digest, reason: string });
	else if (d.kind === "document")
		fields(d, p, { kind: oneOf("document"), attempt: attemptId, format, inputDigest: digest, digest });
	else fields(d, p, { kind: oneOf("external"), attempt: attemptId, reference: string, revision: string, digest });
}

/** Portable decisions may contain prose, but never a local locator hidden in that prose. */
export function portable(v: unknown, seen = new Set<object>()): void {
	if (typeof v === "string") {
		const absolute = /(?:^|[\s"'`(<=>])(?:\/|[A-Za-z]:[/\\]|[A-Za-z0-9_.-]+:\/(?!\/))/i;
		const home = /(?:^|[\s"'`(<=>])(?:~[A-Za-z0-9_-]*|\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*))[/\\]/;
		const unsafe = /file:\/|\\|(?:^|[\s"'`(<=>\/])\.\.(?:\/|$)/i;
		if (
			absolute.test(v) ||
			home.test(v) ||
			unsafe.test(v) ||
			[...v].some((c) => c.charCodeAt(0) < 32 && !"\t\n\r".includes(c))
		)
			invalid("decision", "host locator or unsafe path in portable string");
	} else if (v !== null && typeof v === "object") {
		if (seen.has(v)) invalid("decision", "cyclic JSON data");
		seen.add(v);
		for (const value of Object.values(v)) portable(value, seen);
		seen.delete(v);
	}
}

export const issue = (check: string, detail: string, attempt: string | null = null): Issue => ({
	check,
	detail,
	attempt,
});

export function parseSubject(value: unknown): Result<Subject> {
	try {
		portable(value);
		subject(value, "subject");
		return { ok: true, value: value as Subject };
	} catch {
		return { ok: false, issues: [issue("subject-invalid", "invalid frozen subject")] };
	}
}
