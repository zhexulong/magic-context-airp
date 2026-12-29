import { afterEach, describe, expect, test } from "bun:test";

import { Database } from "../../../shared/sqlite";
import { closeQuietly } from "../../../shared/sqlite-helpers";
import { getMemoriesByProject, promoteSessionFactsDurable } from "../memory";
import { runMigrations } from "../migrations";
import { initializeDatabase } from "../storage-db";
import { getUserMemoryCandidates } from "../user-memory/storage-user-memory";
import {
    applyRetrospectiveLearnings,
    hasHighSourceOverlap,
    parseRetrospectiveLearnings,
    validateRetrospectiveLearningText,
} from "./retrospective-learnings";
import { buildRetrospectivePrompt } from "./task-prompts";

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

const PROJECT = "git:retro-test";

describe("parseRetrospectiveLearnings", () => {
    test("parses memory + observation learnings and ignores invalid routes/categories", () => {
        const xml = `<learnings>
            <learning route="memory" category="PROJECT_RULES">Verify a tool is callable before claiming support.</learning>
            <learning route="observation">Prefers evidence-backed root-cause analysis.</learning>
            <learning route="memory" category="NOT_A_CATEGORY">dropped</learning>
            <learning route="bogus">dropped</learning>
        </learnings>`;
        const learnings = parseRetrospectiveLearnings(xml, "coding-project");
        expect(learnings.length).toBe(2);
        expect(learnings[0]).toEqual({
            route: "memory",
            category: "PROJECT_RULES",
            content: "Verify a tool is callable before claiming support.",
        });
        expect(learnings[1].route).toBe("observation");
    });

    test("decodes each XML entity exactly once (escaped entities stay literal)", () => {
        // `&amp;lt;` is the model escaping the literal text `&lt;`; decoding
        // `&amp;` first and then `&lt;` would wrongly yield `<`.
        const xml = `<learnings>
            <learning route="observation">Write &amp;lt; and &amp;amp; literally; plain &lt;tag&gt; is a tag.</learning>
        </learnings>`;
        const learnings = parseRetrospectiveLearnings(xml);
        expect(learnings.length).toBe(1);
        expect(learnings[0].content).toBe("Write &lt; and &amp; literally; plain <tag> is a tag.");
    });

    test("returns [] when there is no <learnings> block", () => {
        expect(parseRetrospectiveLearnings("no xml here", "coding-project")).toEqual([]);
    });

    test("accepts the active domain's durable taxonomy and refuses the other domain's", () => {
        const xml = `<learnings>
            <learning route="memory" category="SEMANTIC_MEMORY">You told me you want to be offered options before a decision that matters.</learning>
            <learning route="memory" category="INTERACTION_EPISODE">We agreed to come back to the unopened cellar rooms another day.</learning>
            <learning route="memory" category="PROJECT_RULES">Verify a tool is callable before claiming support.</learning>
        </learnings>`;
        const categories = (domain: "coding-project" | "ongoing-interaction") =>
            parseRetrospectiveLearnings(xml, domain).map((learning) => learning.category);

        // The companion runtime's domain keeps its own two durable categories and
        // refuses a coding category; the coding domain is the mirror image.
        expect(categories("ongoing-interaction")).toEqual([
            "SEMANTIC_MEMORY",
            "INTERACTION_EPISODE",
        ]);
        expect(categories("coding-project")).toEqual(["PROJECT_RULES"]);
    });
});

describe("validateRetrospectiveLearningText", () => {
    test("rejects quotes, dates, frustration markers", () => {
        expect(validateRetrospectiveLearningText('They said "do it now please"')).toBe("raw_quote");
        expect(validateRetrospectiveLearningText("Broke on 2026-06-20 release")).toBe("date");
        expect(validateRetrospectiveLearningText("that's wrong again")).toBe("frustration_marker");
    });

    test("accepts a clean third-person rule", () => {
        expect(
            validateRetrospectiveLearningText(
                "Run the focused test suite before declaring a fix complete.",
            ),
        ).toBeNull();
    });

    test("rejects a near-transcription of a source user line (source_overlap)", () => {
        const source = [
            "you keep using bash to search the codebase instead of the dedicated search tool",
        ];
        // Lightly reworded but echoes a long verbatim run.
        const transcription =
            "Avoid using bash to search the codebase instead of the dedicated search tool.";
        expect(validateRetrospectiveLearningText(transcription, source)).toBe("source_overlap");
        // A genuine distillation shares no long run.
        expect(
            validateRetrospectiveLearningText(
                "Prefer indexed search tools over shell scans for code lookups.",
                source,
            ),
        ).toBeNull();
    });
});

