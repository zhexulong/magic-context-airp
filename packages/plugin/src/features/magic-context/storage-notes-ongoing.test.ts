/// <reference types="bun-types" />

/**
 * The cross-session note kind, at its owning layer.
 *
 * A `session` note is addressed by `session_id` and dies with that session, a `smart` note waits for an
 * outside checker, and `ongoing` is the third case the companion surface needs: one commitment, scoped to
 * the continuity's project path, needing no checker and leaving the pool only when it is dismissed. The
 * state machine has two durable facts and no clock: `voiced_session_id` (the session that already took the
 * topic up) and `status = 'dismissed'` (settled, permanently).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../../shared/sqlite";
import { closeQuietly } from "../../shared/sqlite-helpers";
import { createTestTempDirFromPath } from "../../shared/test-temp-dir";
import { runMigrations } from "./migrations";
import { initializeDatabase } from "./storage-db";
import {
    addNote,
    dismissNote,
    getNotes,
    getOngoingNotes,
    getSessionNotes,
    pruneOngoingNotes,
    voiceNote,
} from "./storage-notes";

const CONTINUITY = "gamebuddy:companion:continuity:alpha";
const OTHER_CONTINUITY = "gamebuddy:companion:continuity:beta";
const SESSION_A = "pi-session-a";
const SESSION_B = "pi-session-b";
const cleanups: Array<() => void> = [];

afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function openDb(path = ":memory:"): Database {
    const db = new Database(path);
    cleanups.push(() => closeQuietly(db));
    initializeDatabase(db);
    runMigrations(db);
    return db;
}

function fileDb(fileName: string): { db: Database; path: string } {
    const dir = createTestTempDirFromPath(join(tmpdir(), `notes-ongoing-${fileName}-`));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "context.db");
    return { db: openDb(path), path };
}

describe("ongoing notes", () => {
    it("is partitioned by the continuity, never by the session that wrote it", () => {
        const db = openDb();
        const written = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "leave the mossy tree for them",
        });

        // The writer's own session sees it, and so does a session that never existed at write time: the
        // pool is addressed by project path, and there is no session_id on the row to expire.
        expect(getOngoingNotes(db, CONTINUITY).map((note) => note.id)).toEqual([written.id]);
        expect(written.sessionId).toBeNull();
        // A different continuity is a different pool.
        expect(getOngoingNotes(db, OTHER_CONTINUITY)).toEqual([]);
        // And it is not the session pool, so a session note's reader cannot pick it up by accident.
        expect(getSessionNotes(db, SESSION_A)).toEqual([]);
    });

    it("records the voicing session as the fact, and writes nothing when it is already recorded", () => {
        const db = openDb();
        const note = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "ask Clint about the axe",
        });

        const voiced = voiceNote(db, note.id, { projectPath: CONTINUITY, sessionId: SESSION_A });
        expect(voiced?.voicedSessionId).toBe(SESSION_A);
        expect(voiced?.status).toBe("active");

        // Repeating it in the same session must not touch the row: the fact is already there, and a
        // note read that always took the write lock would stall every transform pass behind it.
        const again = voiceNote(db, note.id, { projectPath: CONTINUITY, sessionId: SESSION_A });
        expect(again?.updatedAt).toBe(voiced?.updatedAt);

        // A later session is a different id, so the note is unvoiced FOR IT without any reset step.
        const later = voiceNote(db, note.id, { projectPath: CONTINUITY, sessionId: SESSION_B });
        expect(later?.voicedSessionId).toBe(SESSION_B);
    });

    it("refuses a note of another kind and a note of another continuity", () => {
        const db = openDb();
        const session = addNote(db, "session", { sessionId: SESSION_A, content: "session-scoped" });
        const ongoing = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "continuity-scoped",
        });

        expect(
            voiceNote(db, session.id, { projectPath: CONTINUITY, sessionId: SESSION_A }),
        ).toBeNull();
        expect(
            voiceNote(db, ongoing.id, { projectPath: OTHER_CONTINUITY, sessionId: SESSION_A }),
        ).toBeNull();
    });

    it("leaves the pool permanently once dismissed, across a reopen and a rebuild", () => {
        const { db, path } = fileDb("dismiss");
        const settled = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "watered the saplings",
        });
        const kept = addNote(db, "ongoing", { projectPath: CONTINUITY, content: "still open" });
        voiceNote(db, settled.id, { projectPath: CONTINUITY, sessionId: SESSION_A });

        expect(dismissNote(db, settled.id, { projectPath: CONTINUITY, sessionId: SESSION_A })).toBe(
            true,
        );
        // Dismissing a settled note cannot be undone by voicing it again.
        expect(
            voiceNote(db, settled.id, { projectPath: CONTINUITY, sessionId: SESSION_B }),
        ).toBeNull();
        closeQuietly(db);

        // A restart: the same file, a fresh connection, migrations replayed as a rebuild would.
        const reopened = openDb(path);
        expect(getOngoingNotes(reopened, CONTINUITY).map((note) => note.id)).toEqual([kept.id]);
        expect(
            getNotes(reopened, {
                projectPath: CONTINUITY,
                type: "ongoing",
                status: "dismissed",
            }).map((note) => note.id),
        ).toEqual([settled.id]);
    });
});

describe("migration v10005", () => {
    it("adds the voiced-session marker to a database that already has notes", () => {
        const { db } = fileDb("migrate");
        const existing = addNote(db, "session", {
            sessionId: SESSION_A,
            content: "written before the fork version",
        });

        // Reproduce the pre-10005 shape exactly: the column is gone and the version row is not recorded,
        // which is what an installed build's context.db looks like to the runner.
        db.exec("ALTER TABLE notes DROP COLUMN voiced_session_id");
        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_005);
        const columnsBefore = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        expect(columnsBefore).not.toContain("voiced_session_id");

        runMigrations(db);

        const columnsAfter = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        expect(columnsAfter).toContain("voiced_session_id");
        const migrated = getNotes(db, { sessionId: SESSION_A, type: "session" });
        expect(migrated.map((note) => [note.id, note.content, note.voicedSessionId])).toEqual([
            [existing.id, "written before the fork version", null],
        ]);

        // Replaying the same migration is a no-op rather than "duplicate column name".
        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_005);
        expect(() => runMigrations(db)).not.toThrow();
    });
});

describe("bounded two-kind ongoing notes, saveId isolation, and TTL/rollback pruning", () => {
    it("isolates save-scoped ongoing notes from other saves and pure Chat, and prunes aftermath/personal_thought TTLs", () => {
        const db = openDb();
        const afterD2 = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚一起喝姜茶避雨",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        const thoughtD2 = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "想抽空去南森河边看看莉亚木雕",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "另一存档的念想",
            ongoingKind: "personal_thought",
            saveId: "save_b",
            writtenAtTotalDays: 2,
        });

        // Pure Chat (saveId: null) sees neither save_a nor save_b game notes.
        expect(getOngoingNotes(db, CONTINUITY, { saveId: null })).toEqual([]);

        // Reading at day 3 sees day 2 save_a aftermath + personal_thought only.
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 }).map((n) => n.id),
        ).toEqual([afterD2.id, thoughtD2.id]);

        // Day 4 prunes aftermath (> day 2 + 1) while keeping personal_thought (<= day 2 + 3).
        pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 });
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 }).map((n) => n.id),
        ).toEqual([thoughtD2.id]);

        // Day 6 prunes expired personal_thought (> day 2 + 3).
        pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 6 });
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 6 })).toEqual([]);

        // Writing a day-8 note and loading back at day 3 must hide the future-timeline note.
        addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "未来第8天的新念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 8,
        });
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 })).toEqual([]);
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 8 }).length).toBe(1);
    });

    it("keeps a cross-surface voiced day-1 aftermath through day 2 and bounds it by TTL ageDays > 1", () => {
        const db = openDb();
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 1,
        });
        voiceNote(db, aftermath.id, {
            projectPath: CONTINUITY,
            sessionId: "chat-cross-01a2a1ba",
        });
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 2 })).toBe(0);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 2 }).map(
                (note) => note.id,
            ),
        ).toEqual([aftermath.id]);
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 })).toBe(1);
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 })).toEqual([]);
    });
});
