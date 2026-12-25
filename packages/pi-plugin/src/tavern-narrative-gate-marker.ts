import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Database } from "@magic-context/core/shared/sqlite";
import {
    type AftermathStance,
    type AftermathTransitionResult,
    clearActiveRelationalStance,
    type ReconcileRelationalStanceFromTurnInput,
    type RelationalStance,
    continuityIdFromProjectPath,
    getActiveAftermathNote as getActiveAftermathNoteCore,
    getActiveRelationalStance,
    reconcileRelationalStanceFromTurn as reconcileRelationalStanceFromTurnCore,
    relationalStanceFromAftermathNote,
    resetActiveRelationalStancesForTest,
    setActiveRelationalStance,
    syncRelationalStanceAfterAftermathMutation,
    transitionAftermathStance as transitionAftermathStanceCore,
    updateActiveRelationalStance,
} from "@magic-context/core/features/magic-context/storage-notes";

export {
    clearActiveRelationalStance,
    continuityIdFromProjectPath,
    getActiveRelationalStance,
    type RelationalStance,
    relationalStanceFromAftermathNote,
    setActiveRelationalStance,
    syncRelationalStanceAfterAftermathMutation,
    updateActiveRelationalStance,
};

export const TAVERN_NARRATIVE_GATE_MARKER_SCHEMA =
	"gamebuddy-tavern-narrative-gate-marker/v1" as const;
export const GAME_OPERATIONAL_GATE_MARKER_SCHEMA =
	"gamebuddy-game-operational-gate-marker/v1" as const;
export const TAVERN_PROVIDER_START_OBSERVATION_SCHEMA =
	"gamebuddy-tavern-provider-start-observation/v1" as const;
export const MEMORY_RECALL_OBSERVATION_SCHEMA =
	"gamebuddy-memory-recall-observation/v1" as const;
const MEMORY_RECALL_OBSERVER_SLOT = Symbol.for(
	"magic-context.pi.memory-recall-observers",
);
const TURN_RECALL_CONTEXT_SLOT = Symbol.for(
	"magic-context.pi.turn-recall-contexts",
);
const SHA256 = /^[a-f0-9]{64}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,256}$/;

type TavernMarkerBinding = Readonly<{
	kind: "tavern";
	sessionId: string;
	nonceSha256: string;
}>;
type GameOperationalGateBinding = Readonly<{
	kind: "game_operational";
	sessionId: string;
	nonceSha256: string;
	surface: "chat" | "game";
}>;
type MarkerBinding = TavernMarkerBinding | GameOperationalGateBinding;
type GameOperationalGateMaterialization = Readonly<{
	m1MaxMemoryMutationId: number;
	materializedCategoryCounts: Readonly<{
		SEMANTIC_MEMORY: number;
		INTERACTION_EPISODE: number;
	}>;
}>;

const bindings = new Map<string, MarkerBinding>();
const materializations = new Map<string, GameOperationalGateMaterialization>();

/** Bounded provider-start observation; it never retains payload, headers, or prompt bytes. */
export type TavernProviderStartObservation = Readonly<{
	schema: typeof TAVERN_PROVIDER_START_OBSERVATION_SCHEMA;
	sessionId: string;
	statusClass: "success" | "error";
	observedAtMs: number;
}>;

export type MemoryRecallEntry = Readonly<{
	id: number;
	category: string;
	preview: string;
}>;

export type MemoryRecallObservation = Readonly<{
	schema: typeof MEMORY_RECALL_OBSERVATION_SCHEMA;
	sessionId: string;
	messageId: string;
	mode:
		| "ongoing_fts5"
		| "unified_hint"
		| "scene_cues"
		| "reunion_greeting"
		| "emotional_aftermath";
	memoryIds: readonly number[];
	categories: readonly string[];
	fragments: number;
	chars: number;
	entries: readonly MemoryRecallEntry[];
	/**
	 * The gate that stopped this turn's recall, when nothing was injected.
	 *
	 * A branch that reports only its successes makes "there is no such habit" and "a gate refused" one reading - a
	 * measured run's trace held no recall span at all and nothing said why. A successful injection carries no reason; its
	 * own `entries` are the whole statement.
	 */
	skipReason?: string;
	observedAtMs: number;
}>;

type MemoryRecallObserverFn = (observation: MemoryRecallObservation) => void;

export type TurnRecallTrigger =
	| "player_input"
	| "companion_arrival"
	| "day_started"
	| "partner_presence_edge"
	| "idle_intention";

