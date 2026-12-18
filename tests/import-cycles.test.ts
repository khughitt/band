import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(import.meta.dirname, "../src");

function collectTsFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = resolve(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) files.push(...collectTsFiles(full));
		else if (/\.(?:c|m)?ts$/.test(entry)) files.push(full);
	}
	return files.sort();
}

function resolveRelativeTarget(root: string, fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	let target = resolve(dirname(fromFile), specifier);
	if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) target = resolve(target, "index.ts");
	if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
		const mapped = target.replace(/\.([cm])?js$/, ".$1ts");
		if (mapped !== target && statSync(mapped, { throwIfNoEntry: false })?.isFile()) target = mapped;
		else return null;
	}
	const rel = relative(root, target).replaceAll("\\", "/");
	return rel.startsWith("..") ? null : rel;
}

function readImportGraphs(root = srcRoot): { valueAdj: Map<string, string[]>; allAdj: Map<string, string[]> } {
	const files = collectTsFiles(root);
	const valueAdj = new Map<string, string[]>();
	const allAdj = new Map<string, string[]>();

	for (const file of files) {
		const rel = relative(root, file).replaceAll("\\", "/");
		const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		const valueDeps = new Set<string>();
		const allDeps = new Set<string>();

		const record = (specifier: string, isTypeOnly: boolean) => {
			const target = resolveRelativeTarget(root, file, specifier);
			if (!target) return;
			allDeps.add(target);
			if (!isTypeOnly) valueDeps.add(target);
		};

		const visit = (node: ts.Node) => {
			if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
				// Under Node >= 26 type-stripping, only declaration-level `import type` is erased at runtime.
				const isTypeOnly = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
				record(node.moduleSpecifier.text, isTypeOnly);
			} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
				// Under Node >= 26 type-stripping, only declaration-level `export type` is erased at runtime.
				record(node.moduleSpecifier.text, Boolean(node.isTypeOnly));
			} else if (
				ts.isImportTypeNode(node) &&
				ts.isLiteralTypeNode(node.argument) &&
				ts.isStringLiteralLike(node.argument.literal)
			) {
				record(node.argument.literal.text, true);
			} else if (
				ts.isCallExpression(node) &&
				node.expression.kind === ts.SyntaxKind.ImportKeyword &&
				node.arguments.length >= 1 &&
				ts.isStringLiteralLike(node.arguments[0])
			) {
				record(node.arguments[0].text, false);
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);

		valueAdj.set(rel, [...valueDeps].sort());
		allAdj.set(rel, [...allDeps].sort());
	}

	return { valueAdj, allAdj };
}

function stronglyConnectedComponents(adj: Map<string, string[]>): string[][] {
	let index = 0;
	const indices = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const sccs: string[][] = [];

	const strongConnect = (v: string) => {
		indices.set(v, index);
		lowlink.set(v, index);
		index += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of adj.get(v) ?? []) {
			if (!indices.has(w)) {
				strongConnect(w);
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
			}
		}

		if (lowlink.get(v) === indices.get(v)) {
			const scc: string[] = [];
			while (true) {
				const w = stack.pop();
				if (w === undefined) break;
				onStack.delete(w);
				scc.push(w);
				if (w === v) break;
			}
			if (scc.length > 1 || (adj.get(v)?.includes(v) ?? false)) sccs.push(scc.sort());
		}
	};

	for (const v of adj.keys()) {
		if (!indices.has(v)) strongConnect(v);
	}
	return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

describe("src/ import graph acyclicity", () => {
	it("has zero runtime value-import cycles across src/", () => {
		const { valueAdj } = readImportGraphs();
		expect(stronglyConnectedComponents(valueAdj)).toEqual([]);
	});

	it("has zero import cycles across src/, type-only imports included", () => {
		const { allAdj } = readImportGraphs();
		for (const module of [
			"decision.ts",
			"resolution/index.ts",
			"resolution/resolution.ts",
			"resolution/store.ts",
			"resolution/validation.ts",
			"resolution/resolve.ts",
			"resolution/frozen-evidence.ts",
			"resolution/external-registration.ts",
		]) {
			expect(allAdj.has(module), module).toBe(true);
		}
		expect(allAdj.get("decision.ts")?.filter((dep) => dep.startsWith("resolution/"))).toEqual([]);
		expect(allAdj.get("adapters/tasks/resolution.ts")?.filter((dep) => dep.startsWith("resolution/"))).toEqual([]);
		expect(allAdj.get("adapters/tasks/integration.ts")?.filter((dep) => dep.startsWith("resolution/"))).toEqual([]);
		expect(stronglyConnectedComponents(allAdj)).toEqual([]);
	});

	it("catches ImportTypeNode, 2-arg dynamic import(), NodeNext .js specifiers, and inline all-type named edges", () => {
		const dir = mkdtempSync(join(tmpdir(), "band-import-cycles-"));
		try {
			writeFileSync(join(dir, "a.ts"), 'export type T = import("./b.ts").U;\n');
			writeFileSync(join(dir, "b.ts"), 'import type { T } from "./a.js";\nexport type U = T;\n');
			writeFileSync(join(dir, "c.ts"), 'export const load = () => import("./d.ts", {});\n');
			writeFileSync(join(dir, "d.ts"), 'import { type X } from "./c.ts";\nexport type Y = X;\n');
			writeFileSync(join(dir, "e.ts"), 'export { type Z } from "./f.js";\n');
			writeFileSync(join(dir, "f.ts"), 'export { type W } from "./e.ts";\n');
			const { valueAdj, allAdj } = readImportGraphs(dir);
			expect(stronglyConnectedComponents(valueAdj)).toEqual([
				["c.ts", "d.ts"],
				["e.ts", "f.ts"],
			]);
			expect(stronglyConnectedComponents(allAdj)).toEqual([
				["a.ts", "b.ts"],
				["c.ts", "d.ts"],
				["e.ts", "f.ts"],
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
