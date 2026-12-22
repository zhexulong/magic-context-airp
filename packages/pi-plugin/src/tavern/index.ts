export {
	publishGameBuddyAuthoredStableCatalog,
	replaceGameBuddyAuthoredStableCatalog,
	type TavernAuthoredContextRuntimeCapability,
} from "../gamebuddy-authored-context-bridge.internal";
export {
	GAMEBUDDY_AUTHORED_CONTEXT_CATALOG_VERSION,
	type GameBuddyAuthoredContextMaterialization,
	type GameBuddyAuthoredSourceKind,
	type GameBuddyAuthoredStableCatalog,
	type GameBuddyAuthoredStablePlanProjection,
	type GameBuddyAuthoredStableSource,
	type GameBuddyAuthoredStableSourceRef,
	type GameBuddyAuthoredVolatileSource,
	type GameBuddyAuthoredVolatileSourceCandidate,
	type GameBuddyAuthoredVolatileSourceRef,
	type GameBuddyChatContextScope,
	type GameBuddyVolatileSourcePosition,
	materializeGameBuddyAuthoredStableCatalog,
	validateGameBuddyAuthoredStableCatalog,
} from "../gamebuddy-stable-context-source";

export {
	clearGameBuddyPresetSegments,
	type GameBuddyPresetAssembly,
	type GameBuddyPresetSegmentsPublication,
	publishGameBuddyPresetSegments,
	__gamebuddyReadPresetSegments,
} from "../gamebuddy-preset-segments-source";
export {
	appendPostHistoryInstructions,
	MAX_POST_HISTORY_INSTRUCTIONS_BYTES,
	renderPostHistoryInstructions,
} from "../post-history-instructions-pi";
export {
	emitProbeFoldCommittedMarker,
	emitProbeM0DigestMarker,
	emitProbeM0MemoryIdsMarker,
	PROBE_FOLD_COMMITTED_PREFIX,
	PROBE_M0_DIGEST_PREFIX,
	PROBE_M0_MEMORY_IDS_PREFIX,
} from "../probe-materialization-marker";
export {
	clearTavernNarrativeGateMarker,
	clearTurnRecallContext,
	GAME_OPERATIONAL_GATE_MARKER_SCHEMA,
	getTurnRecallContext,
	MEMORY_RECALL_OBSERVATION_SCHEMA,
	type MemoryRecallEntry,
	type MemoryRecallObservation,
	registerGameOperationalGateMarker,
	registerMemoryRecallObserver,
	registerTavernNarrativeGateMarker,
	registerTavernNarrativeGateMarkerHook,
	registerTavernProviderStartObserver,
	setTurnRecallContext,
	TAVERN_NARRATIVE_GATE_MARKER_SCHEMA,
	type TavernProviderStartObservation,
	type TurnRecallContext,
	type TurnRecallTrigger,
	validateGameOperationalGateMarkerConfig,
	validateTavernNarrativeGateMarkerConfig,
} from "../tavern-narrative-gate-marker";
