import { join } from "node:path";
import {
	addNote,
	getOngoingNotes,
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
			}),
		),
	);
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
