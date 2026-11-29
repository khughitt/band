import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TasksCli } from "../../src/tasks-cli.ts";
import type { TestProject } from "./tasks-project.ts";

// Captured from the shelf binary in an isolated synthetic corpus, never live records.
export function shelfContract(p: TestProject): TasksCli {
	const fixture = (name: string) =>
		JSON.parse(readFileSync(new URL(`../fixtures/shelf-contract/${name}.json`, import.meta.url), "utf8"));
	const data = { list: fixture("list"), show: fixture("show-shelf"), ready: fixture("ready") };
	const bin = join(p.root, "fixture-tasks");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const data = ${JSON.stringify(data)};
const args = process.argv.slice(2);
let out;
if (args[0] === "list") {
    const tag = args.indexOf("--tag");
    out = tag < 0 ? data.list : {tasks: data.list.tasks.filter(row => (row.tags ?? []).includes(args[tag + 1])), warnings: []};
} else if (args[0] === "ready") out = data.ready;
else if (args[0] === "show") out = data.show;
else throw new Error("unexpected fixture command " + args.join(" "));
process.stdout.write(JSON.stringify(out));
`,
	);
	chmodSync(bin, 0o755);
	return new TasksCli({ bin, cwd: p.root, env: p.env });
}
