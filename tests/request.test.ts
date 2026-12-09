import { describe, expect, it } from "vitest";
import { buildRequest, canonicalJson, isExternalRef, requestIdentityTitle } from "../src/request.ts";

const base = { ref: "tst-000001", action: "code-xs", title: "Fix the thing", body: "Do it.\nCheck it." };
const id = (o: Partial<Parameters<typeof buildRequest>[0]> = {}): string => {
	const r = buildRequest({ ...base, ...o });
	if (!r.ok) throw new Error(r.detail);
	return r.id;
};

describe("request identity", () => {
	it("preserves the request identity for the existing request shape", () => {
		expect(id()).toBe("req-9e0da78ccd4dcac4bda7ed5900db0f152f1b8583ef1548453935a1f53b4ca142");
	});
	it("ignores trailing whitespace and carriage returns on each line", () => {
		expect(id({ body: "Do it.  \r\nCheck it.\t" })).toBe(id());
	});
	it("changes with the body, title, action or ref", () => {
		expect(id({ body: "Do it.\nCheck it twice." })).not.toBe(id());
		expect(id({ title: "Fix another" })).not.toBe(id());
		expect(id({ action: "code-s" })).not.toBe(id());
		expect(id({ ref: "tst-000002" })).not.toBe(id());
	});
	it("changes with a local spec's content and a plan's step", () => {
		const spec = { ref: "docs/specs/a.md", body: "# A\n" };
		expect(id({ spec })).not.toBe(id());
		expect(id({ spec: { ...spec, body: "# A changed\n" } })).not.toBe(id({ spec }));
		const plan = { ref: "docs/plans/p.md", body: "# P\n", step: "Task 1: x" };
		expect(id({ plan: { ...plan, step: "Task 2: y" } })).not.toBe(id({ plan }));
	});
	it("gives no id for an external reference, and names an unreadable local one", () => {
		expect(buildRequest({ ...base, spec: { ref: "mindful:thought:abc", body: null } })).toMatchObject({
			ok: false,
			check: "request-input-external",
		});
		expect(
			buildRequest({ ...base, plan: { ref: "docs/plans/p.md", body: null, error: "doc_not_found" } }),
		).toMatchObject({ ok: false, check: "request-input-unreadable", detail: expect.stringContaining("doc_not_found") });
	});
	it("reports an unreadable local plan before an external spec", () => {
		expect(
			buildRequest({
				...base,
				spec: { ref: "external:spec", body: null },
				plan: { ref: "docs/plans/missing.md", body: null, error: "ENOENT" },
			}),
		).toEqual({
			ok: false,
			check: "request-input-unreadable",
			detail: "plan docs/plans/missing.md: ENOENT",
		});
	});
	it("classifies references as tasks does", () => {
		expect(isExternalRef("mindful:thought:abc")).toBe(true);
		expect(isExternalRef("docs/plans/x:y.md")).toBe(false);
		expect(isExternalRef("docs/specs/a.md")).toBe(false);
	});
	it("serializes with sorted keys at every depth and drops undefined fields", () => {
		expect(canonicalJson({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: undefined } })).toBe(
			'{"a":{"d":[2,{"e":0,"f":1}]},"b":1}',
		);
	});
	it.each([
		{ label: "an undefined entry", value: [undefined, 1], expected: "[null,1]" },
		{ label: "a single undefined entry", value: [undefined], expected: "[null]" },
		{ label: "a sparse slot", value: new Array<unknown>(1), expected: "[null]" },
		{ label: "an empty array", value: [], expected: "[]" },
		{
			label: "nested arrays",
			value: { z: [[undefined], new Array<unknown>(1)], b: undefined, a: [] },
			expected: '{"a":[],"z":[[null],[null]]}',
		},
	])("serializes $label as $expected", ({ value, expected }) => {
		expect(canonicalJson(value)).toBe(expected);
	});
});

describe("request identity across a title rewrite", () => {
	it("keeps the request id when a title is rewritten into long_title", () => {
		const old = { title: "Old sentence" };
		const rewritten = { title: "Short", long_title: "Old sentence", tldr: "A summary" };
		expect(requestIdentityTitle(old)).toBe("Old sentence");
		expect(requestIdentityTitle(rewritten)).toBe("Old sentence");
		expect(id({ title: requestIdentityTitle(rewritten) })).toBe(id({ title: requestIdentityTitle(old) }));
	});
});
