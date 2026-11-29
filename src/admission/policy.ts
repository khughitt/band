import { isAbsolute, resolve } from "node:path";

export interface AdmissionConfig {
	stateRoot: string;
	reviewCap: number;
	executionCap: number;
	interactiveReserve: number;
	namespace: string | null;
}

export function decodeAdmission(
	table: Record<string, unknown>,
	reviewCap: number | null,
	bootstrap: boolean,
): AdmissionConfig {
	const { state_root, execution_cap, interactive_reserve, namespace } = table;
	const fields = ["state_root", "execution_cap", "interactive_reserve", "namespace"];
	for (const key of Object.keys(table)) if (!fields.includes(key)) throw Error(`unknown admission field ${key}`);
	if (typeof state_root !== "string" || !isAbsolute(state_root) || resolve(state_root) !== state_root)
		throw Error("state_root must be canonical and absolute");
	if (!Number.isSafeInteger(reviewCap) || reviewCap === null || reviewCap < 0)
		throw Error("review_cap must be a nonnegative safe integer");
	function count(value: unknown, field: string) {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
			throw Error(`${field} must be a nonnegative safe integer`);
		return value;
	}
	const executionCap = count(execution_cap, "execution_cap");
	const interactiveReserve = count(interactive_reserve, "interactive_reserve");
	if (interactiveReserve > executionCap) throw Error("interactive_reserve exceeds execution_cap");
	if (!(bootstrap && namespace === undefined) && (typeof namespace !== "string" || !/^[a-f0-9]{32}$/.test(namespace)))
		throw Error("namespace must be the pinned bootstrap receipt");
	return {
		stateRoot: state_root,
		reviewCap,
		executionCap,
		interactiveReserve,
		namespace: typeof namespace === "string" ? namespace : null,
	};
}
