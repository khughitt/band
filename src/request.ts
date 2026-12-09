import { createHash } from "node:crypto";

/** docs/sweep.md#request-identity: what a request asks for. Notes, lifecycle, ratings and overrides stay out. */
export interface RequestInput {
	source: "tasks";
	ref: string;
	action: string;
	title: string;
	body: string;
	spec?: { ref: string; digest: string };
	plan?: { ref: string; digest: string; step?: string };
}

/** A linked document as read for the request: its stored reference, and its body or why it is missing. */
export interface LinkedDoc {
	ref: string;
	body: string | null;
	error?: string;
}

export type RequestRead =
	| { ok: true; id: string; input: RequestInput }
	| { ok: false; check: "request-input-external" | "request-input-unreadable"; detail: string };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** tasks reserves the external form for a reference whose first path segment holds a colon. */
export function isExternalRef(ref: string): boolean {
	return ref.split("/")[0].includes(":");
}

export function normalizeBody(body: string): string {
	return body
		.split("\n")
		.map((line) => line.replace(/\s+$/, ""))
		.join("\n");
}

/** Sorted keys, no insignificant whitespace, omitted undefined fields, and null for undefined array slots. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		const entries = Array.from({ length: value.length }, (_, index) => {
			const entry: unknown = value[index];
			return entry === undefined ? "null" : canonicalJson(entry);
		});
		return `[${entries.join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const o = value as Record<string, unknown>;
		const keys = Object.keys(o)
			.filter((k) => o[k] !== undefined)
			.sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * The title a request's identity hashes: the original sentence (`long_title`) when a title
 * was shortened, else the title. `tldr` stays out, and so does a later edit to a rewritten
 * title (docs/sweep.md#request-identity).
 */
export function requestIdentityTitle(task: { title: string; long_title?: string }): string {
	return task.long_title ?? task.title;
}

export function requestId(input: RequestInput): string {
	return `req-${sha256(canonicalJson(input))}`;
}

/** One task and action projected to a request. An external document is never read, so it leaves no id. */
export function buildRequest(o: {
	ref: string;
	action: string;
	title: string;
	body: string;
	spec?: LinkedDoc;
	plan?: LinkedDoc & { step?: string };
}): RequestRead {
	const docs = [
		["spec", o.spec],
		["plan", o.plan],
	] as const;
	for (const [which, doc] of docs) {
		if (!doc || isExternalRef(doc.ref)) continue;
		if (doc.body === null)
			return {
				ok: false,
				check: "request-input-unreadable",
				detail: `${which} ${doc.ref}: ${doc.error ?? "unreadable"}`,
			};
	}
	for (const [which, doc] of docs) {
		if (doc && isExternalRef(doc.ref))
			return {
				ok: false,
				check: "request-input-external",
				detail: `${which} ${doc.ref} is external and never fetched`,
			};
	}
	const input: RequestInput = {
		source: "tasks",
		ref: o.ref,
		action: o.action,
		title: o.title,
		body: normalizeBody(o.body),
		spec: o.spec && { ref: o.spec.ref, digest: sha256(o.spec.body as string) },
		plan: o.plan && { ref: o.plan.ref, digest: sha256(o.plan.body as string), step: o.plan.step },
	};
	return { ok: true, id: requestId(input), input };
}
