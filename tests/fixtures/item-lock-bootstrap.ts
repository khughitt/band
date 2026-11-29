import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [root, encodedSource, boundary] = process.argv.slice(2);
const sync = fs.fsyncSync;
fs.fsyncSync = (fd: number) => {
	if (fs.readlinkSync(`/proc/self/fd/${fd}`) === boundary) {
		fs.writeSync(3, "before-container-sync\n");
		fs.readSync(4, Buffer.alloc(1), 0, 1, null);
	}
	sync(fd);
};
syncBuiltinESMExports();
const { tryItemLock } = await import("../../src/resolution-store.ts");
const lock = tryItemLock(root, JSON.parse(encodedSource));
try {
	process.stdout.write(`${JSON.stringify({ locked: lock !== null })}\n`);
} finally {
	lock?.release();
}
