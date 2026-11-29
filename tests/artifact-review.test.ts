import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type Checked, evidenceDigest, initAdmission, openAdmission } from "../src/admission/index.ts";
import type { ArtifactRuntime } from "../src/artifact-review/index.ts";
import { captureCommand } from "../src/capture.ts";
import { artifactReviewMain } from "../src/commands/artifact-review.ts";
import { loadPolicy } from "../src/config.ts";
import { TASKS_BIN, addTask, makeProject } from "./helpers/tasks-project.ts";
import { tmpDir } from "./helpers/tmp.ts";

const scratch = new Set<string>();
afterEach(() => {
	for (const root of scratch) {
		const attempts = join(root, "state", "band", "artifact-attempts");
		if (existsSync(attempts)) {
			for (const id of readdirSync(attempts)) {
				for (const path of ["review-data", "review-data/files"]) {
					const directory = join(attempts, id, path);
					if (existsSync(directory)) chmodSync(directory, 0o700);
				}
			}
		}
		rmSync(root, { recursive: true, force: true });
	}
	scratch.clear();
});

function value<T>(result: Checked<T>): T {
	if (!result.ok) throw Error(result.detail);
	return result.value;
}

function setup() {
	const root = tmpDir();
	scratch.add(root);
	const attempts = join(root, "attempts");
	mkdirSync(attempts);
	const policy = join(root, "policy.toml");
	const draft = `${readFileSync("policy.example.toml", "utf8")}\n[sources.tasks.dispatch.admission]\nstate_root = "${root}"\nexecution_cap = 2\ninteractive_reserve = 0\n`;
	writeFileSync(policy, draft, { mode: 0o600 });
	const config = loadPolicy(policy, { bootstrap: true }).tasks.admission;
	if (!config) throw Error("fixture has no admission configuration");
	const witness = { record: "fixture", digest: "1".repeat(64) };
	const namespace = value(initAdmission(config, policy, attempts, { history: witness, attempts: [], reviewIds: [] }));
	writeFileSync(policy, `${draft}namespace = "${namespace}"\n`);
	const pinned = loadPolicy(policy).tasks.admission;
	if (!pinned) throw Error("fixture has no pinned admission namespace");
	return { root, attempts, store: value(openAdmission(pinned, policy, attempts)) };
}

