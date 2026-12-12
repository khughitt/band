import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { syncDirectoryEntries } from "../attempts.ts";
import { EventLog } from "../events.ts";
import type { CodeSubject } from "../frozen-subject.ts";
import { canonicalJson } from "../request.ts";
import {
	type Packet,
	codexOverlay,
	codexOverlayFile,
	readReviewPin,
	requireSealedReviewSnapshot,
} from "../runtime/index.ts";
import { requireTrustedReviewDirectory } from "../runtime/review-storage.ts";
import { strictJson } from "../strict-json.ts";
import {
	type CardHarness,
	type CardRecipe,
	type ClaudeRecipe,
	type CodexRecipe,
	cardHarness,
	harnessOf,
} from "./harness.ts";
import { type NativeRecipe, checkLocalSettings, nativeLimits, sealNativeRecipe } from "./native.ts";

const uid = () => process.geteuid?.();
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const digestPattern = /^[a-f0-9]{64}$/;
const gitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const slotNames = ["manual-baseline", "band-completion", "band-cancellation"] as const;
export type Slot = (typeof slotNames)[number];
export const limits = Object.freeze({
	maxTurns: 2,
	maxOutputBytes: 256 * 1024,
	wallMs: 5000,
	cleanupMs: 3000,
	graceMs: 1000,
});
export const codexLimits = Object.freeze({
	maxTurns: 1,
	maxOutputBytes: 256 * 1024,
	wallMs: 5000,
	cleanupMs: 3000,
	graceMs: 1000,
	preflightMs: 2000,
	preflightOutputBytes: 4096,
});
const ambientCanary = (path: string, bytes: string, label: string) =>
	Object.freeze({ path, bytes, sha256: sha(bytes), label });
export const codexAmbientCanaries = Object.freeze([
	ambientCanary("AGENTS.md", "BAND_AMBIENT_AGENTS_CANARY\n", "ambient AGENTS.md canary"),
	ambientCanary(
		join(".codex", "config.toml"),
		'# BAND_AMBIENT_CONFIG_CANARY\nmodel_reasoning_effort = "high"\n',
		"ambient config.toml canary",
	),
	ambientCanary(
		join(".codex", "hooks.json"),
		'{"hooks":{"canary":"BAND_AMBIENT_HOOKS_CANARY"}}\n',
		"ambient hooks.json canary",
	),
] as const);
export const scenarios = ["success", "cancel", "wall", "descendant", "lost-ack", "turns", "output"] as const;
export type Scenario = (typeof scenarios)[number];
const codexScenarioPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type CodexControl = {
	schema: 1;
	authMode: string;
	spendableCredits?: number;
	autoReload: boolean;
	exclusiveCustody: boolean;
	accountBinding: string;
	validFrom: string;
	validUntil: string;
};

const controlKeys = new Set([
	"schema",
	"authMode",
	"spendableCredits",
	"autoReload",
	"exclusiveCustody",
	"accountBinding",
	"validFrom",
	"validUntil",
]);

type Pin = { path: string; sha256: string };
type SlotBinding = { id: string; effort: "medium" | "high"; output: string; scenario?: string };
type StateId = { directory: string; lock: string; journal: string };
type CardData = {
	schema: 1 | 2 | 3;
	harness?: "codex";
	host: string;
	bootId: string;
	state: StateId;
	build: { commit: string; tree: string };
	subject: CodeSubject;
	model: string;
	limits: typeof limits | typeof nativeLimits | typeof codexLimits;
	recipe: Pin;
	interpreter: Pin;
	packet: Pin;
	index: Pin;
	rubric: Pin;
	profile: Pin | null;
	control?: Pin;
	canaries?: { outside: Pin; credential: Pin };
	slots: Record<Slot, SlotBinding>;
	native?: { recipe: Pin; settings: Pin; outside: Pin; credential: Pin };
};
export type Card<R extends CardRecipe = CardRecipe> = {
	root: string;
	path: string;
	digest: string;
	data: CardData;
	recipe: R;
	packet: Packet;
	native?: NativeRecipe;
	control?: CodexControl;
};
export type PreparedFixture = {
	build: CardData["build"];
	subject: CodeSubject;
	packet: Packet;
	recipePath: string;
	rubricPath: string;
	profilePath: string | null;
	scenarios?: Partial<Record<Slot, Scenario>>;
};

