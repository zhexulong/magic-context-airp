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
import { FORK_MIGRATION_VERSION_FLOOR, runMigrations } from "./migrations";
import { initializeDatabase } from "./storage-db";
import {
    AFTERMATH_MAX_AGE_DAYS,
    addNote,
    dismissNote,
    getActiveAftermathNote,
    getNotes,
    getOngoingNotes,
    getSessionNotes,
    invalidateOngoingNote,
    isOngoingNoteValidOnDay,
    pruneOngoingNotes,
    reconcileRelationalStanceFromTurn,
    supersedeOngoingNote,
    transitionAftermathStance,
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

        // Day 5 (ageDays = 3 > 2) fades aftermath while keeping personal_thought (ageDays 3 <= 3).
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 })).toBe(0);
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 5 })).toBe(1);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 5 }).map((n) => n.id),
        ).toEqual([thoughtD2.id]);
        const fadedAftermath = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        }).find((n) => n.id === afterD2.id);
        expect(fadedAftermath?.stanceState).toBe("faded");

        // Day 6 prunes expired personal_thought (> day 2 + 3).
        pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 6 });
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 6 })).toEqual([]);

        // Writing a day-8 note and loading back at day 3 must hide the future-timeline note,
        // while notes invalidated on days 5 and 6 are visible again before their invalidation days.
        const future = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "未来第8天的新念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 8,
        });
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 }).map(
                (note) => note.id,
            ),
        ).toEqual([afterD2.id, thoughtD2.id]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 8 }).map(
                (note) => note.id,
            ),
        ).toEqual([future.id]);
    });

    it("keeps a cross-surface voiced day-1 aftermath through day 3 and fades it at ageDays > 2", () => {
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
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 })).toBe(0);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 3 }).map(
                (note) => note.id,
            ),
        ).toEqual([aftermath.id]);
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.id).toBe(aftermath.id);
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 })).toBe(1);
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 })).toEqual([]);
    });
});

