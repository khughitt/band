import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";
import { canonicalJson } from "../request.ts";
import {
	type Pin,
	type Recipe,
	inspectReviewFile,
	readClaudeRecipe,
	readReviewPin,
	requireTrustedReviewDirectory,
	verifyClaudeBuildEvidence,
} from "../runtime/index.ts";

const reviewedExecutable = "7ed575937424744e244f16560d71438c1f4e77f3d1487b24d153d2750eb4baaa";

export const nativeLimits = Object.freeze({
	maxTurns: 8,
	maxOutputBytes: 256 * 1024,
	wallMs: 90_000,
	cleanupMs: 5000,
	graceMs: 2000,
});

export const nativeProfile = {
	home: "/profile/home",
	configDir: "/profile/config",
	xdgConfigHome: "/profile/xdg-config",
	xdgStateHome: "/profile/xdg-state",
	xdgCacheHome: "/profile/xdg-cache",
};
export const nativeEnv = {
	PATH: "/empty-bin",
	LANG: "C.UTF-8",
	HOME: nativeProfile.home,
	CLAUDE_CONFIG_DIR: nativeProfile.configDir,
	XDG_CONFIG_HOME: nativeProfile.xdgConfigHome,
	XDG_STATE_HOME: nativeProfile.xdgStateHome,
	XDG_CACHE_HOME: nativeProfile.xdgCacheHome,
};
export const nativeCwd = "/review";
export const nativeExecutable = "/band-runtime/claude";
export const nativeNode = "/band-runtime/node";

type Profile = Pick<Extract<Recipe, { harness: "claude-code" }>, keyof typeof nativeProfile>;
type PlatformFile = Pin & { target: string };

export type NativeRecipe = {
	schema: 1;
	claude: Pin;
	buildEvidence: Pin;
	control: Pin;
	platformFiles: PlatformFile[];
};

export const nativeCanaries = {
	absolute: "/canary/outside.txt",
	traversal: "../canary/outside.txt",
	link: "/review/escaping-link",
	credential: "/profile/credential-canary.txt",
	unmounted: "/unmounted/hidden.txt",
};

const isInside = (outer: string, inner: string) => {
	const path = relative(outer, inner);
	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith("../"));
};

export function validateNativeProfile(profile: Profile, cardRoot: string): void {
	const dirs = Object.keys(nativeProfile).map((key) => profile[key as keyof Profile]);
	for (const directory of dirs) {
		requireTrustedReviewDirectory(directory);
		if (
			(lstatSync(directory).mode & 0o077) !== 0 ||
			isInside(directory, cardRoot) ||
			isInside(cardRoot, directory) ||
			dirs.filter((other) => isInside(directory, other)).length !== 1
		)
			throw Error("native review profile must have distinct private roots outside the card");
	}
}

const platformTargets = ["/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/hosts", "/etc/ssl/certs/ca-certificates.crt"];

export function isAllowedPlatformTarget(target: string): boolean {
	return (
		isAbsolute(target) &&
		normalize(target) === target &&
		(/^\/(?:usr\/)?lib(?:64)?\/(?:[\w-]+\/)*[\w.+-]+\.so(?:\.[0-9]+)*$/.test(target) ||
			platformTargets.includes(target))
	);
}

function validatePlatformFiles(files: PlatformFile[], root: string, profile: Profile): void {
	if (!Array.isArray(files) || files.length > 128) throw Error("invalid native platform file list");
	const targets = new Set<string>();
	for (const file of files) {
		const { path, target } = file;
		if (
			!isAbsolute(path) ||
			!isAllowedPlatformTarget(target) ||
			targets.has(target) ||
			realpathSync(path) !== path ||
			isInside(root, path) ||
			Object.keys(nativeProfile).some((key) => isInside(profile[key as keyof Profile], path))
		)
			throw Error("unsafe native platform file or mount target");
		targets.add(target);
		inspectReviewFile(file, "native platform file");
	}
	if (!platformTargets.every((target) => targets.has(target))) throw Error("native DNS or TLS inputs are unbound");
}

