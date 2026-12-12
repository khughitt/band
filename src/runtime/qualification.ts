import { createHash } from "node:crypto";
import {
	constants,
	chmodSync,
	closeSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { setImmediate } from "node:timers/promises";
import { captureCommand } from "../capture.ts";
import type { RouteBinding, RouteEntry, Selection } from "../config.ts";
import { type Grant, isPiReviewGrant } from "../grant.ts";
import { canonicalJson } from "../request.ts";
import { strictJson } from "../strict-json.ts";
import { requireTrustedReviewDirectory } from "./review-storage.ts";

export type Checked<T> = { ok: true; value: T } | { ok: false; check: string; detail: string };
export type Observation = {
	accountBinding: string | null;
	allowance: "available" | "exhausted" | "unknown";
	overflow: "disabled" | "unverified";
	coversPending: boolean;
	validUntil: string | null;
};
export type VerifyDeps = {
	now: () => number;
	capture: typeof captureCommand;
	verifyProvider: (
		control: Extract<Control, { mode: "provider" }>,
		signal: AbortSignal,
	) => Promise<Checked<Observation>>;
};
export type Verified = {
	selection: Selection;
	recipe: Recipe;
	qualification: Qualification;
	observation: Observation;
	loginValidUntil: number | null;
	env: Readonly<Record<string, string>>;
};

class Refusal extends Error {
	readonly check: string;

	constructor(check: string, detail: string) {
		super(detail);
		this.check = check;
	}
}

const bad = (check: string, detail: string): never => {
	throw new Refusal(check, detail);
};
const invalid = (detail: string): never => bad("review-route-input-invalid", detail);
const funding = (detail: string): never => bad("included-funding-unverified", detail);
const authMismatch = () => bad("review-auth-mismatch", "native plan sign-in or stable account identity is unavailable");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

type Decode<T> = (value: unknown, field: string) => T;
type Dict = Record<string, unknown>;
const object = (value: unknown, field: string): Dict => {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
	return value as Dict;
};
const literal =
	<T extends string | number | boolean>(...options: T[]): Decode<T> =>
	(value, field) =>
		options.includes(value as T) ? (value as T) : invalid(field);
const id: Decode<string> = (value, field) =>
	typeof value === "string" && value.trim() && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
		? value
		: invalid(field);
const digest: Decode<string> = (value, field) =>
	/^[a-f0-9]{64}$/.test(id(value, field)) ? (value as string) : invalid(field);
const abs: Decode<string> = (value, field) => {
	const path = id(value, field);
	if (!isAbsolute(path) || normalize(path) !== path || path.endsWith("/") || path.includes("\\")) invalid(field);
	return path;
};
const instant: Decode<string> = (value, field) => {
	const text = id(value, field);
	const timestamp = Date.parse(text);
	if (
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text) ||
		!Number.isFinite(timestamp) ||
		new Date(timestamp).toISOString().slice(0, 19) !== text.slice(0, 19)
	)
		invalid(field);
	return text;
};
const integer =
	(min: number): Decode<number> =>
	(value, field) =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : invalid(field);

function shape<S extends Record<string, Decode<unknown>>>(schema: S): Decode<{ [K in keyof S]: ReturnType<S[K]> }> {
	return (value, field) => {
		const input = object(value, field);
		if (Object.keys(input).some((key) => !Object.hasOwn(schema, key))) invalid(`${field} has an unexpected field`);
		return Object.fromEntries(
			Object.entries(schema).map(([key, read]) => [key, read(input[key], `${field}.${key}`)]),
		) as { [K in keyof S]: ReturnType<S[K]> };
	};
}

function list<T>(item: Decode<T>, key: (value: T) => string): Decode<T[]> {
	return (value, field) => {
		if (!Array.isArray(value)) return invalid(field);
		const items = value.map((element, index) => item(element, `${field}[${index}]`));
		if (new Set(items.map(key)).size !== items.length) invalid(`${field} has duplicate entries`);
		return items;
	};
}