describe("migration v10009 and aftermath stance state machine", () => {
    it("adds the stance columns to an existing notes table, backfills active aftermath, and is replay-safe", () => {
        const { db } = fileDb("migrate-stance");
        const existing = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚的冲动还堵着",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        for (const column of [
            "stance_evidence",
            "stance_source_turn_id",
            "stance_actor",
            "stance_state",
        ]) {
            db.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
        }
        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_009);
        const columnsBefore = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        expect(columnsBefore).not.toContain("stance_state");

        // Reads keep working against the older shape and still surface the active aftermath.
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.id).toBe(existing.id);
        expect(getNotes(db, { projectPath: CONTINUITY, type: "ongoing" })[0]?.stanceState).toBe(
            "unresolved",
        );

        runMigrations(db);
        const columnsAfter = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        expect(columnsAfter).toEqual(
            expect.arrayContaining([
                "stance_state",
                "stance_actor",
                "stance_source_turn_id",
                "stance_evidence",
            ]),
        );
        expect(getNotes(db, { projectPath: CONTINUITY, type: "ongoing" })[0]?.stanceState).toBe(
            "unresolved",
        );
        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_009);
        expect(() => runMigrations(db)).not.toThrow();
    });

    it("models unresolved -> softened -> reconciled with validation and keeps the single writer", () => {
        const db = openDb();
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚话赶话冲了你，我心里还堵着",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        expect(aftermath.stanceState).toBe("unresolved");
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.id).toBe(aftermath.id);

        // Cross-surface voicing must not mute or expire the active aftermath.
        voiceNote(db, aftermath.id, { projectPath: CONTINUITY, sessionId: "chat-cross" });
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.id).toBe(aftermath.id);

        const softened = transitionAftermathStance(db, {
            projectPath: CONTINUITY,
            noteId: aftermath.id,
            to: "softened",
            actor: "player",
            sourceTurnId: "turn-3",
            evidence: "昨晚是我话说重了，对不起",
        });
        expect(softened.ok).toBe(true);
        expect(softened.outcome).toBe("updated");
        expect(softened.stanceState).toBe("softened");
        expect(softened.note?.status).toBe("active");
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.stanceState).toBe(
            "softened",
        );

        expect(
            transitionAftermathStance(db, {
                projectPath: CONTINUITY,
                noteId: aftermath.id,
                to: "reconciled",
                actor: "companion",
                sourceTurnId: "turn-4",
                evidence: "   ",
            }).ok,
        ).toBe(false);
        expect(
            transitionAftermathStance(db, {
                projectPath: CONTINUITY,
                noteId: aftermath.id,
                to: "reconciled",
                actor: "",
                sourceTurnId: "turn-4",
                evidence: "她接住了道歉",
            }).ok,
        ).toBe(false);
        expect(
            transitionAftermathStance(db, {
                projectPath: CONTINUITY,
                noteId: aftermath.id,
                to: "reconciled",
                actor: "companion",
                sourceTurnId: "  ",
                evidence: "她接住了道歉",
            }).ok,
        ).toBe(false);
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })?.status).toBe("active");

        const reconciled = reconcileRelationalStanceFromTurn(db, {
            projectPath: CONTINUITY,
            noteId: aftermath.id,
            to: "reconciled",
            actor: "companion",
            sourceTurnId: "turn-5",
            evidence: "她接住了道歉，这一页翻过去了",
        });
        expect(reconciled.ok).toBe(true);
        expect(reconciled.stanceState).toBe("reconciled");
        expect(reconciled.stanceEvidence).toBe("她接住了道歉，这一页翻过去了");
        expect(reconciled.stanceActor).toBe("companion");
        expect(reconciled.stanceSourceTurnId).toBe("turn-5");
        expect(reconciled.status).toBe("dismissed");
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })).toBeNull();

        const replay = transitionAftermathStance(db, {
            projectPath: CONTINUITY,
            noteId: aftermath.id,
            to: "reconciled",
            actor: "companion",
            sourceTurnId: "turn-5",
            evidence: "她接住了道歉，这一页翻过去了",
        });
        expect(replay.ok).toBe(true);
        expect(replay.outcome).toBe("noop");
        expect(
            transitionAftermathStance(db, {
                projectPath: CONTINUITY,
                noteId: aftermath.id,
                to: "softened",
                actor: "player",
                sourceTurnId: "turn-6",
                evidence: "again",
            }).ok,
        ).toBe(false);

        const thought = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "想抽空去河边看看",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        expect(
            transitionAftermathStance(db, {
                projectPath: CONTINUITY,
                noteId: thought.id,
                to: "softened",
            }).ok,
        ).toBe(false);
        expect(thought.stanceState).toBeNull();
    });

    it("fades an aftermath note dismissed outside transitionAftermathStance so it never keeps unresolved stance", () => {
        const db = openDb();
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚话赶话冲了你，我心里还堵着",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        expect(
            dismissNote(db, aftermath.id, { projectPath: CONTINUITY, sessionId: SESSION_A }),
        ).toBe(true);
        const dismissed = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        }).find((note) => note.id === aftermath.id);
        expect(dismissed?.status).toBe("dismissed");
        expect(dismissed?.stanceState).toBe("faded");
        expect(dismissed?.stanceActor).toBe("dismiss");
    });
});

describe("merged migrations 10_007 through 10_010", () => {
    it("upgrades a pre-10_007 notes table to the full merged column set with strictly increasing versions", () => {
        const { db } = fileDb("migrate-merged");
        const existing = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "旧版本写入的余波",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        for (const column of [
            "embedding_model_id",
            "trigger_kind",
            "stance_evidence",
            "stance_source_turn_id",
            "stance_actor",
            "stance_state",
            "surface_condition_embedding",
            "player_locked",
        ]) {
            db.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
        }
        for (const version of [10_007, 10_008, 10_009, 10_010]) {
            db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(version);
        }
        const columnsBefore = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        for (const column of [
            "player_locked",
            "surface_condition_embedding",
            "stance_state",
            "trigger_kind",
            "embedding_model_id",
        ]) {
            expect(columnsBefore).not.toContain(column);
        }

        expect(() => runMigrations(db)).not.toThrow();

        const columnsAfter = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        expect(columnsAfter).toEqual(
            expect.arrayContaining([
                "player_locked",
                "surface_condition_embedding",
                "stance_state",
                "stance_actor",
                "stance_source_turn_id",
                "stance_evidence",
                "trigger_kind",
                "embedding_model_id",
            ]),
        );
        const migrated = getNotes(db, { projectPath: CONTINUITY, type: "ongoing" }).find(
            (note) => note.id === existing.id,
        );
        expect(migrated?.playerLocked).toBe(false);
        expect(migrated?.stanceState).toBe("unresolved");

        const versions = (
            db
                .prepare(
                    "SELECT version FROM schema_migrations WHERE version >= ? ORDER BY version ASC",
                )
                .all(FORK_MIGRATION_VERSION_FLOOR) as Array<{ version: number }>
        ).map((row) => row.version);
        expect(versions).toEqual([...new Set(versions)]);
        expect(versions).toEqual([...versions].sort((left, right) => left - right));
        expect(versions).toEqual(expect.arrayContaining([10_007, 10_008, 10_009, 10_010]));

        // Replaying the renumbered migrations is idempotent rather than failing on existing columns.
        for (const version of [10_007, 10_008, 10_009, 10_010]) {
            db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(version);
        }
        expect(() => runMigrations(db)).not.toThrow();
    });
});

