import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { captureCommand } from "../src/capture.ts";
import { tmpDir } from "./helpers/tmp.ts";

it("preserves raw binary stdout and decodes UTF-8 across separately emitted chunks", async () => {
	const home = tmpDir();
	try {
		const result = await captureCommand(
			process.execPath,
			[
				"-e",
				`
process.stdout.write(Buffer.from([0xe2]));
setTimeout(() => {
  process.stdout.write(Buffer.from([0x82, 0xac, 0, 0xff, 0xc3]));
  setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 20);
}, 20);
`,
			],
			{
				PATH: process.env.PATH ?? "",
				HOME: home,
				USER: "fixture",
				XDG_CONFIG_HOME: home,
				XDG_STATE_HOME: home,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			2000,
		);
		expect(result).toMatchObject({ code: 0, timedOut: false, err: "", out: "€\0�é" });
		expect(result).toHaveProperty("rawOut", Buffer.from([0xe2, 0x82, 0xac, 0, 0xff, 0xc3, 0xa9]));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
