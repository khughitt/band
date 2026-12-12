import { fstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BandEvent, EventLog } from "../events.ts";
import { type LockHandle, tryLock } from "../lock.ts";
import { canonicalJson } from "../request.ts";
import {
	type Card,
	type Slot,
	openCard,
	requireJournalWitnesses,
	sha,
	slotNames,
	stateId,
	witnessRecord,
} from "./card.ts";
import { type CodexRecipe, codexControlValid, harnessOf } from "./harness.ts";

export type ProcessIdentity = { pid: number; startTicks: string };
export type LaunchIdentities = { wrapper: ProcessIdentity; init: ProcessIdentity; inner: ProcessIdentity };
export type ObserveProcess = (identity: ProcessIdentity) => "present" | "absent" | "unknown";
export type LocalCleanup = { kind: "no-child" } | { kind: "scope-empty"; observe: ObserveProcess };
export type Disposition = { consumed: Slot[]; active: Slot | null; providerSettlement: "unknown" };
export type LaunchPermit = { readonly binding: string };
type Active = { slot: Slot; controller: ProcessIdentity; setup: boolean; preflight?: true; launch?: LaunchIdentities };
type Ledger = { consumed: Slot[]; stopped?: true; active?: Active; previous: string; count: number };
type NativeAdmission = { decision: string; digest: string; control: string; loginValidUntil: number | null };
export type CodexAdmission = { control: string; validUntil: number };
export type PreflightScope = <T>(
	run: (recordLaunch: (identities: LaunchIdentities) => void, settled: (proof: LocalCleanup) => void) => Promise<T>,
) => Promise<T>;
const outcomes = ["completed", "cancelled", "inconclusive", "incompatible", "refused"] as const;
export type NativeOutcome = (typeof outcomes)[number];

export type Reservation = {
	readonly approval?: NativeAdmission | CodexAdmission;
	readonly card: Card;
	readonly slot: Slot;
	readonly permit: LaunchPermit;
	readonly reservedAt: number;
	readonly reservedMono: number;
	usePermit(permit: LaunchPermit, binding: string): void;
	recordSetupIntent(): void;
	recordLaunch(identities: LaunchIdentities): void;
	stopCard(reason: "stream-incompatible" | "unclassified-launch"): void;
	settle(proof: LocalCleanup, outcome?: NativeOutcome): Disposition;
	inspect(): Disposition;
	close(): void;
};

function isIdentity(value: unknown): value is ProcessIdentity {
	if (!value || typeof value !== "object") return false;
	const p = value as ProcessIdentity;
	return Number.isSafeInteger(p.pid) && p.pid > 0 && typeof p.startTicks === "string" && /^\d+$/.test(p.startTicks);
}

export function startTicks(pid: number): string {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const fields = stat
		.slice(stat.lastIndexOf(")") + 2)
		.trim()
		.split(/\s+/);
	const value = fields[19];
	if (!value || !/^\d+$/.test(value)) throw Error("could not read process start ticks");
	return value;
}
export function observeProcess(identity: ProcessIdentity): ReturnType<ObserveProcess> {
	try {
		return startTicks(identity.pid) === identity.startTicks ? "present" : "absent";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
	}
}

function isLaunch(value: unknown): value is LaunchIdentities {
	if (!value || typeof value !== "object") return false;
	const i = value as LaunchIdentities;
	return (
		isIdentity(i.wrapper) &&
		isIdentity(i.init) &&
		isIdentity(i.inner) &&
		new Set([i.wrapper.pid, i.init.pid, i.inner.pid]).size === 3
	);
}

function requireState(condition: unknown): asserts condition {
	if (!condition) throw Error("invalid review card journal transition");
}

const witness = (event: BandEvent) => sha(canonicalJson(event));
function replay(log: EventLog, card: Card): Ledger {
	const { events, tornTail } = log.read();
	requireJournalWitnesses(join(card.root, "state"), events.length);
	const genesis = events[0];
	requireState(
		!tornTail && genesis?.type === "genesis" && genesis.card === card.digest && genesis.packet === card.packet.digest,
	);
	const allowsPreflight = Boolean(card.native) || harnessOf(card.data).preflight;
	const ledger: Ledger = { consumed: [], previous: witness(genesis), count: events.length };
	for (const event of events.slice(1)) {
		requireState(
			event.previous === ledger.previous && event.card === card.digest && event.packet === card.packet.digest,
		);
		const slot = event.slot as Slot;
		requireState(slotNames.includes(slot));
		const active = ledger.active;
		if (event.type === "preflight") {
			requireState(
				allowsPreflight &&
					!ledger.stopped &&
					!active &&
					!ledger.consumed.includes(slot) &&
					isIdentity(event.controller),
			);
			ledger.active = { slot, controller: event.controller, setup: true, preflight: true };
		} else if (event.type === "reserve") {
			requireState(
				!active &&
					!ledger.stopped &&
					!ledger.consumed.includes(slot) &&
					isIdentity(event.controller) &&
					event.session === card.data.slots[slot].id,
			);
			ledger.consumed.push(slot);
			ledger.active = { slot, controller: event.controller, setup: false };
		} else {
			requireState(active?.slot === slot);
			switch (event.type) {
				case "setup-intent":
					requireState(!active.setup);
					active.setup = true;
					break;
				case "launch":
					requireState(active.setup && !active.launch && isLaunch(event.identities));
					active.launch = event.identities;
					break;
				case "native-card-stop":
					requireState(
						card.native &&
							!active.preflight &&
							!ledger.stopped &&
							(event.reason === "stream-incompatible" || event.reason === "unclassified-launch"),
					);
					ledger.stopped = true;
					break;
				case "settle":
					requireState(
						!card.native ||
							active.preflight ||
							!active.launch ||
							outcomes.includes(event.outcome as NativeOutcome) ||
							(event.outcome === "unclassified" && ledger.stopped),
					);
					requireState(
						(event.proof === "no-child" && !active.launch) || (event.proof === "scope-empty" && active.launch),
					);
					ledger.active = undefined;
					break;
				default:
					throw Error("unknown review card journal entry");
			}
		}
		ledger.previous = witness(event);
	}
	return ledger;
}

