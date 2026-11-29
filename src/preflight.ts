import { readFileSync } from "node:fs";
import { readCredentialEnv } from "./agent-dir.ts";
import type { Attempt } from "./attempts.ts";
import type { Kind, ModelPolicy, Policy } from "./config.ts";
import { type FactEntry, checkFacts, piVersion } from "./facts.ts";
import { type Grant, type GrantResult, isPiReviewGrant } from "./grant.ts";
import { supervisedLimits } from "./limits.ts";
import { type LocalCheck, isLocal, observeLocal } from "./local.ts";
import {
	REVIEW_THINKING,
	REVIEW_TOOLS,
	type Verified,
	type VerifyDeps,
	productionReviewVerification,
	reviewFundingStamp,
	reviewRouteStamp,
	verifyReviewRoute,
} from "./runtime/index.ts";
import { type Exit, type Running, type Spawner, startInScope } from "./scopes.ts";

export interface PreflightInput {
	attempt: Attempt;
	kind: Kind;
	globalInstructions: string | null;
	grant: GrantResult;
	policy: Policy;
	spawner: Spawner;
	pi: string;
	workEnv: Record<string, string>;
	readFact: (fact: string) => Promise<FactEntry | null>;
	signal?: AbortSignal;
	requestedReviewRoute?: string;
	reviewVerification?: VerifyDeps;
}

/** Per role: the local observation, or null for a secret-bearing (hosted) role. */
export interface LocalRoles {
	worker: LocalCheck | null;
	reviewer: LocalCheck | null;
}

/** Everything that can refuse before the source is touched (docs/attempts.md#preflight). */
export async function preflight(
	i: PreflightInput,
): Promise<
	| { ok: true; grant: Grant; piVersion: string; verified: Verified | null }
	| { ok: false; check: string; detail: string }
