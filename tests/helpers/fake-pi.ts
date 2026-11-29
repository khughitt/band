import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PiSession } from "../../src/runtime/index.ts";
import { plainSpawner } from "../../src/scopes.ts";
import { tmpDir } from "./tmp.ts";

export const FAKE_PI: string = resolve("tests/fixtures/fake-pi");

export function fakeSession(script: object): PiSession {
	const path = join(tmpDir(), "script.json");
	writeFileSync(path, JSON.stringify(script));
	return PiSession.start(plainSpawner, {
		unit: "u",
		argv: [FAKE_PI, "--mode", "rpc"],
		env: { PATH: process.env.PATH ?? "", HOME: tmpDir(), FAKE_PI_SCRIPT: path },
		cwd: "/",
		output: "pipe",
	});
}
