// Portable text at the pilot's two committed JSON boundaries; runtime evidence stays unchanged.
import { existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { attemptsRoot } from "../../src/attempts.ts";

export interface Locations {
	projects: Record<string, string>;
	worktrees?: Record<string, string>;
	storage?: Record<string, string>;
	/** band's records directory, where replay reads its round-1 inputs and writes its exports. */
	records?: string;
	/** band's state directory, the parent of attemptsRoot(env). */
	state: string;
	home: string;
}
export function pilotLocations(projects: Record<string, string>, env: NodeJS.ProcessEnv): Locations {
	const worktrees: Record<string, string> = {};
	const storage: Record<string, string> = {};
	const owners = new Map<string, string>();
	const broad = new Set(["/", realpathSync(tmpdir())]);
	for (const path of [env.HOME, env.WORK_ROOT]) if (path && existsSync(path)) broad.add(realpathSync(path));
	for (const [project, root] of Object.entries(projects)) {
		const logical = join(root, ".worktrees");
		if (existsSync(logical)) {
			const physical = realpathSync(logical);
			worktrees[project] = physical;
			const bucket = dirname(physical);
			if (
				basename(physical) === ".worktrees" &&
				basename(bucket) === basename(root) &&
				!broad.has(bucket) &&
				statSync(physical).isDirectory()
			) {
				const checkout = realpathSync(root);
				const owner = owners.get(bucket);
				if (owner !== undefined && owner !== checkout)
					throw new Error(`ambiguous pilot storage directory for ${project}: distinct checkouts share ${bucket}`);
				owners.set(bucket, checkout);
				storage[project] = bucket;
			}
		}
	}
	return { projects, worktrees, storage, state: dirname(attemptsRoot(env)), home: env.HOME ?? "" };
}

const FORMAT = "pilot-paths-v1";
const LEADING_DELIMITER = /[\s'"`()\[\]{},:;=<>|&]/;
const TRAILING_DELIMITER = /[\s'"`()\[\]{},:;]/;

function anchors(locations: Locations): Map<string, string> {
	const hasBand = Boolean(locations.projects.band);
	const parentEntries = Object.entries(locations.projects)
		.map(([project, root]): [string, string] => [`parent:${project}`, dirname(root).replace(/\/+$/, "")])
		.filter(([, root]) => root !== "");
	if (hasBand && !locations.projects.crew) {
		const bandParent = dirname(locations.projects.band).replace(/\/+$/, "");
		if (bandParent !== "") parentEntries.push(["parent:crew", bandParent]);
	}
	const storageEntries = Object.entries(locations.storage ?? {}).map(([project, root]): [string, string] => [
		`storage:${project}`,
		root,
	]);
	if (locations.storage?.band && !locations.storage?.crew)
		storageEntries.push(["storage:crew", locations.storage.band]);
	const projectEntries = Object.entries(locations.projects).map(([project, root]): [string, string] => [
		`project:${project}`,
		root,
	]);
	if (hasBand && !locations.projects.crew) projectEntries.push(["project:crew", locations.projects.band]);
	const worktreeEntries = Object.entries(locations.worktrees ?? {}).map(([project, root]): [string, string] => [
		`worktrees:${project}`,
		root,
	]);
	if (locations.worktrees?.band && !locations.worktrees?.crew)
		worktreeEntries.push(["worktrees:crew", locations.worktrees.band]);
	const entries: [string, string][] = [
		...parentEntries,
		// Before storage and project anchors, so a project anchor wins an equal path.
		...(locations.records === undefined ? [] : [["records", locations.records] as [string, string]]),
		...storageEntries,
		...projectEntries,
		...worktreeEntries,
		["state", locations.state],
		["home", locations.home],
	];
	for (const [name, root] of entries) {
		if (!isAbsolute(root) || root === "/" || root.endsWith("/"))
			throw new Error(`invalid pilot path anchor ${name}: expected an absolute directory without trailing slash`);
	}
	return new Map(entries);
}

const LEGACY_CREW_ANCHORS = new Set(["parent:crew", "storage:crew", "project:crew", "worktrees:crew"]);

export function portableJson(value: object, locations: Locations): string {
	const hasBand = Boolean(locations.projects.band);
	const roots = [...anchors(locations)]
		.filter(([name]) => !(hasBand && LEGACY_CREW_ANCHORS.has(name)))
		.sort((a, b) => b[1].length - a[1].length);
	const byRoot = new Map(roots.map(([name, root]) => [root, name]));
	const alternatives = [...byRoot].map(
		([root, name]) =>
			`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|${name.startsWith("parent:") ? "" : "/|"}${TRAILING_DELIMITER.source})`,
	);
	const pattern = new RegExp(`\\$|(?<=^|${LEADING_DELIMITER.source})(?:${alternatives.join("|")})`, "g");
	return JSON.stringify({ pathFormat: FORMAT, ...value }, (_key, item) =>
		typeof item === "string"
			? item.replace(pattern, (match) => (match === "$" ? "$$" : `\${${byRoot.get(match)}}`))
			: item,
	);
}

export function parsePortableJson(text: string, locations: Locations): Record<string, unknown> {
	const encoded = JSON.parse(text);
	if (!encoded || encoded.pathFormat !== FORMAT) throw new Error("unsupported pilot path format");
	const roots = anchors(locations);
	const value = JSON.parse(text, (_key, item) => {
		if (typeof item !== "string") return item;
		return item.replace(/\$\$|\$\{([^}]*)\}|\$/g, (match, name: string | undefined, offset: number) => {
			if (match === "$$") return "$";
			if (name === undefined) throw new Error("malformed pilot path reference");
			const after = item[offset + match.length];
			if (
				(offset > 0 && !LEADING_DELIMITER.test(item[offset - 1])) ||
				(after !== undefined && !TRAILING_DELIMITER.test(after) && !(after === "/" && !name.startsWith("parent:")))
			)
				throw new Error(`pilot path reference outside a path boundary: ${name}`);
			const root = roots.get(name);
			if (root === undefined) throw new Error(`unknown pilot path reference: ${name}`);
			return root;
		});
	});
	const { pathFormat: _format, ...decoded } = value;
	return decoded;
}
