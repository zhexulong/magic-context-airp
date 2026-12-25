import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addNote, getNotes } from "@magic-context/core/features/magic-context/storage-notes";
import { openDatabaseAsync } from "@magic-context/core/features/magic-context/storage-db";
import { _resetHarnessForTesting } from "@magic-context/core/shared/harness";
import { createTestTempDirFromPath } from "../../plugin/src/shared/test-temp-dir";
import {
	dismissGameBuddyOngoingNote,
	listGameBuddyOngoingNotes,
	listGameBuddyOngoingNotesForManagement,
	pruneGameBuddyOngoingNotes,
	setGameBuddyOngoingNoteLocked,
} from "./gamebuddy-ongoing-notes";
import { resolveGameBuddyMemoryProjectPath } from "./gamebuddy-player-memory-read-projection";

const continuityId = "continuity_01";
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

describe("GameBuddy ongoing note management alongside aftermath stance", () => {
	test("list, lock, unlock, and dismiss operate on an aftermath note without losing stance consistency", async () => {
		root = createTestTempDirFromPath(join(tmpdir(), "gamebuddy-ongoing-management-"));
		const db = await openDatabaseAsync(
			join(root, "data", "cortexkit", "magic-context", "context.db"),
		);
		if (!db) throw new Error("gamebuddy_memory_storage_unavailable");
		const projectPath = resolveGameBuddyMemoryProjectPath(root, continuityId);
		const aftermath = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚话赶话冲了你，我心里还堵着",
			ongoingKind: "aftermath",
			saveId: "save_a",
			writtenAtTotalDays: 1,
		});

		const initial = await listGameBuddyOngoingNotesForManagement({
			continuityId,
			runtimeCwd: root,
		});
		expect(initial.map((note) => [note.id, note.playerLocked, note.ongoingKind])).toEqual([
			[aftermath.id, false, "aftermath"],
		]);

		expect(
			await setGameBuddyOngoingNoteLocked({
				continuityId,
				runtimeCwd: root,
				noteId: aftermath.id,
				locked: true,
			}),
		).toBe(true);
		const locked = await listGameBuddyOngoingNotesForManagement({
			continuityId,
			runtimeCwd: root,
		});
		expect(locked[0]?.playerLocked).toBe(true);

		expect(
			await pruneGameBuddyOngoingNotes({
				continuityId,
				runtimeCwd: root,
				saveId: "save_a",
				currentTotalDays: 100,
			}),
		).toBe(0);
		const kept = getNotes(db, { projectPath, type: "ongoing", status: "active" }).find(
			(note) => note.id === aftermath.id,
		);
		expect(kept?.status).toBe("active");
		expect(kept?.stanceState).toBe("faded");
		expect(kept?.invalidAtDay).toBeNull();
		expect(kept?.invalidationReason).toBeNull();

		expect(
			await setGameBuddyOngoingNoteLocked({
				continuityId,
				runtimeCwd: root,
				noteId: aftermath.id,
				locked: false,
			}),
		).toBe(true);
		const unlocked = await listGameBuddyOngoingNotesForManagement({
			continuityId,
			runtimeCwd: root,
		});
		expect(unlocked[0]?.playerLocked).toBe(false);

		expect(
			await dismissGameBuddyOngoingNote({
				continuityId,
				runtimeCwd: root,
				noteId: aftermath.id,
			}),
		).toBe(true);
		const dismissed = getNotes(db, {
			projectPath,
			type: "ongoing",
			status: "dismissed",
		}).find((note) => note.id === aftermath.id);
		expect(dismissed?.status).toBe("dismissed");
		expect(dismissed?.stanceState).toBe("faded");
		expect(dismissed?.stanceActor).toBe("dismiss");
		expect(dismissed?.invalidationReason).toBe("player_dismissed");
		expect(dismissed?.invalidAtDay).toBeNull();
		expect(dismissed?.invalidationEvidence).toBeNull();
		expect(dismissed?.supersededByNoteId).toBeNull();
		expect(
			await listGameBuddyOngoingNotesForManagement({ continuityId, runtimeCwd: root }),
		).toEqual([]);
	});

	test("exposes temporal invalidation fields and respects game-day visibility on the view", async () => {
		root = createTestTempDirFromPath(join(tmpdir(), "gamebuddy-ongoing-temporal-"));
		const db = await openDatabaseAsync(
			join(root, "data", "cortexkit", "magic-context", "context.db"),
		);
		if (!db) throw new Error("gamebuddy_memory_storage_unavailable");
		const projectPath = resolveGameBuddyMemoryProjectPath(root, continuityId);
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "第5天写下的念想",
			ongoingKind: "personal_thought",
			saveId: "save_a",
			writtenAtTotalDays: 5,
		});
		const { invalidateOngoingNote } = await import(
			"@magic-context/core/features/magic-context/storage-notes"
		);
		invalidateOngoingNote(db, {
			projectPath,
			noteId: note.id,
			atTotalDays: 12,
			reason: "ttl_expired",
		});

		expect(
			await listGameBuddyOngoingNotes({
				continuityId,
				runtimeCwd: root,
				saveId: "save_a",
				currentTotalDays: 12,
			}),
		).toEqual([]);
		const resurrected = await listGameBuddyOngoingNotes({
			continuityId,
			runtimeCwd: root,
			saveId: "save_a",
			currentTotalDays: 8,
		});
		expect(resurrected.map((view) => [view.id, view.invalidAtDay, view.invalidationReason])).toEqual([
			[note.id, 12, "ttl_expired"],
		]);
	});
});