const pin = shape({ path: abs, sha256: digest });
export type Pin = ReturnType<typeof pin>;
const baseRecipe = {
	schema: literal(1),
	executable: pin,
	payload: list(pin, (p) => p.path),
	version: id,
	platform: id,
};
const piRecipe = shape({ ...baseRecipe, harness: literal("pi"), extension: pin });
const claudeRecipe = shape({
	...baseRecipe,
	harness: literal("claude-code"),
	home: abs,
	configDir: abs,
	xdgConfigHome: abs,
	xdgStateHome: abs,
	xdgCacheHome: abs,
});
const codexRecipe = shape({
	...baseRecipe,
	harness: literal("codex"),
	payload: (value, field) => (Array.isArray(value) && value.length === 0 ? [] : invalid(field)),
	home: abs,
	codexHome: abs,
	xdgConfigHome: abs,
	xdgStateHome: abs,
	xdgCacheHome: abs,
	config: pin,
});
export type Recipe = ReturnType<typeof piRecipe> | ReturnType<typeof claudeRecipe> | ReturnType<typeof codexRecipe>;

const boolean = literal(false, true);
const facts = shape({
	efforts: list(literal("medium", "high"), (effort) => effort),
	readConfined: boolean,
	contextIsolated: boolean,
	nativeIdentity: boolean,
	completion: boolean,
	cancellation: boolean,
	cleanup: boolean,
});
export type Facts = ReturnType<typeof facts>;
const proof = shape({
	accountBinding: digest,
	authMode: literal("native-plan"),
	overflow: literal("disabled"),
	controlKind: literal("provider-lock", "supervised-card"),
	controlRef: digest,
	observedAt: instant,
	validUntil: instant,
});
export type IncludedProof = ReturnType<typeof proof>;
const baseQualification = {
	schema: literal(1),
	platform: id,
	version: id,
	executableSha256: digest,
	recipeSha256: digest,
	model: id,
	facts,
	requires: shape({ bindingTokens: boolean, numericDebit: boolean }),
	maxPacketBytes: integer(1),
	cleanupTailMs: integer(0),
	evidenceRef: id,
};
const piQualification = shape({ ...baseQualification, harness: literal("pi"), funding: literal("metered") });
const claudeQualification = shape({
	...baseQualification,
	harness: literal("claude-code"),
	funding: (value, field) => {
		if (!value || object(value, field).overflow !== "disabled") funding("paid overflow control is not verified");
		return proof(value, field);
	},
});
export type Qualification = ReturnType<typeof piQualification> | ReturnType<typeof claudeQualification>;
const buildEvidenceFields = {
	schema: literal(1),
	version: id,
	platform: id,
	executableSha256: digest,
	buildRef: id,
	verificationRef: id,
};
const buildEvidence = shape({
	...buildEvidenceFields,
	harness: literal("pi", "claude-code"),
	applicationPayload: literal("embedded"),
});
const piPackageEvidence = shape({
	...buildEvidenceFields,
	harness: literal("pi"),
	applicationPayload: literal("pi-package-json"),
	packageJsonSha256: digest,
});

const exclusive = shape({
	mode: literal("exclusive"),
	accountBinding: digest,
	administratorRef: id,
	providerObservationRef: id,
	withdrawalDrainRef: id,
	observedAt: instant,
	validUntil: instant,
	soleAdministrator: literal(true),
	coversPending: literal(true),
});
const provider = shape({ mode: literal("provider"), accountBinding: digest, method: id, evidenceRef: id });
const card = shape({ mode: literal("card"), accountBinding: digest, cardDigest: digest });
export type Control = ReturnType<typeof exclusive> | ReturnType<typeof provider> | ReturnType<typeof card>;

function json(bytes: Buffer, field: string): unknown {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		try {
			return strictJson(text);
		} catch (error) {
			if (error instanceof Error && error.message === "duplicate JSON keys") invalid(`${field} has duplicate keys`);
			throw error;
		}
	} catch (error) {
		if (error instanceof Refusal) throw error;
		return invalid(`${field} is not strict UTF-8 JSON`);
	}
}