describe("player lock exempts ongoing notes from the bounded drain", () => {
    it("keeps a player-locked aftermath row active but fades its transient stance past AFTERMATH_MAX_AGE_DAYS", () => {
        const db = openDb();
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "玩家舍不得淡去的余波",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 1,
        });
        db.prepare("UPDATE notes SET player_locked = 1 WHERE id = ?").run(aftermath.id);

        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 1 + AFTERMATH_MAX_AGE_DAYS + 100 })).toBe(0);
        const kept = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "active",
        }).find((note) => note.id === aftermath.id);
        expect(kept?.status).toBe("active");
        expect(kept?.stanceState).toBe("faded");
        expect(kept?.invalidAtDay).toBeNull();
        expect(kept?.invalidationReason).toBeNull();
        expect(kept?.playerLocked).toBe(true);
        expect(getActiveAftermathNote(db, CONTINUITY, { saveId: "save_a" })).toBeNull();

        db.prepare("UPDATE notes SET player_locked = 0 WHERE id = ?").run(aftermath.id);
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 100 })).toBe(1);
        const faded = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        }).find((note) => note.id === aftermath.id);
        expect(faded?.status).toBe("dismissed");
        expect(faded?.stanceState).toBe("faded");
    });

    it("never dismisses a player-locked personal thought past its TTL", () => {
        const db = openDb();
        const thought = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "玩家锁住的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 1,
        });
        db.prepare("UPDATE notes SET player_locked = 1 WHERE id = ?").run(thought.id);

        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 100 })).toBe(0);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 100 }).map(
                (note) => note.id,
            ),
        ).toEqual([thought.id]);

        db.prepare("UPDATE notes SET player_locked = 0 WHERE id = ?").run(thought.id);
        expect(pruneOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 100 })).toBe(1);
        expect(getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 100 })).toEqual(
            [],
        );
    });
});
describe("game-domain temporal invalidation anchors (migration 10_011)", () => {
    it("upgrades a 10_010 notes table with exactly the four columns, temporal index, and replay safety", () => {
        const { db } = fileDb("migrate-v10011");
        db.exec("DROP INDEX IF EXISTS idx_notes_game_temporal");
        for (const column of [
            "superseded_by_note_id",
            "invalidation_evidence",
            "invalidation_reason",
            "invalid_at_day",
        ]) {
            db.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
        }
        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_011);
        const before = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        for (const column of [
            "invalid_at_day",
            "invalidation_reason",
            "invalidation_evidence",
            "superseded_by_note_id",
        ]) {
            expect(before).not.toContain(column);
        }
        expect(before).not.toContain("valid_from_day");

        runMigrations(db);

        const after = (
            db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>
        ).map((row) => row.name);
        const added = after.filter((column) => !before.includes(column));
        expect(added.sort()).toEqual(
            [
                "invalid_at_day",
                "invalidation_evidence",
                "invalidation_reason",
                "superseded_by_note_id",
            ].sort(),
        );
        expect(after).not.toContain("valid_from_day");
        const index = db
            .prepare(
                "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_notes_game_temporal'",
            )
            .get() as { sql?: string } | null;
        expect(index?.sql).toContain(
            "notes(project_path, save_id, invalid_at_day, written_at_total_days)",
        );
        expect(
            (db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(10_011) as
                | { 1?: number }
                | null) !== null,
        ).toBe(true);

        db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(10_011);
        expect(() => runMigrations(db)).not.toThrow();
    });

    it("resurrects a non-player-dismissed note when the game clock rolls back before its invalidation day", () => {
        const db = openDb();
        const thought = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "第5天写下的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "第5天留下的余波",
            ongoingKind: "aftermath",
            saveId: "save_b",
            writtenAtTotalDays: 5,
        });

        const invalidatedThought = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: thought.id,
            atTotalDays: 12,
            reason: "ttl_expired",
        });
        expect(invalidatedThought?.status).toBe("dismissed");
        expect(invalidatedThought?.invalidAtDay).toBe(12);
        expect(invalidatedThought?.invalidationReason).toBe("ttl_expired");
        expect(invalidatedThought?.supersededByNoteId).toBeNull();

        const invalidatedAftermath = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: aftermath.id,
            atTotalDays: 12,
            reason: "faded",
        });
        expect(invalidatedAftermath?.status).toBe("dismissed");
        expect(invalidatedAftermath?.invalidAtDay).toBe(12);
        expect(invalidatedAftermath?.invalidationReason).toBe("faded");
        expect(invalidatedAftermath?.stanceState).toBe("faded");

        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 12 }).map(
                (note) => note.id,
            ),
        ).toEqual([]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 8 }).map(
                (note) => note.id,
            ),
        ).toEqual([thought.id]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 4 }),
        ).toEqual([]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_b", currentTotalDays: 8 }).map(
                (note) => note.id,
            ),
        ).toEqual([aftermath.id]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_b", currentTotalDays: 12 }),
        ).toEqual([]);
        const retained = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        });
        expect(retained.map((note) => note.id).sort()).toEqual([thought.id, aftermath.id].sort());
    });

    it("never resurrects a note explicitly dismissed by the player, even on an earlier day", () => {
        const db = openDb();
        const thought = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "玩家自己划掉的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "玩家自己划掉的余波",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });

        expect(
            dismissNote(db, thought.id, { projectPath: CONTINUITY, sessionId: SESSION_A }),
        ).toBe(true);
        expect(
            dismissNote(db, aftermath.id, { projectPath: CONTINUITY, sessionId: SESSION_A }),
        ).toBe(true);

        const rows = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        });
        for (const row of rows) {
            expect(row.invalidationReason).toBe("player_dismissed");
            expect(row.invalidAtDay).toBeNull();
        }
        expect(rows.find((row) => row.id === aftermath.id)?.invalidationEvidence).toBeNull();
        expect(rows.find((row) => row.id === aftermath.id)?.stanceEvidence).toBe("dismissed");

        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 8 }),
        ).toEqual([]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 12 }),
        ).toEqual([]);
        expect(
            isOngoingNoteValidOnDay(
                {
                    ...thought,
                    status: "active",
                    invalidAtDay: null,
                    invalidationReason: "player_dismissed",
                },
                { saveId: "save_a", currentTotalDays: 8 },
            ),
        ).toBe(false);
    });

    it("supersedes an old note in one transaction and retains the old row with its link", () => {
        const db = openDb();
        const old = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "旧版承诺：明天去修木箱",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });
        const created = supersedeOngoingNote(db, {
            projectPath: CONTINUITY,
            oldNoteId: old.id,
            newNote: {
                content: "新版承诺：后天去修木箱",
                ongoingKind: "personal_thought",
                saveId: "save_a",
            },
            atTotalDays: 12,
            evidence: "被更准确的新承诺替换",
        });
        expect(created.writtenAtTotalDays).toBe(12);
        expect(created.invalidAtDay).toBeNull();
        expect(created.invalidationReason).toBeNull();

        const oldRow = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "dismissed",
        }).find((note) => note.id === old.id);
        expect(oldRow?.status).toBe("dismissed");
        expect(oldRow?.invalidAtDay).toBe(12);
        expect(oldRow?.invalidationReason).toBe("superseded");
        expect(oldRow?.invalidationEvidence).toBe("被更准确的新承诺替换");
        expect(oldRow?.supersededByNoteId).toBe(created.id);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 12 }).map(
                (note) => note.id,
            ),
        ).toEqual([created.id]);
        expect(
            getOngoingNotes(db, CONTINUITY, { saveId: "save_a", currentTotalDays: 8 }).map(
                (note) => note.id,
            ),
        ).toEqual([old.id]);
    });

    it("keeps one evidence authority: aftermath writes stance_evidence only, thought writes invalidation_evidence", () => {
        const db = openDb();
        const aftermath = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚话赶话冲了你",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        const faded = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: aftermath.id,
            atTotalDays: 5,
            reason: "faded",
            evidence: "冷却了两天",
        });
        expect(faded?.stanceEvidence).toBe("冷却了两天");
        expect(faded?.invalidationEvidence).toBeNull();

        const reconciled = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "昨晚的误会",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        const settled = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: reconciled.id,
            atTotalDays: 6,
            reason: "reconciled",
            evidence: "她把话说开了",
            actor: "companion",
            sourceTurnId: "turn-9",
        });
        expect(settled?.stanceState).toBe("reconciled");
        expect(settled?.stanceEvidence).toBe("她把话说开了");
        expect(settled?.stanceActor).toBe("companion");
        expect(settled?.stanceSourceTurnId).toBe("turn-9");
        expect(settled?.invalidationEvidence).toBeNull();
        expect(settled?.invalidationReason).toBe("reconciled");

        const thought = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "想抽空去看看河边",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
        });
        const fulfilled = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: thought.id,
            atTotalDays: 6,
            reason: "fulfilled",
            evidence: "已经去过了",
        });
        expect(fulfilled?.invalidationReason).toBe("fulfilled");
        expect(fulfilled?.invalidationEvidence).toBe("已经去过了");
        expect(fulfilled?.stanceEvidence).toBeNull();
    });

    it("hides dismissed or invalid_at_day rows on the Chat fallback without a game clock", () => {
        const db = openDb();
        const active = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "仍然有效的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
            replaceActive: false,
        });
        const createdInvalidated = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "已被失效的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
            replaceActive: false,
        });
        const invalidated = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: createdInvalidated.id,
            atTotalDays: 5,
            reason: "fulfilled",
        });
        expect(invalidated?.status).toBe("dismissed");
        const addedWithInvalidDay = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "带失效日的活跃行",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
            replaceActive: false,
        });
        db.prepare("UPDATE notes SET invalid_at_day = 5 WHERE id = ?").run(
            addedWithInvalidDay.id,
        );
        const activeWithInvalidDay = getNotes(db, {
            projectPath: CONTINUITY,
            type: "ongoing",
            status: "active",
        }).find((note) => note.id === addedWithInvalidDay.id)!;

        expect(
            getOngoingNotes(db, CONTINUITY, {
                saveId: "save_a",
                currentTotalDays: null,
            }).map((note) => note.id),
        ).toEqual([active.id]);
        expect(isOngoingNoteValidOnDay(invalidated!, { currentTotalDays: null })).toBe(false);
        expect(isOngoingNoteValidOnDay(activeWithInvalidDay, {})).toBe(false);
        expect(isOngoingNoteValidOnDay(active, {})).toBe(true);
    });

    it("never resurrects legacy dismissed rows or rows invalidated without a game day", () => {
        const db = openDb();
        const legacy = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "旧版已归档的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
            replaceActive: false,
        });
        db.prepare("UPDATE notes SET status = 'dismissed', invalid_at_day = NULL WHERE id = ?").run(
            legacy.id,
        );
        const closedWithoutDay = addNote(db, "ongoing", {
            projectPath: CONTINUITY,
            content: "无游戏日时钟时已完成的念想",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 2,
            replaceActive: false,
        });
        const closed = invalidateOngoingNote(db, {
            projectPath: CONTINUITY,
            noteId: closedWithoutDay.id,
            atTotalDays: null,
            reason: "fulfilled",
            evidence: "chat_completed",
        });
        expect(closed?.status).toBe("dismissed");
        expect(closed?.invalidAtDay).toBeNull();

        expect(
            getOngoingNotes(db, CONTINUITY, {
                saveId: "save_a",
                currentTotalDays: 5,
            }).map((note) => note.id),
        ).toEqual([]);
        expect(isOngoingNoteValidOnDay(closed!, { saveId: "save_a", currentTotalDays: 5 })).toBe(
            false,
        );
    });
});