describe("artifact-review command", () => {
	it("can definitively look up an unused key in the initialized admission namespace", async () => {
		const f = setup();
		const reply = await artifactReviewMain(["inspect", "fixture-key"], { store: f.store });
		expect(reply).toEqual({
			exitCode: 0,
			output: { status: "absent", dispatchKey: "fixture-key", namespace: f.store.namespace },
		});
	});
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type Team = { lead: string; testEvidenceSpecialist?: string };
type Assignment = { ref: string; level: "medium" | "high" };
type Selection = { team?: Team; assignment?: Assignment; expectedNamespace?: string; expectedBindingDigest?: string };

function pinnedFixtureRequest(
	work: object,
	dispatchKey: string,
	authority: Record<string, unknown>,
	namespace: string,
	model: (route: string) => string,
	selection: Selection = {},
) {
	const team = selection.team ?? { lead: "pi-hyper-readonly" };
	const assignment = selection.assignment ?? null;
	const { attended: _, ...grant } = authority;
	const requestDigest = evidenceDigest({ work, dispatchKey, team, assignment });
	const authorityDigest = evidenceDigest({ ...grant, assignment });
	const route = (name: string) => ({
		name,
		model: model(name),
		digest: sha(name),
		maxChargeMicros: 0,
		harness: name === "claude-sonnet-included" ? "claude-code" : "pi",
	});
	const participants = [
		...(team.testEvidenceSpecialist
			? [{ slot: "testEvidenceSpecialist", route: route(team.testEvidenceSpecialist), effort: "high" }]
			: []),
		{ slot: "lead", route: route(team.lead), effort: assignment?.level ?? "high" },
	];
	return {
		work,
		dispatchKey,
		expectedNamespace: namespace,
		expectedBindingDigest: evidenceDigest({ requestDigest, authorityDigest, participants }),
		...selection,
	};
}

function cancelArgs(path: string) {
	const { dispatchKey, expectedNamespace, expectedBindingDigest } = JSON.parse(readFileSync(path, "utf8"));
	return ["cancel", dispatchKey, expectedNamespace, expectedBindingDigest] as string[];
}

function review() {
	const f = setup();
	const root = f.root;
	const packet = join(root, "packet.md");
	const rubric = join(root, "rubric.md");
	const role = join(root, "role.md");
	for (const file of [packet, rubric, role]) writeFileSync(file, "fixture");
	const now = 1760000000000;
	const work = {
		source: "test-123abc",
		invocation: "fixture-flow",
		tree: "a".repeat(40),
		base: "b".repeat(40),
		repository: root,
		packet: { path: packet, sha256: sha("fixture") },
		rubric: { path: rubric, sha256: sha("fixture") },
		role: { path: role, sha256: sha("fixture") },
		kindRev: sha("kind"),
		flowRev: sha("flow"),
		authorityRef: "attended",
		requiredReads: ["fixture.md"],
	};
	const authority = {
		invocation: work.invocation,
		source: work.source,
		dispatchKey: "fixture-key",
		attended: true,
		deadlineMs: now + 10_000,
		launches: 2,
		concurrency: 1,
		maxChargeMicros: 0,
		routes: ["pi-hyper-readonly", "claude-sonnet-included"],
		workDigest: evidenceDigest(work),
	};
	const launches: string[] = [];
	const runtime: ArtifactRuntime = {
		resolve(name) {
			if (!authority.routes.includes(name)) throw Error("route refused");
			return {
				name,
				digest: sha(name),
				harness: name.startsWith("pi") ? "pi" : "claude-code",
				model: name,
				maxChargeMicros: 0,
			};
		},
		async run(input, start, observe) {
			start(() => {
				launches.push(input.participant.slot);
			});
			const native = {
				session: `session-${input.participant.slot}`,
				model: input.participant.route.model,
				effort: input.participant.effort,
			};
			observe(native);
			return {
				native,
				output: Buffer.from(input.specialist ? `verdict citing ${input.specialist.digest}` : "report"),
				readPaths: work.requiredReads,
				specialistDigest: input.specialist?.digest ?? null,
				exit: { code: 0, signal: null, timedOut: false, stopped: false },
				usage: { tokens: 10 },
				drained: true,
			};
		},
		async drain() {
			return { drained: true };
		},
	};
	const options = {
		store: f.store,
		runtime,
		authority: (): unknown => authority,
		now: () => now,
		kindRev: work.kindRev,
	};
	const request = join(root, "request.json");
	const set = (extra: Selection = {}) =>
		writeFileSync(
			request,
			JSON.stringify(pinnedFixtureRequest(work, "fixture-key", authority, f.store.namespace, (name) => name, extra)),
		);
	set();
	const command = (...args: string[]) => artifactReviewMain(args, options);
	return { command, runtime, options, authority, set, request, launches };
}

describe("artifact review admission and publication", () => {
	it("selects the default once and replays by key with its exact handoff", async () => {
		const f = review();
		const first = await f.command("submit", f.request);
		expect(first).toMatchObject({
			exitCode: 0,
			output: { status: "sealed", handoff: { outputDigest: sha("report") } },
		});
		const replay = await f.command("submit", f.request);
		expect(replay).toEqual(first);
		expect(await f.command("inspect", "fixture-key")).toEqual(first);
		expect(f.launches).toEqual(["lead"]);
		f.set({ team: { lead: "claude-sonnet-included" } });
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
	});
	it("reserves the specialist and lead together and threads the exact report digest", async () => {
		const f = review();
		f.set({ team: { lead: "claude-sonnet-included", testEvidenceSpecialist: "pi-hyper-readonly" } });
		f.authority.launches = 1;
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		expect(f.launches).toEqual([]);
		f.authority.launches = 2;
		expect(await f.command("submit", f.request)).toMatchObject({
			exitCode: 0,
			output: { status: "sealed", handoff: { outputDigest: sha(`verdict citing ${sha("report")}`) } },
		});
		expect(f.launches).toEqual(["testEvidenceSpecialist", "lead"]);
	});
	it("refuses missing authority, a background invocation, expiry, or absent packet context before launching", async () => {
		const f = review();
		const original = f.options.authority;
		f.options.authority = () => undefined;
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		f.options.authority = original;
		f.authority.attended = false;
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		f.authority.attended = true;
		const deadline = f.authority.deadlineMs;
		f.authority.deadlineMs = f.options.now();
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		f.authority.deadlineMs = deadline;
		rmSync(join(f.options.store.config.stateRoot, "packet.md"));
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		expect(await f.command("inspect", "fixture-key")).toMatchObject({ output: { status: "absent" } });
		expect(f.launches).toEqual([]);
	});
	it("cannot use attended authority for a different frozen work packet", async () => {
		const f = review();
		const submission = JSON.parse(readFileSync(f.request, "utf8"));
		submission.work.tree = "f".repeat(40);
		writeFileSync(f.request, JSON.stringify(submission));
		expect((await f.command("submit", f.request)).exitCode).toBe(2);
		expect(f.launches).toEqual([]);
	});
	it("refuses a permit when the cited specialist evidence no longer matches", async () => {
		const f = review();
		f.set({ team: { lead: "claude-sonnet-included", testEvidenceSpecialist: "pi-hyper-readonly" } });
		const accepted = await f.command("submit", f.request);
		expect(accepted.exitCode).toBe(0);
		const { attempt, handoff } = accepted.output as { attempt: string; handoff: { outputDigest: string } };
		const output = join(
			f.options.store.config.stateRoot,
			"artifact-attempts",
			attempt,
			"testEvidenceSpecialist.output",
		);
		chmodSync(output, 0o600);
		writeFileSync(output, "altered");
		chmodSync(output, 0o400);
		expect((await f.command("permit", "fixture-key", attempt, handoff.outputDigest)).exitCode).toBe(2);
	});
	it("withholds the verdict when only the adapter metadata cites specialist evidence", async () => {
		const f = review();
		const run = f.runtime.run;
		f.runtime.run = async (input, start, observe) => {
			const result = await run(input, start, observe);
			return input.participant.slot === "lead" ? { ...result, output: Buffer.from("missing citation") } : result;
		};
		f.set({ team: { lead: "claude-sonnet-included", testEvidenceSpecialist: "pi-hyper-readonly" } });
		expect(await f.command("submit", f.request)).toMatchObject({
			exitCode: 2,
			output: { status: "stopped", handoff: null },
		});
	});
	for (const reason of ["cancel", "deadline", "revocation"] as const) {
		for (const permitFirst of [false, true]) {
			it(`arbitrates ${reason} with permitFirst=${permitFirst}`, async () => {
				const f = review();
				const accepted = await f.command("submit", f.request);
				expect(accepted.exitCode).toBe(0);
				const attempt = (accepted.output as { attempt: string }).attempt;
				const permit = () => f.command("permit", "fixture-key", attempt, sha("report"));
				const original = permitFirst ? await permit() : null;
				if (reason === "cancel") await f.command(...cancelArgs(f.request));
				else if (reason === "deadline") {
					const at = f.authority.deadlineMs;
					f.options.now = () => at;
				} else f.authority.attended = false;
				const found = await permit();
				if (permitFirst) {
					expect(found).toEqual(original);
					const receipt = join(f.options.store.config.stateRoot, "receipt.json");
					writeFileSync(
						receipt,
						JSON.stringify({
							permit: found.output,
							publication: { outcome: "published", receiptDigest: sha("source") },
						}),
					);
					const ack = await f.command("ack", "fixture-key", receipt);
					expect(ack).toMatchObject({ exitCode: 0, output: { publication: { outcome: "published" } } });
				} else expect(found.exitCode).toBe(2);
			});
		}
	}
});

async function processReview(mode: "mutate" | "hold" | "hold-admission" | "ordinary") {
	const project = await makeProject({ detachedRecords: true });
	const task = await addTask(project, "Review the fixture");
	const root = tmpDir("band-artifact-process-");
	scratch.add(root);
	const env = {
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
		HOME: project.env.HOME,
		USER: "band-test",
		XDG_CONFIG_HOME: project.env.XDG_CONFIG_HOME,
		XDG_STATE_HOME: join(root, "state"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const stateRoot = join(env.XDG_STATE_HOME, "band");
	const attempts = join(stateRoot, "attempts");
	mkdirSync(attempts, { recursive: true });
	const configDir = join(env.XDG_CONFIG_HOME, "band");
	const authorityDir = join(configDir, "artifact-authority");
	mkdirSync(authorityDir, { recursive: true, mode: 0o700 });
	const policy = join(configDir, "policy.toml");
	const draft = `${readFileSync("policy.example.toml", "utf8")}
[sources.tasks.dispatch.admission]
state_root = "${stateRoot}"
execution_cap = 2
interactive_reserve = 0
`;
	writeFileSync(policy, draft);
	const config = loadPolicy(policy, { bootstrap: true }).tasks.admission;
	if (!config) throw Error("fixture has no admission configuration");
	const witness = { record: "fixture", digest: sha("empty") };
	const namespace = value(initAdmission(config, policy, attempts, { history: witness, attempts: [], reviewIds: [] }));
	writeFileSync(
		policy,
		`${draft}namespace = "${namespace}"
`,
	);
	const key = "process-fixture";
	const authority = join(authorityDir, "fixture.json");
	const grant = {
		invocation: "fixture",
		source: task,
		dispatchKey: key,
		attended: true,
		deadlineMs: Date.now() + 25_000,
		launches: 2,
		concurrency: 1,
		maxChargeMicros: 0,
		routes: ["pi-hyper-readonly", "claude-sonnet-included"],
		workDigest: "",
	};
	const fixture = resolve("tests/fixtures/artifact-review.ts");
	const kind = resolve("kinds/artifact-review.toml");
	const fixtureConfig = join(root, "fixture.json");
	writeFileSync(
		fixtureConfig,
		JSON.stringify({
			root,
			kind,
			policy,
			task,
			mode,
			tasksBin: TASKS_BIN,
			repository: project.root,
		}),
	);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: project.root, env, encoding: "utf8" }).trim();
	const pin = (file: string, text: string) => {
		const path = join(root, file);
		writeFileSync(path, text);
		return { path, sha256: sha(text) };
	};
	const work = {
		source: task,
		invocation: "fixture",
		tree: git("rev-parse", "HEAD^{tree}"),
		base: git("rev-parse", "HEAD"),
		repository: project.root,
		packet: pin("packet.md", "Fixture diff, acceptance criteria and check evidence."),
		rubric: pin("rubric.md", "Check the evidence."),
		role: pin("role.md", "Review the frozen implementation."),
		kindRev: sha(readFileSync(kind, "utf8")),
		flowRev: sha("fixture-flow"),
		authorityRef: "fixture",
		requiredReads: ["AGENTS.md"],
	};
	grant.workDigest = evidenceDigest(work);
	writeFileSync(authority, JSON.stringify(grant), { mode: 0o600 });
	const request = join(root, "request.json");
	const prepare = (team?: Team) =>
		writeFileSync(
			request,
			JSON.stringify(
				pinnedFixtureRequest(
					work,
					key,
					grant,
					namespace,
					(name) => (name === "claude-sonnet-included" ? "claude-sonnet-5-5" : "hyper/fixture"),
					team ? { team } : {},
				),
			),
		);
	const submit = (team?: Team) => {
		prepare(team);
		return call("submit", request);
	};
	async function invoke(command: string, args: string[], signal?: AbortSignal) {
		const reply = await captureCommand(command, args, env, 12_000, project.root, signal);
		if (signal?.aborted && reply.code === null) return { code: null, result: null };
		if (reply.code === null || !reply.out) throw Error(reply.err || "fixture did not return");
		return { code: reply.code, result: JSON.parse(reply.out) };
	}
	const call = (...args: string[]) => invoke(process.execPath, [fixture, "controller", fixtureConfig, ...args]);
	const interruptible = (signal: AbortSignal, ...args: string[]) =>
		invoke(process.execPath, [fixture, "controller", fixtureConfig, ...args], signal);
	const cli = (...args: string[]) => invoke(resolve("bin/band"), ["artifact-review", ...args]);
	const history = () =>
		JSON.parse(execFileSync(TASKS_BIN, ["show", task, "--json"], { cwd: project.root, env, encoding: "utf8" }));
	if (mode === "mutate")
		execFileSync(TASKS_BIN, ["note", task, "review: impl round 1 — verdict: accept; findings: none; reviewer: codex"], {
			cwd: project.root,
			env,
		});
	return { root, prepare, submit, call, cli, interruptible, key, work, history, request, authority, grant };
}

async function waitFor(path: string) {
	const until = Date.now() + 5_000;
	while (!existsSync(path) && Date.now() < until) await delay(25);
	expect(existsSync(path)).toBe(true);
}

describe("artifact review across controller processes", () => {
	it("passes the same frozen packet to two readers and captures a real out-of-band tracker mutation", async () => {
		const f = await processReview("mutate");
		const note = "review: impl round 2 — verdict: revise; findings: Important 1; reviewer: codex";
		expect(f.history().task.notes.map((entry: { text: string }) => entry.text)).not.toContain(note);
		const reply = await f.submit({ lead: "claude-sonnet-included", testEvidenceSpecialist: "pi-hyper-readonly" });
		expect(reply).toMatchObject({ code: 0, result: { status: "sealed", handoff: { harness: "claude-code" } } });
		expect(reply.result.input.packetDigest).toBe(f.work.packet.sha256);
		for (const slot of ["testEvidenceSpecialist", "lead"]) {
			const evidence = JSON.parse(readFileSync(join(f.root, `${slot}.evidence.json`), "utf8"));
			expect(evidence).toMatchObject({
				packetDigest: f.work.packet.sha256,
				roleDigest: f.work.role.sha256,
				rubricDigest: f.work.rubric.sha256,
				wrapperRead: 0,
				wrapperWrite: 3,
			});
		}
		expect(f.history().task.notes.map((entry: { text: string }) => entry.text)).toContain(note);
		expect(await f.cli("inspect", f.key)).toEqual(reply);
	});

	it("exposes the mapping during launch and keeps a stopped child liable until another controller sees drain", async () => {
		const f = await processReview("hold");
		const running = f.submit();
		const cancel = new AbortController();
		try {
			await waitFor(join(f.root, "lead.started"));
			const replay = await f.call("submit", f.request);
			expect(replay).toMatchObject({ code: 0, result: { status: "admitted", executionHeld: true } });
			writeFileSync(join(f.root, "interrupt-drain"), "");
			const stopping = f.interruptible(cancel.signal, ...cancelArgs(f.request));
			try {
				await waitFor(join(f.root, "drain.started"));
			} finally {
				cancel.abort();
				await stopping;
				rmSync(join(f.root, "interrupt-drain"));
			}
			const stopped = await f.call("inspect", f.key);
			expect(stopped).toMatchObject({
				code: 0,
				result: {
					attempt: replay.result.attempt,
					stop: "cancelled",
					status: "draining",
					executionHeld: true,
					reviewHeld: true,
				},
			});
			expect(await f.call("permit", f.key, replay.result.attempt, sha("fixture verdict"))).toMatchObject({ code: 2 });
		} finally {
			writeFileSync(join(f.root, "release"), "");
			await running;
		}
		const drained = await f.call(...cancelArgs(f.request));
		expect(drained).toMatchObject({
			code: 0,
			result: { status: "stopped", executionHeld: false, reviewHeld: false, handoff: null },
		});
	});

	it.each([
		["cancel", false],
		["cancel", true],
		["deadline", false],
		["deadline", true],
		["revocation", false],
		["revocation", true],
	] as const)("arbitrates %s reports from separate processes with permit first=%s", async (reason, permitFirst) => {
		const f = await processReview("ordinary");
		const review = await f.submit({ lead: "claude-sonnet-included" });
		expect(review).toMatchObject({ code: 0, result: { status: "sealed" } });
		const args = ["permit", f.key, review.result.attempt, review.result.handoff.outputDigest];
		const permit = permitFirst ? await f.call(...args) : null;
		if (reason === "cancel") await f.call(...cancelArgs(f.request));
		else if (reason === "deadline") writeFileSync(join(f.root, "clock"), String(f.grant.deadlineMs));
		else rmSync(f.authority);
		const retried = await f.call(...args);
		if (!permit) {
			expect(retried).toMatchObject({ code: 2, result: { status: "refused" } });
			expect((await f.call("inspect", f.key)).result).toMatchObject({ permit: null, handoff: null });
			return;
		}
		expect(permit).toMatchObject({ code: 0, result: { attempt: review.result.attempt } });
		expect((await f.call("inspect", f.key)).result).toMatchObject({ permit: permit.result, reviewHeld: true });
		expect(retried).toEqual(permit);
		const receipt = join(f.root, "result.json");
		writeFileSync(
			receipt,
			JSON.stringify({
				permit: permit.result,
				publication: { outcome: "refused", receiptDigest: sha("fenced stale source") },
			}),
		);
		expect(await f.call("ack", f.key, receipt)).toMatchObject({
			code: 0,
			result: { status: "refused", reviewHeld: false },
		});
	});
});

describe("artifact review source binding fences", () => {
	it("refuses a changed route digest before calling the participant", async () => {
		const f = review();
		const request = JSON.parse(readFileSync(f.request, "utf8"));
		const route = await f.runtime.resolve("pi-hyper-readonly", request.work.source);
		f.runtime.resolve = () => ({ ...route, digest: sha("changed route") });
		expect(await f.command("submit", f.request)).toMatchObject({ exitCode: 2 });
		expect(f.launches).toEqual([]);
	});

	it("fences an absent key durably before a delayed submit", async () => {
		const f = review();
		const key = "fixture-key";
		const namespace = f.options.store.namespace;
		const digest = sha("frozen");
		const stopped = await f.command("cancel", key, namespace, digest);
		expect(stopped).toMatchObject({
			exitCode: 0,
			output: { status: "cancelled-before-admission", dispatchKey: key, namespace, bindingDigest: digest },
		});
		expect(await f.command("inspect", key)).toEqual(stopped);
		f.set({ expectedNamespace: namespace, expectedBindingDigest: digest });
		expect(await f.command("submit", f.request)).toEqual(stopped);
		f.set({ expectedNamespace: namespace, expectedBindingDigest: sha("different") });
		expect(await f.command("submit", f.request)).toMatchObject({ exitCode: 2 });
		expect(f.launches).toEqual([]);
	});
});

it("rejects a different journal namespace without fencing or admitting the key", async () => {
	const f = review();
	const expectedBindingDigest = sha("frozen");
	f.set({ expectedNamespace: "wrong-namespace", expectedBindingDigest });
	expect(await f.command("submit", f.request)).toMatchObject({ exitCode: 2 });
	expect(await f.command(...cancelArgs(f.request))).toMatchObject({ exitCode: 2 });
	expect(await f.command("inspect", "fixture-key")).toMatchObject({ output: { status: "absent" } });
	expect(f.launches).toEqual([]);
});

it("refuses a same-reference grant change before startup", async () => {
	const f = review();
	f.authority.deadlineMs += 1000;
	expect(await f.command("submit", f.request)).toMatchObject({ exitCode: 2 });
	expect(await f.command("inspect", "fixture-key")).toMatchObject({ output: { status: "absent" } });
	expect(f.launches).toEqual([]);
});

it("recovers a cancelled absent key with a new controller and no authority file", async () => {
	const f = await processReview("ordinary");
	f.prepare();
	rmSync(f.authority);
	const cancelled = await f.call(...cancelArgs(f.request));
	expect(cancelled).toMatchObject({
		code: 0,
		result: { status: "cancelled-before-admission", dispatchKey: f.key },
	});
	expect(await f.call("inspect", f.key)).toEqual(cancelled);
	expect(await f.call("submit", f.request)).toEqual(cancelled);
	expect(existsSync(join(f.root, "lead.started"))).toBe(false);
});

it("fences cancellation when another controller is already resolving the route", async () => {
	const f = await processReview("hold-admission");
	const submitting = f.submit();
	let cancelled: Awaited<ReturnType<typeof f.call>> | undefined;
	try {
		await waitFor(join(f.root, "route.resolving"));
		cancelled = await f.call(...cancelArgs(f.request));
	} finally {
		writeFileSync(join(f.root, "route.release"), "");
		expect(await submitting).toEqual(cancelled);
	}
	expect(cancelled).toMatchObject({ code: 0, result: { status: "cancelled-before-admission" } });
	expect(await f.call("inspect", f.key)).toEqual(cancelled);
	expect(existsSync(join(f.root, "lead.started"))).toBe(false);
});
