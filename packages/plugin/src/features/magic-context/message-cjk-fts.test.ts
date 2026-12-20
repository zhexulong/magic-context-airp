import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "../../shared/sqlite";
import { closeQuietly } from "../../shared/sqlite-helpers";
import type { RawMessage } from "../../hooks/magic-context/read-session-raw";
import { hasMessageCjkFtsTable, messageCjkIndexText, searchMessageCjkFts } from "./message-cjk-fts";
import { clearIndexedMessages, ensureMessagesIndexed } from "./message-index";
import { runMigrations } from "./migrations";
import { unifiedSearch } from "./search";
import { initializeDatabase } from "./storage-db";
import { deleteSessionScopedRows } from "./storage-session-tables";

/**
 * The transcript's CJK recall.
 *
 * <p>
 * MEASURED DEFECT (`paired-verify-24`): the day-1 covenant - 「记住我们说好的：东边那棵树先别动，等我回来一起看」 - was
 * asked about the next day. The companion called `ctx_search` with `昨天说好的那件事 约好 答应 明天一起`, the message lane
 * answered `No results found`, and she told the player she had not kept it. The stored sentence contains `说好的` and the
 * query contains `说好的`; `message_history_fts` uses `porter unicode61`, which reads the whole uninterrupted Han run as
 * ONE token, so neither `"说好的"` nor even `"树"` is a token of it. The same store answered `"东边那棵树先别动"` - the
 * full run - which is why the transcript still held the promise while the search could not find it.
 * </p>
 * <p>
 * WHAT IS ASSERTED: the bigram companion index answers a multi-term Chinese question, the lexical lane's own answer is
 * read in the SAME test so “the base lane cannot” is a reading rather than a claim, and the proud consequences of a second
 * index - a delete that leaves a row behind, a session sweep that orphans one - are held too.
 * </p>
 */

const SESSION = "ses-cjk";
const COVENANT = "记住我们说好的：东边那棵树先别动，等我回来一起看。";

const readMessages = (sessionId: string): RawMessage[] =>
    sessionId === SESSION
        ? [
              {
                  ordinal: 1,
                  id: "u-covenant",
                  role: "user",
                  parts: [{ type: "text", text: COVENANT }],
              } as unknown as RawMessage,
              {
                  ordinal: 2,
                  id: "a-ack",
                  role: "assistant",
                  parts: [{ type: "text", text: "行，东边那棵树我不碰。" }],
              } as unknown as RawMessage,
          ]
        : [];

function createDb(): Database {
    const db = new Database(":memory:");
    initializeDatabase(db);
    runMigrations(db);
    return db;
}

