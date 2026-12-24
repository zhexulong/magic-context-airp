export {
	createGameBuddyPlayerMemoryCrudFacade,
	type GameBuddyPlayerMemoryCrudFacade,
	type GameBuddyPlayerMemoryProfileBinding,
	type GameBuddyPlayerMemoryReadInput,
} from "../gamebuddy-player-memory-crud-facade";

export {
	recordGameBuddyInteractionEpisode,
	type RecordGameBuddyInteractionEpisodeInput,
	type RecordGameBuddyInteractionEpisodeResult,
} from "../gamebuddy-experience-episode";

export {
	dismissGameBuddyOngoingNote,
	listGameBuddyOngoingNotes,
	listGameBuddyOngoingNotesForManagement,
	pruneGameBuddyOngoingNotes,
	recordGameBuddyOngoingNote,
	setGameBuddyOngoingNoteLocked,
	type GameBuddyOngoingNoteView,
} from "../gamebuddy-ongoing-notes";

export {
	assertMemoryProfileMatch,
	createGameBuddyPlayerMemoryReadProjection,
	type GameBuddyPlayerChapterView,
	type GameBuddyPlayerMemoryReadProjection,
	type GameBuddyPlayerMemoryReadView,
	resolveGameBuddyMemoryProjectPath,
	validateMemoryProfileBinding,
} from "../gamebuddy-player-memory-read-projection";

import type { GameBuddyPlayerMemoryReadView } from "../gamebuddy-player-memory-read-projection";

export type GameBuddyMemoryCategory = GameBuddyPlayerMemoryReadView["category"];
export type GameBuddyMemoryStatus = GameBuddyPlayerMemoryReadView["status"];
export type GameBuddyMemoryView = GameBuddyPlayerMemoryReadView;

// Non-durable runtime environment facts (game hour/season/weather snapshot).
// The host registers a provider at boot time; the transform pass injects its
// current value as an idempotent block, so the companion model sees live world
// state without any memory write. Re-exported from the plugin package (clock
// and environment facts live next to temporal awareness in the same transform).
export {
	hasRuntimeEnvironmentFactsProvider,
	injectRuntimeEnvironmentFacts,
	renderRuntimeEnvironmentBlock,
	setRuntimeEnvironmentFacts,
} from "@magic-context/core/hooks/magic-context/runtime-environment-facts";
// The render-side partition declaration. A host that owns its session root must
// declare the same project identity the management CRUD facade resolves
// (`gamebuddy:<project>:continuity:<id>`), otherwise the render heuristic walks
// out of the runtime root and reads a different (usually empty) partition - which
// is the L2 assembly failure the memory loop measured. The declaration is
// boot-time and locked, exactly like setHarness.
export {
	getDeclaredProjectIdentity,
	setDeclaredProjectIdentity,
} from "@magic-context/core/shared/harness";
