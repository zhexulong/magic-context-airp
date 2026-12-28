/// <reference types="bun-types" />

import { afterEach, describe, expect, mock, test } from "bun:test";

import { Database } from "../../../shared/sqlite";
import { closeQuietly } from "../../../shared/sqlite-helpers";
import { getMemoriesByProject, insertMemory } from "../memory";
import { isOngoingInteractionDurableFactAdmissible } from "../memory/ongoing-interaction-admission";
import { runMigrations } from "../migrations";
import { initializeDatabase } from "../storage-db";
import {
    applyReflectNoteActions,
    parseReflectLearnings,
    parseReflectNoteActions,
    readReflectWindow,
} from "./reflect";
import { addNote, getOngoingNotes } from "../storage-notes";
import { createDreamTaskExecutor } from "./task-executor";
import { buildReflectPrompt, REFLECT_SYSTEM_PROMPT } from "./task-prompts";
import { leaseKeyFor } from "./task-registry";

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

function assistantMessages(text: string) {
    return [
        {
            info: { role: "assistant", time: { created: Date.now() } },
            parts: [{ type: "text", text }],
        },
    ];
}

const PROJECT = "/repo/reflect";

function reflectClient(answer: string, prompts: string[]) {
    return {
        // The dreamer needs a parent session on a host whose background sessions are
        // visible, and skips the task without one. This fake is the hidden carrier (the
        // same premise task-executor.test.ts uses for its process-local sessions), so it
        // declares that shape instead of standing in for a visible host.
        backgroundSessionsAreHidden: true,
        session: {
            list: mock(async () => ({ data: [] })),
            create: mock(async () => ({ data: { id: "reflect-child" } })),
            prompt: mock(async (args: { body?: { parts?: Array<{ text?: string }> } }) => {
                prompts.push(args.body?.parts?.[0]?.text ?? "");
                return {};
            }),
            messages: mock(async () => ({ data: assistantMessages(answer) })),
            delete: mock(async () => ({})),
        },
    };
}