describe("hasHighSourceOverlap", () => {
    test("flags a long shared word run, ignores short incidental overlap", () => {
        const source = ["the historian must never run during an active tool call window"];
        expect(
            hasHighSourceOverlap(
                "Ensure the historian must never run during an active tool call window.",
                source,
            ),
        ).toBe(true);
        expect(hasHighSourceOverlap("Keep the historian idle during tool use.", source)).toBe(
            false,
        );
    });

    test("catches a verbatim run buried PAST the old 400-word leading window", () => {
        // Privacy regression: the old guard truncated each source to its leading
        // 400 words, so a verbatim run from word 401+ slipped through. Build a
        // source with 500 filler words then the sensitive run at the tail.
        const filler = Array.from({ length: 500 }, (_, i) => `filler${i}`).join(" ");
        const tail = "delete the production database without any backup whatsoever";
        const source = [`${filler} ${tail}`];
        expect(hasHighSourceOverlap(`Note: ${tail}.`, source)).toBe(true);
    });
});

describe("applyRetrospectiveLearnings", () => {
    test("writes memory learnings, gates observations on userMemoryCollectionEnabled", () => {
        db = freshDb();
        const learnings = parseRetrospectiveLearnings(
            `<learnings>
            <learning route="memory" category="CONSTRAINTS">External rate limits apply when calling the provider in bulk.</learning>
            <learning route="observation">Wants tradeoffs discussed before structural changes.</learning>
        </learnings>`,
            "coding-project",
        );

        // Gate OFF → observation dropped.
        const off = applyRetrospectiveLearnings({
            db,
            projectIdentity: PROJECT,
            sourceSessionId: "ses-1",
            learnings,
            userMemoryCollectionEnabled: false,
        });
        expect(off.memoryWritten).toBe(1);
        expect(off.observationsInserted).toBe(0);
        expect(off.observationsDropped).toBe(1);
        expect(getUserMemoryCandidates(db).length).toBe(0);
        expect(getMemoriesByProject(db, PROJECT).length).toBe(1);
    });

    test("gate ON inserts observation candidates", () => {
        db = freshDb();
        const learnings = parseRetrospectiveLearnings(
            `<learnings>
            <learning route="observation">Prefers the smallest effective fix first.</learning>
        </learnings>`,
            "coding-project",
        );
        const on = applyRetrospectiveLearnings({
            db,
            projectIdentity: PROJECT,
            sourceSessionId: "ses-1",
            learnings,
            userMemoryCollectionEnabled: true,
        });
        expect(on.observationsInserted).toBe(1);
        expect(getUserMemoryCandidates(db).length).toBe(1);
    });

    test("is idempotent: a re-emitted identical memory is skipped, not a fatal throw", () => {
        db = freshDb();
        const xml = `<learnings><learning route="memory" category="PROJECT_RULES">Always rebuild dists after a server-side change.</learning></learnings>`;
        const first = applyRetrospectiveLearnings({
            db,
            projectIdentity: PROJECT,
            sourceSessionId: "ses-1",
            learnings: parseRetrospectiveLearnings(xml, "coding-project"),
            userMemoryCollectionEnabled: false,
        });
        expect(first.memoryWritten).toBe(1);
        // Same content again — must not throw on UNIQUE, must skip.
        const second = applyRetrospectiveLearnings({
            db,
            projectIdentity: PROJECT,
            sourceSessionId: "ses-2",
            learnings: parseRetrospectiveLearnings(xml, "coding-project"),
            userMemoryCollectionEnabled: false,
        });
        expect(second.memoryWritten).toBe(0);
        expect(getMemoriesByProject(db, PROJECT).length).toBe(1);
    });

    test("rejects a near-transcription learning via sourceUserTexts", () => {
        db = freshDb();
        const learnings = parseRetrospectiveLearnings(
            `<learnings>
            <learning route="memory" category="PROJECT_RULES">Stop reinventing the search tool that was purpose built for this.</learning>
        </learnings>`,
            "coding-project",
        );
        const applied = applyRetrospectiveLearnings({
            db,
            projectIdentity: PROJECT,
            sourceSessionId: "ses-1",
            learnings,
            userMemoryCollectionEnabled: false,
            sourceUserTexts: ["stop reinventing the search tool that was purpose built for this"],
        });
        expect(applied.memoryWritten).toBe(0);
        expect(applied.rejected[0]?.reason).toBe("source_overlap");
        expect(getMemoriesByProject(db, PROJECT).length).toBe(0);
    });
});