/**
 * Structured Host-provided turn metadata for automatic memory recall.
 *
 * Carries typed triggers, clean display nouns, weather cues, body-busy state,
 * and verbatim player speech directly from the Host batch so Pi does not
 * reverse-parse localized `<world-state>` / `<world-facts>` prose.
 */
export type TurnRecallContext = Readonly<{
	triggers: readonly TurnRecallTrigger[];
	cues: readonly string[];
	weatherCues: readonly string[];
	companionBusy: boolean;
	playerText: string;
	sceneCues?: readonly string[];
	sceneFresh?: boolean;
	surface?: "game" | "chat";
}>;

function turnRecallContextMap(): Map<string, TurnRecallContext> {
	const g = globalThis as typeof globalThis & {
		[TURN_RECALL_CONTEXT_SLOT]?: Map<string, TurnRecallContext>;
	};
	if (!g[TURN_RECALL_CONTEXT_SLOT]) {
		g[TURN_RECALL_CONTEXT_SLOT] = new Map();
	}
	return g[TURN_RECALL_CONTEXT_SLOT];
}

export function setTurnRecallContext(
	sessionId: string,
	context: TurnRecallContext,
): void {
	if (!SESSION_ID.test(sessionId)) return;
	turnRecallContextMap().set(sessionId, context);
}

export function getTurnRecallContext(
	sessionId: string,
): TurnRecallContext | undefined {
	return turnRecallContextMap().get(sessionId);
}

export function clearTurnRecallContext(sessionId: string): void {
	if (!SESSION_ID.test(sessionId)) return;
	turnRecallContextMap().delete(sessionId);
}

export function getRegisteredSessionSurface(
	sessionId: string,
): "game" | "chat" | null {
	const binding = bindings.get(sessionId);
	if (binding === undefined) return null;
	return binding.kind === "tavern" ? "chat" : binding.surface;
}

export {
	getActiveAftermathNoteCore as getActiveAftermathNote,
	type AftermathStance,
	type AftermathTransitionResult,
	type ReconcileRelationalStanceFromTurnInput,
	transitionAftermathStanceCore as transitionAftermathStance,
};

export function reconcileRelationalStanceFromTurn(
	db: Database,
	input: ReconcileRelationalStanceFromTurnInput,
): AftermathTransitionResult;
export function reconcileRelationalStanceFromTurn(
	input: ReconcileRelationalStanceFromTurnInput & { db: Database },
): AftermathTransitionResult;
export function reconcileRelationalStanceFromTurn(
	dbOrInput: Database | (ReconcileRelationalStanceFromTurnInput & { db: Database }),
	maybeInput?: ReconcileRelationalStanceFromTurnInput,
): AftermathTransitionResult {
	const result =
		maybeInput !== undefined
			? reconcileRelationalStanceFromTurnCore(dbOrInput as Database, maybeInput)
			: reconcileRelationalStanceFromTurnCore(
					dbOrInput as ReconcileRelationalStanceFromTurnInput & { db: Database },
				);
	const input = maybeInput ?? (dbOrInput as ReconcileRelationalStanceFromTurnInput);
	const stance: RelationalStance =
		result.ok && result.stanceState === "softened"
			? "softened"
			: result.ok && result.stanceState === "unresolved"
				? "unresolved"
				: "none";
	if (typeof input.projectPath === "string") {
		const continuityId = continuityIdFromProjectPath(input.projectPath);
		const sessionId = typeof input.sessionId === "string" ? input.sessionId : null;
		if (sessionId !== null) {
			setActiveRelationalStance(
				sessionId,
				stance,
				continuityId === null ? undefined : [continuityId],
			);
		} else if (continuityId !== null) {
			setActiveRelationalStance(continuityId, stance);
		}
	}
	return result;
}

function memoryRecallObserverMap(): Map<string, Set<MemoryRecallObserverFn>> {
	const g = globalThis as typeof globalThis & {
		[MEMORY_RECALL_OBSERVER_SLOT]?: Map<string, Set<MemoryRecallObserverFn>>;
	};
	if (!g[MEMORY_RECALL_OBSERVER_SLOT]) {
		g[MEMORY_RECALL_OBSERVER_SLOT] = new Map();
	}
	return g[MEMORY_RECALL_OBSERVER_SLOT];
}

