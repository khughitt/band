import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(import.meta.dirname, "../src");

function collectTsFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = resolve(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) files.push(...collectTsFiles(full));
		else if (entry.endsWith(".ts")) files.push(full);
	}
	return files.sort();
}

function resolveRelativeTarget(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	let target = resolve(dirname(fromFile), specifier);
	if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) target = resolve(target, "index.ts");
	if (!statSync(target, { throwIfNoEntry: false })?.isFile()) return null;
	const rel = relative(srcRoot, target).replaceAll("\\", "/");
	return rel.startsWith("..") ? null : rel;
}

function readImportGraphs(): { valueAdj: Map<string, string[]>; allAdj: Map<string, string[]> } {
	const files = collectTsFiles(srcRoot);
	const valueAdj = new Map<string, string[]>();
	const allAdj = new Map<string, string[]>();

	for (const file of files) {
		const rel = relative(srcRoot, file).replaceAll("\\", "/");
		const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		const valueDeps = new Set<string>();
		const allDeps = new Set<string>();

		const record = (specifier: string, isTypeOnly: boolean) => {
			const target = resolveRelativeTarget(file, specifier);
			if (!target) return;
			allDeps.add(target);
			if (!isTypeOnly) valueDeps.add(target);
		};

		const visit = (node: ts.Node) => {
			if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
				const clause = node.importClause;
				const isTypeOnly = Boolean(
					clause &&
						(clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
							(!clause.name &&
								clause.namedBindings &&
								ts.isNamedImports(clause.namedBindings) &&
								clause.namedBindings.elements.length > 0 &&
								clause.namedBindings.elements.every((el) => el.isTypeOnly))),
				);
				record(node.moduleSpecifier.text, isTypeOnly);
			} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
				const isTypeOnly = Boolean(
					node.isTypeOnly ||
						(node.exportClause &&
							ts.isNamedExports(node.exportClause) &&
							node.exportClause.elements.length > 0 &&
							node.exportClause.elements.every((el) => el.isTypeOnly)),
				);
				record(node.moduleSpecifier.text, isTypeOnly);
			} else if (
				ts.isCallExpression(node) &&
				node.expression.kind === ts.SyntaxKind.ImportKeyword &&
				node.arguments.length === 1 &&
				ts.isStringLiteral(node.arguments[0])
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

	it("has zero import cycles (including type-only) involving config, local, resolve, snapshot, request, external-registration, or review-card", () => {
		const { allAdj } = readImportGraphs();
		const guarded = (file: string) =>
			file === "config.ts" ||
			file === "local.ts" ||
			file === "external-registration.ts" ||
			file === "resolve.ts" ||
			file === "adapters/tasks/snapshot.ts" ||
			file === "adapters/tasks/request.ts" ||
			file.startsWith("review-card/");
		const guardedCycles = stronglyConnectedComponents(allAdj).filter((scc) => scc.some(guarded));
		expect(guardedCycles).toEqual([]);
	});
});
