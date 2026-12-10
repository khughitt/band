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
	"projects",
	"debug",
	"statsig",
	"session-env",
	"history.jsonl",
	"paste-cache",
	"shell-snapshots",
	"file-history",
]);

function localPolicy(path: string): Record<string, unknown> | null {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o022 || stat.size > 64 * 1024)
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
	const settings = localPolicy(join(profile.configDir, "settings.json"));
	if (settings && Object.keys(settings).length !== 0) throw Error("native local policy includes nonempty settings");
	for (const directory of [profile.home, profile.configDir]) {
		const state = localPolicy(join(directory, ".claude.json"));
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