type TavernProviderStartObserverBinding = Readonly<{
	sessionId: string;
	onStart: (observation: TavernProviderStartObservation) => void;
}>;
const providerStartObservers = new Map<
	string,
	TavernProviderStartObserverBinding
>();

export function validateTavernNarrativeGateMarkerConfig(
	value: unknown,
): Readonly<{ sessionId: string; nonceSha256: string }> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("invalid_tavern_marker_config");
	const candidate = value as Record<string, unknown>;
	if (
		Object.keys(candidate).length !== 2 ||
		!Object.keys(candidate).every(
			(key) => key === "sessionId" || key === "nonceSha256",
		)
	)
		throw new Error("invalid_tavern_marker_config");
	if (
		typeof candidate.sessionId !== "string" ||
		!SESSION_ID.test(candidate.sessionId)
	)
		throw new Error("invalid_tavern_marker_config");
	if (
		typeof candidate.nonceSha256 !== "string" ||
		!SHA256.test(candidate.nonceSha256)
	)
		throw new Error("invalid_tavern_marker_config");
	return Object.freeze({
		sessionId: candidate.sessionId,
		nonceSha256: candidate.nonceSha256,
	});
}

/** Strict Host-only binding for the source-owned Chat/Game operational marker. */
export function validateGameOperationalGateMarkerConfig(
	value: unknown,
): Readonly<{
	sessionId: string;
	nonceSha256: string;
	surface: "chat" | "game";
}> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("invalid_game_operational_gate_marker_config");
	const candidate = value as Record<string, unknown>;
	if (
		Object.keys(candidate).length !== 3 ||
		!Object.keys(candidate).every(
			(key) =>
				key === "sessionId" || key === "nonceSha256" || key === "surface",
		)
	)
		throw new Error("invalid_game_operational_gate_marker_config");
	if (
		typeof candidate.sessionId !== "string" ||
		!SESSION_ID.test(candidate.sessionId)
	)
		throw new Error("invalid_game_operational_gate_marker_config");
	if (
		typeof candidate.nonceSha256 !== "string" ||
		!SHA256.test(candidate.nonceSha256)
	)
		throw new Error("invalid_game_operational_gate_marker_config");
	if (candidate.surface !== "chat" && candidate.surface !== "game")
		throw new Error("invalid_game_operational_gate_marker_config");
	return Object.freeze({
		sessionId: candidate.sessionId,
		nonceSha256: candidate.nonceSha256,
		surface: candidate.surface,
	});
}

/** Host-only in-process binding. The digest is the only Tavern marker secret accepted. */
export function registerTavernNarrativeGateMarker(
	value: Readonly<{ sessionId: string; nonceSha256: string }>,
): () => void {
	const config = validateTavernNarrativeGateMarkerConfig(value);
	const binding: TavernMarkerBinding = Object.freeze({
		kind: "tavern",
		...config,
	});
	bindings.set(binding.sessionId, binding);
	return () => {
		if (bindings.get(binding.sessionId) === binding)
			bindings.delete(binding.sessionId);
	};
}

/** Host-only in-process binding for a payload-blind Game Operational Gate marker. */
export function registerGameOperationalGateMarker(
	value: Readonly<{
		sessionId: string;
		nonceSha256: string;
		surface: "chat" | "game";
	}>,
): () => void {
	const config = validateGameOperationalGateMarkerConfig(value);
	const binding: GameOperationalGateBinding = Object.freeze({
		kind: "game_operational",
		...config,
	});
	bindings.set(binding.sessionId, binding);
	return () => {
		if (bindings.get(binding.sessionId) === binding) {
			bindings.delete(binding.sessionId);
			materializations.delete(binding.sessionId);
		}
	};
}

/**
 * Source-owned injection instrumentation. It accepts only the aggregate emitted
 * by Magic Context's own m[0]/m[1] materializer and retains no prompt content,
 * memory identity, project identity, provider data, or storage location.
 */
export function publishGameOperationalGateMaterialization(
	sessionId: string,
	value: GameOperationalGateMaterialization,
): void {
	const binding = bindings.get(sessionId);
	if (binding?.kind !== "game_operational") return;
	const counts = value.materializedCategoryCounts;
	if (
		!Number.isSafeInteger(value.m1MaxMemoryMutationId) ||
		value.m1MaxMemoryMutationId < 0 ||
		!Number.isSafeInteger(counts.SEMANTIC_MEMORY) ||
		counts.SEMANTIC_MEMORY < 0 ||
		!Number.isSafeInteger(counts.INTERACTION_EPISODE) ||
		counts.INTERACTION_EPISODE < 0
	)
		return;
	materializations.set(
		sessionId,
		Object.freeze({
			m1MaxMemoryMutationId: value.m1MaxMemoryMutationId,
			materializedCategoryCounts: Object.freeze({
				SEMANTIC_MEMORY: counts.SEMANTIC_MEMORY,
				INTERACTION_EPISODE: counts.INTERACTION_EPISODE,
			}),
		}),
	);
}