function locked(candidate: Card): { card: Card; lock: LockHandle; log: EventLog; ledger: Ledger } {
	const state = join(candidate.root, "state");
	const lock = tryLock(join(state, "lock"), { existing: true });
	if (!lock) throw Error("review card busy");
	try {
		const card = openCard(candidate.path, candidate.digest);
		const lockInfo = lock.withDescriptor((descriptor) => fstatSync(descriptor, { bigint: true }));
		if (card.root !== candidate.root || `${lockInfo.dev}:${lockInfo.ino}` !== card.data.state.lock)
			throw Error("review card lock was replaced");
		const log = new EventLog(join(state, "journal.jsonl"));
		return { card, lock, log, ledger: replay(log, card) };
	} catch (error) {
		lock.release();
		throw error;
	}
}

function append(
	store: ReturnType<typeof locked>,
	slot: Slot,
	type: string,
	fields: Record<string, unknown> = {},
): void {
	const { card, ledger, log } = store;
	if (canonicalJson(stateId(join(card.root, "state"))) !== canonicalJson(card.data.state))
		throw Error("review card state was replaced");
	witnessRecord(join(card.root, "state"), ledger.count + 1);
	ledger.previous = witness(
		log.append(type, {
			...fields,
			slot,
			card: card.digest,
			packet: card.packet.digest,
			previous: ledger.previous,
		}),
	);
	ledger.count++;
}

function disposition(ledger: Ledger): Disposition {
	return { consumed: [...ledger.consumed], active: ledger.active?.slot ?? null, providerSettlement: "unknown" };
}

function emptyScope(launch: LaunchIdentities, observe: ObserveProcess): boolean {
	return Object.values(launch).every((identity) => observe(identity) === "absent");
}

function findSlot(name: string): Slot {
	const slot = slotNames.find((s) => s === name);
	if (!slot) throw Error("unknown review card reservation name");
	return slot;
}

function checkAvailable(ledger: Ledger, slot: Slot) {
	if (ledger.stopped) throw Error("native card stopped pending owner reassessment");
	if (ledger.consumed.includes(slot)) throw Error("review card reservation already consumed");
	if (ledger.active) throw Error("review card has an unreconciled active reservation");
}

function controllerIdentity(): ProcessIdentity {
	return { pid: process.pid, startTicks: startTicks(process.pid) };
}

function reserveLocked(
	store: ReturnType<typeof locked>,
	slot: Slot,
	approval?: NativeAdmission | CodexAdmission,
): Reservation {
	const { card, lock, ledger } = store;
	const binding = card.data.slots[slot];
	const controller = controllerIdentity();
	const reservedAt = Date.now();
	const reservedMono = performance.now();
	append(store, slot, "reserve", { controller, session: binding.id, approval });
	ledger.consumed.push(slot);
	const active: Active = { slot, controller, setup: false };
	ledger.active = active;
	const permit = Object.freeze({
		binding: sha(
			canonicalJson({
				card: card.digest,
				input: card.packet.digest,
				slot,
				binding,
				recipe: card.data.recipe,
				limits: card.data.limits,
				approval,
			}),
		),
	});
	let held = true;
	let spent = false;
	const requireActive = () => requireState(held && ledger.active === active);
	return {
		approval,
		card,
		slot,
		permit,
		reservedAt,
		reservedMono,
		usePermit(requested, requestedBinding) {
			requireActive();
			if (requested !== permit || requestedBinding !== permit.binding || spent)
				throw Error("missing, mismatched or consumed review launch permit");
			spent = true;
		},
		recordSetupIntent() {
			requireActive();
			requireState(!active.setup);
			append(store, slot, "setup-intent");
			active.setup = true;
		},
		recordLaunch(identities) {
			requireActive();
			requireState(active.setup && !active.launch && isLaunch(identities));
			append(store, slot, "launch", { identities });
			active.launch = identities;
		},
		stopCard(reason) {
			requireActive();
			requireState(card.native && !ledger.stopped);
			append(store, slot, "native-card-stop", { reason });
			ledger.stopped = true;
		},
		settle(proof, outcome) {
			requireActive();
			if (card.native && !outcome) throw Error("native review outcome must be recorded before settlement");
			if (!(proof.kind === "no-child" ? !active.launch : active.launch && emptyScope(active.launch, proof.observe)))
				throw Error("review card local cleanup is unverified");
			append(store, slot, "settle", { proof: proof.kind, outcome });
			ledger.active = undefined;
			return disposition(ledger);
		},
		inspect: () => disposition(ledger),
		close() {
			held = false;
			lock.release();
		},
	};
}

