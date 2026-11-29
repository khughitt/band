// A stand-in for `ollama serve` in driver tests: serves the rehearsal fixture on OLLAMA_HOST, and can misbehave
// as its config file (argv[2]) says. It never runs a model.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { startFakeBackend } from "../../../scripts/local-proof.ts";

interface Config {
	marker: string;
	/** Never listen: readiness times out. */
	noListen?: boolean;
	/** Answer preload (/api/generate) with this status. */
	preloadStatus?: number;
	/** Ignore SIGTERM, and leave a descendant that ignores it too. */
	ignoreTerm?: boolean;
	gpuLayers?: number;
	placementLines?: string[];
}
const config = JSON.parse(readFileSync(process.argv[2], "utf8")) as Config;
if (config.ignoreTerm) {
	process.on("SIGTERM", () => {});
	const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
		stdio: "ignore",
	});
	appendFileSync(config.marker, `descendant ${child.pid}\n`);
}
appendFileSync(config.marker, `serve ${process.pid}\n`);
const host = process.env.OLLAMA_HOST ?? "";
if (config.noListen) setInterval(() => {}, 1000);
else if (config.preloadStatus) {
	const status = config.preloadStatus;
	createServer((req, res) => {
		res.writeHead(req.url === "/api/generate" ? status : 200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url === "/api/version" ? { version: "0.0.0-stand-in" } : {}));
	}).listen(Number(host.split(":")[1]), "127.0.0.1");
} else {
	const serverLog = join(process.cwd(), "server.log");
	await startFakeBackend({
		listen: host,
		models: { "qwen3:8b": "worker" },
		contextLength: 32768,
		serverLog,
		parameters: "temperature 0",
		signal: new AbortController().signal,
	});
	if (config.placementLines !== undefined)
		writeFileSync(
			serverLog,
			readFileSync(serverLog, "utf8").replace(/^load_tensors: offloaded.*\n/gm, "") +
				config.placementLines.map((line) => `${line}\n`).join(""),
		);
	else if (config.gpuLayers !== undefined)
		writeFileSync(
			serverLog,
			readFileSync(serverLog, "utf8").replace("offloaded 18/37", `offloaded ${config.gpuLayers}/37`),
		);
}