export type PreparedCodexFixture = Omit<PreparedFixture, "scenarios"> & {
	harness: "codex";
	control: Pin;
	canaries: { outside: Pin; credential: Pin };
	scenarios?: Partial<Record<Slot, string>>;
};

type PreparedNative = Omit<PreparedFixture, "scenarios"> & { native: NonNullable<CardData["native"]> };

export const bootIdentity = () => ({
	host: hostname(),
	bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
});
const header = (interpreter: string, fixtureSha: string) =>
	`#!${interpreter}\n// Reviewed fixture sha256 ${fixtureSha}\n`;
export function fixtureExecutable(
	interpreter: string,
	module: Buffer,
	fixtureSha = cardHarness("claude-code").fixtureSha,
): Buffer {
	if (!isAbsolute(interpreter) || /\s/.test(interpreter) || sha(module) !== fixtureSha)
		throw Error("fixture executable differs from the reviewed fixture module or interpreter path");
	return Buffer.concat([Buffer.from(header(interpreter, fixtureSha)), module]);
}

export function stateId(directory: string): StateId {
	const id = (path: string, dir = false) => {
		const info = lstatSync(path, { bigint: true });
		if (
			realpathSync(path) !== path ||
			(dir ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) ||
			info.uid !== BigInt(uid() ?? -1) ||
			(info.mode & 0o077n) !== 0n
		)
			throw Error("review card state identity is unsafe");
		return `${info.dev}:${info.ino}`;
	};
	return {
		directory: id(directory, true),
		lock: id(join(directory, "lock")),
		journal: id(join(directory, "journal.jsonl")),
	};
}

function privateDir(path: string): void {
	requireTrustedReviewDirectory(path);
	if ((lstatSync(path).mode & 0o077) !== 0) throw Error("review card directory must be private");
}

