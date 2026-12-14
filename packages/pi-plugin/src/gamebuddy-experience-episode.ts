import { join } from "node:path";
import { MemoryCommandFacade } from "@magic-context/core/features/magic-context/memory";
import { openDatabaseAsync } from "@magic-context/core/features/magic-context/storage-db";
import { resolveGameBuddyMemoryProjectPath } from "./gamebuddy-player-memory-read-projection";

const DEFAULT_MAX_RETAINED_EPISODES = 24;
const MAX_EPISODE_CHARS = 280;
const EPISODE_IMPORTANCE = 45;
const DISALLOWED_ROLE_PREFIX = /^(?:player|user|assistant|玩家|用户|搭档|助手)\s*[:：]/iu;

export type RecordGameBuddyInteractionEpisodeInput = Readonly<{
	continuityId: string;
	runtimeCwd: string;
	content: string;
	sourceSessionId?: string;
	maxRetainedEpisodes?: number;
}>;

export type RecordGameBuddyInteractionEpisodeResult = Readonly<{
	recorded: boolean;
	stateToken: string;
	archivedCount: number;
}>;

/**
 * Persists a single neutral factual game-experience episode into `context.db`
 * under `ongoing-interaction` continuity scope, with bounded oldest-first drain.
 */
export async function recordGameBuddyInteractionEpisode(
	input: RecordGameBuddyInteractionEpisodeInput,
): Promise<RecordGameBuddyInteractionEpisodeResult> {
	const continuityId =
		typeof input.continuityId === "string" ? input.continuityId.trim() : "";
	const runtimeCwd =
		typeof input.runtimeCwd === "string" ? input.runtimeCwd.trim() : "";
	const content =
		typeof input.content === "string"
			? input.content.replace(/\s+/gu, " ").trim()
			: "";
	if (
		continuityId.length === 0 ||
		runtimeCwd.length === 0 ||
		content.length === 0 ||
		content.length > MAX_EPISODE_CHARS ||
		DISALLOWED_ROLE_PREFIX.test(content)
	) {
		throw new Error("invalid_game_experience_episode");
	}
	const maxRetained =
		typeof input.maxRetainedEpisodes === "number" &&
		Number.isInteger(input.maxRetainedEpisodes) &&
		input.maxRetainedEpisodes >= 1
			? input.maxRetainedEpisodes
			: DEFAULT_MAX_RETAINED_EPISODES;
	const db = await openDatabaseAsync(
		join(runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) throw new Error("gamebuddy_memory_storage_unavailable");

	const projectPath = resolveGameBuddyMemoryProjectPath(
		runtimeCwd,
		continuityId,
	);
	const facade = new MemoryCommandFacade(db);
	const actor = Object.freeze({
		principal: "companion_agent" as const,
		delegated: true,
	});
	const created = facade.create({
		projectPath,
		category: "INTERACTION_EPISODE",
		content,
		importance: EPISODE_IMPORTANCE,
		sourceType: "agent",
		...(typeof input.sourceSessionId === "string" &&
		input.sourceSessionId.trim().length > 0
			? { sourceSessionId: input.sourceSessionId.trim() }
			: {}),
		metadataJson: JSON.stringify({
			provenance: "game_experience_summary",
		}),
		actor,
	});

	const retained = facade
		.list(projectPath)
		.filter(
			(item) =>
				item.memory.status === "active" &&
				item.memory.category === "INTERACTION_EPISODE" &&
				item.memory.sourceType === "agent",
		)
		.sort((left, right) => left.memory.id - right.memory.id);

	let archivedCount = 0;
	const excess = retained.length - maxRetained;
	for (let index = 0; index < excess; index += 1) {
		const target = retained[index];
		if (!target) continue;
		facade.archiveByStateToken(
			{
				projectPath,
				stateToken: target.stateToken,
				actor,
			},
			"Retained game experience episode cap reached",
		);
		archivedCount += 1;
	}

	return Object.freeze({
		recorded: true,
		stateToken: created.stateToken,
		archivedCount,
	});
}