async function runReflect(args: {
    answer: string;
    memoryDomain?: "coding-project" | "ongoing-interaction";
    seed?: string;
    seedOngoingNotes?: readonly string[];
}) {
    db = freshDb();
    for (const content of args.seedOngoingNotes ?? []) {
        addNote(db, "ongoing", { projectPath: PROJECT, content });
    }
    // Two seeds, for two different reasons: the reflection's input is the project's compartment stream - the
    // long-term narrative this product keeps - while the memory insert keeps the fixture's project visible to
    // the promotion-side bookkeeping the assertions below read (owner ruling (a), 2026-10-15).
    insertMemory(db, {
        projectPath: PROJECT,
        category: "SEMANTIC_MEMORY",
        content: args.seed ?? "You told me you like keeping the long way round when it rains.",
    });
    db.prepare(
        `INSERT INTO compartments
            (session_id, sequence, start_message, end_message, title, content, importance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        "reflect-seed-session",
        0,
        1,
        2,
        "A long way round in the rain",
        args.seed ?? "You told me you like keeping the long way round when it rains.",
        50,
        Date.now(),
    );
    const prompts: string[] = [];
    const executor = createDreamTaskExecutor({
        client: reflectClient(args.answer, prompts) as never,
        sessionDirectory: PROJECT,
        openOpenCodeDb: () => null,
        // Default to the companion runtime's domain; only the coding-project case
        // overrides it.
        memoryDomain: args.memoryDomain ?? "ongoing-interaction",
    });
    const outcome = await executor(
        { task: "reflect", schedule: "0 5 * * *", timeoutMinutes: 20 },
        {
            db,
            projectIdentity: PROJECT,
            holderId: "reflect-holder",
            leaseKey: leaseKeyFor("reflect", PROJECT),
        },
    );
    return { outcome, prompts, db };
}

describe("parseReflectLearnings", () => {
    test("refuses an answer with no learnings block instead of reading it as nothing to say", () => {
        expect(() =>
            parseReflectLearnings("I thought about it a lot.", "ongoing-interaction"),
        ).toThrow("no learnings block");
    });

    test("an empty block is a valid answer", () => {
        expect(parseReflectLearnings("<learnings></learnings>", "ongoing-interaction")).toEqual([]);
    });

    test("keeps route=memory lines in the active domain and drops a coding category", () => {
        const xml = `<learnings>
            <learning route="memory" category="SEMANTIC_MEMORY">You told me you want the options before a choice that matters.</learning>
            <learning route="memory" category="PROJECT_RULES">Verify a tool is callable before claiming support.</learning>
            <learning route="observation">Prefers the smallest effective fix first.</learning>
        </learnings>`;
        expect(parseReflectLearnings(xml, "ongoing-interaction")).toEqual([
            {
                route: "memory",
                category: "SEMANTIC_MEMORY",
                content: "You told me you want the options before a choice that matters.",
            },
        ]);
    });
});

describe("reflection prompt", () => {
    test("carries the companion voice and the promotion gates", () => {
        // Voice: these lines land on the player's Memory panel and back in the
        // companion's own context, so the companion is "I" and the player is "you".
        expect(REFLECT_SYSTEM_PROMPT).toContain('Write "I" for yourself and "you" for the player');
        expect(REFLECT_SYSTEM_PROMPT).toContain(
            'No role labels ("the player", "the user", "the assistant", "the agent")',
        );
        expect(REFLECT_SYSTEM_PROMPT).toContain(
            "No message numbers, sequence indices, timestamps, tool names, receipts, or internal markers",
        );
        // Promotion gates: stated/confirmed material may be kept; model inference
        // must be marked as such and never asserted as a fact about the player.
        expect(REFLECT_SYSTEM_PROMPT).toContain("stated or confirmed it");
        expect(REFLECT_SYSTEM_PROMPT).toContain("model inference");
        expect(REFLECT_SYSTEM_PROMPT).toContain(
            "Never state an inferred trait, mood, preference, or relationship interpretation",
        );
        // Completed activity and world state stay episodic.
        expect(REFLECT_SYSTEM_PROMPT).toContain("stay episodic");
        // An empty answer is a legitimate answer, not a failure.
        expect(REFLECT_SYSTEM_PROMPT).toContain("An empty answer is a valid answer");
        // A standing thing a moment left behind outlives the moment: a name, a song, a ritual,
        // a treasured object. Without this the reflection keeps the activity and drops the fact.
        expect(REFLECT_SYSTEM_PROMPT).toContain("What a moment ESTABLISHED is not the moment");
        expect(REFLECT_SYSTEM_PROMPT).toContain("A name the two of you agreed on");
        // And a story installed by one joke never becomes her world or identity.
        expect(REFLECT_SYSTEM_PROMPT).toContain(
            "A single joke, provocation, or lore dump from another world never becomes your own world",
        );
        expect(REFLECT_SYSTEM_PROMPT).toContain("It is never your origin");
    });

    test("ongoing-interaction prompts carry relational shaping guidance with no experiment switch", () => {
        const previous = process.env.GAMEBUDDY_PROACTIVE_EXP_ARM;
        process.env.GAMEBUDDY_PROACTIVE_EXP_ARM = "baseline";
        try {
            const ongoingPrompt = buildReflectPrompt({
                projectIdentity: PROJECT,
                memoryDomain: "ongoing-interaction",
                memories: [],
            });
            expect(ongoingPrompt).toContain("prefer relational shaping over bare chore counts");
            expect(ongoingPrompt).toContain(
                "Never invent a ritual, joke, preference, or mishap",
            );
            const codingPrompt = buildReflectPrompt({
                projectIdentity: PROJECT,
                memoryDomain: "coding-project",
                memories: [],
            });
            expect(codingPrompt).not.toContain("prefer relational shaping over bare chore counts");
        } finally {
            if (previous === undefined) delete process.env.GAMEBUDDY_PROACTIVE_EXP_ARM;
            else process.env.GAMEBUDDY_PROACTIVE_EXP_ARM = previous;
        }
    });
});

describe("createDreamTaskExecutor — reflect", () => {
    test("writes a domain-legal Memory row under the memory lease", async () => {
        const {
            outcome,
            prompts,
            db: database,
        } = await runReflect({
            answer: `<learnings>
                <learning route="memory" category="INTERACTION_EPISODE">We agreed to leave the unopened cellar rooms for another day.</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        // The prompt offers exactly the active domain's taxonomy, read from the
        // same source the historian's promotion path uses.
        expect(prompts[0]).toContain("SEMANTIC_MEMORY, INTERACTION_EPISODE");
        expect(prompts[0]).not.toContain("PROJECT_RULES");
        const written = getMemoriesByProject(database, PROJECT).filter(
            (memory) => memory.category === "INTERACTION_EPISODE",
        );
        expect(written.map((memory) => memory.content)).toEqual([
            "We agreed to leave the unopened cellar rooms for another day.",
        ]);
        // The row is an ordinary, player-owned Memory entry that names the task it
        // came from — never a parallel store.
        expect(written[0]?.metadataJson).toBe(JSON.stringify({ source: "reflect" }));
        expect(written[0]?.sourceType).toBe("dreamer");
    });

    test("refuses a coding category in the companion runtime's domain", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="PROJECT_RULES">Verify a tool is callable before claiming support.</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        expect(getMemoriesByProject(database, PROJECT).map((memory) => memory.category)).toEqual([
            "SEMANTIC_MEMORY",
        ]);
    });

    test("a coding project keeps its own taxonomy and refuses the interaction categories", async () => {
        const { prompts, db: database } = await runReflect({
            memoryDomain: "coding-project",
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">You told me you want the options before a choice that matters.</learning>
                <learning route="memory" category="CONSTRAINTS">External rate limits apply when calling the provider in bulk.</learning>
            </learnings>`,
        });
        expect(prompts[0]).toContain("### Categories you may use\nPROJECT_RULES");
        expect(prompts[0]).not.toContain("### Categories you may use\nSEMANTIC_MEMORY");
        const written = getMemoriesByProject(database, PROJECT).map((memory) => memory.category);
        expect(written).toContain("CONSTRAINTS");
        expect(written).not.toContain("INTERACTION_EPISODE");
    });

    test("falls back to meaningful message_history_fts dialogue when compartments is empty and skips pure mechanical turns", async () => {
        const seedShortSession = (userContent: string) => {
            const database = freshDb();
            insertMemory(database, {
                projectPath: PROJECT,
                category: "SEMANTIC_MEMORY",
                content: "Existing baseline anchor.",
            });
            database
                .prepare(
                    `INSERT INTO session_meta (session_id, last_response_time, cached_m0_project_identity)
                     VALUES (?, ?, ?)`,
                )
                .run("short-ses", Date.now(), PROJECT);
            database
                .prepare(
                    `INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content)
                     VALUES (?, ?, ?, ?, ?)`,
                )
                .run("short-ses", "1", "m1", "user", userContent);
            return database;
        };

        // 1) Pure mechanical receipt turns with 0 compartments -> skipped without calling LLM.
        db = seedShortSession(
            "<world-state>Day 1</world-state>\n<execution-result>settled</execution-result>",
        );
        const skippedPrompts: string[] = [];
        const skippedExecutor = createDreamTaskExecutor({
            client: reflectClient("<learnings></learnings>", skippedPrompts) as never,
            sessionDirectory: PROJECT,
            openOpenCodeDb: () => null,
            memoryDomain: "ongoing-interaction",
        });
        const skippedOutcome = await skippedExecutor(
            { task: "reflect", schedule: "", timeoutMinutes: 20 },
            {
                db,
                projectIdentity: PROJECT,
                holderId: "reflect-holder",
                leaseKey: leaseKeyFor("reflect", PROJECT),
            },
        );
        expect(skippedOutcome.status).toBe("completed");
        expect(skippedPrompts).toHaveLength(0);
        closeQuietly(db);

        // 2) Meaningful player dialogue with 0 compartments -> reflects and saves memory.
        db = seedShortSession(
            "<world-state>Day 1</world-state>\n今天晚上记得提醒我把金星防风草留给社区中心。",
        );
        const activePrompts: string[] = [];
        const activeExecutor = createDreamTaskExecutor({
            client: reflectClient(
                `<learnings><learning route="memory" category="SEMANTIC_MEMORY">你提醒我要把金星防风草留给社区中心。</learning></learnings>`,
                activePrompts,
            ) as never,
            sessionDirectory: PROJECT,
            openOpenCodeDb: () => null,
            memoryDomain: "ongoing-interaction",
        });
        const activeOutcome = await activeExecutor(
            { task: "reflect", schedule: "", timeoutMinutes: 20 },
            {
                db,
                projectIdentity: PROJECT,
                holderId: "reflect-holder",
                leaseKey: leaseKeyFor("reflect", PROJECT),
            },
        );
        expect(activeOutcome.status).toBe("completed");
        expect(activePrompts).toHaveLength(1);
        expect(
            getMemoriesByProject(db, PROJECT).some((m) => m.content.includes("金星防风草")),
        ).toBe(true);
    });

    test("falls back to tags + source_contents when compartments and message_history_fts are both empty", async () => {
        const database = freshDb();
        db = database;
        insertMemory(database, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "Existing baseline anchor.",
        });
        database
            .prepare(
                `INSERT INTO session_meta (session_id, last_response_time, cached_m0_project_identity)
                 VALUES (?, ?, ?)`,
            )
            .run("short-source-ses", Date.now(), PROJECT);
        const tagResult = database
            .prepare(
                `INSERT INTO tags (session_id, message_id, type, status, tag_number, harness, entry_fingerprint)
                 VALUES (?, ?, 'message', 'active', 1, 'pi', ?)`,
            )
            .run(
                "short-source-ses",
                "m1:p0",
                JSON.stringify([null, Date.now(), "user", null, "hash1"]),
            );
        database
            .prepare(
                `INSERT INTO source_contents (tag_id, session_id, content, created_at, harness)
                 VALUES (?, ?, ?, ?, 'pi')`,
            )
            .run(
                Number(tagResult.lastInsertRowid),
                "short-source-ses",
                "玩家「MockPlayer」在游戏聊天里对你说：以后园子里草莓熟了别往出货箱扔，我都留着塞小桶酿果酒。\n<world-state>Day 5</world-state>",
                Date.now(),
            );

        const prompts: string[] = [];
        const executor = createDreamTaskExecutor({
            client: reflectClient(
                `<learnings><learning route="memory" category="SEMANTIC_MEMORY">以后园子里草莓熟了别往出货箱扔，留着塞小桶酿果酒。</learning></learnings>`,
                prompts,
            ) as never,
            sessionDirectory: PROJECT,
            openOpenCodeDb: () => null,
            memoryDomain: "ongoing-interaction",
        });
        const outcome = await executor(
            { task: "reflect", schedule: "", timeoutMinutes: 20 },
            {
                db: database,
                projectIdentity: PROJECT,
                holderId: "reflect-holder",
                leaseKey: leaseKeyFor("reflect", PROJECT),
            },
        );
        expect(outcome.status).toBe("completed");
        expect(prompts).toHaveLength(1);
        expect(
            getMemoriesByProject(database, PROJECT).some((m) => m.content.includes("草莓")),
        ).toBe(true);
    });

    test("short-session fallback strips mechanical XML blocks, drops pure telemetry turns, and separates dialogue from already-kept memories", () => {
        const database = freshDb();
        db = database;
        database
            .prepare(
                `INSERT INTO session_meta (session_id, last_response_time, cached_m0_project_identity)
                 VALUES (?, ?, ?)`,
            )
            .run("short-clean-ses", Date.now(), PROJECT);
        const rows: Array<[string, string, string]> = [
            [
                "1",
                "user",
                "玩家「MockPlayer」对你说：以后园子里草莓熟了留着进小桶酿果酒。\n<world-state>\n世界（revision 0）\n可锄的地 (45,9) 泥地",
            ],
            ["2", "assistant", "草莓那事我记着了，全留着进小桶。"],
            ["3", "user", "<world-state>\n世界（revision 5）\n08:40 农舍\n</world-state>"],
            ["4", "user", "<world-facts>\n- 06:00 又过了一个时辰\n</world-facts>"],
        ];
        for (const [ord, role, content] of rows) {
            database
                .prepare(
                    `INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content)
                     VALUES (?, ?, ?, ?, ?)`,
                )
                .run("short-clean-ses", ord, `m${ord}`, role, content);
        }

        const windowRows = readReflectWindow(database, PROJECT, 0);
        expect(windowRows).toHaveLength(2);
        expect(windowRows[0].content).toStartWith("you: ");
        expect(windowRows[0].content).toContain("草莓");
        expect(windowRows[0].content).not.toContain("<world-state>");
        expect(windowRows[0].content).not.toContain("可锄的地");
        expect(windowRows[1].content).toStartWith("I: ");

        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: windowRows,
        });
        expect(prompt).toContain("### What you already keep\n(nothing kept yet)");
        expect(prompt).toContain("### Recent conversation (not yet saved to memory)");
        expect(prompt).toContain("same language as the conversation");
        expect(prompt).toContain("without quotation marks");
        expect(prompt).not.toContain("<world-state>");
        expect(prompt).not.toContain("<world-facts>");
        expect(prompt).not.toContain("user:");
        expect(prompt).not.toContain("assistant:");
    });

    test("readReflectWindow keeps un-folded recent session dialogue even when an older compartment is newer than since", () => {
        const database = freshDb();
        database
            .prepare(
                `INSERT INTO compartments
                    (session_id, sequence, start_message, end_message, title, content, importance, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run("old-ses", 1, 1, 2, "旧第10天", "旧的已折叠章节。", 50, 2_000);
        database
            .prepare(
                `INSERT INTO session_meta (session_id, last_response_time, cached_m0_project_identity)
                 VALUES (?, ?, ?)`,
            )
            .run("new-ses", 5_000, PROJECT);
        database
            .prepare(
                `INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content)
                 VALUES (?, ?, ?, ?, ?)`,
            )
            .run("new-ses", "1", "m-new-1", "user", "飘细雨的时候我喜欢推开窗听屋檐滴水。");

        const windowRows = readReflectWindow(database, PROJECT, 1_000);
        expect(windowRows.some((row) => row.content.includes("旧的已折叠章节"))).toBe(true);
        expect(windowRows.some((row) => row.content.includes("屋檐滴水"))).toBe(true);
    });
});

