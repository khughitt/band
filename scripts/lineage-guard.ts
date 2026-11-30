// Refuse a push whose commits reach any root other than the public one.
//
// Band was published as a fresh root; its earlier history is private. Merging or pushing a
// branch from that history would publish all of it, so every pushed commit must descend
// from the public root alone. Reads git's pre-push lines on stdin
// (`<local ref> <local oid> <remote ref> <remote oid>`); deletions push nothing. Exit 1
// names each offending ref and its foreign roots; exit 2 is malformed input. A branch from
// the old history moves over with
// `git rebase --onto main $(git merge-base <branch> private-main) <branch>`.
//
//     node scripts/lineage-guard.ts <public-root-oid>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function roots(oid: string): Set<string> {
	const output = execFileSync("git", ["rev-list", "--max-parents=0", oid], { encoding: "utf8" });
	return new Set(output.split(/\s+/).filter(Boolean));
}

function main(publicRoot: string, lines: string[]): number {
	const refused: [string, string[]][] = [];
	for (const line of lines) {
		const fields = line.split(/\s+/).filter(Boolean);
		if (fields.length !== 4 || !OID.test(fields[1])) {
			process.stderr.write(`lineage guard: malformed pre-push line: ${JSON.stringify(line)}\n`);
			return 2;
		}
		const [localRef, oid] = fields;
		if (/^0+$/.test(oid)) continue;
		const foreign = [...roots(oid)].filter((root) => root !== publicRoot).sort();
		if (foreign.length > 0) refused.push([localRef, foreign]);
	}
	for (const [localRef, foreign] of refused) {
		process.stderr.write(
			`lineage guard: ${localRef} reaches root(s) ${foreign.join(", ")}, not the public root ${publicRoot}; pushing it would publish that history.\n`,
		);
	}
	if (refused.length > 0) {
		process.stderr.write(
			"lineage guard: rebase the branch onto main: git rebase --onto main $(git merge-base <branch> private-main) <branch>\n",
		);
		return 1;
	}
	return 0;
}

const args = process.argv.slice(2);
if (args.length !== 1 || !OID.test(args[0])) {
	process.stderr.write("usage: node scripts/lineage-guard.ts <public-root-oid>\n");
	process.exit(2);
}
const input = readFileSync(0, "utf8");
process.exit(
	main(
		args[0],
		input.split("\n").filter((line) => line.length > 0),
	),
);
