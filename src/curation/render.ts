/** proposal.md: a regenerable rendering of proposal.json for the person, bound by nothing (spec §6). */
import type { Evidence, Operation, ProposalDocument } from "./proposal.ts";

/** One table cell: `|` escaped and newlines as line breaks, so no text can end or split a row. */
const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", "<br>");
const value = (v: unknown) => cell(JSON.stringify(v));

function evidenceRow(e: Evidence): string {
	return "quote" in e
		? `| evidence | \`${e.record}\` quotes: ${cell(e.quote)} |`
		: `| evidence | \`${e.record}\` ${cell(e.field)} is ${value(e.value)} |`;
}

function operationRow(o: Operation): string {
	switch (o.op) {
		case "set":
			return `| set | ${o.field}: ${value(o.from)} → ${value(o.to)} |`;
		case "note":
			return `| note | ${cell(o.text)} |`;
		case "depend":
			return `| depend | on \`${o.on}\` |`;
		case "create":
			return `| create | ${cell(o.title)} (${o.parent === null ? "no parent" : `parent \`${o.parent}\``}): ${cell(o.body)} |`;
		case "drop":
			return `| drop | ${cell(o.reason)} |`;
	}
}

export function renderProposal(doc: ProposalDocument): string {
	const request = doc.request.id === null ? doc.request.ref : `${doc.request.ref} (${doc.request.id})`;
	const lines = [
		`# Proposal of band attempt ${doc.attempt}`,
		"",
		`Input sha256 \`${doc.inputDigest}\`; project ${doc.project}; request ${request}; format ${doc.format}.`,
		"",
		`Summary: ${doc.summary}`,
	];
	for (const r of doc.records)
		lines.push(
			"",
			`## ${r.id}: ${r.verdict}`,
			"",
			`Revision \`${r.revision}\`.`,
			"",
			"| | |",
			"| --- | --- |",
			`| reason | ${cell(r.reason)} |`,
			...r.evidence.map(evidenceRow),
			...r.operations.map(operationRow),
		);
	return `${lines.join("\n")}\n`;
}
