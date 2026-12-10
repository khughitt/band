// Prepare, run and reconcile the disposable review qualification card.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	checkNativeCard,
	openCard,
	prepareCardFixture,
	prepareCardNative,
	readCardBuild,
	reconcile,
	runCardSlot,
} from "../src/review-card/index.ts";
import { artifactContents } from "../tests/fixtures/review-card/artifact.ts";

async function main([action, path, digest, slot, ...rest]: string[]): Promise<void> {
	const repo = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
	if (action === "prepare" && path && !digest) {
		const module = readFileSync(new URL("../tests/fixtures/review-card/claude.ts", import.meta.url));
		const card = await prepareCardFixture(path, repo, module, artifactContents, undefined, true);
		console.log(JSON.stringify({ path: card.path, digest: card.digest, slots: card.data.slots }));
		return;
	}
	if (action === "prepare-native" && path && digest && !slot && !rest.length) {
		const card = await prepareCardNative(path, repo, digest, true);
		console.log(JSON.stringify({ path: card.path, digest: card.digest, slots: card.data.slots }));
		return;
	}
	if (!path || !digest || rest.length || !["run", "reconcile", "check-native"].includes(action))
		throw Error(
			"usage: review-card prepare <new-directory> | prepare-native <new-directory> <recipe> | check-native <card> <digest> | run <card> <digest> <slot> | reconcile <card> <digest>",
		);
	const card = openCard(path, digest);
	if (action === "reconcile" && !slot) {
		console.log(JSON.stringify(reconcile(card)));
		return;
	}
	if ((action === "run") !== Boolean(slot) || action === "reconcile")
		throw Error("run requires one named reservation; check-native accepts none");
	const currentBuild = readCardBuild(repo, card.recipe.home, true);
	if (currentBuild.commit !== card.data.build.commit || currentBuild.tree !== card.data.build.tree)
		throw Error("review card Band build differs from its pin");
	const cancel = new AbortController();
	const onStop = () => cancel.abort();
	process.once("SIGTERM", onStop);
	process.once("SIGINT", onStop);
	try {
		if (action === "check-native") {
			console.log(JSON.stringify(await checkNativeCard(card, cancel.signal)));
			return;
		}
		if (!slot) throw Error("one named reservation is required");
		const result = await runCardSlot(card, slot, cancel.signal);
		console.log(JSON.stringify(result));
		if (!result.ok) process.exitCode = 1;
	} finally {
		process.off("SIGTERM", onStop);
		process.off("SIGINT", onStop);
	}
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	console.error((error as Error).message);
	process.exitCode = 2;
}
