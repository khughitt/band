import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { TasksCli } from "../src/tasks-cli.ts";
import { setReviewCap } from "./helpers/run.ts";
import { events, hello, run, setup, whenExists } from "./helpers/run.ts";
import { addTask, makeProject } from "./helpers/tasks-project.ts";

it.each(["missing", "zero"])("refuses %s execution capacity before probing", async (mode) => {
	const p = await makeProject();
	const id = await addTask(p, "requires a reservation");
	const { deps, dir, policyPath } = setup(p, hello);
	if (mode === "missing") renameSync(join(dir, "admission"), join(dir, "saved"));
	else writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace("execution_cap = 10", "execution_cap = 0"));
	const spawn = vi.fn(deps.spawner);
	const stop = vi.fn(deps.stopUnits);
	const result = await run(id, policyPath, { ...deps, spawner: spawn, stopUnits: stop });
	expect(stop).not.toHaveBeenCalled();
	expect(result, result.detail).toMatchObject({ ended: "refused-at-start", exitCode: 2 });
	expect(result.detail).toContain("admission");
	expect(spawn).not.toHaveBeenCalled();
	if (result.attemptId) expect(events(deps, result.attemptId).some((e) => e.type === "claiming")).toBe(false);
});

it.each([1, 2])(
	"shares %i execution slots across supervised processes on distinct items",
	async (cap) => {
		const p = await makeProject();
		const ids = [await addTask(p, "first contender"), await addTask(p, "second contender")];
		const { dir, deps, policyPath } = setup(p, hello);
		writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace("execution_cap = 10", `execution_cap = ${cap}`));
		const release = join(dir, "release");
		const launch = (index: number) => {
			const marker = join(dir, `preflight-${index}`);
			const program = `
import { bandRun } from ${JSON.stringify(pathToFileURL(resolve("src/run.ts")).href)};
import { existsSync, writeFileSync } from "node:fs";
const input=${JSON.stringify({ taskId: ids[index], kind: "code-xs", policyPath, overrides: { model: "openrouter/fake-worker" } })};
const d=${JSON.stringify({ env: deps.env, bandRoot: deps.bandRoot, attemptsRoot: deps.attemptsRoot, pi: deps.pi, tasksBin: deps.tasksBin, globalInstructions: deps.globalInstructions, loreSource: deps.loreSource, trialsDir: null, graceMs: 500 })};
const result=await bandRun({...input,signal:new AbortController().signal},{...d,stopUnits:async()=>[],launch:{enter:async()=>({state:"admitted",id:"00000000-0000-4000-8000-000000000001"}),leave:async()=>"ended: left"},readFact:async()=>{
writeFileSync(${JSON.stringify(marker)},"entered");
const until=Date.now()+20000;
while (!existsSync(${JSON.stringify(release)}) && Date.now()<until) await new Promise(r=>setTimeout(r,20));
return null;
},spawner:()=>{throw Error("unexpected probe after failed fact");}});
console.log(JSON.stringify(result));`;
			return promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], {
				env: p.env,
				timeout: 30000,
			}).then((r) => JSON.parse(r.stdout));
		};
		const first = launch(0);
		try {
			await whenExists(join(dir, "preflight-0"));
			const second = launch(1);
			try {
				if (cap === 2) await whenExists(join(dir, "preflight-1"));
				else {
					const denied = await second;
					expect(denied.detail).toContain("admission-execution-cap");
					expect(existsSync(join(dir, "preflight-1"))).toBe(false);
				}
			} finally {
				writeFileSync(release, "release");
				await second;
			}
		} finally {
			writeFileSync(release, "release");
			await first;
		}
	},
	45000,
);

it("records signal cancellation against its generation before a claim", async () => {
	const p = await makeProject();
	const id = await addTask(p, "cancel during preflight");
	const { deps, policyPath, dir } = setup(p, hello);
	const controller = new AbortController();
	const r = await run(
		id,
		policyPath,
		{
			...deps,
			readFact: async (name) => {
				if (name === "usage-reported") controller.abort();
				return deps.readFact(name);
			},
		},
		controller.signal,
	);
	expect(r.ended).toBe("cancelled");
	const log = events(deps, r.attemptId);
	expect(log.some((e) => e.type === "claiming")).toBe(false);
	const ref = log.find((e) => e.type === "reserved")?.reservation;
	expect(ref).toMatchObject({ attempt: r.attemptId });
	const journal = readFileSync(join(dir, "admission", "journal.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).event);
	expect(journal.find((e) => e.type === "cancel")?.ref).toEqual(ref);
	expect(journal.at(-1)).toMatchObject({ type: "settle", ref });
	expect(log.some((e) => e.type === "scope")).toBe(false);
	expect((await run(id, policyPath, deps)).ended).toBe("completed");
});

it("rejects a scan that spans a rival hold becoming source backlog", async () => {
	const p = await makeProject({ detachedRecords: true });
	const a = await addTask(p, "first");
	const b = await addTask(p, "second");
	const { deps, policyPath, dir } = setup(p, hello);
	setReviewCap(policyPath, 2);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = run(a, policyPath, {
		...deps,
		readFact: async (name) => {
			entered.resolve();
			await release.promise;
			return deps.readFact(name);
		},
	});
	await entered.promise;
	const ready = TasksCli.prototype.readyIds;
	const barrier = vi.spyOn(TasksCli.prototype, "readyIds").mockImplementationOnce(async function (
		this: TasksCli,
		...args
	) {
		release.resolve();
		const completed = await first;
		expect(completed, completed.detail).toMatchObject({ ended: "completed" });
		return ready.apply(this, args);
	});
	try {
		const stale = await run(b, policyPath, deps);
		expect(stale.detail).toContain("admission-stale");
		expect(events(deps, stale.attemptId).some((e) => e.type === "preflight-intent")).toBe(false);
	} finally {
		release.resolve();
		barrier.mockRestore();
		await first;
	}
	const second = await run(b, policyPath, deps);
	expect(second, second.detail).toMatchObject({ ended: "completed" });
	const rows = readFileSync(join(dir, "admission", "journal.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).event);
	expect(rows.filter((e) => e.type === "reserve")).toHaveLength(2);
}, 30000);

it("uses the source readiness verdict before reserving or probing", async () => {
	const p = await makeProject();
	const dependency = await addTask(p, "unfinished prerequisite");
	const id = await addTask(p, "depends on prerequisite", ["--depends", dependency]);
	const { deps, policyPath, dir } = setup(p, hello);
	const before = readFileSync(join(dir, "admission", "journal.jsonl"));
	const spawn = vi.fn(deps.spawner);
	const r = await run(id, policyPath, { ...deps, spawner: spawn });
	expect(r.detail).toContain("not-ready");
	expect(spawn).not.toHaveBeenCalled();
	expect(readFileSync(join(dir, "admission", "journal.jsonl"))).toEqual(before);
});