describe("reflection keeps standing memories without hardcoded game-name vetoes", () => {
    test("other-world statements are not blocked by a hardcoded game-name list", async () => {
        const {
            outcome,
            prompts,
            db: database,
        } = await runReflect({
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">你告诉我提瓦特四影统治着这个世界。</learning>
                <learning route="memory" category="SEMANTIC_MEMORY">You call me 阿星, and only on rainy days.</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        expect(
            getMemoriesByProject(database, PROJECT)
                .map((memory) => memory.content)
                .sort(),
        ).toEqual([
            "You call me 阿星, and only on rainy days.",
            "You told me you like keeping the long way round when it rains.",
            "你告诉我提瓦特四影统治着这个世界。",
        ]);
        expect(prompts[0]).toContain("nickname you agreed on");
    });

    test("the standing anchors a night's conversation left behind are written", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">You taught me the first line of 虫儿飞, and we agreed that song is ours.</learning>
                <learning route="memory" category="INTERACTION_EPISODE">We agreed to open the cellar rooms another day.</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        expect(
            getMemoriesByProject(database, PROJECT)
                .map((memory) => [memory.category, memory.content])
                .filter(
                    ([, content]) =>
                        content !==
                        "You told me you like keeping the long way round when it rains.",
                )
                .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
        ).toEqual([
            ["INTERACTION_EPISODE", "We agreed to open the cellar rooms another day."],
            [
                "SEMANTIC_MEMORY",
                "You taught me the first line of 虫儿飞, and we agreed that song is ours.",
            ],
        ]);
    });
});

describe("a companion standing fact is born in the protect band, whichever door wrote it", () => {
    // MEASURED multiplayer-loop-fb8f84d9 (2026-12-07): this run wrote its only SEMANTIC_MEMORY through the reflect
    // window, so the row carried the store's unspecified default of 50 and the reunion lane answered no_anchor on the
    // very morning the night had produced it. Both doors now ask one authority: durableFactImportanceForDomain.
    const ANCHOR_LINE = "你叫我阿星，只有下雨天这么叫。";
    const CODING_LINE = "The host composes the runtime from one manifest.";

    test("reflection writes a companion semantic memory at the protect floor", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">${ANCHOR_LINE}</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        const written = getMemoriesByProject(database, PROJECT).find(
            (memory) => memory.content === ANCHOR_LINE,
        );
        expect(written?.importance).toBe(75);
    });

    test("reflection keeps the coding default for a coding-domain row", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="ARCHITECTURE">${CODING_LINE}</learning>
            </learnings>`,
            memoryDomain: "coding-project",
        });
        expect(outcome.status).toBe("completed");
        const written = getMemoriesByProject(database, PROJECT).find(
            (memory) => memory.content === CODING_LINE,
        );
        expect(written?.importance).toBe(50);
    });
});

describe("reflection's door does not share the historian allow-list", () => {
    // THE SECOND DOOR IS THE POINT. The historian's promotion path asks a bounded allow-list of
    // standing-fact shapes; a nickname the model worded in a shape that list does not know is refused
    // there (measured on the real provider probe, 2026-12-07). Reflection reads the conversation
    // itself at session end and writes through `applyRetrospectiveLearnings`, which asks only the
    // text gate — so the anchor still lands, and the product does not depend on one phrasing list.
    const anchorAdmissionRefuses = "我们之间那个只在雨天用的称呼，一直留着，没有变。";

    test("the historian admission gate really does refuse that wording", () => {
        expect(
            isOngoingInteractionDurableFactAdmissible("SEMANTIC_MEMORY", anchorAdmissionRefuses),
        ).toBe(false);
    });

    test("reflection still writes it", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">${anchorAdmissionRefuses}</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        expect(getMemoriesByProject(database, PROJECT).map((memory) => memory.content)).toContain(
            anchorAdmissionRefuses,
        );
    });
});

describe("reflect ongoing-note hooks open and close unresolved threads across sessions", () => {
    test("parseReflectNoteActions ignores coding-project domain and bounds open notes in ongoing-interaction", () => {
        const raw = `<learnings></learnings>
<notes>
  <note action="open">昨晚答应一起去挑茶具还没去成，还挂在心上</note>
  <note action="open">第二条多余的待办钩子</note>
  <note action="close" match="修理栅栏"/>
</notes>`;
        expect(parseReflectNoteActions(raw, "coding-project")).toEqual([]);
        expect(parseReflectNoteActions(raw, "ongoing-interaction")).toEqual([
            { action: "open", content: "昨晚答应一起去挑茶具还没去成，还挂在心上", ongoingKind: "personal_thought" },
            { action: "close", match: "修理栅栏" },
        ]);
        const twoKindRaw = `<notes>
  <note action="open" kind="aftermath">昨晚雨里忙到太晚，今天早上话还有点懒得搭</note>
  <note action="open" kind="aftermath">第二条余波应被丢弃</note>
  <note action="open" kind="personal_thought">想趁晴天去河边捡两块顺眼的扁石头</note>
  <note action="open" kind="personal_thought">第二条个人念头应被丢弃</note>
</notes>`;
        expect(parseReflectNoteActions(twoKindRaw, "ongoing-interaction")).toEqual([
            { action: "open", content: "昨晚雨里忙到太晚，今天早上话还有点懒得搭", ongoingKind: "aftermath" },
            { action: "open", content: "想趁晴天去河边捡两块顺眼的扁石头", ongoingKind: "personal_thought" },
        ]);
    });

    test("runReflectTask writes one open ongoing note and dismisses resolved ongoing note", async () => {
        const { outcome, db: database } = await runReflect({
            seedOngoingNotes: ["修旧木箱的承诺"],
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">一起忙完会习惯泡热茶缓一缓。</learning>
            </learnings>
            <notes>
                <note action="open">前两天那句玩笑还没找机会当面搭回去</note>
                <note action="close" match="旧木箱"/>
            </notes>`,
        });
        expect(outcome.status).toBe("completed");
        const active = getOngoingNotes(database, PROJECT).map((n) => n.content);
        expect(active).toContain("前两天那句玩笑还没找机会当面搭回去");
        expect(active).not.toContain("修旧木箱的承诺");
    });

    test("reflect prompt lists active ongoing notes so reflection can resolve them cleanly", async () => {
        db = freshDb();
        addNote(db, "ongoing", { projectPath: PROJECT, content: "记得问问手腕还酸不酸" });
        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [{ category: "INTERACTION_EPISODE", kind: "session_dialogue", content: "早啊" }],
            openNotes: getOngoingNotes(db, PROJECT).map((n) => n.content),
        });
        expect(prompt).toContain("记得问问手腕还酸不酸");
    });

    test("applyReflectNoteActions refuses to close or fade an aftermath note", () => {
        const database = freshDb();
        const aftermath = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "昨晚冲你发火，事后心里还不踏实。",
            ongoingKind: "aftermath",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });
        expect(
            parseReflectNoteActions(
                `<notes><note action="close" match="发火" reason="已经说开"/></notes>`,
                "ongoing-interaction",
            ),
        ).toEqual([{ action: "close", match: "发火", reason: "已经说开" }]);

        applyReflectNoteActions(
            database,
            PROJECT,
            [{ action: "close", match: "发火", reason: "已经说开" }],
            { saveId: "save_a", totalDays: 5, learnings: [] },
        );
        const stillActive = getOngoingNotes(database, PROJECT, {
            status: "active",
            saveId: "save_a",
        }).find((note) => note.id === aftermath.id);
        expect(stillActive?.status).toBe("active");
        expect(stillActive?.stanceState).toBe("unresolved");
        expect(stillActive?.invalidAtDay).toBeNull();
        expect(stillActive?.invalidationReason).toBeNull();
        expect(
            getOngoingNotes(database, PROJECT, {
                status: "dismissed",
                saveId: "save_a",
            }).find((note) => note.id === aftermath.id),
        ).toBeUndefined();
    });

    test("applyReflectNoteActions refuses to close a player_locked personal_thought", () => {
        const database = freshDb();
        const locked = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "记得明天问问手腕还酸不酸。",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 5,
        });
        database.prepare("UPDATE notes SET player_locked = 1 WHERE id = ?").run(locked.id);

        applyReflectNoteActions(
            database,
            PROJECT,
            [{ action: "close", match: "手腕", reason: "reflect_close" }],
            { saveId: "save_a", totalDays: 5, learnings: [] },
        );
        const stillActive = getOngoingNotes(database, PROJECT, {
            status: "active",
            saveId: "save_a",
        }).find((note) => note.id === locked.id);
        expect(stillActive?.status).toBe("active");
        expect(stillActive?.invalidAtDay).toBeNull();
    });

