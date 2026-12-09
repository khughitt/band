import { randomUUID } from "node:crypto";
import type { Admission, Launcher } from "../../src/quiet-host.ts";

/** A launch admission fake that records each call in order; `answer` picks the reply to `enter`. */
export function recordingLauncher(answer: (id: string) => Admission = (id) => ({ state: "admitted", id })): Launcher & {
	calls: string[];
} {
	const calls: string[] = [];
	return {
		calls,
		enter: async (label) => {
			const reply = answer(randomUUID());
			calls.push(`enter ${reply.id} ${label}`);
			return reply;
		},
		leave: async (id) => {
			calls.push(`leave ${id}`);
			return "ended: left";
		},
	};
}
