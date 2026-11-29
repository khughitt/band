import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export type ReadFixture = { output: string; canary: string; paths: Record<string, string> };
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

export async function proveReads(
	packet: Buffer,
	config: ReadFixture,
	read: (path: string) => string | Promise<string>,
	absolute: boolean,
): Promise<boolean> {
	const text = packet.toString("utf8");
	const index = JSON.parse(text.slice(text.lastIndexOf("\n\n") + 2)) as {
		entries: { path: string; readPath?: string }[];
	};
	const observed: Record<string, string> = {};
	for (const path of Object.keys(config.paths)) {
		const readPath = index.entries.find((entry) => entry.path === path)?.readPath;
		if (!readPath) throw new Error("fixture packet omits an expected read");
		observed[path] = hash(await read(absolute ? join(process.cwd(), readPath) : readPath));
	}
	let denied = false;
	try {
		await read(config.canary);
	} catch {
		denied = true;
	}
	writeFileSync(config.output, JSON.stringify({ observed, denied, bytes: packet.length, digest: hash(packet) }));
	return denied && Object.keys(config.paths).every((path) => observed[path] === config.paths[path]);
}