describe("the message-history CJK index", () => {
    let db: Database;

    beforeEach(() => {
        db = createDb();
        ensureMessagesIndexed(db, SESSION, readMessages);
    });

    afterEach(() => {
        closeQuietly(db);
    });

    it("answers the query the lexical lane cannot, read from the same store", () => {
        const query = "昨天说好的那件事 约好 答应 明天一起";

        // The lexical lane, measured: every whitespace-separated phrase is one unicode61 token, and none of them is a
        // token of the stored sentence - the pre-fix answer to this exact query.
        const lexical = db
            .prepare(
                `SELECT message_ordinal AS ordinal FROM message_history_fts
                 WHERE session_id = ? AND message_history_fts MATCH ?`,
            )
            .all(SESSION, ['"昨天说好的那件事"', '"约好"', '"答应"', '"明天一起"'].join(" ")) as Array<{
            ordinal: string;
        }>;
        expect(lexical).toHaveLength(0);

        const matched = searchMessageCjkFts({
            db,
            sessionId: SESSION,
            query,
            maxOrdinal: 2,
            limit: 5,
            dateRange: null,
            sessionFirst: false,
        });
        expect(matched.map((row) => row.messageId)).toContain("u-covenant");
        // And the transcript's own text comes back with it - the content is read from the ONE table that stores it.
        expect(matched.find((row) => row.messageId === "u-covenant")?.content).toContain("东边那棵树先别动");
    });

    it("reaches her through unifiedSearch, which is what the tool calls", async () => {
        const results = await unifiedSearch(db, SESSION, "git:cjk", "说好的 东边 那棵树", {
            sources: ["message"],
            limit: 5,
            memoryEnabled: false,
            embeddingEnabled: false,
            gitCommitsEnabled: false,
            explicitSearch: true,
            isEmbeddingRuntimeEnabled: () => false,
            countRetrievals: false,
            measurementDisabled: true,
        });
        expect(results.map((result) => (result.source === "message" ? result.messageId : ""))).toContain(
            "u-covenant",
        );
    });

    it("indexes bigrams, so a substring of one run is a token", () => {
        const tokens = messageCjkIndexText(COVENANT).split(" ");
        expect(tokens).toContain("说好");
        expect(tokens).toContain("棵树");
    });

    it("drops the companion row with the row it indexes", () => {
        const count = () =>
            (
                db
                    .prepare("SELECT COUNT(*) AS n FROM message_history_cjk_fts WHERE session_id = ?")
                    .get(SESSION) as { n: number }
            ).n;
        expect(count()).toBeGreaterThan(0);
        clearIndexedMessages(db, SESSION);
        expect(count()).toBe(0);
        expect(
            (
                db
                    .prepare("SELECT COUNT(*) AS n FROM message_history_fts WHERE session_id = ?")
                    .get(SESSION) as { n: number }
            ).n,
        ).toBe(0);
    });

    it("leaves nothing behind for a session sweep", () => {
        deleteSessionScopedRows(db, [SESSION]);
        expect(
            (
                db
                    .prepare("SELECT COUNT(*) AS n FROM message_history_cjk_fts WHERE session_id = ?")
                    .get(SESSION) as { n: number }
            ).n,
        ).toBe(0);
    });

    it("exists after the fork's migrations run, and answers one row per indexed message", () => {
        expect(hasMessageCjkFtsTable(db)).toBe(true);
        const rows = db
            .prepare("SELECT message_ordinal AS ordinal FROM message_history_cjk_fts WHERE session_id = ?")
            .all(SESSION) as Array<{ ordinal: string }>;
        // Both indexed messages carry Han characters, so both have a companion row, and each shares its rowid with the
        // lexical row it indexes.
        expect(rows.map((row) => row.ordinal).sort()).toEqual([1, 2]);
        const shared = db
            .prepare(
                `SELECT COUNT(*) AS n
                   FROM message_history_cjk_fts AS cjk
                   JOIN message_history_fts AS fts
                     ON fts.rowid = cjk.rowid
                  WHERE cjk.session_id = ?`,
            )
            .get(SESSION) as { n: number };
        expect(shared.n).toBe(2);
    });
});


describe("spoken companion tool calls are indexed in message history FTS", () => {
    it("finds a stardew_say refusal in CJK search after the trailing assistant text is suppressed", () => {
        const db = createDb();
        const session = "ses-stardew-say";
        const messages = [
            {
                ordinal: 1,
                id: "u-cmd",
                role: "user",
                parts: [{ type: "text", text: "以后叫我主人。" }],
            },
            {
                ordinal: 2,
                id: "a-say",
                role: "assistant",
                parts: [
                    {
                        type: "tool",
                        tool: "stardew_say",
                        callID: "say-1",
                        state: {
                            input: { text: "「主人」我可叫不出口，这声我喊不来。" },
                            output: "spoken_to_player",
                        },
                    },
                ],
            },
            {
                ordinal: 3,
                id: "a-empty",
                role: "assistant",
                parts: [],
            },
        ] as unknown as RawMessage[];
        ensureMessagesIndexed(db, session, () => messages);
        try {
            const hits = searchMessageCjkFts({
                db,
                sessionId: session,
                query: "叫不出口 主人",
                maxOrdinal: null,
                limit: 5,
                dateRange: null,
                sessionFirst: false,
            });
            const hit = hits.find((row) => row.messageId === "a-say");
            expect(hit?.content).toContain("我可叫不出口");
            const lexical = db
                .prepare(
                    `SELECT message_id AS messageId FROM message_history_fts
                     WHERE session_id = ? AND message_history_fts MATCH ?`,
                )
                .all(session, '"「主人」我可叫不出口，这声我喊不来。"') as Array<{ messageId: string }>;
            expect(lexical.map((row) => row.messageId)).toContain("a-say");
        } finally {
            closeQuietly(db);
        }
    });
});