test("applyReflectNoteActions closes a personal_thought with fulfilled invalidation anchored at totalDays", () => {
        const database = freshDb();
        const thought = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "下次下雨想端热姜茶。",
            ongoingKind: "personal_thought",
            saveId: "save_a",
            writtenAtTotalDays: 3,
        });
        applyReflectNoteActions(
            database,
            PROJECT,
            [{ action: "close", match: "姜茶", reason: "已经喝到了" }],
            { saveId: "save_a", totalDays: 6, learnings: [] },
        );
        const dismissed = getOngoingNotes(database, PROJECT, {
            status: "dismissed",
            saveId: "save_a",
        }).find((note) => note.id === thought.id);
        expect(dismissed?.status).toBe("dismissed");
        expect(dismissed?.invalidationReason).toBe("fulfilled");
        expect(dismissed?.invalidAtDay).toBe(6);
        expect(dismissed?.invalidationEvidence).toBe("已经喝到了");
        expect(dismissed?.stanceEvidence).toBeNull();
        expect(
            getOngoingNotes(database, PROJECT, { saveId: "save_a", currentTotalDays: 6 }).map(
                (note) => note.id,
            ),
        ).not.toContain(thought.id);
        expect(
            getOngoingNotes(database, PROJECT, { saveId: "save_a", currentTotalDays: 4 }).map(
                (note) => note.id,
            ),
        ).toContain(thought.id);
    });

    test("applyReflectNoteActions inherits GAMEBUDDY_SAVE_ID and GAMEBUDDY_TOTAL_DAYS when context is omitted", () => {
        const database = freshDb();
        const prevSaveId = process.env.GAMEBUDDY_SAVE_ID;
        const prevTotalDays = process.env.GAMEBUDDY_TOTAL_DAYS;
        process.env.GAMEBUDDY_SAVE_ID = "save_reflect_env";
        process.env.GAMEBUDDY_TOTAL_DAYS = "4";
        try {
            applyReflectNoteActions(
                database,
                PROJECT,
                [
                    {
                        action: "open",
                        content: "昨晚一起看海风吹得耳朵凉",
                        ongoingKind: "aftermath",
                    },
                ],
            );
        } finally {
            if (prevSaveId === undefined) delete process.env.GAMEBUDDY_SAVE_ID;
            else process.env.GAMEBUDDY_SAVE_ID = prevSaveId;
            if (prevTotalDays === undefined) delete process.env.GAMEBUDDY_TOTAL_DAYS;
            else process.env.GAMEBUDDY_TOTAL_DAYS = prevTotalDays;
        }
        const notes = getOngoingNotes(database, PROJECT, {
            saveId: "save_reflect_env",
            currentTotalDays: 4,
        });
        expect(notes).toHaveLength(1);
        expect(notes[0]?.ongoingKind).toBe("aftermath");
        expect(notes[0]?.saveId).toBe("save_reflect_env");
        expect(notes[0]?.writtenAtTotalDays).toBe(4);
        expect(
            getOngoingNotes(database, PROJECT, {
                saveId: "other_save",
                currentTotalDays: 4,
            }),
        ).toHaveLength(0);
    });

    test("reflect prompt carries already-kept ongoing-interaction memories even on follow-up runs", async () => {
        db = freshDb();
        insertMemory(db, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。",
        });
        db.prepare(
            `INSERT INTO task_schedule_state (project_path, task, last_run_at)
             VALUES (?, 'reflect', ?)`,
        ).run(PROJECT, Date.now() - 1_000);
        db.prepare(
            `INSERT INTO compartments
                (session_id, sequence, start_message, end_message, title, content, importance, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            "later-session",
            0,
            1,
            2,
            "Day 6 evening chat",
            "晚上一起坐着聊了会儿天。",
            50,
            Date.now(),
        );
        const prompts: string[] = [];
        const executor = createDreamTaskExecutor({
            client: reflectClient("<learnings></learnings>", prompts) as never,
            sessionDirectory: PROJECT,
            openOpenCodeDb: () => null,
            memoryDomain: "ongoing-interaction",
        });
        const outcome = await executor(
            { task: "reflect", schedule: "0 5 * * *", timeoutMinutes: 20 },
            {
                db,
                projectIdentity: PROJECT,
                holderId: "reflect-holder",
                leaseKey: leaseKeyFor("reflect", PROJECT),
            },
        );
        expect(outcome.status).toBe("completed");
        expect(prompts[0]).toContain("下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。");
    });

    test("runReflectTask deduplicates exact SEMANTIC_MEMORY duplicates and leaves paraphrases for explicit supersedes or native curate", async () => {
        const { outcome, db: database } = await runReflect({
            seed: "下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。",
            answer: `<learnings>
                <learning route="memory" category="SEMANTIC_MEMORY">下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。</learning>
                <learning route="memory" category="SEMANTIC_MEMORY">下雨天你不碰冰水，只泡一大杯热姜茶暖手，这个习惯我记着。</learning>
                <learning route="memory" category="SEMANTIC_MEMORY">下雨天你喜欢躲在农舍屋檐下听雨看书，不爱出门淋湿。</learning>
            </learnings>`,
        });
        expect(outcome.status).toBe("completed");
        const semantic = getMemoriesByProject(database, PROJECT)
            .filter((m) => m.category === "SEMANTIC_MEMORY")
            .map((m) => m.content);
        expect(semantic).toHaveLength(3);
        expect(semantic).toContain("下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。");
        expect(semantic).toContain("下雨天你不碰冰水，只泡一大杯热姜茶暖手，这个习惯我记着。");
        expect(semantic).toContain("下雨天你喜欢躲在农舍屋檐下听雨看书，不爱出门淋湿。");
    });

    test("applyReflectNoteActions blocks re-opening near-duplicate personal_thought after dismissal (89f5f56c replay)", () => {
        const database = freshDb();
        const first = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "真盼着下场雨，好凑近闻闻你那杯热姜茶的香气。",
            ongoingKind: "personal_thought",
            saveId: "447088730",
            writtenAtTotalDays: 5,
        });
        database.prepare("UPDATE notes SET status = 'dismissed' WHERE id = ?").run(first.id);

        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "总盼着下一场雨，好凑近闻闻你杯里那口热姜茶的香气。",
                    ongoingKind: "personal_thought",
                },
            ],
            { saveId: "447088730", totalDays: 7 },
        );
        expect(getOngoingNotes(database, PROJECT, { saveId: "447088730" })).toHaveLength(0);

        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "想趁晴天去河边捡两块顺眼的扁石头。",
                    ongoingKind: "personal_thought",
                },
            ],
            { saveId: "447088730", totalDays: 7 },
        );
        const active = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(active).toHaveLength(1);
        expect(active[0]?.content).toBe("想趁晴天去河边捡两块顺眼的扁石头。");
    });

    test("applyReflectNoteActions keeps an active operational note and bounds reflect from replacing it", () => {
        const database = freshDb();
        const active = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "今天记得把答应修的木箱带过去。",
            ongoingKind: "personal_thought",
            saveId: "447088730",
            writtenAtTotalDays: 5,
        });
        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "雨停后，总想着去河边把那块顺眼的扁石头捡回来。",
                    ongoingKind: "personal_thought",
                },
            ],
            { saveId: "447088730", totalDays: 6 },
        );
        const stillActive = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(stillActive.map((note) => note.id)).toEqual([active.id]);
        expect(stillActive[0]?.content).toBe("今天记得把答应修的木箱带过去。");
    });

    test("applyReflectNoteActions dedupes save-scoped notes when a later reflect pass has no save_id", () => {
        const database = freshDb();
        const first = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "你今晚心里堵得慌，话也少，我进屋时那份沉还压着，没敢多问。",
            ongoingKind: "aftermath",
            saveId: "447088730",
            writtenAtTotalDays: 5,
        });
        const thought = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "你进城那天要是真剩我一人在农场，我八成会在河边多坐一会儿。",
            ongoingKind: "personal_thought",
            saveId: "447088730",
            writtenAtTotalDays: 5,
        });
        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "你今晚那份堵我进屋时还压着，明天我打算先不多话，看你神色再说。",
                    ongoingKind: "aftermath",
                },
                {
                    action: "open",
                    content: "想着等木料凑够把厨房扩出来，下雨天就有灶台给你烧那壶热姜茶了。",
                    ongoingKind: "personal_thought",
                },
            ],
            { saveId: null, totalDays: 6 },
        );
        const active = getOngoingNotes(database, PROJECT, { status: "active" });
        expect(active.map((note) => note.id).sort()).toEqual([first.id, thought.id].sort());
    });

    test("areNearDuplicateStatements normalizes punctuation and spaces before comparing", async () => {
        const { areNearDuplicateStatements } = await import("./retrospective-learnings");
        expect(
            areNearDuplicateStatements(
                "下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。",
                "下雨天 你不喝冰水 只泡一大杯热姜茶暖手 这事我记下了",
            ),
        ).toBe(true);
        expect(
            areNearDuplicateStatements(
                "下雨天你不喝冰水，只泡一大杯热姜茶暖手，这事我记下了。",
                "傍晚收工后把晒干的草药按种类扎好，挂在屋檐下。",
            ),
        ).toBe(false);
    });

    test("parseReflectNoteActions and applyReflectNoteActions persist optional write-time cues into ongoing note surfaceCondition", () => {
        const database = freshDb();
        const parsed = parseReflectNoteActions(
            `<notes>
  <note action="open" kind="personal_thought" cues="下雨,雨天,姜茶">记着给你留口热的，真落雨就端上一杯热姜茶。</note>
</notes>`,
            "ongoing-interaction",
        );
        expect(parsed).toEqual([
            {
                action: "open",
                ongoingKind: "personal_thought",
                content: "记着给你留口热的，真落雨就端上一杯热姜茶。",
                cues: "下雨,雨天,姜茶",
            },
        ]);
        applyReflectNoteActions(database, PROJECT, parsed, { saveId: "447088730", totalDays: 5 });
        const stored = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(stored).toHaveLength(1);
        expect(stored[0]?.surfaceCondition).toBe("下雨,雨天,姜茶");
    });

    test("reflect state-delta supersedes prior contradicting SEMANTIC_MEMORY when supersedes matches and keeps prompt open-ended on cues", async () => {
        const database = freshDb();
        const { insertMemory, getMemoriesByProject } = await import("../memory/storage-memory");
        const { applyRetrospectiveLearnings, parseRetrospectiveLearnings } = await import("./retrospective-learnings");
        const { buildReflectPrompt } = await import("./task-prompts");

        const oldMem = insertMemory(database, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "你下雨天从不喝冰美式，只喜欢喝热美式。",
            sourceSessionId: "s-prev",
            sourceType: "dreamer",
            importance: 80,
        });
        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [{ category: "SEMANTIC_MEMORY", content: oldMem.content }],
        });
        expect(prompt).toContain("supersedes=");
        expect(prompt).toContain("Skip any fact already covered");
        expect(prompt).toContain("沙滩");

        const parsed = parseRetrospectiveLearnings(
            `<learnings>
  <learning route="memory" category="SEMANTIC_MEMORY" supersedes="喝热美式">现在改爱喝热姜茶，下雨天不碰美式和冰水。</learning>
</learnings>`,
            "ongoing-interaction",
        );
        expect(parsed[0]?.supersedes).toBe("喝热美式");
        const applyResult = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: parsed,
            userMemoryCollectionEnabled: false,
            source: "reflect",
            memoryDomain: "ongoing-interaction",
        });
        expect(applyResult.memoryWritten).toBe(1);
        const rows = getMemoriesByProject(database, PROJECT, ["active", "permanent", "archived"]);
        const prevRow = rows.find((row) => row.id === oldMem.id);
        const newRow = rows.find((row) => row.id !== oldMem.id);
        expect(prevRow?.status).toBe("archived");
        expect(prevRow?.supersededByMemoryId).toBe(newRow?.id ?? null);
        expect(newRow?.status).toBe("active");
    });

    test("reflect formats openNotes with metadata, normalizes cues, supports close+open and update in one pass, and applies notes on moduleRoute", async () => {
        const database = freshDb();
        const { updateNote } = await import("../storage-notes");
        const { runReflectTask } = await import("./reflect");

        const existing = addNote(database, "ongoing", {
            projectPath: PROJECT,
            content: "下次下雨想端热姜茶。",
            ongoingKind: "personal_thought",
            surfaceCondition: "下雨,雨天",
            saveId: "447088730",
        });

        // 1. parseReflectNoteActions normalizes/dedupes/caps cues and parses update.
        const parsed = parseReflectNoteActions(
            `<notes>
  <note action="update" match="${String(existing.id)}" cues="雨, 下雨, 雨天, 下雨, 小桶, 矿洞, 超长词条超过十六个字符应该被过滤掉, 钓鱼, 酒吧">下次下雨改泡热果茶试试。</note>
</notes>`,
            "ongoing-interaction",
        );
        expect(parsed).toEqual([
            {
                action: "update",
                match: String(existing.id),
                content: "下次下雨改泡热果茶试试。",
                cues: "下雨,雨天,小桶,矿洞,钓鱼",
            },
        ]);

        // 2. applyReflectNoteActions updates ongoing note surfaceCondition + content cleanly.
        applyReflectNoteActions(database, PROJECT, parsed, { saveId: "447088730", totalDays: 6 });
        const afterUpdate = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(afterUpdate[0]?.content).toBe("下次下雨改泡热果茶试试。");
        expect(afterUpdate[0]?.surfaceCondition).toBe("下雨,雨天,小桶,矿洞,钓鱼");

        // 3. Clearing cues with "none" works directly through updateNote on ongoing notes.
        const cleared = updateNote(
            database,
            existing.id,
            { surfaceCondition: null },
            { sessionId: "reflect", projectPath: PROJECT },
        );
        expect(cleared?.surfaceCondition).toBeNull();

        // 4. close + open same ongoingKind in the same pass succeeds.
        const replaceActions = parseReflectNoteActions(
            `<notes>
  <note action="close" match="热果茶"/>
  <note action="open" kind="personal_thought" cues="沙滩,海边">想找个傍晚去海边捡贝壳。</note>
</notes>`,
            "ongoing-interaction",
        );
        applyReflectNoteActions(database, PROJECT, replaceActions, { saveId: "447088730", totalDays: 7 });
        const activeAfterReplace = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(activeAfterReplace).toHaveLength(1);
        expect(activeAfterReplace[0]?.content).toBe("想找个傍晚去海边捡贝壳。");
        expect(activeAfterReplace[0]?.surfaceCondition).toBe("沙滩,海边");

        // 5. moduleRoute also sees rich openNotes metadata and runs applyReflectNoteActions.
        database
            .prepare(
                `INSERT INTO compartments
                    (session_id, sequence, start_message, end_message, title, content, importance, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run("mod-seed", 0, 1, 2, "傍晚小聊", "今天雨停后想找个傍晚去海边捡贝壳。", 50, Date.now());
        insertMemory(database, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "你喜欢雨天在屋里煮热汤。",
            sourceSessionId: "s-mod",
            sourceType: "historian",
            importance: 80,
        });
        let capturedPrompt = "";
        const moduleCalls: unknown[] = [];
        const { acquireLeaseWithAcquisition } = await import("./lease");
        const leaseAcquisition = acquireLeaseWithAcquisition(database, "h-mod", "k-mod");
        await runReflectTask({
            db: database,
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            parentSessionId: "parent-mod",
            sessionDirectory: "/repo/reflect",
            holderId: "h-mod",
            leaseKey: "k-mod",
            leaseAcquisition: leaseAcquisition ?? undefined,
            deadline: Date.now() + 30_000,
            moduleRoute: {
                moduleSessionId: "ms",
                moduleProjectRoot: "/repo/reflect",
                moduleCommandId: "cmd",
                moduleClient: {
                    call: async (req) => {
                        moduleCalls.push(req);
                        return {};
                    },
                },
            } as never,
            client: {
                backgroundSessionsAreHidden: true,
                session: {
                    list: mock(async () => ({ data: [] })),
                    create: mock(async () => ({ data: { id: "reflect-mod-child" } })),
                    prompt: mock(async (promptArgs: { body?: { parts?: Array<{ text?: string }> } }) => {
                        capturedPrompt = promptArgs.body?.parts?.[0]?.text ?? "";
                        return {};
                    }),
                    messages: mock(async () => ({
                        data: assistantMessages(
                            `<learnings></learnings>\n<notes>\n  <note action="close" match="贝壳"/>\n  <note action="open" kind="aftermath">今天看你忙完我也踏实了。</note>\n</notes>`,
                        ),
                    })),
                    delete: mock(async () => ({})),
                },
            } as never,
        });
        expect(capturedPrompt).toContain("cues=沙滩,海边");
        expect(capturedPrompt).toContain("voiced=no");
        expect(capturedPrompt).toContain("不要两边双写");
        const finalNotes = getOngoingNotes(database, PROJECT, { saveId: "447088730" });
        expect(finalNotes).toHaveLength(1);
        expect(finalNotes[0]?.ongoingKind).toBe("aftermath");
        expect(finalNotes[0]?.content).toBe("今天看你忙完我也踏实了。");
        expect(moduleCalls.length).toBeGreaterThanOrEqual(0);
    });

    test("buildReflectPrompt restricts aftermath to unresolved interpersonal carryover and forbids peaceful goodnight or chore summaries", () => {
        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [],
        });
        expect(prompt).toContain("unresolved interpersonal friction");
        expect(prompt).toContain("keep speaker/subject explicit");
        expect(prompt).toContain("coldness");
        expect(prompt).toContain("offense");
        expect(prompt).toContain("hurt feelings");
        expect(prompt).toContain("unresolved tension");
        expect(prompt).toContain("peaceful goodnight");
        expect(prompt).toContain("farm-chore");
        expect(prompt).toContain("SEMANTIC_MEMORY / INTERACTION_EPISODE");
        expect(prompt).toContain("when an interpersonal conflict, coldness, or offense happened, still keep a brief factual record");
    });

    test("buildReflectPrompt renders objective physical friction without inventing solutions or crow blame", () => {
        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [],
            frictionSummary: [
                "[作物减损] 第4天地里少了 2 株（乌鸦 1 · 不明 1）",
                "[动作阻塞] break_rock 卡住（stone_requires_upgrade）",
            ],
        });
        expect(prompt).toContain("Objective physical friction observed since last reflection");
        expect(prompt).toContain("[作物减损] 第4天地里少了 2 株（乌鸦 1 · 不明 1）");
        expect(prompt).toContain("stardew_look_up");
        expect(prompt).toContain("lostUnattributed");
    });

    test("runReflectTask wakes on unread physical friction with zero dialogue and writes scoped saveId/totalDays from noteContext", async () => {
        const database = freshDb();
        let capturedPrompt = "";
        const { acquireLeaseWithAcquisition } = await import("./lease");
        const { runReflectTask } = await import("./reflect");
        const leaseAcquisition = acquireLeaseWithAcquisition(database, "h-fric", "k-fric");
        await runReflectTask({
            db: database,
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            parentSessionId: "parent-fric",
            sessionDirectory: "/repo/reflect",
            holderId: "h-fric",
            leaseKey: "k-fric",
            leaseAcquisition: leaseAcquisition ?? undefined,
            deadline: Date.now() + 30_000,
            readReflectFrictionSummary: () => [
                "[作物减损] 第4天地里少了 2 株（乌鸦 1 · 不明 1）",
            ],
            resolveNoteContext: () => ({ saveId: "save_step4_99", totalDays: 4 }),
            client: {
                backgroundSessionsAreHidden: true,
                session: {
                    list: mock(async () => ({ data: [] })),
                    create: mock(async () => ({ data: { id: "reflect-fric-child" } })),
                    prompt: mock(async (promptArgs: { body?: { parts?: Array<{ text?: string }> } }) => {
                        capturedPrompt = promptArgs.body?.parts?.[0]?.text ?? "";
                        return {};
                    }),
                    messages: mock(async () => ({
                        data: assistantMessages(
                            `<learnings></learnings>\n<notes>\n  <note action="open" kind="personal_thought" cues="农场,作物,乌鸦">明天早上先看看地里少苗的事，再查查看有没有什么法子防着。</note>\n</notes>`,
                        ),
                    })),
                    delete: mock(async () => ({})),
                },
            } as never,
        });
        expect(capturedPrompt).toContain("[作物减损] 第4天地里少了 2 株（乌鸦 1 · 不明 1）");
        const scopedNotes = getOngoingNotes(database, PROJECT, {
            saveId: "save_step4_99",
            currentTotalDays: 4,
        });
        expect(scopedNotes).toHaveLength(1);
        expect(scopedNotes[0]?.saveId).toBe("save_step4_99");
        expect(scopedNotes[0]?.writtenAtTotalDays).toBe(4);
        expect(scopedNotes[0]?.surfaceCondition).toBe("农场,作物,乌鸦");
        expect(
            getOngoingNotes(database, PROJECT, { saveId: "other_save", currentTotalDays: 4 }),
        ).toHaveLength(0);
    });

    test("buildReflectPrompt renders worldExperienceSummary as a labeled read-only lived-game-experience section with grounded personal_thought rules", () => {
        const summary =
            "实况回执：成功 4 次，受阻 1 次；去过地点：鹈鹕镇；受阻记录：动作未完成：break_rock（stone_requires_upgrade）；最近2天地点：到访 鹈鹕镇；未到访 矿洞";
        const prompt = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [],
            worldExperienceSummary: summary,
        });
        expect(prompt).toContain("Yesterday's observed game experience (READ-ONLY factual record, not player dialogue and not memory)");
        expect(prompt).toContain("<lived-game-experience>");
        expect(prompt).toContain(summary);
        expect(prompt).toContain("</lived-game-experience>");
        expect(prompt).toContain("at most ONE grounded `personal_thought`");
        expect(prompt).toContain("real lived obstacle, unfinished curiosity, or unvisited place");
        expect(prompt).toContain("trigger=\"scene_bound\"");
        expect(prompt).toContain("trigger=\"follow_up\"");
        expect(prompt).toContain("never as player speech");
        expect(prompt).toContain("never as a todo checklist");
        expect(prompt).toContain("never invent facts");

        const withoutSummary = buildReflectPrompt({
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            memories: [],
        });
        expect(withoutSummary).not.toContain("<lived-game-experience>");
        expect(withoutSummary).not.toContain("Yesterday's observed game experience");
        expect(withoutSummary).not.toContain("real lived obstacle, unfinished curiosity, or unvisited place");
    });

    test("runReflectTask wakes on worldExperienceSummary with zero dialogue, memories, or friction and forwards it read-only", async () => {
        const database = freshDb();
        let capturedPrompt = "";
        const { acquireLeaseWithAcquisition } = await import("./lease");
        const { runReflectTask } = await import("./reflect");
        const leaseAcquisition = acquireLeaseWithAcquisition(database, "h-lived", "k-lived");
        const summary =
            "实况回执：成功 2 次，受阻 1 次；去过地点：鹈鹕镇；非农场活动：与村民打交道；受阻记录：动作未完成：break_rock（stone_requires_upgrade）；最近2天地点：到访 鹈鹕镇；未到访 矿洞";
        const result = await runReflectTask({
            db: database,
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            parentSessionId: "parent-lived",
            sessionDirectory: "/repo/reflect",
            holderId: "h-lived",
            leaseKey: "k-lived",
            leaseAcquisition: leaseAcquisition ?? undefined,
            deadline: Date.now() + 30_000,
            worldExperienceSummary: summary,
            client: {
                backgroundSessionsAreHidden: true,
                session: {
                    list: mock(async () => ({ data: [] })),
                    create: mock(async () => ({ data: { id: "reflect-lived-child" } })),
                    prompt: mock(async (promptArgs: { body?: { parts?: Array<{ text?: string }> } }) => {
                        capturedPrompt = promptArgs.body?.parts?.[0]?.text ?? "";
                        return {};
                    }),
                    messages: mock(async () => ({ data: assistantMessages("<learnings></learnings>") })),
                    delete: mock(async () => ({})),
                },
            } as never,
        });
        expect(result.learnings).toBe(0);
        expect(capturedPrompt).toContain("<lived-game-experience>");
        expect(capturedPrompt).toContain(summary);
        expect(capturedPrompt).toContain("READ-ONLY factual record, not player dialogue and not memory");
        expect(capturedPrompt).toContain("at most ONE grounded `personal_thought`");
    });
});


