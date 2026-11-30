/** One role-specific loopback route crosses an actor's network namespace over a private socket. */
import { type Socket, createConnection, createServer } from "node:net";

export interface ActorRoute {
	path: string;
	port: number;
}

export interface ActorRoutes {
	worker: ActorRoute;
	reviewer: ActorRoute;
}

export async function publishActorRoute(path: string, endpoint: string) {
	const url = new URL(endpoint);
	if (url.hostname !== "127.0.0.1" || !url.port) throw Error("actor route requires a literal loopback endpoint");
	const port = Number(url.port);
	const clients = new Set<Socket>();
	const server = createServer((client) => {
		const upstream = createConnection({ host: "127.0.0.1", port });
		for (const socket of [client, upstream]) {
			clients.add(socket);
			socket.once("close", () => {
				clients.delete(socket);
				client.destroy();
				upstream.destroy();
			});
			socket.once("error", () => socket.destroy());
		}
		client.pipe(upstream);
		upstream.pipe(client);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, resolve);
	});
	return {
		route: { path, port },
		close: async () => {
			for (const client of clients) client.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

/** Runs inside the actor namespace. The mounted socket has only this actor's fixed destination. */
export const actorProxy = `
import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";
const [port, ...argv] = process.argv.slice(1);
const channels = new Set();
const route = createServer(client => {
	const upstream = createConnection({path: "/pair-route.sock"});
	for (const socket of [client, upstream]) {
		channels.add(socket);
		socket.once("close", () => {
			channels.delete(socket);
			client.destroy();
			upstream.destroy();
		});
		socket.once("error", () => socket.destroy());
	}
	client.pipe(upstream);
	upstream.pipe(client);
});
route.listen(Number(port), "127.0.0.1", () => {
	const actor = spawn(argv[0], argv.slice(1), {stdio: "inherit"});
	const close = (code) => {
		for (const channel of channels) channel.destroy();
		route.close(() => { process.exitCode = code ?? 1; });
	};
	actor.once("error", (error) => { console.error(error.message); close(1); });
	actor.once("exit", (code) => close(code));
});
`;