const MAX_INPUT = 1024 * 1024;
type PinRead = {
	copy?: { path: string; mode: number };
	staged?: boolean;
	metadata?: boolean;
	sealed?: boolean;
	inspect?: boolean;
};

function pinned(
	ref: Pin,
	field: string,
	{ copy, staged = false, metadata = false, sealed = false, inspect = false }: PinRead = {},
): Buffer {
	let fd: number | undefined;
	let output: number | undefined;
	try {
		if (realpathSync(ref.path) !== ref.path) return invalid(`${field} resolves through a link`);
		fd = openSync(ref.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const before = fstatSync(fd, { bigint: true });
		const bounded = metadata || (!copy && !staged && !inspect);
		if (
			!before.isFile() ||
			(before.mode & 0o022n) !== 0n ||
			(bounded && before.size > MAX_INPUT) ||
			(inspect && before.size > 512n * 1024n * 1024n)
		)
			return invalid(`${field} is not a bounded trusted regular file`);
		if (
			(staged || sealed) &&
			(before.uid !== BigInt(process.geteuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o222n) !== 0n)
		)
			return invalid(`${field} is not a sealed single-link file owned by the controller`);
		if (copy && (copy.mode & 0o100) !== 0 && (before.mode & 0o111n) === 0n)
			bad("review-runtime-mismatch", "runtime is not executable");
		if (copy) output = openSync(copy.path, "wx", copy.mode);
		const hash = createHash("sha256");
		const chunks: Buffer[] = [];
		const read = Buffer.allocUnsafe(64 * 1024);
		let size = 0;
		while (true) {
			const n = readSync(fd, read, 0, read.length, null);
			if (!n) break;
			size += n;
			if (size > before.size) return bad("review-route-pin-changed", `${field} changed during verification`);
			const bytes = read.subarray(0, n);
			hash.update(bytes);
			if (copy || inspect ? chunks.length === 0 : bounded) chunks.push(Buffer.from(bytes));
			if (output !== undefined) {
				let offset = 0;
				while (offset < n) offset += writeSync(output, bytes, offset, n - offset);
			}
		}
		const after = fstatSync(fd, { bigint: true });
		const named = staged ? lstatSync(ref.path, { bigint: true }) : statSync(ref.path, { bigint: true });
		if (
			after.dev !== named.dev ||
			after.ino !== named.ino ||
			BigInt(size) !== before.size ||
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs ||
			hash.digest("hex") !== ref.sha256
		)
			return bad("review-route-pin-changed", `${field} does not match its pin`);
		return Buffer.concat(chunks);
	} catch (error) {
		if (error instanceof Refusal) throw error;
		return bad("review-route-input-unreadable", `${field} could not be read`);
	} finally {
		if (output !== undefined) closeSync(output);
		if (fd !== undefined) closeSync(fd);
	}
}

function packagePin(recipe: Recipe): Pin | undefined {
	const [sidecar] = recipe.payload;
	if (!sidecar) return undefined;
	if (recipe.harness !== "pi") bad("review-runtime-mismatch", "runtime payload cannot be bound to its launcher");
	if (
		recipe.payload.length !== 1 ||
		sidecar.path !== join(dirname(recipe.executable.path), "package.json") ||
		sidecar.path === recipe.executable.path
	)
		bad("review-runtime-mismatch", "runtime payload must be the single adjacent Pi package.json");
	return sidecar;
}

function requireBuildEvidence(file: string, qualification: Qualification, sidecar: Pin | undefined): void {
	let evidence: ReturnType<typeof buildEvidence> | ReturnType<typeof piPackageEvidence>;
	try {
		const sha256 = digest(qualification.evidenceRef, "qualification.evidenceRef");
		const path = join(dirname(file), "evidence", `${sha256}.json`);
		const field = "runtime build evidence";
		const data = json(pinned({ path, sha256 }, field), field);
		evidence = sidecar ? piPackageEvidence(data, field) : buildEvidence(data, field);
	} catch {
		throw new Refusal("review-runtime-mismatch", "runtime build evidence is missing or invalid");
	}
	if (
		evidence.harness !== qualification.harness ||
		evidence.version !== qualification.version ||
		evidence.platform !== qualification.platform ||
		evidence.executableSha256 !== qualification.executableSha256
	)
		bad("review-runtime-mismatch", "runtime build evidence does not match the qualified executable");
	if ("packageJsonSha256" in evidence && evidence.packageJsonSha256 !== sidecar?.sha256)
		bad("review-runtime-mismatch", "runtime build evidence does not match the qualified Pi package.json");
}

function stageInstall(recipe: Recipe, directory: string, sidecar: Pin | undefined): Recipe {
	if (recipe.harness === "codex")
		return bad("review-runtime-mismatch", "a Codex recipe is not staged by the review install");
	const path = join(directory, "runtime");
	const header = pinned(recipe.executable, "runtime executable", { copy: { path, mode: 0o500 } });
	if (!header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
		bad("review-runtime-mismatch", "review runtime needs a self-contained native executable");
	const executable = { ...recipe.executable, path };
	if (recipe.harness === "claude-code") return { ...recipe, executable };
	const extension = { ...recipe.extension, path: join(directory, "snapshot-read.ts") };
	pinned(recipe.extension, "Pi read extension", { copy: { path: extension.path, mode: 0o400 } });
	const payload: Pin[] = [];
	if (sidecar) {
		const path = join(directory, "package.json");
		pinned(sidecar, "Pi package.json", { copy: { path, mode: 0o400 }, metadata: true });
		payload.push({ ...sidecar, path });
	}
	chmodSync(directory, 0o500);
	return { ...recipe, executable, extension, payload };
}

function requireStagedPiRuntime(recipe: Extract<Recipe, { harness: "pi" }>): Buffer | undefined {
	const directory = dirname(recipe.executable.path);
	requireTrustedReviewDirectory(directory);
	const sidecar = packagePin(recipe);
	const expected = sidecar ? ["package.json", "runtime", "snapshot-read.ts"] : ["runtime", "snapshot-read.ts"];
	const actual = readdirSync(directory).sort();
	if (
		(lstatSync(directory).mode & 0o7777) !== 0o500 ||
		recipe.executable.path !== join(directory, "runtime") ||
		recipe.extension.path !== join(directory, "snapshot-read.ts") ||
		actual.length !== expected.length ||
		actual.some((name, index) => name !== expected[index])
	)
		bad("review-runtime-mismatch", "staged Pi install directory is unsealed or has unexpected entries");
	pinned(recipe.executable, "staged Pi runtime", { staged: true });
	if ((lstatSync(recipe.executable.path).mode & 0o100) === 0)
		bad("review-runtime-mismatch", "staged Pi runtime is not executable");
	pinned(recipe.extension, "staged Pi read extension", { staged: true });
	return sidecar && pinned(sidecar, "staged Pi package.json", { staged: true, metadata: true });
}

export async function checkStagedPiRuntime(recipe: Extract<Recipe, { harness: "pi" }>): Promise<Checked<null>> {
	try {
		requireStagedPiRuntime(recipe);
	} catch (error) {
		return error instanceof Refusal
			? { ok: false, check: error.check, detail: error.message }
			: { ok: false, check: "review-runtime-mismatch", detail: "staged Pi install directory is unavailable or unsafe" };
	}
	// The first immediate can run in the same I/O iteration. Let the next poll deliver queued CLI signals.
	await setImmediate();
	await setImmediate();
	return { ok: true, value: null };
}

function requirePiMetadata(bytes: Buffer, version: string): void {
	const metadata = object(json(bytes, "Pi package.json"), "Pi package.json");
	if (metadata.version !== version) invalid("Pi package.json version differs from the recipe");
	if (metadata.piConfig === undefined) return;
	const config = object(metadata.piConfig, "Pi package.json piConfig");
	if (
		(config.name !== undefined && config.name !== "pi") ||
		(config.configDir !== undefined && config.configDir !== ".pi")
	)
		invalid("Pi package.json piConfig redirects the agent configuration");
}

export type ReviewLaunchWindow = { deadlineMs: number; directory: string };

export const reviewCleanupTail = (qualification: Pick<Qualification, "cleanupTailMs">) =>
	Math.max(1000, qualification.cleanupTailMs);

function trustedConfig(path: string): void {
	requireTrustedReviewDirectory(path);
	const st = statSync(path);
	if (!st.isDirectory() || (st.mode & 0o077) !== 0)
		invalid("isolated reviewer configuration directory must be private");
	const fromCwd = relative(process.cwd(), path);
	if (!fromCwd || (!isAbsolute(fromCwd) && !fromCwd.startsWith("../")))
		invalid("isolated reviewer configuration cannot be inside the controller worktree");
}

function readControl(file: string, included: IncludedProof): Control {
	try {
		const path = join(dirname(file), "controls", `${included.controlRef}.json`);
		const value = json(pinned({ path, sha256: included.controlRef }, "funding control"), "funding control");
		const mode = object(value, "funding control").mode;
		switch (mode) {
			case "exclusive":
				return exclusive(value, "funding control");
			case "provider":
				return provider(value, "funding control");
			case "card":
				return card(value, "funding control");
			default:
				return funding("unrecognized funding control");
		}
	} catch {
		return funding("funding control is missing, changed or invalid");
	}
}

function authObservation(
	result: Awaited<ReturnType<typeof captureCommand>>,
	now: number,
): Pick<Observation, "accountBinding" | "allowance"> & { loginValidUntil: number | null } {
	if (result.code !== 0 || result.timedOut) return authMismatch();
	return parseClaudeAuthObservation(result.rawOut, now);
}

export function parseClaudeAuthObservation(
	raw: Buffer,
	now: number,
): Pick<Observation, "accountBinding" | "allowance"> & { loginValidUntil: number | null } {
	if (raw.length > MAX_INPUT) return authMismatch();
	try {
		const status = object(json(raw, "auth status"), "auth status");
		const supported = new Set([
			"loggedIn",
			"authMethod",
			"apiProvider",
			"accountId",
			"subscriptionType",
			"email",
			"orgId",
			"orgName",
			"expiresAt",
			"allowance",
			"analyticsDisabled",
			"projectsDirectory",
			"configDirectory",
			"loginExpiresAt",
			"consoleProfileSignInOffered",
			"storedClaudeAiLogin",
			"planTier",
			"storedLoginOrganizationUuid",
		]);
		if (
			Object.keys(status).some((key) => !supported.has(key)) ||
			status.loggedIn !== true ||
			status.authMethod !== "claude.ai" ||
			status.apiProvider !== "firstParty" ||
			!(["pro", "max", "team", "enterprise"] as unknown[]).includes(status.subscriptionType) ||
			(status.storedClaudeAiLogin !== undefined && status.storedClaudeAiLogin !== true) ||
			(status.analyticsDisabled !== undefined && typeof status.analyticsDisabled !== "boolean") ||
			(status.consoleProfileSignInOffered !== undefined && typeof status.consoleProfileSignInOffered !== "boolean")
		)
			return authMismatch();
		for (const field of ["projectsDirectory", "configDirectory", "planTier"] as const) {
			if (status[field] !== undefined) id(status[field], field);
		}
		const legacyExpiry = status.expiresAt === undefined ? null : Date.parse(instant(status.expiresAt, "login expiry"));
		const loginExpiry =
			status.loginExpiresAt === undefined || status.loginExpiresAt === null
				? null
				: Date.parse(instant(status.loginExpiresAt, "login expiry"));
		if (legacyExpiry !== null && loginExpiry !== null && legacyExpiry !== loginExpiry) return authMismatch();
		const loginValidUntil = legacyExpiry ?? loginExpiry;
		if (loginValidUntil !== null && loginValidUntil <= now) return authMismatch();
		if (status.storedLoginOrganizationUuid !== undefined) {
			const storedOrg = id(status.storedLoginOrganizationUuid, "stored org");
			if (status.orgId === undefined || id(status.orgId, "org") !== storedOrg) return authMismatch();
		}
		const accountBinding =
			status.accountId !== undefined
				? sha(canonicalJson([status.apiProvider, id(status.accountId, "account")]))
				: status.orgId !== undefined
					? sha(canonicalJson([status.apiProvider, "org", id(status.orgId, "org")]))
					: authMismatch();
		const allowance =
			status.allowance === undefined
				? "unknown"
				: literal("available", "exhausted", "unknown")(status.allowance, "allowance");
		return { accountBinding, allowance, loginValidUntil };
	} catch {
		return authMismatch();
	}
}

function freeze<T>(value: T): T {
	if (value && typeof value === "object") for (const item of Object.values(Object.freeze(value))) freeze(item);
	return value;
}

export const productionReviewVerification: VerifyDeps = {
	now: Date.now,
	capture: captureCommand,
	verifyProvider: async () => ({
		ok: false,
		check: "included-funding-unverified",
		detail: "no provider control verifier is qualified",
	}),
};

export function readClaudeRecipe(pin: Pin): Extract<Recipe, { harness: "claude-code" }> {
	return claudeRecipe(json(pinned(pin, "recipe"), "recipe"), "recipe");
}

export function readCodexRecipe(pin: Pin): Extract<Recipe, { harness: "codex" }> {
	return codexRecipe(json(pinned(pin, "recipe"), "recipe"), "recipe");
}

export function verifyClaudeBuildEvidence(ref: Pin, recipe: Extract<Recipe, { harness: "claude-code" }>): void {
	const field = "native build evidence";
	const evidence = buildEvidence(json(pinned(ref, field, { sealed: true }), field), field);
	if (
		evidence.harness !== recipe.harness ||
		evidence.version !== recipe.version ||
		evidence.platform !== recipe.platform ||
		evidence.executableSha256 !== recipe.executable.sha256
	)
		bad("review-runtime-mismatch", "native build evidence does not match the reviewed Claude build");
}

export function inspectReviewFile(pin: Pin, label: string): Buffer {
	return pinned(pin, label, { inspect: true });
}

export function readReviewPin(pin: Pin, label: string, sealed = false): Buffer {
	return pinned(pin, label, { sealed });
}

export async function verifyReviewRoute(
	grant: Grant,
	selection: Selection,
	deps: VerifyDeps,
	signal: AbortSignal,
	launch?: ReviewLaunchWindow,
): Promise<Checked<Verified>> {
	const { entry } = selection;
	if (signal.aborted) return { ok: false, check: "review-runtime-mismatch", detail: "route verification cancelled" };
	if (
		!grant.reviewRoute ||
		canonicalJson(grant.reviewRoute) !== canonicalJson(selection) ||
		selection.binding.digest !== sha(canonicalJson(entry))
	) {
		return { ok: false, check: "review-route-pin-changed", detail: "route differs from the granted pin" };
	}
	let observationDir: string | undefined;
	let observationInstall: string | undefined;
	try {
		const recipeData = json(pinned({ path: entry.recipe_file, sha256: entry.recipe_sha256 }, "recipe"), "recipe");
		const qualificationData = json(
			pinned(
				{
					path: entry.qualification_file,
					sha256: entry.qualification_sha256,
				},
				"qualification",
			),
			"qualification",
		);
		const recipe = entry.harness === "pi" ? piRecipe(recipeData, "recipe") : claudeRecipe(recipeData, "recipe");
		const qualification =
			entry.harness === "pi"
				? piQualification(qualificationData, "qualification")
				: claudeQualification(qualificationData, "qualification");
		if (
			recipe.version !== qualification.version ||
			recipe.platform !== qualification.platform ||
			recipe.platform !== `${process.platform}/${process.arch}` ||
			qualification.model !== entry.model ||
			qualification.executableSha256 !== recipe.executable.sha256 ||
			qualification.recipeSha256 !== entry.recipe_sha256
		)
			bad("review-runtime-mismatch", "runtime, platform, model or qualification tuple differs");
		const { efforts, ...required } = qualification.facts;
		if (!efforts.includes("medium") || !efforts.includes("high") || Object.values(required).some((fact) => !fact))
			bad("review-capability-missing", "qualified efforts, tool, context or lifecycle evidence is incomplete");
		if (qualification.requires.bindingTokens || qualification.requires.numericDebit)
			bad("review-limit-not-enforceable", "binding in-flight tokens and numeric plan debit require native enforcement");

		if (recipe.harness === "pi" && isPiReviewGrant(grant)) {
			const credential = grant.reviewer.credential;
			if ("env" in credential && /^(PI_|BAND_)/.test(credential.env))
				invalid("explicit Pi reviewer credential cannot use a PI_ or BAND_ name");
		}
		const sidecar = packagePin(recipe);
		requireBuildEvidence(entry.qualification_file, qualification, sidecar);
		observationDir = mkdtempSync(join(realpathSync(tmpdir()), "band-review-observe-"));
		requireTrustedReviewDirectory(observationDir);
		if (launch) requireTrustedReviewDirectory(launch.directory);
		const cwd = join(observationDir, "cwd");
		mkdirSync(cwd, { mode: 0o700 });
		if (!launch && recipe.harness === "pi") {
			const install = join(observationDir, "install");
			mkdirSync(install, { mode: 0o700 });
			observationInstall = install;
		}
		const staged = stageInstall(recipe, launch?.directory ?? observationInstall ?? observationDir, sidecar);
		if (staged.harness === "pi") {
			const metadata = requireStagedPiRuntime(staged);
			if (metadata) requirePiMetadata(metadata, recipe.version);
		}
		const systemEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
		let env: Record<string, string> = systemEnv;
		if (recipe.harness === "claude-code") {
			const dirs = [recipe.home, recipe.configDir, recipe.xdgConfigHome, recipe.xdgStateHome, recipe.xdgCacheHome];
			for (const directory of dirs) trustedConfig(directory);
			env = {
				...systemEnv,
				HOME: recipe.home,
				CLAUDE_CONFIG_DIR: recipe.configDir,
				XDG_CONFIG_HOME: recipe.xdgConfigHome,
				XDG_STATE_HOME: recipe.xdgStateHome,
				XDG_CACHE_HOME: recipe.xdgCacheHome,
			};
		}
		const bound = 10_000;
		const version = await deps.capture(
			staged.executable.path,
			["--version"],
			recipe.harness === "pi" ? { ...env, HOME: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1" } : env,
			bound,
			cwd,
			signal,
		);
		if (
			signal.aborted ||
			version.timedOut ||
			version.code !== 0 ||
			(recipe.harness === "pi" ? version.out.trim() : version.out.trim().split(/\s+/, 1)[0]) !== recipe.version
		)
			bad("review-runtime-mismatch", "native version observation differs or failed");

		let loginValidUntil: number | null = null;
		let observation: Observation = {
			accountBinding: null,
			allowance: "unknown",
			overflow: "unverified",
			coversPending: false,
			validUntil: null,
		};
		if (qualification.harness === "claude-code") {
			if (!("funding" in grant) || grant.funding.sessions !== 1 || grant.funding.maxAdditionalUsd !== 0)
				funding("included review needs one session with zero additional cash authority");
			const included = qualification.funding;
			const control = readControl(entry.qualification_file, included);
			if (included.controlKind === "supervised-card" || control.mode === "card")
				funding("supervised cards cannot authorize ordinary dispatch");
			if (control.accountBinding !== included.accountBinding) funding("funding control account differs");
			const result = await deps.capture(staged.executable.path, ["auth", "status", "--json"], env, bound, cwd, signal);
			if (signal.aborted) return authMismatch();
			const { loginValidUntil: observedExpiry, ...auth } = authObservation(result, deps.now());
			loginValidUntil = observedExpiry;
			if (auth.accountBinding !== included.accountBinding) funding("native account differs from the qualified account");
			const expires = Date.parse(included.validUntil);
			const observed = Date.parse(included.observedAt);
			if (control.mode === "exclusive") {
				if (Date.parse(control.observedAt) > observed || Date.parse(control.validUntil) < expires)
					funding("exclusive custody interval does not cover the proof");
				observation = { ...auth, overflow: "disabled", coversPending: true, validUntil: included.validUntil };
			} else if (control.mode === "provider") {
				const verified = await deps.verifyProvider(control, signal);
				if (!verified.ok) return verified;
				if (
					verified.value.accountBinding !== auth.accountBinding ||
					verified.value.overflow !== "disabled" ||
					!verified.value.coversPending ||
					!verified.value.validUntil
				)
					funding("provider lock does not establish matched account, overflow and pending-work control");
				const providerUntil = Date.parse(instant(verified.value.validUntil, "provider validity"));
				observation = {
					...verified.value,
					validUntil: providerUntil < expires ? verified.value.validUntil : included.validUntil,
					allowance: auth.allowance === "exhausted" ? "exhausted" : verified.value.allowance,
				};
			}
			const now = deps.now();
			if (loginValidUntil !== null && loginValidUntil <= now) return authMismatch();
			const deadline = launch?.deadlineMs ?? now + grant.reviewBudget.wallSeconds * 1000;
			const tail = deadline + reviewCleanupTail(qualification);
			if (
				signal.aborted ||
				!Number.isFinite(tail) ||
				now >= deadline ||
				!observation.validUntil ||
				!(observed <= now && now < expires) ||
				Date.parse(observation.validUntil) < tail
			)
				funding("paid overflow control does not cover the deadline and cleanup tail");
			if (observation.allowance === "exhausted") bad("review-allowance-exhausted", "included allowance is exhausted");
		}
		return {
			ok: true,
			value: freeze({
				selection: structuredClone(selection),
				recipe: launch ? staged : recipe,
				qualification,
				observation,
				loginValidUntil,
				env,
			}),
		};
	} catch (error) {
		return error instanceof Refusal
			? { ok: false, check: error.check, detail: error.message }
			: { ok: false, check: "review-runtime-mismatch", detail: "trusted runtime observation failed" };
	} finally {
		if (observationDir !== undefined) {
			// This temporary directory was created for this observation only.
			if (observationInstall && lstatSync(observationInstall, { throwIfNoEntry: false })?.isDirectory())
				chmodSync(observationInstall, 0o700);
			rmSync(observationDir, { recursive: true });
		}
	}
}

/** Structural, so a card-only entry declared beside the runners is stamped without this module importing it. */
type StampedSelection = {
	binding: RouteBinding;
	entry: {
		harness: RouteEntry["harness"] | "codex";
		model: string;
		funding: RouteEntry["funding"];
		recipe_sha256: string;
		qualification_sha256: string;
	};
};

export function reviewRouteStamp(selection: StampedSelection) {
	const { binding, entry } = selection;
	return {
		...binding,
		harness: entry.harness,
		model: entry.model,
		funding: entry.funding,
		recipeSha256: entry.recipe_sha256,
		qualificationSha256: entry.qualification_sha256,
	};
}

export function reviewFundingStamp(verified: Verified) {
	const proof = verified.qualification.harness === "claude-code" ? verified.qualification.funding : null;
	return {
		mode: verified.selection.entry.funding,
		controlKind: proof?.controlKind ?? null,
		controlRef: proof?.controlRef ?? null,
		validUntil: verified.observation.validUntil,
		allowance: verified.observation.allowance,
	};
}