export function clearTavernNarrativeGateMarker(sessionId: string): void {
	if (!SESSION_ID.test(sessionId)) return;
	bindings.delete(sessionId);
	materializations.delete(sessionId);
	providerStartObservers.delete(sessionId);
	memoryRecallObserverMap().delete(sessionId);
	turnRecallContextMap().delete(sessionId);
	clearActiveRelationalStance(sessionId);
}

/**
 * Registers a per-session listener for `<memory-recall>` / `<ctx-search-hint>`
 * injections produced by `auto-search-pi`. Backed by a `Symbol.for` slot so
 * Host ESM consumers and jiti-loaded extension bundles share the same map.
 */
export function registerMemoryRecallObserver(
	sessionId: string,
	onRecall: (observation: MemoryRecallObservation) => void,
): () => void {
	if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
		throw new Error("invalid_memory_recall_observer_session");
	}
	if (typeof onRecall !== "function") {
		throw new Error("invalid_memory_recall_observer_callback");
	}
	const map = memoryRecallObserverMap();
	let set = map.get(sessionId);
	if (!set) {
		set = new Set();
		map.set(sessionId, set);
	}
	set.add(onRecall);
	return () => {
		const current = map.get(sessionId);
		if (!current) return;
		current.delete(onRecall);
		if (current.size === 0) map.delete(sessionId);
	};
}

