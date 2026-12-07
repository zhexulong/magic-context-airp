/// <reference types="bun-types" />

/**
 * GATE 1 — the domain owns the curate rotation.
 *
 * <p>
 * `curate` used to rotate a hardcoded five-category coding pool, so on a companion continuity it
 * found no populated category and reported an empty pool while the player's memory panel held rows.
 * These tests pin the two directions the fix must hold at once: a companion pool is never entered by
 * a coding category, and a coding pool is never entered by a companion category.
 * </p>
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "../../../shared/sqlite";
import { closeQuietly } from "../../../shared/sqlite-helpers";
import { insertMemory } from "../memory";
import type { MemoryCategory } from "../memory/types";
import { runMigrations } from "../migrations";
import { initializeDatabase } from "../storage-db";
import {
    beginCurateCategoryRun,
    curateCategoryForMemoryCategory,
    curateMemoryCategoriesForDomain,
    curateTaskStateAfterSuccess,
    getActiveCurateCategory,
    peekCurateCategoryScope,
} from "./curate-category-rotation";
import { writeTaskStateJson } from "./storage-task-schedule";
import { getDreamTaskBacklog } from "./task-gates";

const PROJECT = "git:curate-domain-gate";
const OTHER_PROJECT = "git:curate-domain-gate-other";

let db: Database | null = null;

afterEach(() => {
    if (db) closeQuietly(db);
    db = null;
});

function freshDb(): Database {
    const database = new Database(":memory:");
    initializeDatabase(database);
    runMigrations(database);
    return database;
}

function seed(
    database: Database,
    category: MemoryCategory,
    content: string,
    project = PROJECT,
): void {
    insertMemory(database, { projectPath: project, category, content });
}

describe("curate rotation pool is the active domain's taxonomy", () => {
    test("each domain rotates only its own durable categories", () => {
        expect(curateMemoryCategoriesForDomain("ongoing-interaction")).toEqual([
            "SEMANTIC_MEMORY",
            "INTERACTION_EPISODE",
        ]);
        expect(curateMemoryCategoriesForDomain("coding-project")).toEqual([
            "PROJECT_RULES",
            "ARCHITECTURE",
            "CONSTRAINTS",
            "CONFIG_VALUES",
            "NAMING",
        ]);
    });

    test("a companion pool refuses a coding category, and a coding pool refuses a companion one", () => {
        db = freshDb();
        seed(db, "PROJECT_RULES", "Run the focused suite before declaring a fix complete.");
        seed(db, "SEMANTIC_MEMORY", "你给我起的小名叫阿星，我们说好只在雨天这么叫。");

        const companion = peekCurateCategoryScope(
            db,
            PROJECT,
            memoryRows(db),
            "ongoing-interaction",
        );
        expect(companion?.category).toBe("SEMANTIC_MEMORY");
        expect(companion?.memories.map((memory) => memory.category)).toEqual(["SEMANTIC_MEMORY"]);

        const coding = peekCurateCategoryScope(db, PROJECT, memoryRows(db), "coding-project");
        expect(coding?.category).toBe("PROJECT_RULES");
        expect(coding?.memories.map((memory) => memory.category)).toEqual(["PROJECT_RULES"]);
    });

    test("a pool holding only the other domain's categories has no scope at all", () => {
        db = freshDb();
        seed(db, "PROJECT_RULES", "Only a coding rule exists here.");
        expect(
            peekCurateCategoryScope(db, PROJECT, memoryRows(db), "ongoing-interaction"),
        ).toBeNull();

        closeQuietly(db);
        db = freshDb();
        seed(db, "INTERACTION_EPISODE", "We agreed to open the cellar rooms another day.");
        expect(peekCurateCategoryScope(db, PROJECT, memoryRows(db), "coding-project")).toBeNull();
    });

    test("legacy pre-v2 names are adopted only where that history exists", () => {
        expect(curateCategoryForMemoryCategory("WORKFLOW_RULES", "coding-project")).toBe(
            "PROJECT_RULES",
        );
        expect(curateCategoryForMemoryCategory("ARCHITECTURE_DECISIONS", "coding-project")).toBe(
            "ARCHITECTURE",
        );
        // A companion partition has no pre-v2 coding rows to adopt; mapping one would invent a
        // memory class its historian never writes.
        expect(curateCategoryForMemoryCategory("WORKFLOW_RULES", "ongoing-interaction")).toBeNull();
        expect(curateCategoryForMemoryCategory("SEMANTIC_MEMORY", "coding-project")).toBeNull();
    });

    test("the rotation advances within the domain and wraps at its own length", () => {
        db = freshDb();
        seed(db, "SEMANTIC_MEMORY", "You told me you love the song we hummed that rainy night.");
        seed(db, "INTERACTION_EPISODE", "We agreed to try the mines together once the rain stops.");

        const first = beginCurateCategoryRun(db, PROJECT, memoryRows(db), "ongoing-interaction");
        expect(first?.category).toBe("SEMANTIC_MEMORY");
        expect(getActiveCurateCategory(db, PROJECT, "ongoing-interaction")).toBe("SEMANTIC_MEMORY");

        const nextState = curateTaskStateAfterSuccess(
            db,
            PROJECT,
            "SEMANTIC_MEMORY",
            "ongoing-interaction",
        );
        expect(JSON.parse(nextState).curate.cursor).toBe(1);
        writeTaskStateJson(db, PROJECT, "curate", nextState);

        // The saved cursor is the NEXT start, so the second window is the other category.
        const second = peekCurateCategoryScope(db, PROJECT, memoryRows(db), "ongoing-interaction");
        expect(second?.category).toBe("INTERACTION_EPISODE");
    });

    test("a saved category from the other domain is not used as a pool index", () => {
        db = freshDb();
        seed(db, "SEMANTIC_MEMORY", "You call me 小雨 when it rains.");
        seed(db, "PROJECT_RULES", "A stray coding rule in the same store.");
        // A runtime that once ran this project as a coding project left its active category behind.
        beginCurateCategoryRun(db, PROJECT, memoryRows(db), "coding-project");
        expect(getActiveCurateCategory(db, PROJECT, "coding-project")).toBe("PROJECT_RULES");

        const companion = peekCurateCategoryScope(
            db,
            PROJECT,
            memoryRows(db),
            "ongoing-interaction",
        );
        expect(companion?.category).toBe("SEMANTIC_MEMORY");
        expect(getActiveCurateCategory(db, PROJECT, "ongoing-interaction")).toBeNull();
    });

    test("a domain's scope is its own project's rows", () => {
        db = freshDb();
        seed(db, "SEMANTIC_MEMORY", "Yours: you taught me the first line.", PROJECT);
        seed(db, "INTERACTION_EPISODE", "Theirs: a thread from another continuity.", OTHER_PROJECT);

        const scope = beginCurateCategoryRun(db, PROJECT, memoryRows(db), "ongoing-interaction");
        expect(scope?.memories.map((memory) => memory.content)).toEqual([
            "Yours: you taught me the first line.",
        ]);
    });
});

describe("curate backlog answers in the caller's domain", () => {
    test("the same pool reports each domain's own next window", () => {
        db = freshDb();
        seed(db, "PROJECT_RULES", "Commit one unit at a time.");
        seed(db, "SEMANTIC_MEMORY", "You named me 阿星 in the rain.");

        expect(
            getDreamTaskBacklog(db, PROJECT, "curate", { memoryDomain: "coding-project" }),
        ).toEqual({ pending: 1, total: 1, category: "PROJECT_RULES" });
        expect(
            getDreamTaskBacklog(db, PROJECT, "curate", { memoryDomain: "ongoing-interaction" }),
        ).toEqual({ pending: 1, total: 1, category: "SEMANTIC_MEMORY" });
        // Omitting the domain keeps the upstream default rather than guessing a companion reading.
        expect(getDreamTaskBacklog(db, PROJECT, "curate")).toEqual({
            pending: 1,
            total: 1,
            category: "PROJECT_RULES",
        });
    });
});

function memoryRows(database: Database): Array<{ category: string; content: string }> {
    return database
        .prepare<[string], { category: string; content: string }>(
            "SELECT category, content FROM memories WHERE project_path = ? AND status IN ('active','permanent')",
        )
        .all(PROJECT);
}
