import type { Database, Statement as PreparedStatement } from "../../shared/sqlite";
import { extractDistinctiveCjkQueryTokens, tokenizeForCjkFts } from "./memory/storage-memory-fts";

/**
 * The message-history lane's CJK recall: a bigram companion index beside `message_history_fts`.
 *
 * <p>
 * `message_history_fts` uses `porter unicode61`, which reads one uninterrupted Han run as ONE token. Measured on a real
 * store (`paired-verify-24`): `"东边那棵树先别动"` matched the day-1 message, `"说好的"` matched nothing, and `"树"` matched
 * nothing - all three are substrings of that same sentence. The model searched `昨天说好的那件事 约好 答应 明天一起`,
 * got `No results found`, and answered that it had not kept it. `memories_cjk_fts` (migration 10_003) already solved this
 * shape for memories; this is the same treatment for the transcript, which is where a promise lives until a chapter or a
 * memory holds it.
 * </p>
 * <p>
 * ROWIDS ARE SHARED with `message_history_fts`, so one indexed message is one rowid on both sides: every existing delete
 * path names both tables with the predicate it already had, the content is read back from the ONE table that stores it,
 * and no second identity has to be kept in step. `message-index.ts` owns the writes and the deletes.
 * </p>
 */

const cjkTableCache = new WeakMap<Database, boolean>();
/** Whether this store carries the companion index (created by migration 10_004). */
export function hasMessageCjkFtsTable(db: Database): boolean {
    if (cjkTableCache.get(db) === true) return true;
    const exists = Boolean(
        db
            .prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_history_cjk_fts'",
            )
            .get(),
    );
    if (exists) cjkTableCache.set(db, true);
    return exists;
}

/** The indexed column's text for one message: overlapping CJK bigrams/trigrams plus ASCII words. */
export function messageCjkIndexText(content: string): string {
    return tokenizeForCjkFts(content);
}

const HRAN_CHARACTER = /\p{Script=Han}/u;

/** One raw match, in the shape the message lane already reads. */
export interface MessageCjkMatch {
    messageOrdinal: number;
    messageId: string;
    role: string;
    content: string;
}

interface CjkQueryArgs {
    db: Database;
    sessionId: string;
    query: string;
    /** Highest ordinal this search may return; `null` searches everything indexed. */
    maxOrdinal: number | null;
    limit: number;
    dateRange: Readonly<{ from: number; to: number }> | null;
    /** Whether the sidecar mapping covers this session (`withMessageFtsSessionFilter`'s answer). */
    sessionFirst: boolean;
}

const statementCache = new WeakMap<Database, Map<string, PreparedStatement>>();

function statementFor(args: CjkQueryArgs): PreparedStatement {
    let cached = statementCache.get(args.db);
    if (!cached) {
        cached = new Map();
        statementCache.set(args.db, cached);
    }
    const cutoffSql =
        args.maxOrdinal === null
            ? ""
            : " AND CAST(message_history_cjk_fts.message_ordinal AS INTEGER) <= ?";
    const joinSql =
        args.dateRange === null
            ? ""
            : ` JOIN message_fts_rowid_map AS map
                     ON map.session_id = message_history_cjk_fts.session_id
                    AND map.fts_rowid = message_history_cjk_fts.rowid`;
    const dateSql = args.dateRange === null ? "" : " AND map.message_time_ms BETWEEN ? AND ?";
    // The sidecar predicate is the base lane's, spelled for this table: it screens posting rowids before any UNINDEXED
    // column is read, and it is used only when the sidecar covers the whole session.
    const sessionSql = args.sessionFirst
        ? `+message_history_cjk_fts.rowid IN (SELECT fts_rowid FROM message_fts_rowid_map WHERE session_id = ?1) AND `
        : "";
    const key = `${String(args.sessionFirst)}:${args.maxOrdinal === null ? "all" : "cutoff"}:${args.dateRange === null ? "all-dates" : "dated"}`;
    let statement = cached.get(key);
    if (!statement) {
        statement = args.db.prepare(
            `SELECT message_history_fts.message_ordinal AS messageOrdinal,
                    message_history_fts.message_id AS messageId,
                    message_history_fts.role AS role,
                    message_history_fts.content AS content
               FROM message_history_cjk_fts
               JOIN message_history_fts
                 ON message_history_fts.rowid = message_history_cjk_fts.rowid${joinSql}
              WHERE ${sessionSql}message_history_cjk_fts.session_id = ?1
                AND message_history_cjk_fts MATCH ?${dateSql}${cutoffSql}
              ORDER BY bm25(message_history_cjk_fts),
                       CAST(message_history_cjk_fts.message_ordinal AS INTEGER) ASC
              LIMIT ?`,
        );
        cached.set(key, statement);
    }
    return statement;
}

/**
 * Rows the bigram index matches for a query, best first.
 *
 * The MATCH expression is an OR of the query's distinctive bigrams (the same extraction `memories_cjk_fts` uses):
 * requiring all of them would restore the base lane's problem for a long natural-language query, whose synonyms are
 * mostly absent from the stored text. Ordering is bm25, so the message that holds more of what was asked for ranks
 * first.
 */
export function searchMessageCjkFts(args: CjkQueryArgs): MessageCjkMatch[] {
    if (!hasMessageCjkFtsTable(args.db)) return [];
    // THIS LANE EXISTS FOR THE HRAN SCRIPT `unicode61` CANNOT TOKENIZE. A query with no Han character has no such problem,
    // and running it here would replace the base lane's AND semantics with an OR of its words: measured on this suite,
    // `users login` then matched a message that says only `login`, which is the recall widening no caller asked for.
    if (!HRAN_CHARACTER.test(args.query)) return [];
    const tokens = extractDistinctiveCjkQueryTokens(args.query);
    if (tokens.length === 0) return [];
    const match = tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
    const bindings: Array<string | number> = [args.sessionId, match];
    if (args.dateRange !== null) bindings.push(args.dateRange.from, args.dateRange.to);
    if (args.maxOrdinal !== null) bindings.push(args.maxOrdinal);
    bindings.push(Math.max(args.limit * 3, args.limit));
    try {
        return statementFor(args).all(...bindings) as MessageCjkMatch[];
    } catch {
        // A store whose companion index is missing or unreadable must not fail the whole search: the base lane's answer
        // is still an answer, and the missing recall is that index's own debt rather than a reason to refuse a search.
        return [];
    }
}