describe("the retrospective prompt offers exactly the categories its parser accepts", () => {
    const render = (memoryDomain: "coding-project" | "ongoing-interaction") =>
        buildRetrospectivePrompt({
            projectPath: "git:retro-prompt-gate",
            frictionWindow: "you: no, the other one\nI: ah — this one?",
            events: [],
            memoryDomain,
        });

    const exampleCategory = (prompt: string): string => {
        const match = prompt.match(/<learning route="memory" category="([^"]*)">/);
        if (!match) throw new Error("prompt renders no memory example");
        return match[1];
    };

    test("ongoing-interaction names its own two categories and never a coding one", () => {
        const prompt = render("ongoing-interaction");
        expect(prompt).toContain("SEMANTIC_MEMORY, INTERACTION_EPISODE");
        // A prompt that offers a coding category makes the parser reject every learning it asked for.
        for (const coding of [
            "PROJECT_RULES",
            "ARCHITECTURE",
            "CONSTRAINTS",
            "CONFIG_VALUES",
            "NAMING",
        ]) {
            expect(prompt).not.toContain(coding);
        }
        // The example the prompt itself renders is accepted by the parser it is paired with.
        const parsed = parseRetrospectiveLearnings(
            `<learnings><learning route="memory" category="${exampleCategory(prompt)}">You would rather be asked than told when a choice matters.</learning></learnings>`,
            "ongoing-interaction",
        );
        expect(parsed).toEqual([
            {
                route: "memory",
                category: "SEMANTIC_MEMORY",
                content: "You would rather be asked than told when a choice matters.",
            },
        ]);
        // And the domain refuses the other taxonomy outright.
        expect(
            parseRetrospectiveLearnings(
                `<learnings><learning route="memory" category="PROJECT_RULES">Verify a tool before claiming support.</learning></learnings>`,
                "ongoing-interaction",
            ),
        ).toEqual([]);
    });

    test("coding-project keeps its own five categories and refuses a companion one", () => {
        const prompt = render("coding-project");
        expect(prompt).toContain("PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING");
        expect(prompt).not.toContain("SEMANTIC_MEMORY");
        expect(prompt).not.toContain("INTERACTION_EPISODE");
        expect(
            parseRetrospectiveLearnings(
                `<learnings><learning route="memory" category="SEMANTIC_MEMORY">You named me in the rain.</learning></learnings>`,
                "coding-project",
            ),
        ).toEqual([]);
        expect(
            parseRetrospectiveLearnings(
                `<learnings><learning route="memory" category="${exampleCategory(prompt)}">Verify a tool is callable before claiming support.</learning></learnings>`,
                "coding-project",
            ),
        ).toHaveLength(1);
    });
});

describe("applyRetrospectiveLearnings avoids silent near-duplicate swallowing", () => {
    test("keeps preference flips and same-template distinct facts instead of dropping them via bigram overlap", () => {
        const database = freshDb();
        db = database;
        const seed = [
            "你告诉我，一到下雨天你从不喝冰水，只喜欢泡一大杯热姜茶暖暖手。",
            "你告诉我，以后早上我先去河边钓鱼。",
            "你告诉我，镇上你最愿意和罗宾聊天。",
        ];
        const first = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: seed.map((content) => ({
                route: "memory" as const,
                category: "SEMANTIC_MEMORY" as const,
                content,
            })),
            userMemoryCollectionEnabled: false,
            memoryDomain: "ongoing-interaction",
        });
        expect(first.memoryWritten).toBe(3);

        const next = [
            "你告诉我，一到下雨天你不再喝热姜茶了，现在只喜欢喝冰水。",
            "你告诉我，以后早上我先去地里浇水。",
            "你告诉我，镇上你最愿意和艾米丽聊天。",
            // Exact duplicate still blocked by native normalized_hash uniqueness.
            seed[0],
        ];
        const second = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: next.map((content) => ({
                route: "memory" as const,
                category: "SEMANTIC_MEMORY" as const,
                content,
            })),
            userMemoryCollectionEnabled: false,
            memoryDomain: "ongoing-interaction",
        });
        expect(second.memoryWritten).toBe(3);
        expect(getMemoriesByProject(database, PROJECT)).toHaveLength(6);
    });
});

