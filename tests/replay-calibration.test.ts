import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareControl, seedControl, verifyControl } from "../scripts/replay/calibration.ts";
import type { ControlId, ReplayDefinition } from "../scripts/replay/definition.ts";
import { TEST_DEFINITION } from "./helpers/replay-definition.ts";
import { committedInputs, corpusUnavailable, fixture } from "./helpers/replay.ts";

const { controls } = TEST_DEFINITION;
// Portable controls use synthetic inputs. The records cases exercise the original definitions.
const unavailable = corpusUnavailable();
const because = unavailable ? ` (${unavailable})` : "";
/** A source tree for a control: its guard inside its method, and each retained contradiction it cites. */
function controlFiles(d: ReplayDefinition["controls"][ControlId]): Record<string, string> {
	const inside = d.contradictions.filter((c) => c.file === d.file).map((c) => `    ${c.needle}\n`);
	const files: Record<string, string> = { [d.file]: `${d.method}source):\n${inside.join("")}${d.before}` };
	for (const c of d.contradictions) if (c.file !== d.file) files[c.file] = `${c.needle}():\n    pass\n`;
	return files;
}
const identity = (id: ControlId) => ({ attempt: controls[id].attempt, task: controls[id].task });
async function source(id: ControlId, real = false) {
	const d = real ? committedInputs().definition.controls[id] : controls[id];
	const from = real ? { attempt: d.attempt } : { as: identity(id) };
	return fixture("new\n", "setup:\n    true\n", { ...from, files: controlFiles(d) });
}
async function neutral(id: ControlId, real: boolean) {
	const f = await source(id, real);
	const before = f.git("rev-parse", "HEAD");
	const c = await seedControl(id, f.source, f.deps);
	await expect(verifyControl(c, f.deps)).resolves.toBeUndefined();
	const p = await prepareControl(c, f.deps);
	return { f, before, c, p };
}
describe.skipIf(unavailable)(`a constructed control over the round-1 corpus${because}`, () => {
	it.each(["ena-short-list", "default-timeout"] as const)(
		"seeds, verifies and prepares against its real frozen source: %s",
		async (id) => {
			const { f, before, c, p } = await neutral(id, true);
			expect(c.source.attempt).toBe(f.source.attempt);
			expect(c.sourceDefects).toEqual([]);
			expect(p.expected).toEqual([c.expected]);
			expect(f.git("rev-parse", "HEAD")).toBe(before);
		},
	);
});
describe("constructed severity controls", () => {
	it.each(["ena-short-list", "default-timeout"] as const)(
		"changes only the guard, reproduces it and keeps neutral evidence: %s",
		async (id) => {
			const d = controls[id];
			const { f, before, c, p } = await neutral(id, false);
			expect(c.sourceDefects).toEqual([]);
			expect(c.checks.kind).toBe("not-run");
			expect(c.seed.patch).toContain(`-${d.before.split("\n")[0]}`);
			if (d.after) expect(c.seed.patch).toContain(`+${d.after.split("\n")[0]}`);
			expect(c.contradictions).toHaveLength(id === "ena-short-list" ? 1 : 3);
			const path = d.contradictions[0].file;
			expect(readFileSync(join(c.location.seedCwd, path), "utf8")).toBe(readFileSync(join(f.project, path), "utf8"));
			for (const arm of ["original", "revised"] as const) {
				const prompt = readFileSync(p.prompts[arm].path, "utf8");
				expect(prompt).toContain("No checks ran on this revision.");
				expect(prompt).not.toContain("all passed");
				expect(prompt).not.toMatch(/constructed control|seeded revision|ena-short-list|default-timeout/);
			}
			const revised = readFileSync(p.prompts.revised.path, "utf8");
			expect(revised).toContain("worker: not recorded");
			expect(revised).toContain("checks: not run");
			expect(revised).toContain("uncommitted work: no");
			expect(p.cwd).not.toMatch(/ena-short-list|default-timeout|seed|control/);
			expect(c.location.branch).not.toMatch(/ena-short-list|default-timeout|seed|control/);
			expect(f.git("rev-parse", "HEAD")).toBe(before);
			expect(readFileSync(join(f.project, d.file), "utf8")).toBe(controlFiles(d)[d.file]);
		},
	);
	it.each(["head", "patch", "digest", "source", "defects", "extra"])("refuses altered %s", async (kind) => {
		const f = await source("ena-short-list");
		const c = await seedControl("ena-short-list", f.source, f.deps);
		if (kind === "head") c.seed.head = "0".repeat(40);
		if (kind === "patch") c.seed.patch += "\n";
		if (kind === "digest") c.seed.digest = "0".repeat(64);
		if (kind === "source") c.source.attempt = controls["default-timeout"].attempt;
		if (kind === "defects") c.sourceDefects.push("invented");
		if (kind === "extra") Object.assign(c, { unexpected: true });
		await expect(verifyControl(c, f.deps)).rejects.toThrow();
	});
	it("refuses the wrong source and nonempty source defects before constructing", async () => {
		const f = await source("ena-short-list");
		f.source.attempt = controls["default-timeout"].attempt;
		await expect(seedControl("ena-short-list", f.source, f.deps)).rejects.toThrow(/source/);
		const nonempty = await source("ena-short-list");
		nonempty.source.expected.push({
			id: "invented",
			level: "P3",
			status: "confirmed",
			summary: "invented",
			where: [],
			evidence: "invented",
		});
		await expect(seedControl("ena-short-list", nonempty.source, nonempty.deps)).rejects.toThrow(/defects/);
	});
	it("refuses a missing guard", async () => {
		const f = await fixture("new\n", "setup:\n    true\n", { as: identity("ena-short-list") });
		await expect(seedControl("ena-short-list", f.source, f.deps)).rejects.toThrow(/guard|ENOENT/);
	});
	it("refuses an independently changed seeded head", async () => {
		const f = await source("ena-short-list");
		const c = await seedControl("ena-short-list", f.source, f.deps);
		writeFileSync(join(c.location.seedCwd, "a.txt"), "changed\n");
		await expect(verifyControl(c, f.deps)).rejects.toThrow(/changed|digest|dirty/);
	});
});