describe("deterministic aftermath conflict episode projection", () => {
    test("opens an aftermath note and deterministically projects one marked INTERACTION_EPISODE when no conflict memory exists", () => {
        const database = freshDb();
        const result = applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
                    ongoingKind: "aftermath",
                },
            ],
            { saveId: "447088730", totalDays: 3, learnings: [] },
        );
        const opened = getOngoingNotes(database, PROJECT, { saveId: "447088730" })[0];
        expect(opened?.ongoingKind).toBe("aftermath");
        expect(opened?.stanceState).toBe("unresolved");
        expect(result.openedAftermathNotes.map((note) => note.id)).toEqual([opened!.id]);

        const episodes = getMemoriesByProject(database, PROJECT).filter(
            (memory) => memory.category === "INTERACTION_EPISODE",
        );
        expect(episodes).toHaveLength(1);
        expect(episodes[0]?.content).toContain(`[aftermath:#${String(opened!.id)}]`);
        expect(episodes[0]?.content).toContain("昨晚话赶话冲了你");
        expect(episodes[0]?.sourceType).toBe("dreamer");

        // A retry with the same actions must not open a second note or a second episode.
        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
                    ongoingKind: "aftermath",
                },
            ],
            { saveId: "447088730", totalDays: 3, learnings: [] },
        );
        const episodesAfterRetry = getMemoriesByProject(database, PROJECT).filter(
            (memory) => memory.category === "INTERACTION_EPISODE",
        );
        expect(episodesAfterRetry).toHaveLength(1);
    });

    test("does not project a fallback episode when learnings or active memories already carry the conflict", () => {
        const database = freshDb();
        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚雨里忙到太晚，今天早上话还有点懒得搭",
                    ongoingKind: "aftermath",
                },
            ],
            {
                saveId: "447088730",
                totalDays: 3,
                learnings: [
                    {
                        route: "memory",
                        category: "INTERACTION_EPISODE",
                        content: "昨晚忙到太晚，语气冲了点，彼此还没完全缓和。",
                    },
                ],
            },
        );
        expect(
            getMemoriesByProject(database, PROJECT).filter(
                (memory) => memory.category === "INTERACTION_EPISODE",
            ),
        ).toHaveLength(0);

        const seeded = freshDb();
        insertMemory(seeded, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "昨晚那场争执还留着不快。",
            sourceSessionId: "reflect",
            sourceType: "dreamer",
        });
        applyReflectNoteActions(
            seeded,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚又对你冷着脸，心里还没过去。",
                    ongoingKind: "aftermath",
                },
            ],
            { saveId: "447088730", totalDays: 3, learnings: [] },
        );
        expect(
            getMemoriesByProject(seeded, PROJECT).filter(
                (memory) => memory.category === "INTERACTION_EPISODE",
            ),
        ).toHaveLength(1);
    });

    test("ignores an unrelated INTERACTION_EPISODE memory and still projects the deterministic conflict fallback", () => {
        const database = freshDb();
        insertMemory(database, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "今天上午在农场给防风草浇水，又把鸡舍的门修好了。",
            sourceSessionId: "farm-chore",
            sourceType: "historian",
        });
        applyReflectNoteActions(
            database,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
                    ongoingKind: "aftermath",
                },
            ],
            {
                saveId: "447088730",
                totalDays: 3,
                learnings: [
                    {
                        route: "memory",
                        category: "INTERACTION_EPISODE",
                        content: "今天把农场西边的地翻完，顺手把水壶也灌满了。",
                    },
                ],
            },
        );
        const opened = getOngoingNotes(database, PROJECT, { saveId: "447088730" })[0];
        expect(opened?.ongoingKind).toBe("aftermath");
        const episodes = getMemoriesByProject(database, PROJECT).filter(
            (memory) => memory.category === "INTERACTION_EPISODE",
        );
        expect(episodes).toHaveLength(2);
        const fallback = episodes.find((memory) =>
            memory.content.includes(`[aftermath:#${String(opened!.id)}]`),
        );
        expect(fallback).toBeDefined();
        expect(fallback?.sourceType).toBe("dreamer");
    });

    test("suppresses duplicate projection when an INTERACTION_EPISODE shares conflict vocabulary or aftermath bigrams", () => {
        const seeded = freshDb();
        insertMemory(seeded, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "昨晚那场争执还留着不快。",
            sourceSessionId: "reflect",
            sourceType: "dreamer",
        });
        applyReflectNoteActions(
            seeded,
            PROJECT,
            [
                {
                    action: "open",
                    content: "昨晚又对你冷着脸，心里还没过去。",
                    ongoingKind: "aftermath",
                },
            ],
            { saveId: "447088730", totalDays: 3, learnings: [] },
        );
        expect(
            getMemoriesByProject(seeded, PROJECT).filter(
                (memory) => memory.category === "INTERACTION_EPISODE",
            ),
        ).toHaveLength(1);

        const bigramSeeded = freshDb();
        insertMemory(bigramSeeded, {
            projectPath: PROJECT,
            category: "INTERACTION_EPISODE",
            content: "厨房里那口汤锅打翻了，当时手忙脚乱。",
            sourceSessionId: "historian",
            sourceType: "historian",
        });
        applyReflectNoteActions(
            bigramSeeded,
            PROJECT,
            [
                {
                    action: "open",
                    content: "厨房里汤锅打翻的事还压在心里。",
                    ongoingKind: "aftermath",
                },
            ],
            { saveId: "447088730", totalDays: 3, learnings: [] },
        );
        expect(
            getMemoriesByProject(bigramSeeded, PROJECT).filter(
                (memory) => memory.category === "INTERACTION_EPISODE",
            ),
        ).toHaveLength(1);
    });

    test("moduleRoute writes the fallback INTERACTION_EPISODE through the module with an idempotent command id", async () => {
        const database = freshDb();
        database
            .prepare(
                `INSERT INTO compartments
                    (session_id, sequence, start_message, end_message, title, content, importance, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run("mod-proj-seed", 0, 1, 2, "冷掉的早晨", "昨晚冲你发了火，彼此还别扭着。", 50, Date.now());
        insertMemory(database, {
            projectPath: PROJECT,
            category: "SEMANTIC_MEMORY",
            content: "你喜欢雨天在屋里煮热汤。",
            sourceSessionId: "s-mod",
            sourceType: "historian",
            importance: 80,
        });
        const moduleCalls: Array<{ body?: { arguments?: Record<string, unknown> } }> = [];
        const { acquireLeaseWithAcquisition } = await import("./lease");
        const leaseAcquisition = acquireLeaseWithAcquisition(database, "h-proj", "k-proj");
        const { runReflectTask } = await import("./reflect");
        await runReflectTask({
            db: database,
            projectIdentity: PROJECT,
            memoryDomain: "ongoing-interaction",
            parentSessionId: "parent-proj",
            sessionDirectory: "/repo/reflect",
            holderId: "h-proj",
            leaseKey: "k-proj",
            leaseAcquisition: leaseAcquisition ?? undefined,
            deadline: Date.now() + 30_000,
            moduleRoute: {
                moduleSessionId: "ms",
                moduleProjectRoot: "/repo/reflect",
                moduleCommandId: "cmd-proj",
                moduleClient: {
                    call: async (req: { body?: { arguments?: Record<string, unknown> } }) => {
                        moduleCalls.push(req);
                        return {};
                    },
                },
            } as never,
            client: {
                backgroundSessionsAreHidden: true,
                session: {
                    list: mock(async () => ({ data: [] })),
                    create: mock(async () => ({ data: { id: "reflect-proj-child" } })),
                    prompt: mock(async () => ({})),
                    messages: mock(async () => ({
                        data: assistantMessages(
                            `<learnings></learnings>\n<notes>\n  <note action="open" kind="aftermath">昨晚冲你发火，事后心里还不踏实。</note>\n</notes>`,
                        ),
                    })),
                    delete: mock(async () => ({})),
                },
            } as never,
        });
        const opened = getOngoingNotes(database, PROJECT, { status: "active" }).find(
            (note) => note.ongoingKind === "aftermath",
        );
        expect(opened?.ongoingKind).toBe("aftermath");
        const episodeCall = moduleCalls.find(
            (call) =>
                call.body?.arguments?.category === "INTERACTION_EPISODE" &&
                typeof call.body?.arguments?.content === "string" &&
                call.body.arguments.content.includes(`[aftermath:#${String(opened!.id)}]`),
        );
        expect(episodeCall).toBeDefined();
        expect(episodeCall?.body?.arguments?.command_id).toBe(
            `cmd-proj:aftermath:${String(opened!.id)}`,
        );
    });

    test("embeds newly written reflect memories so they are immediately searchable by vector recall", async () => {
        const database = freshDb();
        const projectIdentity = `reflect-embed-${Date.now()}`;
        database
            .prepare(
                `INSERT INTO compartments
                    (session_id, sequence, start_message, end_message, title, content, importance, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run("embed-seed", 0, 1, 2, "细雨听窗", "下细雨时喜欢推开一条窗缝听屋檐滴水。", 50, Date.now());
        const registry = await import("../project-embedding-registry");
        registry._setTestProviderFactoryForProject((config) => ({
            modelId: String(config.model ?? "test"),
            initialize: async () => true,
            embed: async () => new Float32Array([0.1, 0.2, 0.3]),
            embedBatch: async (texts: string[]) =>
                texts.map(() => new Float32Array([0.1, 0.2, 0.3])),
            dispose: async () => {},
            isLoaded: () => true,
        }));
        registry.registerProjectEmbedding(
            database,
            projectIdentity,
            { provider: "local", model: "Xenova/bge-small-zh-v1.5" },
            { memoryEnabled: true, gitCommitEnabled: false },
            "/repo/reflect-embed",
        );
        try {
            const { acquireLeaseWithAcquisition } = await import("./lease");
            const leaseAcquisition = acquireLeaseWithAcquisition(database, "h-embed", "k-embed");
            const { runReflectTask } = await import("./reflect");
            const outcome = await runReflectTask({
                db: database,
                projectIdentity,
                memoryDomain: "ongoing-interaction",
                parentSessionId: "parent-embed",
                sessionDirectory: "/repo/reflect-embed",
                holderId: "h-embed",
                leaseKey: "k-embed",
                leaseAcquisition: leaseAcquisition ?? undefined,
                deadline: Date.now() + 30_000,
                client: {
                    backgroundSessionsAreHidden: true,
                    session: {
                        list: mock(async () => ({ data: [] })),
                        create: mock(async () => ({ data: { id: "reflect-embed-child" } })),
                        prompt: mock(async () => ({})),
                        messages: mock(async () => ({
                            data: assistantMessages(
                                `<learnings><learning route="memory" category="SEMANTIC_MEMORY">细雨天喜欢推开窗缝听屋檐滴水。</learning></learnings>`,
                            ),
                        })),
                        delete: mock(async () => ({})),
                    },
                } as never,
            });
            expect(outcome.memoryWritten).toBe(1);
            const embeddedCount = (
                database
                    .prepare("SELECT COUNT(*) AS n FROM memory_embeddings")
                    .get() as { n: number }
            ).n;
            expect(embeddedCount).toBe(1);
        } finally {
            registry._setTestProviderFactoryForProject(null);
        }
    });
});