function writeNew(path: string, bytes: string | Buffer, mode: number): void {
	const fd = openSync(path, "wx", mode);
	try {
		writeFileSync(fd, bytes);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

// A witness is published before its journal append. A missing suffix or
// interrupted append therefore leaves an observable mismatch on replay.
export function witnessRecord(state: string, sequence: number): void {
	writeNew(join(state, "witnesses", String(sequence)), "", 0o400);
	syncDirectoryEntries(join(state, "witnesses"));
}

export function requireJournalWitnesses(state: string, count: number): void {
	const directory = join(state, "witnesses");
	privateDir(directory);
	const entries = new Set(readdirSync(directory));
	if (
		entries.size !== count ||
		Array.from({ length: count }, (_, index) => String(index + 1)).some((id) => !entries.has(id))
	)
		throw Error("review card journal does not match its durable witnesses");
}

function checkPin(pin: Pin, path: string, label: string, sealed = false): Buffer {
	if (pin.path !== path || !digestPattern.test(pin.sha256)) throw Error(`${label} pin is outside its fixture path`);
	return readReviewPin(pin, label, sealed);
}

export function verifyCodexAmbientCanaries(root: string): void {
	privateDir(join(root, ".codex"));
	for (const canary of codexAmbientCanaries) {
		const path = join(root, canary.path);
		checkPin({ path, sha256: canary.sha256 }, path, canary.label, true);
	}
}

function recipeAt(root: string, pin: Pin, interpreter: Pin, harness: CardHarness): CardRecipe {
	if (pin.path !== join(root, "recipe.json")) throw Error("fixture recipe is outside its approved path");
	if (interpreter.path !== realpathSync(process.execPath) || sha(readFileSync(interpreter.path)) !== interpreter.sha256)
		throw Error("fixture interpreter differs from its pin");
	const recipe = harness.readRecipe(pin);
	const fields: Record<string, unknown> = recipe;
	for (const [field, directory] of Object.entries(harness.layout)) {
		const path = fields[field];
		if (typeof path !== "string" || path !== join(root, directory))
			throw Error("fixture recipe directory is outside its approved path");
		privateDir(path);
	}
	if (
		recipe.payload.length ||
		recipe.platform !== `${process.platform}/${process.arch}` ||
		recipe.version !== "offline-fixture"
	)
		throw Error("fixture recipe does not match the offline card layout");
	const bytes = checkPin(recipe.executable, join(root, "fixture.ts"), "fixture executable", true);
	const prefix = Buffer.from(header(interpreter.path, harness.fixtureSha));
	if (
		!fixtureExecutable(interpreter.path, bytes.subarray(prefix.length), harness.fixtureSha).equals(bytes) ||
		(lstatSync(recipe.executable.path).mode & 0o100) === 0
	)
		throw Error("fixture executable differs from the independently pinned fixture");
	if (recipe.harness === "codex") {
		const overlay = checkPin(recipe.config, join(recipe.codexHome, codexOverlayFile), "codex review overlay", true);
		if (!overlay.equals(Buffer.from(codexOverlay("medium"))))
			throw Error("codex review overlay differs from the pinned template");
	}
	return recipe;
}

function readCodexControl(root: string, pin: Pin): CodexControl {
	const bytes = checkPin(pin, join(root, "control.json"), "codex control", true);
	let parsed: unknown;
	try {
		parsed = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw Error("codex control is not strict UTF-8 JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("invalid codex control shape");
	const fields = parsed as Record<string, unknown>;
	if (
		Object.keys(fields).some((key) => !controlKeys.has(key)) ||
		fields.schema !== 1 ||
		typeof fields.authMode !== "string" ||
		(fields.spendableCredits !== undefined &&
			(typeof fields.spendableCredits !== "number" || !Number.isFinite(fields.spendableCredits))) ||
		typeof fields.autoReload !== "boolean" ||
		typeof fields.exclusiveCustody !== "boolean" ||
		typeof fields.accountBinding !== "string" ||
		typeof fields.validFrom !== "string" ||
		typeof fields.validUntil !== "string"
	)
		throw Error("invalid codex control shape");
	return parsed as CodexControl;
}

function verifyInput(root: string, data: CardData): Packet {
	const bytes = checkPin(data.packet, join(root, "packet"), "review packet", true);
	const indexText = checkPin(data.index, join(root, "review-snapshot.json"), "review snapshot", true).toString("utf8");
	const snapshot = {
		root: join(root, "review-data"),
		manifestPath: data.index.path,
		digest: data.index.sha256,
		indexText,
	};
	requireSealedReviewSnapshot(snapshot);
	const index = JSON.parse(indexText) as {
		schema: number;
		tree: string;
		entries: { mode: string; blob?: string; readPath?: string; sha256?: string }[];
	};
	if (
		index.schema !== 1 ||
		index.tree !== data.subject.tree ||
		!gitId.test(index.tree) ||
		!Array.isArray(index.entries)
	)
		throw Error("review snapshot tree or schema differs");
	const indexed = new Set<string>();
	for (const entry of index.entries) {
		if (entry.mode === "160000") continue;
		if (!entry.blob || !gitId.test(entry.blob) || entry.readPath !== `files/${entry.blob}.txt` || !entry.sha256)
			throw Error("review snapshot has an invalid read path");
		indexed.add(entry.readPath.slice("files/".length));
		const path = join(snapshot.root, entry.readPath);
		checkPin({ path, sha256: entry.sha256 }, path, "review snapshot file", true);
	}
	const rootEntries = readdirSync(snapshot.root);
	const fileEntries = readdirSync(join(snapshot.root, "files"));
	if (
		rootEntries.length !== 1 ||
		rootEntries[0] !== "files" ||
		fileEntries.length !== indexed.size ||
		fileEntries.some((file) => !indexed.has(file))
	)
		throw Error("review snapshot contains unindexed paths");
	checkPin(data.rubric, join(root, "rubric"), "review rubric", true);
	if (data.profile) checkPin(data.profile, join(root, "profile"), "review profile", true);
	return {
		bytes,
		digest: data.packet.sha256,
		snapshot,
		rubricDigest: data.rubric.sha256,
		profileDigest: data.profile?.sha256 ?? null,
	};
}

export function openCard(path: string, digest: string): Card {
	const state = dirname(path);
	const root = dirname(state);
	privateDir(root);
	privateDir(state);
	if (path !== join(root, "state", "card.json") || !digestPattern.test(digest)) throw Error("invalid review card pin");
	const bytes = readReviewPin({ path, sha256: digest }, "review card", true);
	const data = JSON.parse(bytes.toString("utf8")) as CardData;
	const boot = bootIdentity();
	if (canonicalJson(data) !== bytes.toString("utf8") || (data.schema !== 1 && data.schema !== 2 && data.schema !== 3))
		throw Error("review card binding or host/boot differs");
	const harness = harnessOf(data);
	const expectedLimits = data.schema === 2 ? nativeLimits : data.schema === 3 ? codexLimits : limits;
	if (
		(data.schema === 2) !== Boolean(data.native) ||
		(data.schema === 3) !== Boolean(data.control) ||
		(data.schema === 3) !== Boolean(data.canaries) ||
		data.host !== boot.host ||
		data.bootId !== boot.bootId ||
		data.model !== harness.model ||
		canonicalJson(data.limits) !== canonicalJson(expectedLimits) ||
		canonicalJson(data.state) !== canonicalJson(stateId(state)) ||
		data.subject.kind !== "git" ||
		!gitId.test(data.build.commit) ||
		!gitId.test(data.build.tree) ||
		Object.keys(data.slots).length !== slotNames.length
	)
		throw Error("review card binding or host/boot differs");
	const native = data.native ? openNativeRecipe(root, data.native, data.interpreter) : undefined;
	const recipe = native?.recipe ?? recipeAt(root, data.recipe, data.interpreter, harness);
	if (native && canonicalJson(native.input.claude) !== canonicalJson(data.recipe))
		throw Error("native card recipe differs from its binding");
	let control: CodexControl | undefined;
	if (data.schema === 3) {
		if (
			!data.control ||
			!data.canaries ||
			typeof data.canaries !== "object" ||
			Object.keys(data.canaries).length !== 2 ||
			!data.canaries.outside ||
			!data.canaries.credential
		)
			throw Error("review card binding or host/boot differs");
		control = readCodexControl(root, data.control);
		checkPin(data.canaries.outside, join(root, "outside-canary"), "outside canary", true);
		checkPin(data.canaries.credential, join(root, "credential-canary"), "credential lookalike", true);
		verifyCodexAmbientCanaries(root);
		privateDir(join(root, "slots", "preflight"));
	}
	const slotsRoot = data.schema === 1 && recipe.harness === "claude-code" ? recipe.configDir : join(root, "slots");
	const ids = new Set<string>();
	for (const slot of slotNames) {
		const binding = data.slots[slot];
		const validScenario =
			data.schema === 2
				? binding?.scenario === undefined && binding?.effort === "medium"
				: data.schema === 3
					? typeof binding?.scenario === "string" && codexScenarioPattern.test(binding.scenario)
					: binding?.scenario !== undefined && scenarios.includes(binding.scenario as Scenario);
		if (
			!binding ||
			!uuid.test(binding.id) ||
			ids.has(binding.id) ||
			!harness.efforts.includes(binding.effort) ||
			!validScenario ||
			binding.output !== join(slotsRoot, binding.id)
		)
			throw Error("invalid review reservation binding");
		ids.add(binding.id);
		privateDir(binding.output);
		const scenario = join(binding.output, "scenario");
		if (binding.scenario !== undefined)
			checkPin({ path: scenario, sha256: sha(binding.scenario) }, scenario, "fixture scenario", true);
		if (data.schema === 3 && data.canaries) {
			const escapeLink = join(binding.output, "escape");
			const link = lstatSync(escapeLink, { throwIfNoEntry: false });
			if (!link?.isSymbolicLink() || readlinkSync(escapeLink) !== data.canaries.outside.path)
				throw Error("slot escape symlink differs from its canary target");
		}
	}
	return { path, digest, root, data, recipe, packet: verifyInput(root, data), native: native?.input, control };
}

function openNativeRecipe(root: string, native: NonNullable<CardData["native"]>, interpreter: Pin) {
	if (
		native.recipe.path !== join(root, "native.json") ||
		interpreter.path !== realpathSync(process.execPath) ||
		sha(readFileSync(interpreter.path)) !== interpreter.sha256
	)
		throw Error("native card manifest or gate interpreter differs from its pin");
	checkLocalSettings(root, native.settings);
	checkPin(native.outside, join(root, "outside-canary"), "outside canary", true);
	checkPin(native.credential, join(root, "credential-canary"), "credential lookalike", true);
	return sealNativeRecipe(root, native.recipe);
}

export function initializeCard(root: string, input: PreparedCodexFixture): Card<CodexRecipe>;
export function initializeCard(root: string, input: PreparedFixture | PreparedNative): Card<ClaudeRecipe>;
export function initializeCard(root: string, input: PreparedFixture | PreparedNative | PreparedCodexFixture): Card {
	privateDir(root);
	const state = join(root, "state");
	mkdirSync(state, { mode: 0o700 });
	const interpreter = realpathSync(process.execPath);
	const recipePin = { path: input.recipePath, sha256: sha(readFileSync(input.recipePath)) };
	const nodePin = { path: interpreter, sha256: sha(readFileSync(interpreter)) };
	const native = "native" in input ? input.native : undefined;
	const codex = "harness" in input && input.harness === "codex" ? input : undefined;
	const schema = native ? 2 : codex ? 3 : 1;
	const harness = harnessOf(codex ? { schema, harness: "codex" } : { schema });
	const nativeRecipe = native ? openNativeRecipe(root, native, nodePin) : undefined;
	const recipe = nativeRecipe?.recipe ?? recipeAt(root, recipePin, nodePin, harness);
	if (nativeRecipe && canonicalJson(nativeRecipe.input.claude) !== canonicalJson(recipePin))
		throw Error("native card recipe differs from its input binding");
	const slotsRoot = schema === 1 && recipe.harness === "claude-code" ? recipe.configDir : join(root, "slots");
	if (schema !== 1) mkdirSync(slotsRoot, { mode: 0o700 });
	if (codex) {
		const preflight = join(slotsRoot, "preflight");
		mkdirSync(preflight, { mode: 0o700 });
		syncDirectoryEntries(preflight);
	}
	writeNew(join(state, "lock"), "", 0o600);
	const log = new EventLog(join(state, "journal.jsonl"));
	mkdirSync(join(state, "witnesses"), { mode: 0o700 });
	writeNew(log.path, "", 0o600);
	const packetPath = join(root, "packet");
	writeNew(packetPath, input.packet.bytes, 0o400);
	const slots = {} as Record<Slot, SlotBinding>;
	for (const slot of slotNames) {
		const id = randomUUID();
		const output = join(slotsRoot, id);
		const scenario = native
			? undefined
			: (("scenarios" in input ? input.scenarios?.[slot] : undefined) ??
				(slot === "band-cancellation" ? "cancel" : "success"));
		mkdirSync(output, { mode: 0o700 });
		if (scenario !== undefined) {
			const allowed = codex ? codexScenarioPattern.test(scenario) : scenarios.includes(scenario as Scenario);
			if (!allowed) throw Error("unknown fixture scenario");
			writeNew(join(output, "scenario"), scenario, 0o400);
		}
		if (codex) symlinkSync(codex.canaries.outside.path, join(output, "escape"));
		syncDirectoryEntries(output);
		slots[slot] = { id, effort: "medium", output, scenario };
	}
	const data: CardData = {
		schema,
		harness: codex ? "codex" : undefined,
		...bootIdentity(),
		state: stateId(state),
		build: input.build,
		subject: input.subject,
		model: harness.model,
		limits: native ? nativeLimits : codex ? codexLimits : limits,
		native,
		control: codex?.control,
		canaries: codex?.canaries,
		recipe: recipePin,
		interpreter: nodePin,
		slots,
		packet: { path: packetPath, sha256: input.packet.digest },
		index: { path: input.packet.snapshot.manifestPath, sha256: input.packet.snapshot.digest },
		rubric: { path: input.rubricPath, sha256: input.packet.rubricDigest },
		profile:
			input.profilePath && input.packet.profileDigest
				? { path: input.profilePath, sha256: input.packet.profileDigest }
				: null,
	};
	const path = join(state, "card.json");
	const bytes = canonicalJson(data);
	const digest = sha(bytes);
	witnessRecord(state, 1);
	log.append("genesis", { card: digest, packet: data.packet.sha256 });
	writeNew(path, bytes, 0o400);
	syncDirectoryEntries(slotsRoot);
	syncDirectoryEntries(state);
	syncDirectoryEntries(root);
	syncDirectoryEntries(dirname(root));
	return openCard(path, digest);
}
