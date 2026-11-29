// How an attempt marks each limit (docs/policy.md#limits). A limit is enforced only when its enforcement point is
// outside the worker's reach (autonomy's authorization contract, §4); band's own process is not.

export type Mark = "enforced" | "advisory" | "starting-state";

export interface LimitMark {
	limit: string;
	mark: Mark;
	reason: string;
}

import type { Credential } from "./config.ts";

const SUPERVISED_HEAD: readonly LimitMark[] = [
	{
		limit: "wall-clock time per scope",
		mark: "advisory",
		reason:
			"the deadline is a timer in band's process and systemd holds only the stop timeout, so a worker under the same account can stop band and outlive it; a unit property such as RuntimeMaxSec would hand the deadline to the user manager, which is in the same reach",
	},
];

const SUPERVISED_TAIL: readonly LimitMark[] = [
	{
		limit: "environment",
		mark: "starting-state",
		reason: "each child starts with an allowlisted environment and can still reach every path and host the account can",
	},
	{
		limit: "filesystem and network",
		mark: "advisory",
		reason: "no operating-system boundary: pi acts with the account's permissions",
	},
	{
		limit: "git, gh and tasks speed bumps",
		mark: "advisory",
		reason: "the real binaries and credential stores stay reachable",
	},
	{
		limit: "processes started through a running process",
		mark: "advisory",
		reason: "an existing tmux server or the user manager starts them outside the scope",
	},
	{
		limit: "confinement of setup, baseline and checks",
		mark: "advisory",
		reason: "they run agent-written code with the same reach as the worker",
	},
	{
		limit: "reviewer isolation",
		mark: "advisory",
		reason: "the worker's session files are readable by absolute path",
	},
	{
		limit: "user-file digests and the tasks/ diff check",
		mark: "advisory",
		reason: "detections find a breach after the fact and prevent nothing",
	},
];

/**
 * Why a meter in band's process cannot bind each role: a held key travels in the trajectory; an unauthenticated
 * local endpoint needs no key at all (docs/policy.md#limits).
 */
function outsideTheMeter(worker: Credential, reviewer: Credential): string {
	const held = (c: Credential) => !("mode" in c);
	if (held(worker) && held(reviewer))
		return "the credential is in the trajectory, so the worker can call the provider outside the meter";
	const role = (name: string, c: Credential) =>
		held(c)
			? `the ${name}'s credential is in the trajectory, so its provider can be called outside the meter`
			: `the ${name} holds no model key, but its local endpoint is unauthenticated, so anything under the account can call it outside the meter`;
	return `${role("worker", worker)}; ${role("reviewer", reviewer)}`;
}

/** A supervised attempt with no autonomy run: nothing the worker can reach around is marked enforced. */
export function supervisedLimits(worker: Credential, reviewer: Credential | null): readonly LimitMark[] {
	const outside =
		reviewer === null
			? "Band's meter observes usage after the runtime reports it and cannot bound in-flight work"
			: outsideTheMeter(worker, reviewer);
	return [
		...SUPERVISED_HEAD,
		{
			limit: "token ceiling",
			mark: "advisory",
			reason:
				reviewer === null
					? `Band meters Pi worker usage and the native review stream; ${outside}`
					: `band meters pi's usage report after each turn and stops the session at the ceiling, but ${outside}`,
		},
		{
			limit: "dollar ceiling",
			mark: "advisory",
			reason:
				reviewer === null
					? "Band meters the Pi worker. Additional reviewer dollars depend on the verified provider account control."
					: `where granted, band meters pi's usage report after each turn, with a stop only where the worker or reviewer dollars line says it stops; either way ${outside}`,
		},
		...SUPERVISED_TAIL,
	];
}
