import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { syncDirectoryEntries } from "../attempts.ts";
import { EventLog } from "../events.ts";
import type { CodeSubject } from "../frozen-subject.ts";
import { canonicalJson } from "../request.ts";
import { type Packet, readReviewPin, requireSealedReviewSnapshot } from "../runtime/index.ts";
import { requireTrustedReviewDirectory } from "../runtime/review-storage.ts";
import { type CardHarness, type CardRecipe, cardHarness, harnessOf } from "./harness.ts";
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
export const scenarios = ["success", "cancel", "wall", "descendant", "lost-ack", "turns", "output"] as const;
export type Scenario = (typeof scenarios)[number];

type Pin = { path: string; sha256: string };
type SlotBinding = { id: string; effort: "medium" | "high"; output: string; scenario?: Scenario };
type StateId = { directory: string; lock: string; journal: string };
type CardData = {
	schema: 1 | 2;
	host: string;
	bootId: string;
	state: StateId;
	build: { commit: string; tree: string };
	subject: CodeSubject;
	model: string;
	limits: typeof limits | typeof nativeLimits;
	recipe: Pin;
	interpreter: Pin;
	packet: Pin;
	index: Pin;
	rubric: Pin;
	profile: Pin | null;
	slots: Record<Slot, SlotBinding>;
	native?: { recipe: Pin; settings: Pin; outside: Pin; credential: Pin };
};
export type Card = {
	root: string;
	path: string;
	digest: string;
	data: CardData;
	recipe: CardRecipe;
	packet: Packet;
	native?: NativeRecipe;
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
		throw Error("fixture recipe does not match the offline Claude layout");
	const bytes = checkPin(recipe.executable, join(root, "fixture.ts"), "fixture executable", true);
	const prefix = Buffer.from(header(interpreter.path, harness.fixtureSha));
	if (
		!fixtureExecutable(interpreter.path, bytes.subarray(prefix.length), harness.fixtureSha).equals(bytes) ||
		(lstatSync(recipe.executable.path).mode & 0o100) === 0
	)
		throw Error("fixture executable differs from the independently pinned fixture");
	return recipe;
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
	if (canonicalJson(data) !== bytes.toString("utf8") || (data.schema !== 1 && data.schema !== 2))
		throw Error("review card binding or host/boot differs");
	const harness = harnessOf(data);
	if (
		(data.schema === 2) !== Boolean(data.native) ||
		data.host !== boot.host ||
		data.bootId !== boot.bootId ||
		data.model !== harness.model ||
		canonicalJson(data.limits) !== canonicalJson(data.native ? nativeLimits : limits) ||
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
	const ids = new Set<string>();
	for (const slot of slotNames) {
		const binding = data.slots[slot];
		if (
			!binding ||
			!uuid.test(binding.id) ||
			ids.has(binding.id) ||
			!harness.efforts.includes(binding.effort) ||
			(data.native
				? binding.scenario !== undefined || binding.effort !== "medium"
				: binding.scenario === undefined || !scenarios.includes(binding.scenario)) ||
			binding.output !== join(data.native ? join(root, "slots") : recipe.configDir, binding.id)
		)
			throw Error("invalid review reservation binding");
		ids.add(binding.id);
		privateDir(binding.output);
		const scenario = join(binding.output, "scenario");
		if (binding.scenario !== undefined)
			checkPin({ path: scenario, sha256: sha(binding.scenario) }, scenario, "fixture scenario", true);
	}
	return { path, digest, root, data, recipe, packet: verifyInput(root, data), native: native?.input };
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

export function initializeCard(root: string, input: PreparedFixture | PreparedNative): Card {
	privateDir(root);
	const state = join(root, "state");
	mkdirSync(state, { mode: 0o700 });
	const interpreter = realpathSync(process.execPath);
	const recipePin = { path: input.recipePath, sha256: sha(readFileSync(input.recipePath)) };
	const nodePin = { path: interpreter, sha256: sha(readFileSync(interpreter)) };
	const native = "native" in input ? input.native : undefined;
	const schema = native ? 2 : 1;
	const harness = harnessOf({ schema });
	const nativeRecipe = native ? openNativeRecipe(root, native, nodePin) : undefined;
	const recipe = nativeRecipe?.recipe ?? recipeAt(root, recipePin, nodePin, harness);
	if (nativeRecipe && canonicalJson(nativeRecipe.input.claude) !== canonicalJson(recipePin))
		throw Error("native card recipe differs from its input binding");
	const slotsRoot = native ? join(root, "slots") : recipe.configDir;
	if (native) mkdirSync(slotsRoot, { mode: 0o700 });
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
			if (!scenarios.includes(scenario)) throw Error("unknown fixture scenario");
			writeNew(join(output, "scenario"), scenario, 0o400);
		}
		syncDirectoryEntries(output);
		slots[slot] = { id, effort: "medium", output, scenario };
	}
	const data: CardData = {
		schema,
		...bootIdentity(),
		state: stateId(state),
		build: input.build,
		subject: input.subject,
		model: harness.model,
		limits: native ? nativeLimits : limits,
		native,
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
