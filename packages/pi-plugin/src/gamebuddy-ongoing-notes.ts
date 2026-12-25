import { join } from "node:path";
import {
	addNote,
	dismissNote,
	getOngoingNotes,
	type NoteInvalidationReason,
	type OngoingNoteKind,
	pruneOngoingNotes,
} from "@magic-context/core/features/magic-context/storage-notes";
import { openDatabaseAsync } from "@magic-context/core/features/magic-context/storage-db";
import { resolveGameBuddyMemoryProjectPath } from "./gamebuddy-player-memory-read-projection";

export type GameBuddyOngoingNoteView = Readonly<{
	id: number;
	content: string;
	ongoingKind: OngoingNoteKind | null;
	saveId: string | null;
	writtenAtTotalDays: number | null;
	voicedSessionId: string | null;
	playerLocked: boolean;
	invalidAtDay?: number | null;
	invalidationReason?: NoteInvalidationReason | null;
	invalidationEvidence?: string | null;
	supersededByNoteId?: number | null;
}>;

export async function recordGameBuddyOngoingNote(
	input: Readonly<{
		continuityId: string;
		runtimeCwd: string;
		content: string;
		ongoingKind: OngoingNoteKind;
		saveId?: string | null;
		writtenAtTotalDays?: number | null;
	}>,
): Promise<GameBuddyOngoingNoteView> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) throw new Error("gamebuddy_memory_storage_unavailable");
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	const note = addNote(db, "ongoing", {
		projectPath,
		content: input.content.trim(),
		ongoingKind: input.ongoingKind,
		saveId: input.saveId ?? null,
		writtenAtTotalDays: input.writtenAtTotalDays ?? null,
	});
	return Object.freeze({
		id: note.id,
		content: note.content,
		ongoingKind: note.ongoingKind,
		saveId: note.saveId,
		writtenAtTotalDays: note.writtenAtTotalDays,
		voicedSessionId: note.voicedSessionId,
		playerLocked: note.playerLocked,
		invalidAtDay: note.invalidAtDay,
		invalidationReason: note.invalidationReason,
		invalidationEvidence: note.invalidationEvidence,
		supersededByNoteId: note.supersededByNoteId,
	});
}

export async function listGameBuddyOngoingNotes(
	input: Readonly<{
		continuityId: string;
		runtimeCwd: string;
		saveId?: string | null;
		currentTotalDays?: number | null;
	}>,
): Promise<readonly GameBuddyOngoingNoteView[]> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) return Object.freeze([]);
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	return Object.freeze(
		getOngoingNotes(db, projectPath, {
			saveId: input.saveId ?? null,
			...(input.currentTotalDays === undefined
				? {}
				: { currentTotalDays: input.currentTotalDays }),
		}).map((note) =>
			Object.freeze({
				id: note.id,
				content: note.content,
				ongoingKind: note.ongoingKind,
				saveId: note.saveId,
				writtenAtTotalDays: note.writtenAtTotalDays,
				voicedSessionId: note.voicedSessionId,
				playerLocked: note.playerLocked,
				invalidAtDay: note.invalidAtDay,
				invalidationReason: note.invalidationReason,
				invalidationEvidence: note.invalidationEvidence,
				supersededByNoteId: note.supersededByNoteId,
			}),
		),
	);
}

/**
 * Every active ongoing note of the continuity, across save partitions, for the player's Memory panel.
 *
 * The game callers pass a saveId because the companion may only see the loaded save's notes; the panel is
 * the player's audit surface and must show the save-scoped entries too, each with its own saveId, so the
 * player can tell which thoughts belong to a save.
 */
export async function listGameBuddyOngoingNotesForManagement(input: Readonly<{
	continuityId: string;
	runtimeCwd: string;
}>): Promise<readonly GameBuddyOngoingNoteView[]> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) return Object.freeze([]);
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	return Object.freeze(
		getOngoingNotes(db, projectPath, {}).map((note) =>
			Object.freeze({
				id: note.id,
				content: note.content,
				ongoingKind: note.ongoingKind,
				saveId: note.saveId,
				writtenAtTotalDays: note.writtenAtTotalDays,
				voicedSessionId: note.voicedSessionId,
				playerLocked: note.playerLocked,
				invalidAtDay: note.invalidAtDay,
				invalidationReason: note.invalidationReason,
				invalidationEvidence: note.invalidationEvidence,
				supersededByNoteId: note.supersededByNoteId,
			}),
		),
	);
}

/** Dismiss one ongoing note the player removed; scoped to the continuity's project partition. */
export async function dismissGameBuddyOngoingNote(input: Readonly<{
	continuityId: string;
	runtimeCwd: string;
	noteId: number;
}>): Promise<boolean> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) return false;
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	return dismissNote(db, input.noteId, { sessionId: "", projectPath });
}

/**
 * Set or release the player's lock. A locked ongoing note is exempt from `pruneOngoingNotes`: the day-count
 * expiry is the companion's own life clock, and the player's keep is the one thing it must not override.
 */
export async function setGameBuddyOngoingNoteLocked(input: Readonly<{
	continuityId: string;
	runtimeCwd: string;
	noteId: number;
	locked: boolean;
}>): Promise<boolean> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) return false;
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	const result = db
		.prepare(
			"UPDATE notes SET player_locked = ?, updated_at = ? WHERE id = ? AND type = 'ongoing' AND project_path = ?",
		)
		.run(input.locked ? 1 : 0, Date.now(), input.noteId, projectPath);
	return result.changes > 0;
}

export async function pruneGameBuddyOngoingNotes(
	input: Readonly<{
		continuityId: string;
		runtimeCwd: string;
		saveId?: string | null;
		currentTotalDays: number;
	}>,
): Promise<number> {
	const db = await openDatabaseAsync(
		join(input.runtimeCwd, "data", "cortexkit", "magic-context", "context.db"),
	);
	if (!db) return 0;
	const projectPath = resolveGameBuddyMemoryProjectPath(
		input.runtimeCwd,
		input.continuityId,
	);
	return pruneOngoingNotes(db, projectPath, {
		saveId: input.saveId ?? null,
		currentTotalDays: input.currentTotalDays,
	});
}
