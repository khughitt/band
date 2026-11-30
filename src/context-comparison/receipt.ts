import { createHash } from "node:crypto";
import { type PiTranscript, asObject } from "./transcript.ts";

export interface ContextIdentity {
	path: string;
	digest: string;
}
export interface ReceiptExpectation {
	global: ContextIdentity;
	guides: ContextIdentity[];
	fullDigest: string;
}

export interface PiReceipt {
	status: "matched" | "mismatched" | "unknown";
	persisted: ContextIdentity | null;
	projectGuides: ContextIdentity[];
	detail?: string;
}

function contextIdentities(section: unknown): ContextIdentity[] {
	if (section === null || section === undefined) return [];
	if (typeof section !== "string") throw new Error("invalid project_context section");
	const matches = [
		...section.matchAll(/<project_instructions path="([^"\n]+)">\n([\s\S]*?)\n<\/project_instructions>/g),
	];
	const prefix = "<project_context>\nProject-specific instructions and guidelines:\n\n";
	if (
		matches.length === 0 ||
		`${prefix}${matches.map((m) => m[0]).join("\n\n")}\n</project_context>` !== section ||
		matches.some((m) => /<\/?project_(?:instructions|context)\b/.test(m[2]))
	) {
		throw new Error("ambiguous persisted project context wrappers");
	}
	return matches.map((m) => ({ path: m[1], digest: createHash("sha256").update(m[2]).digest("hex") }));
}

function checkContext(files: ContextIdentity[], expected: ReceiptExpectation): string | undefined {
	const guides = new Map(expected.guides.map((file) => [file.path, file.digest]));
	if (files.length !== 1 + expected.guides.length || new Set(files.map(({ path }) => path)).size !== files.length)
		return "missing or duplicate context entries";
	const global = files.find((file) => file.path === expected.global.path);
	if (global?.digest !== expected.global.digest) return "persisted global path or digest differs from delivery";
	for (const file of files) {
		if (file.path === global.path) continue;
		if (file.digest === expected.fullDigest) return "an additional entry contains the full global corpus";
		if (guides.get(file.path) !== file.digest)
			return "persisted project guide path or digest differs from the checkout";
	}
}

export function inspectPiReceipt(trace: PiTranscript, expected: ReceiptExpectation): PiReceipt {
	let persisted: ContextIdentity | null = null;
	let projectGuides: ContextIdentity[] = [];
	const finish = (status: PiReceipt["status"], detail?: string): PiReceipt => ({
		status,
		persisted,
		projectGuides,
		detail,
	});
	let initial = true;
	try {
		for (const entry of trace.entries) {
			const m = entry.type === "message" ? asObject(entry.message) : null;
			if (m?.role !== "system") continue;
			const sections = m.sections === undefined ? {} : asObject(m.sections);
			if (!sections) throw new Error("invalid persisted Pi sections");
			if (!initial && !Object.hasOwn(sections, "project_context")) continue;
			const files = contextIdentities(sections.project_context);
			if (initial) {
				persisted = files.find(({ path }) => path === expected.global.path) ?? null;
				projectGuides = files.filter(({ path }) => path !== expected.global.path);
			}
			const problem = checkContext(files, expected);
			if (problem) return finish("mismatched", initial ? problem : `later Pi section patch: ${problem}`);
			initial = false;
		}
		if (trace.problem || initial) return finish("unknown", trace.problem ?? "no persisted system message");
		return finish("matched");
	} catch (error) {
		return finish("unknown", (error as Error).message);
	}
}
