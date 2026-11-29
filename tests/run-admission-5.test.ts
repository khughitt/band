import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { which } from "../src/environment.ts";
import { TasksCli } from "../src/tasks-cli.ts";
import { events, hello, run, setup } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

it("refuses an untracked read failure after claim and reconciles its source ownership", async () => {
	const p = await makeProject({ detachedRecords: true });
	const id = await addTask(p, "Add hello.txt");
	const { deps, policyPath, dir } = setup(p, hello);
	const file = join(p.root, "existing-untracked.bin");
	writeFileSync(file, Buffer.from([0, 255, 2]));
	const marker = join(dir, "remove-after-list");
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "git"),
		`#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { existsSync, rmSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(which("git", p.env.PATH))}, args, { env: ${JSON.stringify(p.env)} });
if (args.includes('ls-files') && existsSync(${JSON.stringify(marker)})) {
  rmSync(${JSON.stringify(file)});
  rmSync(${JSON.stringify(marker)});
}
process.stdout.write(result.stdout ?? Buffer.alloc(0));
process.stderr.write(result.stderr ?? Buffer.alloc(0));
process.exit(result.status ?? 1);
`,
		{ mode: 0o755 },
	);
	deps.env.PATH = `${bin}:${p.env.PATH}`;
	const original = TasksCli.prototype.fencedStart;
	const spy = vi.spyOn(TasksCli.prototype, "fencedStart").mockImplementation(async function (
		this: TasksCli,
		taskId,
		...binding
	) {
		const receipt = await original.call(this, taskId, ...binding);
		writeFileSync(marker, "remove listed file");
		return receipt;
	});
	try {
		const result = await run(id, policyPath, deps);
		expect(result, result.detail).toMatchObject({ ended: "interrupted", exitCode: 2 });
		expect(result.detail).toContain("ENOENT");
		expect(events(deps, result.attemptId).some((e) => e.type === "workspace-intent")).toBe(false);
		expect((await p.tasks.showNoFetch(id)).claim).toBeNull();
	} finally {
		spy.mockRestore();
	}
}, 30_000);
