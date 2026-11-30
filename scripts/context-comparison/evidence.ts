/** Provenance for a scored comparison arm, sourced from its sealed selector record. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { ownedBytes } from "../../src/document.ts";
import type { SelectionPin } from "../../src/lore.ts";
import { sha256 } from "../local-proof.ts";

export function comparisonEvidence(i: {
	loreRoot: string;
	attemptsRoot: string;
	attemptId: string;
	pin: SelectionPin;
}) {
	const instructions = join(i.loreRoot, "instructions");
	const manifestBytes = readFileSync(join(instructions, "AGENTS.manifest.json"));
	const applicabilityBytes = readFileSync(join(instructions, "applicability.toml"));
	if (sha256(manifestBytes) !== i.pin.manifest || sha256(applicabilityBytes) !== i.pin.applicability)
		throw Error("scoring corpus differs from its selector pin");
	const manifest = JSON.parse(manifestBytes.toString()) as {
		fragments: { rules: { id: string; sha256: string }[] }[];
	};
	const hashes = new Map(
		manifest.fragments.flatMap((fragment) => fragment.rules.map((rule) => [rule.id, rule.sha256])),
	);
	const approvals = parse(applicabilityBytes.toString()).rule as Record<
		string,
		{ rule_sha256?: string; reviewed?: string }
	>;
	const attempt = join(i.attemptsRoot, i.attemptId);
	const record = JSON.parse(ownedBytes(join(attempt, "worker-context.json"), attempt).toString()) as {
		context: unknown;
		rules: { id: string; decision: string; reason: string; detail: unknown; bytes: number }[];
	};
	const omissions = record.rules
		.filter((rule) => rule.decision === "omit")
		.map((rule) => {
			const approval = approvals[rule.id.slice("rule:".length)];
			const hash = hashes.get(rule.id);
			if (!hash || approval?.rule_sha256 !== hash || !/^[a-f0-9]{64}$/.test(approval.reviewed ?? ""))
				throw Error(`omission differs from approved rule identity: ${rule.id}`);
			return { ...rule, ruleSha256: hash, reviewedDigest: approval.reviewed };
		});
	return { context: record.context, omissions };
}
