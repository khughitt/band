import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeEntry } from "../../src/config.ts";
import { canonicalJson } from "../../src/request.ts";
import { tmpDir } from "./tmp.ts";

export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export function writeBuildEvidence(
	root: string,
	qualification: {
		harness: string;
		version: string;
		platform: string;
		executableSha256: string;
	},
	layout: {
		applicationPayload?: "embedded" | "pi-package-json";
		packageJsonSha256?: string;
		harness?: "pi" | "claude-code";
		executableSha256?: string;
	} = {},
): string {
	const { harness, version, platform, executableSha256 } = qualification;
	const bytes = JSON.stringify({
		schema: 1,
		harness,
		version,
		platform,
		executableSha256,
		applicationPayload: "embedded",
		buildRef: "fixture-build",
		verificationRef: "fixture-packaging",
		...layout,
	});
	const digest = sha(bytes);
	const directory = join(root, "evidence");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	writeFileSync(join(directory, `${digest}.json`), bytes, { mode: 0o600 });
	return digest;
}
export const reviewTime = Date.parse("2026-11-20T11:00:00Z");
export const account = "test-native-account";
export const accountBinding = sha(canonicalJson(["firstParty", account]));
export const authStatus = {
	loggedIn: true,
	authMethod: "claude.ai",
	apiProvider: "firstParty",
	accountId: account,
	subscriptionType: "max",
};

export function routeFixture(interval = { observedAt: "2026-11-20T10:00:00Z", validUntil: "2026-11-20T12:00:00Z" }) {
	const dir = realpathSync(tmpDir());
	const executable = realpathSync("/usr/bin/true");
	const directory = (name: string) => {
		const path = join(dir, name);
		mkdirSync(path, { mode: 0o700 });
		return path;
	};
	const recipe = {
		schema: 1,
		harness: "claude-code",
		version: "2.1.329",
		platform: `${process.platform}/${process.arch}`,
		executable: { path: executable, sha256: sha(readFileSync(executable)) },
		payload: [] as { path: string; sha256: string }[],
		home: directory("home"),
		configDir: directory("claude"),
		xdgConfigHome: directory("config"),
		xdgStateHome: directory("state"),
		xdgCacheHome: directory("cache"),
	};
	const control = {
		mode: "exclusive",
		accountBinding,
		administratorRef: "fixture-admin",
		providerObservationRef: "fixture-lock",
		withdrawalDrainRef: "fixture-drain",
		soleAdministrator: true,
		coversPending: true,
		...interval,
	};
	const controls = directory("controls");
	const qualification = {
		schema: 1,
		harness: "claude-code",
		funding: {
			accountBinding,
			authMode: "native-plan",
			overflow: "disabled",
			controlKind: "provider-lock",
			controlRef: sha(JSON.stringify(control)),
			...interval,
		},
		platform: recipe.platform,
		version: recipe.version,
		executableSha256: recipe.executable.sha256,
		recipeSha256: sha(JSON.stringify(recipe)),
		model: "claude-sonnet-5-5",
		facts: {
			efforts: ["medium", "high"],
			readConfined: true,
			contextIsolated: true,
			nativeIdentity: true,
			completion: true,
			cancellation: true,
			cleanup: true,
		},
		requires: { bindingTokens: false, numericDebit: false },
		maxPacketBytes: 1024 * 1024,
		cleanupTailMs: 5_000,
		evidenceRef: "fixture-qualification",
	};
	qualification.evidenceRef = writeBuildEvidence(dir, qualification);
	const entry: ClaudeEntry = {
		harness: "claude-code",
		funding: "included-only",
		model: qualification.model,
		family: "anthropic",
		recipe_file: join(dir, "recipe.json"),
		recipe_sha256: qualification.recipeSha256,
		qualification_file: join(dir, "qualification.json"),
		qualification_sha256: sha(JSON.stringify(qualification)),
	};
	const publish = () => {
		writeFileSync(entry.recipe_file, JSON.stringify(recipe), { mode: 0o600 });
		entry.recipe_sha256 = sha(JSON.stringify(recipe));
		qualification.recipeSha256 = entry.recipe_sha256;
		const proof = JSON.stringify(qualification);
		writeFileSync(entry.qualification_file, proof, { mode: 0o600 });
		entry.qualification_sha256 = sha(proof);
		return { binding: { name: "included", digest: sha(canonicalJson(entry)) }, entry: { ...entry } };
	};
	writeFileSync(join(controls, `${qualification.funding.controlRef}.json`), JSON.stringify(control), { mode: 0o600 });
	return { entry, recipe, qualification, control, controls, publish };
}