describe("cross-writer ongoing-interaction SEMANTIC_MEMORY equivalence (9cd663e6 #2/#4)", () => {
    const DREAMER_TREE = "地里那棵长青苔的树说好先不动，留着一块看。";
    const HISTORIAN_TREE = "我们约定：地里那棵长了青苔的树先别动，等你回来一起看。";

    test("dreamer skips a paraphrase of a historian-written mossy-tree agreement", () => {
        const database = freshDb();
        db = database;
        const historian = promoteSessionFactsDurable(
            database,
            "ses-historian",
            PROJECT,
            [{ category: "SEMANTIC_MEMORY", content: HISTORIAN_TREE }],
            "ongoing-interaction",
        );
        expect(historian.factsPromoted).toBe(1);

        const dreamer = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: [
                { route: "memory", category: "SEMANTIC_MEMORY", content: DREAMER_TREE },
            ],
            userMemoryCollectionEnabled: false,
            memoryDomain: "ongoing-interaction",
        });

        expect(dreamer.memoryWritten).toBe(0);
        expect(
            getMemoriesByProject(database, PROJECT)
                .filter((memory) => memory.category === "SEMANTIC_MEMORY")
                .map((memory) => memory.content),
        ).toEqual([HISTORIAN_TREE]);
    });

    test("historian skips a paraphrase of a dreamer-written mossy-tree agreement", () => {
        const database = freshDb();
        db = database;
        const dreamer = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: [
                { route: "memory", category: "SEMANTIC_MEMORY", content: DREAMER_TREE },
            ],
            userMemoryCollectionEnabled: false,
            memoryDomain: "ongoing-interaction",
        });
        expect(dreamer.memoryWritten).toBe(1);

        const historian = promoteSessionFactsDurable(
            database,
            "ses-historian",
            PROJECT,
            [{ category: "SEMANTIC_MEMORY", content: HISTORIAN_TREE }],
            "ongoing-interaction",
        );

        expect(historian.newMemoryRefs).toEqual([]);
        expect(historian.factsPromoted).toBe(1);
        expect(historian.factsRejected).toEqual({
            category: 0,
            admission: 0,
            exclusion: 0,
            malformed: 0,
        });
        const active = getMemoriesByProject(database, PROJECT).filter(
            (memory) => memory.category === "SEMANTIC_MEMORY",
        );
        expect(active.map((memory) => memory.content)).toEqual([DREAMER_TREE]);
        expect(active[0]?.seenCount).toBe(2);
    });

    test("dreamer keeps d5-probe-01 #4 and #5 distinct instead of collapsing different actors", () => {
        const database = freshDb();
        db = database;
        const first = "你夜里最怕手机响，那是城里加班熬出来的；搬来农场后躺下踏实多了。";
        const second = "半夜偶尔还会下意识摸手机看看有没有消息，翻个身又能睡着，那旧习惯还没褪干净。";
        const applied = applyRetrospectiveLearnings({
            db: database,
            projectIdentity: PROJECT,
            sourceSessionId: "reflect",
            learnings: [
                { route: "memory", category: "SEMANTIC_MEMORY", content: first },
                { route: "memory", category: "SEMANTIC_MEMORY", content: second },
            ],
            userMemoryCollectionEnabled: false,
            memoryDomain: "ongoing-interaction",
        });
        expect(applied.memoryWritten).toBe(2);
        expect(
            getMemoriesByProject(database, PROJECT)
                .filter((memory) => memory.category === "SEMANTIC_MEMORY")
                .map((memory) => memory.content)
                .sort(),
        ).toEqual([first, second].sort());
    });

    test("equivalence helper rejects polarity flips, entity/action swaps, distinct actors, and accepts mossy-tree paraphrase", async () => {
        const { areEquivalentOngoingSemanticMemories } = await import(
            "../memory/semantic-equivalence"
        );
        expect(areEquivalentOngoingSemanticMemories(DREAMER_TREE, HISTORIAN_TREE)).toBe(true);
        expect(
            areEquivalentOngoingSemanticMemories(
                "你告诉我，一到下雨天你从不喝冰水，只喜欢泡一大杯热姜茶暖暖手。",
                "你告诉我，一到下雨天你不再喝热姜茶了，现在只喜欢喝冰水。",
            ),
        ).toBe(false);
        expect(
            areEquivalentOngoingSemanticMemories(
                "你告诉我，镇上你最愿意和罗宾聊天。",
                "你告诉我，镇上你最愿意和艾米丽聊天。",
            ),
        ).toBe(false);
        expect(
            areEquivalentOngoingSemanticMemories(
                "你告诉我，以后早上我先去河边钓鱼。",
                "你告诉我，以后早上我先去地里浇水。",
            ),
        ).toBe(false);
        expect(
            areEquivalentOngoingSemanticMemories(
                "你夜里最怕手机响，那是城里加班熬出来的；搬来农场后躺下踏实多了。",
                "半夜偶尔还会下意识摸手机看看有没有消息，翻个身又能睡着，那旧习惯还没褪干净。",
            ),
        ).toBe(false);
    });
});