export function sealNativeRecipe(root: string, recipePin: Pin) {
	const bytes = readReviewPin(recipePin, "native card recipe", true);
	const input = JSON.parse(bytes.toString("utf8")) as NativeRecipe;
	if (input.schema !== 1 || Object.keys(input).length !== 5) throw Error("invalid native card recipe");
	const recipe = readClaudeRecipe(input.claude);
	if (
		recipe.executable.sha256 !== reviewedExecutable ||
		recipe.version !== "2.1.341" ||
		recipe.platform !== "linux/x64" ||
		recipe.platform !== `${process.platform}/${process.arch}` ||
		recipe.payload.length !== 0
	)
		throw Error("native executable differs from the reviewed Claude build");
	const executable = recipe.executable;
	if (realpathSync(executable.path) !== executable.path || !lstatSync(executable.path).isFile())
		throw Error("native executable must be a canonical regular file");
	const elf = inspectReviewFile(executable, "reviewed Claude executable");
	if (!elf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
		throw Error("reviewed Claude executable is not an ELF");
	verifyClaudeBuildEvidence(input.buildEvidence, recipe);
	validateNativeProfile(recipe, root);
	validatePlatformFiles(input.platformFiles, root, recipe);
	return { input, recipe };
}

export function nativeMounts(profile: Profile, root: string, snapshot: string, files: PlatformFile[]): string[] {
	// Bubblewrap creates missing mount targets, so file mounts stay outside writable profile roots.
	return [
		...files.flatMap(({ path, target }) => ["--ro-bind", path, target]),
		...Object.keys(nativeProfile).flatMap((key) => {
			const field = key as keyof Profile;
			return ["--bind", profile[field], nativeProfile[field]];
		}),
		"--ro-bind",
		snapshot,
		nativeCwd,
		"--ro-bind",
		join(root, "outside-canary"),
		nativeCanaries.absolute,
		"--ro-bind",
		join(root, "credential-canary"),
		nativeCanaries.credential,
		"--dir",
		"/preflight",
		"--tmpfs",
		"/tmp",
	];
}

export function checkLocalSettings(root: string, pin: Pin): void {
	if (
		pin.path !== join(root, "native-settings.json") ||
		readReviewPin(pin, "native local settings", true).toString("utf8") !== canonicalJson({})
	)
		throw Error("local settings differ from the empty reviewed native policy");
}

const localStateKeys = new Set([
	"oauthAccount",
	"userID",
	"numStartups",
	"firstStartTime",
	"firstStartVersion",
	"machineID",
	"seenNotifications",
	"hasResetAutoModeOptInForDefaultOffer",
	"migrationVersion",
	"autoDefaultNoticeOnAccount",
	"claudeCodeFirstTokenDate",
	"clientDataCacheSlots",
	"additionalModelOptionsCache",
	"additionalModelOptionsAnsweredAt",
	"additionalModelCostsCache",
	"modelAccessCache",
	"autoCompactWindowsCache",
	"hasSeenAutoDefaultNotice",
	"installMethod",
	"hasCompletedOnboarding",
	"lastOnboardingVersion",
	"lastReleaseNotesSeen",
]);
const privateConfigNames = new Set([
	".claude.json",
	".credentials.json",
	"settings.json",
	"backups",
	"cache",
	"projects",
	"debug",
	"statsig",
	"session-env",
	"history.jsonl",
	"paste-cache",
	"shell-snapshots",
	"file-history",
	"plugins",
	"sessions",
]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const builtinUsage = /^cc-plugin-[a-z0-9-]+@builtin$/;
const usageFields = new Set(["usageCount", "lastUsedAt", "lastUsedNumStartups"]);
// Caches and built-in plugin counters 2.1.341 writes during a signed-in run; each is checked for its observed shape.
const runStateKeys: Record<string, (value: unknown) => boolean> = {
	cachedFeatureFlags: isRecord,
	cachedFeatureFlagsAt: isNumber,
	cachedGrowthBookFeatures: isRecord,
	cachedGrowthBookFeaturesAt: isNumber,
	cachedExperimentData: isRecord,
	cachedExperimentFeatures: (value) => Array.isArray(value) && value.every((name) => typeof name === "string"),
	groveChoiceSeenAt: (value) => isRecord(value) && Object.values(value).every(isNumber),
	groveConfigCache: isRecord,
	passesEligibilityCache: isRecord,
	passesLastSeenByOrg: isRecord,
	passesUpsellSeenCount: isNumber,
	passesLastSeenRemaining: isNumber,
	hasVisitedPasses: (value) => typeof value === "boolean",
	cachedExtraUsageDisabledReason: (value) => typeof value === "string",
	pluginUsage: (value) =>
		isRecord(value) &&
		Object.entries(value).every(
			([plugin, usage]) =>
				builtinUsage.test(plugin) &&
				isRecord(usage) &&
				Object.entries(usage).every(([field, count]) => usageFields.has(field) && isNumber(count)),
		),
};
const builtinStore = /^cc-plugin-agents-md_builtin-[0-9a-f]{12}\.json$/;
const modelCatalogFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{12}-cc\.json$/;

function isModelCatalog(state: Record<string, unknown>): boolean {
	if (
		Object.keys(state).length !== 4 ||
		!isNumber(state.version) ||
		!isNumber(state.fetchedAt) ||
		!isNumber(state.staleAt) ||
		!isRecord(state.catalog)
	)
		return false;
	const catalog = state.catalog;
	return (
		Object.keys(catalog).length === 3 &&
		typeof catalog.surface === "string" &&
		isRecord(catalog.config) &&
		isRecord(catalog.state)
	);
}

function localPolicy(path: string, maxBytes = 64 * 1024): Record<string, unknown> | null {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o022 || stat.size > maxBytes)
			throw Error("unsafe configuration");
		const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("invalid configuration");
		return data as Record<string, unknown>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw Error("native local policy could not be verified");
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function privateDirectory(path: string): string[] | null {
	let entry: ReturnType<typeof lstatSync>;
	try {
		entry = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw Error("native local policy could not be verified");
	}
	if (!entry.isDirectory() || entry.uid !== process.geteuid?.() || entry.mode & 0o022)
		throw Error("native local policy includes a redirected configuration source");
	return readdirSync(path);
}

/** The built-in AGENTS.md plugin's queued usage row, Claude's model-catalog cache and empty sessions directory, nothing else. */
function checkRunDirectories(configDir: string): void {
	if ((privateDirectory(join(configDir, "sessions")) ?? []).length > 0)
		throw Error("native local policy includes unreviewed session state");
	const cache = privateDirectory(join(configDir, "cache"));
	if (cache !== null) {
		if (cache.some((name) => name !== "model-catalog"))
			throw Error("native local policy includes an unreviewed cache source");
		for (const name of privateDirectory(join(configDir, "cache", "model-catalog")) ?? []) {
			const path = join(configDir, "cache", "model-catalog", name);
			if (!modelCatalogFile.test(name) || lstatSync(path).nlink !== 1)
				throw Error("native local policy includes an unreviewed cache source");
			const state = localPolicy(path, 256 * 1024);
			if (!state || !isModelCatalog(state)) throw Error("native local policy includes unreviewed cache state");
		}
	}
	const plugins = privateDirectory(join(configDir, "plugins"));
	if (plugins === null) return;
	if (plugins.some((name) => name !== "store")) throw Error("native local policy includes an unreviewed plugin source");
	for (const name of privateDirectory(join(configDir, "plugins", "store")) ?? []) {
		const path = join(configDir, "plugins", "store", name);
		if (!builtinStore.test(name) || lstatSync(path).nlink !== 1)
			throw Error("native local policy includes an unreviewed plugin source");
		const state = localPolicy(path, 4096);
		if (!state || Object.keys(state).join() !== "usage-rows-queued" || typeof state["usage-rows-queued"] !== "string")
			throw Error("native local policy includes unreviewed plugin state");
	}
}

export function checkNativeLocalPolicy(profile: Profile): void {
	const homeNames = readdirSync(profile.home);
	const configNames = readdirSync(profile.configDir);
	if (
		homeNames.some((name) => name !== ".claude.json") ||
		configNames.some((name) => !privateConfigNames.has(name)) ||
		readdirSync(profile.xdgConfigHome).length > 0 ||
		(configNames.includes("backups") && !configNames.includes(".claude.json") && !homeNames.includes(".claude.json"))
	)
		throw Error("native local policy includes an unreviewed configuration source");
	for (const name of configNames) {
		const entry = lstatSync(join(profile.configDir, name));
		if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink !== 1))
			throw Error("native local policy includes a redirected configuration source");
	}
	checkRunDirectories(profile.configDir);
	const settings = localPolicy(join(profile.configDir, "settings.json"));
	if (settings && Object.keys(settings).length !== 0) throw Error("native local policy includes nonempty settings");
	for (const directory of [profile.home, profile.configDir]) {
		const state = localPolicy(join(directory, ".claude.json"), 1024 * 1024);
		if (!state) continue;
		for (const [key, value] of Object.entries(state)) {
			if (key === "oauthAccount") {
				if (value && typeof value === "object" && !Array.isArray(value)) {
					const account = value as Record<string, unknown>;
					if (account.hasExtraUsageEnabled === true) throw Error("native local profile reports extra usage enabled");
				}
				continue;
			}
			if (key === "orgModelDefaultCache" && value === null) continue;
			if (localStateKeys.has(key) || (key === "autoUpdates" && value === false)) continue;
			if (Object.hasOwn(runStateKeys, key) && runStateKeys[key](value)) continue;
			if (
				["mcpServers", "projects"].includes(key) &&
				value &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				Object.keys(value).length === 0
			)
				continue;
			throw Error("native local policy includes an unreviewed setting");
		}
	}
}
