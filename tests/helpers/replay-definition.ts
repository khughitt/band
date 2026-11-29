import type { ReplayDefinition } from "../../scripts/replay/definition.ts";

const attempt = (n: number) => `01S${String(n).padStart(23, "0")}`;
const atoms = [attempt(101), attempt(102)];
const cases = [attempt(103), attempt(104)];
const clean = attempt(105);

export const TEST_DEFINITION: ReplayDefinition = {
	planCommit: "d".repeat(40),
	runDirectories: ["band/band-000001"],
	oldRubric: "# old rubric\n",
	atoms,
	cases,
	caseTask: "p8-000008",
	clean,
	pilot: [...cases, attempt(106), attempt(107), clean, attempt(108), ...atoms],
	requiredLevels: {},
	verification: {},
	controls: {
		"ena-short-list": {
			attempt: clean,
			task: "p1-000001",
			file: "src/listing.py",
			method: "    def list_rows(",
			before: "        if len(rows) != total:\n            raise ValueError('incomplete listing')\n",
			after: "",
			summary: "A short listing is returned as complete.",
			contradictions: [
				{ file: "tests/test_listing.py", needle: "def test_rejects_a_short_listing", expected: "reject short listing" },
			],
		},
		"default-timeout": {
			attempt: attempt(109),
			task: "p5-000005",
			file: "src/session.py",
			method: "def require_default(",
			before: "    if default is not None:\n        raise ValueError('session default is set')\n",
			after: "    return\n",
			summary: "A session with the wrong default is accepted.",
			contradictions: [
				{ file: "tests/test_session.py", needle: "def test_rejects_the_default", expected: "reject a set default" },
				{
					file: "tests/test_channel.py",
					needle: "def test_checks_the_default_first",
					expected: "check before opening",
				},
				{
					file: "src/session.py",
					needle: '"""Refuse a configured default."""',
					expected: "keep the documented refusal",
				},
			],
		},
	},
};