> {
	const g = i.grant;
	const route = g.ok ? g.grant.reviewRoute : undefined;
	const requested = i.requestedReviewRoute ?? route?.binding.name;
	let verified: Verified | null = null;
	const record = (fields: Record<string, unknown>) =>
		i.attempt.log.append("preflight", {
			...fields,
			...(requested !== undefined
				? {
						requestedReviewRoute: requested,
						reviewRoute: route ? reviewRouteStamp(route) : null,
						reviewFunding: verified ? reviewFundingStamp(verified) : null,
					}
				: {}),
		});
	if (!g.ok) {
		record({ ok: false, check: g.check, detail: g.detail });
		return g;
	}
	const safeGrant = route ? { ...g.grant, reviewRoute: route.binding } : g.grant;
	if (route) {
		const result = await verifyReviewRoute(
			g.grant,
			route,
			i.reviewVerification ?? productionReviewVerification,
			i.signal ?? new AbortController().signal,
		);
		if (!result.ok) {
			record(result);
			return result;
		}
		verified = result.value;
	}
	const reviewerModel = isPiReviewGrant(g.grant) ? g.grant.reviewer : null;
	if (i.kind.context.includes("global")) {
		try {
			if (i.globalInstructions === null) throw new Error("no global instructions file configured");
			readFileSync(i.globalInstructions);
		} catch (error) {
			const detail = `${i.globalInstructions ?? "global context"}: ${error instanceof Error ? error.message : String(error)}`;
			record({ ok: false, check: "global-instructions", detail, grant: safeGrant });
			return { ok: false, check: "global-instructions", detail };
		}
	}
	// Both credentials before the claim: a missing reviewer key must not surface after the worker spent its budget.
	// An explicit no-secret credential reads nothing; it is not a missing key.
	for (const m of [g.grant.worker, reviewerModel]) {
		if (!m) continue;
		try {
			readCredentialEnv(m.credential);
		} catch (error) {
			const detail = `${m.id}: ${error instanceof Error ? error.message : String(error)}`;
			record({ ok: false, check: "credential", detail, grant: safeGrant });
			return { ok: false, check: "credential", detail };
		}
	}
	const v = await piVersion(i.pi, i.workEnv);
	if (!v.ok) {
		record({ ok: false, check: "pi-version", detail: v.detail, grant: safeGrant });
		return { ok: false, check: "pi-version", detail: v.detail };
	}
	const f = await checkFacts(v.version, false, i.readFact);
	if (!f.ok) {
		record({ ok: false, check: f.check, detail: f.detail, grant: safeGrant, piVersion: v.version });
		return f;
	}
	if (verified?.recipe.harness === "pi" && verified.recipe.version !== v.version) {
		const reviewerFacts = await checkFacts(verified.recipe.version, false, i.readFact);
		if (!reviewerFacts.ok) {
			record({ ...reviewerFacts, grant: safeGrant, piVersion: v.version });
			return reviewerFacts;
		}
	}
	// Both local roles before the claim, against the requests each will make; never loads or generates.
	const role = (model: ModelPolicy | null, tools: readonly string[], thinking: string) =>
		model && isLocal(model) ? observeLocal({ model, piVersion: v.version, tools, thinking, signal: i.signal }) : null;
	const [worker, reviewer] = await Promise.all([
		role(g.grant.worker, g.grant.tools, g.grant.worker.thinking),
		// A document's reviewer reads an inline packet and is granted no tools.
		role(reviewerModel, i.kind.deliverable === "document" ? [] : REVIEW_TOOLS, REVIEW_THINKING),
	]);
	const local: LocalRoles = { worker, reviewer };
	const refused = [worker, reviewer].find((c) => c && !c.ok);
	if (refused && !refused.ok) {
		record({ ok: false, check: refused.check, detail: refused.detail, grant: safeGrant, piVersion: v.version, local });
		return { ok: false, check: refused.check, detail: refused.detail };
	}
	let probe: Running;
	try {
		probe = startInScope(i.attempt, i.spawner, "probe", {
			argv: ["true"],
			signal: i.signal,
			env: i.workEnv,
			cwd: "/",
			timeoutMs: 30_000,
			output: "pipe",
		});
	} catch (error) {
		const detail = `scope probe: ${error instanceof Error ? error.message : String(error)}`;
		record({ ok: false, check: "scope-probe", detail, grant: safeGrant, piVersion: v.version, local });
		return { ok: false, check: "scope-probe", detail };
	}
	let exit: Exit;
	try {
		exit = await probe.done;
	} catch (error) {
		const detail = `scope probe: ${error instanceof Error ? error.message : String(error)}`;
		record({ ok: false, check: "scope-probe", detail, grant: safeGrant, piVersion: v.version, local });
		return { ok: false, check: "scope-probe", detail };
	}
	if (
		exit.code !== 0 ||
		exit.signal ||
		exit.timedOut ||
		exit.stopped ||
		exit.stopError ||
		exit.leftover ||
		exit.error
	) {
		const detail = [
			`exit ${exit.code}`,
			exit.signal && `signal ${exit.signal}`,
			exit.timedOut && "timed out",
			exit.stopped && "stopped",
			exit.stopError && `stop failed: ${exit.stopError}`,
			exit.leftover && `leftover: ${exit.leftover}`,
			exit.error && `error: ${exit.error}`,
		]
			.filter(Boolean)
			.join(", ");
		const refusal = `scope probe: ${detail}`;
		record({ ok: false, check: "scope-probe", detail: refusal, grant: safeGrant, piVersion: v.version, local });
		return { ok: false, check: "scope-probe", detail: refusal };
	}
	record({
		ok: true,
		grant: safeGrant,
		piVersion: v.version,
		facts: f.checked,
		probe: "ok",
		policyDigest: i.policy.digest,
		limits: supervisedLimits(g.grant.worker.credential, reviewerModel?.credential ?? null),
		local,
	});
	return { ok: true, grant: g.grant, piVersion: v.version, verified };
}
