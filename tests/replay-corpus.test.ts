import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareFrozen, selectFrozen, verifyCorpus } from "../scripts/replay/corpus.ts";
import { REPLAY_DEFINITION, loadReplayDefinition } from "../scripts/replay/definition.ts";
import { committedInputs, corpusUnavailable, fixture } from "./helpers/replay.ts";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// The real-corpus case reads band's records; without them it skips, naming why. The rest are synthetic.
const unavailable = corpusUnavailable();
const because = unavailable ? ` (${unavailable})` : "";

describe("frozen replay corpus", () => {
	it("refuses a substituted replay definition before using its approval or run directory", async () => {
		const f = await fixture();
		const path = join(f.deps.records, REPLAY_DEFINITION);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ planCommit: "d".repeat(40), runDirectories: ["unapproved"] }));
		expect(() => loadReplayDefinition(f.deps.records)).toThrow(/definition digest mismatch/);
	});
	it.skipIf(unavailable)(`reads the original rubric without code history${because}`, () => {
		expect(sha(committedInputs().definition.oldRubric)).toBe(
			"0a2c213f2dfc9da09ebb9535b7119b37936ed8afcc307e45e41e85d555991ca9",
		);
	});
	it.skipIf(unavailable)(`selects the 24 reviewed judged outputs and exactly the two atoms probes${because}`, () => {
		const inputs = committedInputs();
		const { atoms, cases, caseTask } = inputs.definition;
		const sources = selectFrozen(inputs);
		expect(sources).toHaveLength(26);
		expect(sources.filter((x) => x.judged)).toHaveLength(24);
		expect(
			sources
				.filter((x) => !x.judged)
				.map((x) => x.attempt)
				.sort(),
		).toEqual(atoms.toSorted());
		expect(sources.find((x) => x.attempt === cases[1])?.required).toEqual({ [`${cases[1]}:C1`]: "P2" });
		expect(sources.filter((x) => x.verification.length)).toHaveLength(8);
		expect(sources.find((x) => x.task === caseTask)?.verification).toHaveLength(2);
	});
	it("uses the recorded session id, preserves the sent bytes and only adds the declared treatment", async () => {
		const f = await fixture();
		const wrong = join(f.dir, "sessions", "review", "newest.jsonl");
		writeFileSync(wrong, `${JSON.stringify({ type: "session", id: "other" })}\n`);
		utimesSync(wrong, new Date(), new Date());
		const p = await prepareFrozen(f.source, f.deps);
		expect(readFileSync(p.prompts.original.path, "utf8")).toBe(f.prompt);
		expect(p.prompts.original.sha256).toBe(sha(f.prompt));
		const revised = readFileSync(p.prompts.revised.path, "utf8");
		expect(revised).toContain("## Status (observed by band)");
		expect(revised).toContain("## Diff shape (observed by band)");
		expect(
			revised.slice(revised.indexOf("## The project's guide"), revised.indexOf("## Status (observed by band)")),
		).toBe(
			f.prompt.slice(f.prompt.indexOf("## The project's guide"), f.prompt.indexOf("## Diff against the branch point")),
		);
		expect(revised.slice(revised.indexOf("## Diff against the branch point"))).toBe(
			f.prompt.slice(f.prompt.indexOf("## Diff against the branch point")),
		);
	});
	it("accepts a historical crew-instructions-sha256 and observed by crew frozen prompt", async () => {
		const f = await fixture();
		const historical = f.prompt
			.replace("band-instructions-sha256:", "crew-instructions-sha256:")
			.replace("## Check log (observed by band)", "## Check log (observed by crew)");
		writeFileSync(
			f.session,
			`${[
				JSON.stringify({ type: "session", id: "chosen" }),
				JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: historical }] } }),
			].join("\n")}\n`,
		);
		const p = await prepareFrozen(f.source, f.deps);
		expect(readFileSync(p.prompts.original.path, "utf8")).toBe(historical);
		const revised = readFileSync(p.prompts.revised.path, "utf8");
		expect(revised).toContain("## Status (observed by band)");
		expect(revised).toContain("## Check log (observed by band)");
	});
	it("refuses an ambiguous recorded session", async () => {
		const f = await fixture();
		writeFileSync(join(f.dir, "sessions", "review", "duplicate.jsonl"), readFileSync(f.session));
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/session/);
	});
	it.each(["checked head", "digest", "dirty", "thinking"])("refuses invalid native evidence: %s", async (kind) => {
		const f = await fixture();
		if (kind === "checked head") (f.events[2] as Record<string, unknown>).head = f.base;
		if (kind === "digest") (f.events[3] as Record<string, unknown>).digest = "0".repeat(64);
		if (kind === "dirty") (f.events[3] as Record<string, unknown>).uncommittedDigest = "0".repeat(64);
		if (kind === "thinking") (f.events[5] as Record<string, unknown>).thinkingLevel = "low";
		writeFileSync(f.eventPath, `${f.events.map((x) => JSON.stringify(x)).join("\n")}\n`);
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow();
	});
	it("rejects a duplicated envelope rather than guessing a section boundary", async () => {
		const f = await fixture();
		const text = f.prompt.replace("## Acceptance", "## Acceptance\n\n## Acceptance");
		writeFileSync(
			f.session,
			`${[
				JSON.stringify({ type: "session", id: "chosen" }),
				JSON.stringify({ type: "message", message: { role: "user", content: text } }),
			].join("\n")}\n`,
		);
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/prompt|envelope/);
	});
	it("refuses an occupied tree at the wrong head and never resets it", async () => {
		const f = await fixture();
		f.git("checkout", "-q", f.base);
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/head|tree/);
		expect(f.git("rev-parse", "HEAD")).toBe(f.base);
		expect(readFileSync(join(f.project, "a.txt"), "utf8")).toBe("old\n");
	});
	it.each(["same tree", "changed tree"])(
		"checks a surviving remapped revision while the recorded object still exists: %s",
		async (kind) => {
			const f = await fixture();
			if (kind === "changed tree") {
				writeFileSync(join(f.project, "a.txt"), "unreviewed\n");
				f.git("add", ".");
			}
			f.git("commit", "--allow-empty", "-qm", "test: rewritten identity");
			const rewritten = f.git("rev-parse", "HEAD");
			f.source.remap = [{ old: f.head, new: rewritten, repo: f.source.project }];
			if (kind === "changed tree") await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/tree|head|digest/);
			else {
				const packet = await prepareFrozen(f.source, f.deps);
				expect(packet.tree.head).toBe(rewritten);
				expect(packet.digest).toBe((f.events[3] as Record<string, unknown>).digest);
				expect(packet.sourceRevision).toEqual({
					recorded: { head: f.head, branchPoint: f.base },
					resolved: { head: rewritten, branchPoint: f.base },
					remapped: { head: true, branchPoint: false },
				});
			}
			expect(f.git("rev-parse", "HEAD")).toBe(rewritten);
		},
	);
	it("resolves the mapped branch point with a surviving rewritten head", async () => {
		const f = await fixture();
		const baseTree = f.git("rev-parse", `${f.base}^{tree}`);
		const headTree = f.git("rev-parse", `${f.head}^{tree}`);
		const rewrittenBase = f.git("commit-tree", baseTree, "-m", "test: rewritten base");
		const rewrittenHead = f.git("commit-tree", headTree, "-p", rewrittenBase, "-m", "test: rewritten head");
		f.git("checkout", "--detach", rewrittenHead);
		f.source.remap = [
			{ old: f.base, new: rewrittenBase, repo: f.source.project },
			{ old: f.head, new: rewrittenHead, repo: f.source.project },
		];
		const packet = await prepareFrozen(f.source, f.deps);
		expect(packet.branchPoint).toBe(rewrittenBase);
		expect(packet.sourceRevision).toEqual({
			recorded: { head: f.head, branchPoint: f.base },
			resolved: { head: rewrittenHead, branchPoint: rewrittenBase },
			remapped: { head: true, branchPoint: true },
		});
		expect(f.git("rev-parse", "HEAD")).toBe(rewrittenHead);
	});
	it("refuses a recorded path outside the registered project workspace", async () => {
		const f = await fixture();
		const other = join(f.root, "other");
		symlinkSync(f.project, other);
		(f.events[0] as Record<string, unknown>).path = other;
		writeFileSync(f.eventPath, `${f.events.map((x) => JSON.stringify(x)).join("\n")}\n`);
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/path|workspace/);
	});
	it("detects input drift and a changed read target on resume", async () => {
		const f = await fixture();
		const p = await prepareFrozen(f.source, f.deps);
		const corpus = {
			schema: 1 as const,
			id: "fixture",
			packets: [p],
			inputs: { [f.eventPath]: sha(readFileSync(f.eventPath, "utf8")) },
			readFiles: { [join(f.project, "a.txt")]: sha("new\n") },
			code: {},
			runtime: { version: "fixture", files: {} },
		};
		await expect(verifyCorpus(corpus, f.deps)).resolves.toBeUndefined();
		writeFileSync(join(f.project, "a.txt"), "tampered\n");
		await expect(verifyCorpus(corpus, f.deps)).rejects.toThrow(/changed|drift|digest/);
	});
	it("refuses a symlink that substitutes a different worktree at the recorded location", async () => {
		const f = await fixture();
		const alternative = join(f.source.root, ".worktrees", "other");
		await f.run("git", ["-C", f.source.root, "worktree", "add", "--detach", alternative, f.head], f.source.root);
		await f.run("git", ["-C", f.source.root, "worktree", "remove", f.project], f.source.root);
		symlinkSync(alternative, f.project);
		await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/path|workspace/);
		expect(readFileSync(join(alternative, "a.txt"), "utf8")).toBe("new\n");
	});
	it("restores an absent recorded worktree, locks it and hydrates the declared setup", async () => {
		const f = await fixture();
		await f.run("git", ["-C", f.source.root, "worktree", "remove", f.project], f.source.root);
		const p = await prepareFrozen(f.source, f.deps);
		expect(p.cwd).toBe(f.project);
		expect(readFileSync(join(f.project, "a.txt"), "utf8")).toBe("new\n");
		const listing = await f.run("git", ["-C", f.source.root, "worktree", "list", "--porcelain"], f.source.root);
		expect(listing.out).toContain("locked on WORK_ROOT storage");
		expect(
			JSON.parse(readFileSync(join(f.deps.outputDir, "restorations", `${f.source.attempt}.json`), "utf8")).setup,
		).toBe("completed");
	});
	it("restores an absent worktree in-tree when work-link is absent from PATH and fails when work-link exits non-zero", async () => {
		const f = await fixture();
		await f.run("git", ["-C", f.source.root, "worktree", "remove", f.project], f.source.root);
		const originalRun = f.deps.run;
		f.deps.run = async (cmd: string, args: string[], cwd: string) => {
			if (cmd === "work-link") return { code: 127, out: "", err: "work-link: command not found" };
			return originalRun(cmd, args, cwd);
		};
		const p = await prepareFrozen(f.source, f.deps);
		expect(p.cwd).toBe(f.project);
		expect(existsSync(f.project)).toBe(true);

		const f2 = await fixture();
		await f2.run("git", ["-C", f2.source.root, "worktree", "remove", f2.project], f2.source.root);
		const originalRun2 = f2.deps.run;
		f2.deps.run = async (cmd: string, args: string[], cwd: string) => {
			if (cmd === "work-link") return { code: 2, out: "", err: "work-link: failed with exit 2" };
			return originalRun2(cmd, args, cwd);
		};
		await expect(prepareFrozen(f2.source, f2.deps)).rejects.toThrow(/work-link/);
	});
	it("records restored read targets and refuses a missing declared setup", async () => {
		const f = await fixture();
		const target = join(f.project, "a.txt");
		writeFileSync(
			f.session,
			`${
				readFileSync(f.session, "utf8") +
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: target } }] },
				})
			}\n`,
		);
		await f.run("git", ["-C", f.source.root, "worktree", "remove", f.project], f.source.root);
		expect((await prepareFrozen(f.source, f.deps)).readFiles[target]).toBe(sha("new\n"));
		const missing = await fixture("new\n", "test:\n    true\n");
		await missing.run("git", ["-C", missing.source.root, "worktree", "remove", missing.project], missing.source.root);
		await expect(prepareFrozen(missing.source, missing.deps)).rejects.toThrow(/setup route/);
		await expect(prepareFrozen(missing.source, missing.deps)).rejects.toThrow(/setup route/);
	});
	it.each(["mapped", "missing", "wrong"])(
		"requires a verified remap for an unavailable original head: %s",
		async (mode) => {
			const f = await fixture();
			const missing = "0".repeat(40);
			for (const i of [1, 2, 3]) (f.events[i] as Record<string, unknown>).head = missing;
			writeFileSync(f.eventPath, `${f.events.map((x) => JSON.stringify(x)).join("\n")}\n`);
			f.source.remap =
				mode === "missing" ? [] : [{ old: missing, new: mode === "wrong" ? f.base : f.head, repo: f.source.project }];
			if (mode === "mapped") expect((await prepareFrozen(f.source, f.deps)).tree.head).toBe(f.head);
			else await expect(prepareFrozen(f.source, f.deps)).rejects.toThrow(/remap|head/);
		},
	);
	it.each([
		[104438, false, "lost"],
		[54, true, "unchanged"],
	] as const)("reports the audited line-shape signal: %i characters", async (length, newline, state) => {
		const f = await fixture("x".repeat(length) + (newline ? "\n" : ""));
		const p = await prepareFrozen(f.source, f.deps);
		expect(readFileSync(p.prompts.revised.path, "utf8")).toContain(`| "a.txt" | 1 | 1 | ${length} | ${state} | no |`);
	});
});
