/// <reference types="bun-types" />

import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "../../../shared/sqlite";
import { closeQuietly } from "../../../shared/sqlite-helpers";
import { runMigrations } from "../migrations";
import { initializeDatabase } from "../storage-db";
import { insertMemory } from "./storage-memory";
import {
    recallHighImportanceMemoryForCues,
    recallMemoriesForSceneCues,
} from "./storage-memory-fts";

let db: Database | undefined;

afterEach(() => {
    if (db !== undefined) closeQuietly(db);
    db = undefined;
});

const PROJECT = "git:scene-cue-pool";

/**
 * A store with everything the two searches read: `memories`, its external-content FTS index, and the CJK bigram companion
 * (`migrations.ts` 10_003). Built through the real `initializeDatabase` + `runMigrations` rather than a hand-written schema,
 * because the statistics below are taken from the indexes those two create.
 */
function makeStore(): Database {
    const database = new Database(":memory:");
    initializeDatabase(database);
    runMigrations(database);
    db = database;
    return database;
}

function memory(
    database: Database,
    content: string,
    category: "SEMANTIC_MEMORY" | "INTERACTION_EPISODE",
) {
    return insertMemory(database, { projectPath: PROJECT, category, content });
}

/**
 * THE POOL THE STATISTICS ARE TAKEN OVER, and why each row is there.
 *
 * `星辰浆果` is the invented noun one habit is about, and it appears in exactly one memory. `工作台` and `地面` are the
 * invented generic words: each appears in two of the four, so each is half the pool. Nothing here is a game vocabulary - a
 * gate that needed `草莓` to be listed somewhere would fail on this pool.
 */
function seedPool(database: Database): void {
    memory(database, "星辰浆果留着进量子发酵罐酿，别直接卖。", "SEMANTIC_MEMORY");
    memory(database, "工作台旁边堆着还没修好的农具。", "INTERACTION_EPISODE");
    memory(database, "工作台和地面都是昨天擦过的。", "INTERACTION_EPISODE");
    memory(database, "地面上的东西别乱捡，等我自己收。", "INTERACTION_EPISODE");
}

