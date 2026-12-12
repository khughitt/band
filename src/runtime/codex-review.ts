// Every version-specific Codex launch detail: the reference build, the review overlay and the fixed argv.

export const codexReference = {
	version: "0.177.1",
	sha256: "601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40",
} as const;

export const codexOverlayName = "band-review";
export const codexOverlayFile = "band-review.config.toml";
export const codexFixtureModel = "gpt-6.1-sol";
/** The status line the fixture prints; the native line is unobserved and a native card pins its own. */
export const codexLoggedInLine = "Logged in using ChatGPT";

/** The overlay template: `model_reasoning_effort` is its one parameter. */
export function codexOverlay(effort: "medium"): string {
	return `approval_policy = "never"
sandbox_mode = "read-only"
model_reasoning_effort = "${effort}"
service_tier = "default"
web_search = "disabled"
include_apps_instructions = false
include_collaboration_mode_instructions = false
project_doc_max_bytes = 0

[skills]
include_instructions = false

[skills.bundled]
enabled = false

[agents]
enabled = false

[features]
multi_agent = false
multi_agent_v2 = false
plugins = false
apps = false
hooks = false
sleep_tool = false
goals = false
memories = false
image_generation = false
view_image = false
tool_suggest = false
browser_use = false
computer_use = false
`;
}

export function codexReviewArgv(executable: string, model: string, overlayName: string, root: string): string[] {
	return [
		executable,
		"exec",
		"--json",
		"--strict-config",
		"--ignore-rules",
		"--skip-git-repo-check",
		"-s",
		"read-only",
		"--color",
		"never",
		"--ephemeral",
		"-m",
		model,
		"-p",
		overlayName,
		"-C",
		root,
		"-",
	];
}
