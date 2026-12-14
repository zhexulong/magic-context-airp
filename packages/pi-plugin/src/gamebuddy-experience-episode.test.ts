import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchMemoriesFTS } from "@magic-context/core/features/magic-context/memory/storage-memory-fts";
import { openDatabaseAsync } from "@magic-context/core/features/magic-context/storage-db";
import { _resetHarnessForTesting } from "@magic-context/core/shared/harness";
import { createTestTempDirFromPath } from "../../plugin/src/shared/test-temp-dir";
import { recordGameBuddyInteractionEpisode } from "./gamebuddy-experience-episode";
import { resolveGameBuddyMemoryProjectPath } from "./gamebuddy-player-memory-read-projection";

let root: string | undefined;

afterEach(async () => {
	if (root !== undefined)
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 4,
			retryDelay: 250,
		}).catch(() => undefined);
	root = undefined;
	_resetHarnessForTesting();
});

describe("recordGameBuddyInteractionEpisode", () => {
	test("records neutral INTERACTION_EPISODE facts, deduplicates repeats, enforces retention drain, and recalls via CJK FTS5", async () => {
		root = createTestTempDirFromPath(join(tmpdir(), "gamebuddy-episode-"));
		const dbPath = join(root, "data", "cortexkit", "magic-context", "context.db");
		const initDb = await openDatabaseAsync(dbPath);
		expect(initDb).not.toBeNull();
		const continuityId = "continuity_episode_01";
		const projectPath = resolveGameBuddyMemoryProjectPath(root, continuityId);

		const first = await recordGameBuddyInteractionEpisode({
			continuityId,
			runtimeCwd: root,
			content: "游戏春季第5天（晴）：清除了路边杂草，采摘草莓后投进小桶酿酒。",
			sourceSessionId: "game-session-1",
			maxRetainedEpisodes: 2,
		});
		expect(first.recorded).toBe(true);
		expect(first.archivedCount).toBe(0);

		const duplicate = await recordGameBuddyInteractionEpisode({
			continuityId,
			runtimeCwd: root,
			content: "游戏春季第5天（晴）：清除了路边杂草，采摘草莓后投进小桶酿酒。",
			sourceSessionId: "game-session-1",
			maxRetainedEpisodes: 2,
		});
		expect(duplicate.stateToken).toBe(first.stateToken);

		await recordGameBuddyInteractionEpisode({
			continuityId,
			runtimeCwd: root,
			content: "游戏春季第6天（雨）：雨天去矿洞敲了铜矿石。",
			sourceSessionId: "game-session-2",
			maxRetainedEpisodes: 2,
		});
		const third = await recordGameBuddyInteractionEpisode({
			continuityId,
			runtimeCwd: root,
			content: "游戏春季第7天（晴）：给东边农田浇了水，傍晚在小桶旁的椅子歇脚。",
			sourceSessionId: "game-session-3",
			maxRetainedEpisodes: 2,
		});
		expect(third.archivedCount).toBe(1);

		const db = await openDatabaseAsync(dbPath);
		expect(db).not.toBeNull();
		const activeRows = db!
			.prepare(
				"SELECT id, category, source_type, content, importance FROM memories WHERE project_path = ? AND status = 'active' ORDER BY id ASC",
			)
			.all(projectPath) as Array<{
			id: number;
			category: string;
			source_type: string;
			content: string;
			importance: number;
		}>;
		expect(activeRows).toHaveLength(2);
		expect(activeRows.every((r) => r.category === "INTERACTION_EPISODE")).toBe(true);
		expect(activeRows.every((r) => r.source_type === "agent")).toBe(true);

		const hits = searchMemoriesFTS(db!, projectPath, "今天下午我们在小桶旁干了什么", 4);
		expect(hits.some((h) => h.content.includes("小桶旁的椅子歇脚"))).toBe(true);
	});

	test("rejects role-labelled or empty episodes", async () => {
		root = createTestTempDirFromPath(join(tmpdir(), "gamebuddy-episode-reject-"));
		await openDatabaseAsync(join(root, "data", "cortexkit", "magic-context", "context.db"));
		await expect(
			recordGameBuddyInteractionEpisode({
				continuityId: "c1",
				runtimeCwd: root,
				content: "玩家: 帮我记一下",
			}),
		).rejects.toThrow(/invalid_game_experience_episode/);
	});
});