export function emitMemoryRecallObservation(
	sessionId: string,
	input: Readonly<{
		messageId: string;
		mode:
			| "ongoing_fts5"
			| "unified_hint"
			| "scene_cues"
			| "reunion_greeting"
			| "emotional_aftermath";
		text: string;
		skipReason?: string;
	}>,
): void {
	const set = memoryRecallObserverMap().get(sessionId);
	if (!set || set.size === 0) return;
	const entries: MemoryRecallEntry[] = [];
	const seenIds = new Set<number>();
	for (const match of input.text.matchAll(
		/^- #(\d+) \(([^)]+)\): (.+)$/gmu,
	)) {
		const id = Number.parseInt(match[1], 10);
		if (!Number.isSafeInteger(id) || seenIds.has(id)) continue;
		seenIds.add(id);
		entries.push(
			Object.freeze({
				id,
				category: match[2].trim(),
				preview: match[3].trim().slice(0, 80),
			}),
		);
	}
	if (entries.length === 0) {
		for (const match of input.text.matchAll(/#(\d+)/gu)) {
			const id = Number.parseInt(match[1], 10);
			if (!Number.isSafeInteger(id) || seenIds.has(id)) continue;
			seenIds.add(id);
			entries.push(
				Object.freeze({
					id,
					category: "HINT",
					preview: "",
				}),
			);
		}
	}
	const observation: MemoryRecallObservation = Object.freeze({
		schema: MEMORY_RECALL_OBSERVATION_SCHEMA,
		sessionId,
		messageId: input.messageId,
		mode: input.mode,
		memoryIds: Object.freeze(entries.map((entry) => entry.id)),
		categories: Object.freeze([...new Set(entries.map((entry) => entry.category))]),
		fragments: entries.length,
		chars: input.text.trim().length,
		entries: Object.freeze(entries),
		...(input.skipReason === undefined ? {} : { skipReason: input.skipReason }),
		observedAtMs: Date.now(),
	});
	for (const listener of [...set]) {
		try {
			listener(observation);
		} catch {
			// An observer failure never interrupts context assembly.
		}
	}
}

/**
 * Host-only in-process, exact-session one-shot provider-start observer. The
 * returned unregister clears only this exact session binding. The callback
 * receives an opaque bounded `{ sessionId, statusClass }` fact and never a
 * payload, header, prompt, or model body.
 */
export function registerTavernProviderStartObserver(
	sessionId: string,
	onStart: (observation: TavernProviderStartObservation) => void,
): () => void {
	if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
		throw new Error("invalid_tavern_provider_start_observer_session");
	if (typeof onStart !== "function")
		throw new Error("invalid_tavern_provider_start_observer_callback");
	if (providerStartObservers.has(sessionId))
		throw new Error("tavern_provider_start_observer_already_registered");
	const binding: TavernProviderStartObserverBinding = Object.freeze({
		sessionId,
		onStart,
	});
	providerStartObservers.set(sessionId, binding);
	return () => {
		if (providerStartObservers.get(sessionId) === binding)
			providerStartObservers.delete(sessionId);
	};
}

/** Test helper; never exposes a binding, callback, or observation payload. */
export function countTavernProviderStartObserversForTest(): number {
	return providerStartObservers.size;
}

/** Test helper; never exposes a binding, callback, or observation payload. */
export function hasTavernProviderStartObserverForTest(
	sessionId: string,
): boolean {
	return providerStartObservers.has(sessionId);
}

function consumeProviderStartObserver(
	sessionId: string,
	statusClass: "success" | "error",
): void {
	const binding = providerStartObservers.get(sessionId);
	if (binding === undefined) return;
	// One-shot: consume before invoking so later Pi agent-loop rounds/retries
	// cannot fire this logical-turn observer twice.
	providerStartObservers.delete(sessionId);
	try {
		binding.onStart(
			Object.freeze({
				schema: TAVERN_PROVIDER_START_OBSERVATION_SCHEMA,
				sessionId,
				statusClass,
				observedAtMs: Date.now(),
			}),
		);
	} catch {
		// An observer failure never breaks or retries the Pi agent loop.
	}
}

/** Test helper; it drives the exact consumed source-owned path with a bounded class. */
export function fireTavernProviderStartObservationForTest(
	sessionId: string,
	statusClass: "success" | "error",
): void {
	consumeProviderStartObserver(sessionId, statusClass);
}

/** Test helper; never exposes a binding, callback, or observation payload. */
export function resetTavernNarrativeGateMarkersForTest(): void {
	bindings.clear();
	materializations.clear();
	providerStartObservers.clear();
	turnRecallContextMap().clear();
	resetActiveRelationalStancesForTest();
}

function sendMarker(message: object): void {
	if (typeof process.send !== "function" || process.connected !== true) return;
	try {
		process.send(message, () => undefined);
	} catch {
		// IPC loss never changes the provider request path; the one-shot is spent.
	}
}

function reportMarker(sessionId: string): void {
	const binding = bindings.get(sessionId);
	if (binding === undefined) return;
	// One-shot: consume before attempting IPC so retries cannot replay a marker.
	bindings.delete(sessionId);
	if (binding.kind === "tavern") {
		sendMarker({
			schema: TAVERN_NARRATIVE_GATE_MARKER_SCHEMA,
			sessionId: binding.sessionId,
			nonceSha256: binding.nonceSha256,
		});
		return;
	}
	const materialization = materializations.get(sessionId);
	materializations.delete(sessionId);
	if (materialization === undefined) return;
	sendMarker({
		schema: GAME_OPERATIONAL_GATE_MARKER_SCHEMA,
		sessionId: binding.sessionId,
		nonceSha256: binding.nonceSha256,
		surface: binding.surface,
		m1MaxMemoryMutationId: materialization.m1MaxMemoryMutationId,
		materializedCategoryCounts: materialization.materializedCategoryCounts,
	});
}

function reportProviderStartObservation(
	sessionId: string,
	status: number,
): void {
	const statusClass =
		status >= 200 && status < 300 ? ("success" as const) : ("error" as const);
	consumeProviderStartObserver(sessionId, statusClass);
}

/**
 * Register the locked Pi 0.84.4 provider boundary. The existing
 * `before_provider_request` narrative-gate IPC marker stays untouched and
 * remains pre-send serialization only; the P4c provider-start observer is
 * separate and consumes only the opaque HTTP status class.
 */
export function registerTavernNarrativeGateMarkerHook(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (typeof sessionId === "string") reportMarker(sessionId);
	});
	pi.on("after_provider_response", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (typeof sessionId !== "string") return;
		if (typeof event?.status !== "number") return;
		reportProviderStartObservation(sessionId, event.status);
	});
	pi.on("session_before_switch", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		// The current session binding is cleared synchronously before any
		// switch so a superseding/foreign session can never fire it.
		if (typeof sessionId === "string") providerStartObservers.delete(sessionId);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (typeof sessionId === "string")
			clearTavernNarrativeGateMarker(sessionId);
	});
}
