// Deliver TERM after the durable recovery submission exists and before submit returns to the worker.
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export default ({ durable }) => {
	const mark = (name) => appendFileSync(join(process.env.VERIFIABLY_SCRATCH, "cut.log"), `${name}\n`);
	const open = durable.Harness.open;
	durable.Harness.open = async (...args) => {
		const harness = await open(...args);
		const root = harness.root.bind(harness);
		harness.root = async (...args) => {
			const actor = await root(...args);
			const submit = actor.submit.bind(actor);
			actor.submit = async (...args) => {
				const result = await submit(...args);
				const received = once(process, "SIGTERM");
				process.kill(process.pid, "SIGTERM");
				await received;
				mark("cut");
				return result;
			};
			return actor;
		};
		for (const name of ["resume", "close"]) {
			const call = harness[name].bind(harness);
			harness[name] = (...args) => {
				mark(name);
				return call(...args);
			};
		}
		return harness;
	};
	return durable.defineExtension({ name: "interrupt-recovery" });
};
