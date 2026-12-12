// Read a task and its linked local spec/plan documents into a canonical request identity.
import { type LinkedDoc, type RequestRead, buildRequest, isExternalRef, requestIdentityTitle } from "../../request.ts";
import { NoFetchUnsupported, type TaskDetail, type TasksCli } from "../../tasks-cli.ts";

/** docs/sweep.md#request-identity. An external document is never passed to tasks doc. */
export async function readRequest(tasks: TasksCli, d: TaskDetail, action: string): Promise<RequestRead> {
	const linked = async (which: "spec" | "plan"): Promise<LinkedDoc | undefined> => {
		const ref = d.task[which];
		if (!ref) return undefined;
		if (isExternalRef(ref)) return { ref, body: null };
		try {
			return { ref, body: await tasks.docNoFetch(d.task.id, which) };
		} catch (error) {
			if (error instanceof NoFetchUnsupported) throw error;
			return { ref, body: null, error: (error as Error).message };
		}
	};
	const spec = await linked("spec");
	const plan = await linked("plan");
	return buildRequest({
		ref: d.task.id,
		action,
		title: requestIdentityTitle(d.task),
		body: d.task.body,
		spec,
		plan: plan && { ...plan, step: d.task.step },
	});
}