describe("recallMemoriesForSceneCues", () => {
    it("counts the pool's own documents and their frequency of one cue", () => {
        const database = makeStore();
        seedPool(database);

        const [specific] = recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3);
        const [generic] = recallMemoriesForSceneCues(database, PROJECT, ["工作台"], 3);

        expect(specific?.documentCount).toBe(4);
        expect(specific?.documentFrequency).toBe(1);
        expect(specific?.documentRatio).toBe(0.25);
        expect(generic?.documentFrequency).toBe(2);
        expect(generic?.documentRatio).toBe(0.5);
        process.stdout.write(
            `scene_cue_statistics: 星辰浆果 n=${String(specific?.documentCount)} df=${String(specific?.documentFrequency)}` +
                ` ratio=${String(specific?.documentRatio)} idf=${specific?.idf.toFixed(4)}` +
                ` rank=${specific?.rank.toFixed(4)} terms=${String(specific?.termCount)}` +
                ` saturation=${((specific?.rank ?? 0) / (specific?.termCount ?? 1) / (specific?.idf ?? 1)).toFixed(4)}` +
                ` · 工作台 df=${String(generic?.documentFrequency)} ratio=${String(generic?.documentRatio)}` +
                `\n`,
        );
    });

    /**
     * THE STATISTIC THAT REPLACES A STOP-WORD LIST.
     *
     * `idf` is FTS5's own formula for one term - `ln((N - df + 0.5) / (df + 0.5))` - so it is the number the index's BM25
     * ranks are made of rather than a second vocabulary. A term one document of four holds weighs more than a term half the
     * pool holds, and a term held by at least half the pool weighs nothing at all: `ln` of a ratio at or below `1`, which is
     * the floor FTS5 itself substitutes. That zero is the invariant a caller relies on - a cue that survives the
     * `documentRatio` gate has `df < N / 2`, so its weight is strictly positive.
     */
    it("prices a cue by how much of the pool already says it", () => {
        const database = makeStore();
        seedPool(database);

        const specific = recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3)[0];
        const generic = recallMemoriesForSceneCues(database, PROJECT, ["工作台"], 3)[0];

        expect(specific?.idf).toBeCloseTo(Math.log((4 - 1 + 0.5) / (1 + 0.5)), 6);
        expect(generic?.idf).toBe(1e-6);
        expect(specific?.idf).toBeGreaterThan(generic?.idf ?? Number.POSITIVE_INFINITY);
    });

    /**
     * THE STRICT MATCH IS THE CUE, AND NOT HALF OF IT.
     *
     * A cue's term is its own tokens CONJOINED (FTS5's default operator), so a memory that says only one of its bigrams is
     * not a match. `星辰浆果` and `浆果布丁` share `浆果`, and the pool below holds only the second: a relaxed or OR query
     * would return it, and the scene would then claim she has a habit about a noun no memory mentions.
     */
    it("keeps a dreamer-authored standing agreement in the scene-cue pool", () => {
        const database = makeStore();
        insertMemory(database, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "星辰浆果留着进量子发酵罐酿，别直接卖。",
            sourceType: "dreamer",
        });
        const hits = recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3);
        expect(hits.length).toBe(1);
        expect(hits[0]?.memory.sourceType).toBe("dreamer");
    });

    it("does not match a memory that holds only part of the cue", () => {
        const database = makeStore();
        memory(database, "浆果布丁是节庆才做的甜点。", "INTERACTION_EPISODE");

        expect(recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3)).toEqual([]);
        expect(
            recallMemoriesForSceneCues(database, PROJECT, ["浆果布丁"], 3).length,
        ).toBeGreaterThan(0);
    });

    /**
     * BM25'S SATURATION FACTOR, WHICH IS WHAT A SCORE THRESHOLD COMPARES.
     *
     * `rank / termCount / idf` is `1` for a document of average length that says the term once. A memory that mentions the
     * noun inside a long, mostly unrelated text sits far below that, so a caller can set a bar in the same units whatever
     * the store's size; a raw `-bm25()` would move with the corpus.
     */
    it("scores a document that is about the cue above one that merely mentions it", () => {
        const database = makeStore();
        // Six documents with the cue in two of them, so the cue is a noun of this pool rather than all of it: `df < N / 2` is
        // the condition a positive weight - and therefore a measurable saturation - needs.
        for (const filler of [
            "石灯笼的灯泡又坏了。",
            "北边的桥要先修扶手。",
            "茶叶罐子该添一批了。",
            "那把旧锄头换了个木柄。",
        ])
            memory(database, filler, "INTERACTION_EPISODE");
        const focused = memory(database, "星辰浆果留着进量子发酵罐酿。", "SEMANTIC_MEMORY");
        const diluted = memory(
            database,
            [
                "星辰浆果先记一笔。",
                "今天修了三把锄头，又把西边那排栅栏拆了重钉，锯木声一整个下午没停。",
                "中午回去煮了一锅汤，盐放多了，又加了两碗水。",
                "傍晚在矿洞口转了一圈，什么也没捡，倒是把梯子扛回来了。",
                "夜里补了两只袜子，一只补了三遍才把洞堵住。",
                "明天打算先去铁匠那里问价钱，再去南边看看那块地能不能翻。",
            ].join(""),
            "INTERACTION_EPISODE",
        );

        const focusedHit = recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3).find(
            (hit) => hit.memory.id === focused.id,
        );
        const dilutedHit = recallMemoriesForSceneCues(database, PROJECT, ["星辰浆果"], 3).find(
            (hit) => hit.memory.id === diluted.id,
        );
        const saturation = (hit: typeof focusedHit): number =>
            (hit?.rank ?? 0) / (hit?.termCount ?? 1) / (hit?.idf ?? 1);
        process.stdout.write(
            `scene_cue_saturation: focused=${saturation(focusedHit).toFixed(4)} diluted=${saturation(dilutedHit).toFixed(4)}` +
                ` idf=${(focusedHit?.idf ?? 0).toFixed(4)}\n`,
        );

        expect(focusedHit).toBeDefined();
        expect(dilutedHit).toBeDefined();
        expect(saturation(focusedHit)).toBeGreaterThan(1);
        expect(saturation(dilutedHit)).toBeLessThan(saturation(focusedHit));
    });

    it("returns nothing for a cue the pool holds no document of, and for an empty cue list", () => {
        const database = makeStore();
        seedPool(database);

        expect(recallMemoriesForSceneCues(database, PROJECT, ["冰霜晶核"], 3)).toEqual([]);
        expect(recallMemoriesForSceneCues(database, PROJECT, [], 3)).toEqual([]);
    });

    it("prioritizes targetCategories over shorter non-target episodes and reports target-scoped counts", () => {
        const database = makeStore();
        const habit = memory(database, "草莓留着进小桶酿，别直接卖，留给发小。", "SEMANTIC_MEMORY");
        memory(database, "下雨天只泡热姜茶暖手，不碰冰水。", "SEMANTIC_MEMORY");
        for (let day = 1; day <= 5; day += 1) {
            memory(database, `第${String(day)}天：收草莓。`, "INTERACTION_EPISODE");
        }

        const hits = recallMemoriesForSceneCues(database, PROJECT, ["草莓"], 2, {
            targetCategories: ["SEMANTIC_MEMORY"],
        });
        expect(hits.some((hit) => hit.memory.id === habit.id)).toBe(true);
        const habitHit = hits.find((hit) => hit.memory.id === habit.id);
        expect(habitHit?.targetDocumentCount).toBe(2);
        expect(habitHit?.targetDocumentFrequency).toBe(1);
        expect(habitHit?.targetDocumentRatio).toBe(0.5);
    });
});

describe("recallHighImportanceMemoryForCues", () => {
    it("does not let a single Han character inside a structured cue hijack the recall", () => {
        const database = makeStore();
        const distractor = insertMemory(database, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "零散生活记录第12条：今天把仓棚的旧木板码整齐了。",
            importance: 90,
        });
        const mine = insertMemory(database, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "之前在地下矿井差点力竭倒下，后来俩人约定下矿包里先带够生命药水。",
            importance: 60,
        });

        const picked = recallHighImportanceMemoryForCues(
            database,
            PROJECT,
            ["矿井（第 1 层）"],
            50,
        );

        expect(picked.map((memory) => memory.id)).toEqual([mine.id]);
        expect(picked.map((memory) => memory.id)).not.toContain(distractor.id);
    });
});