export function reserve(candidate: Card, name: string): Reservation {
	const slot = findSlot(name);
	const store = locked(candidate);
	try {
		if (store.card.native) throw Error("native admission requires owner approval and preflight");
		if (store.card.data.schema === 3) throw Error("codex admission requires its preflight");
		checkAvailable(store.ledger, slot);
		return reserveLocked(store, slot);
	} catch (error) {
		store.lock.release();
		throw error;
	}
}

type PreflightStats = { entered: number; passed: number };

async function reserveWithPreflight(
	candidate: Card,
	name: string,
	requireCard: (card: Card) => void,
	admit: (card: Card, scope: PreflightScope, stats: () => PreflightStats) => Promise<NativeAdmission | CodexAdmission>,
): Promise<Reservation> {
	const slot = findSlot(name);
	const store = locked(candidate);
	const { card, ledger } = store;
	let entered = 0;
	let passed = 0;
	const scope: PreflightScope = async (run) => {
		entered++;
		checkAvailable(ledger, slot);
		const active: Active = { slot, controller: controllerIdentity(), setup: true, preflight: true };
		append(store, slot, "preflight", { controller: active.controller });
		ledger.active = active;
		const cleanup: { proof?: LocalCleanup } = {};
		const result = await run(
			(identities) => {
				requireState(ledger.active === active && !active.launch && isLaunch(identities));
				append(store, slot, "launch", { identities });
				active.launch = identities;
			},
			(proof) => {
				cleanup.proof = proof;
			},
		).then(
			(value) => ({ ok: true, value }) as const,
			(error: unknown) => ({ ok: false, error }) as const,
		);
		const proof = cleanup.proof;
		if (
			!proof ||
			(proof.kind === "no-child" ? active.launch : !active.launch || !emptyScope(active.launch, proof.observe))
		)
			throw Error("native preflight cleanup is unverified");
		append(store, slot, "settle", { proof: proof.kind });
		ledger.active = undefined;
		if (!result.ok) throw result.error;
		if (active.launch) passed++;
		return result.value;
	};
	try {
		requireCard(card);
		checkAvailable(ledger, slot);
		const approval = await admit(card, scope, () => ({ entered, passed }));
		checkAvailable(ledger, slot);
		return reserveLocked(store, slot, approval);
	} catch (error) {
		store.lock.release();
		throw error;
	}
}

export function reserveNative(
	candidate: Card,
	name: string,
	preflight: (card: Card, scope: PreflightScope) => Promise<NativeAdmission>,
): Promise<Reservation> {
	return reserveWithPreflight(
		candidate,
		name,
		(card) => {
			if (!card.native) throw Error("native card required");
		},
		(card, scope) => preflight(card, scope),
	);
}

export function reserveCodex(
	candidate: Card,
	name: string,
	status: (card: Card<CodexRecipe>, scope: PreflightScope) => Promise<void>,
): Promise<Reservation> {
	return reserveWithPreflight(
		candidate,
		name,
		(card) => {
			if (card.data.schema !== 3 || card.recipe.harness !== "codex" || !card.data.control || !card.control)
				throw Error("codex schema-3 card required");
		},
		async (card, scope, stats) => {
			await status(card as Card<CodexRecipe>, scope);
			const { entered, passed } = stats();
			if (entered !== 1 || passed !== 1) throw Error("codex preflight did not run");
			const current = openCard(card.path, card.digest);
			if (!current.control || !current.data.control || !codexControlValid(current.control, Date.now()))
				throw Error("codex control is invalid or expired");
			return {
				control: current.data.control.sha256,
				validUntil: Date.parse(current.control.validUntil),
			};
		},
	);
}

export function reconcile(candidate: Card, observe: ObserveProcess = observeProcess): Disposition {
	const store = locked(candidate);
	const { lock, ledger } = store;
	try {
		const active = ledger.active;
		if (!active) return disposition(ledger);
		if (
			observe(active.controller) !== "absent" ||
			(active.setup && (!active.launch || !emptyScope(active.launch, observe)))
		)
			throw Error("review card local cleanup is unverified");
		if (store.card.native && active.launch && !active.preflight && !ledger.stopped) {
			append(store, active.slot, "native-card-stop", { reason: "unclassified-launch" });
			ledger.stopped = true;
		}
		append(store, active.slot, "settle", {
			proof: active.setup ? "scope-empty" : "no-child",
			outcome: store.card.native && active.launch && !active.preflight ? "unclassified" : undefined,
		});
		ledger.active = undefined;
		return disposition(ledger);
	} finally {
		lock.release();
	}
}
