import type { Database, Statement as PreparedStatement } from "../../../shared/sqlite";
import {
    buildWorkspaceMemorySqlFilter,
    getMemorySelectColumns,
    isMemoryRow,
    toMemory,
} from "./storage-memory";
import type { Memory } from "./types";

const DEFAULT_SEARCH_LIMIT = 10;
const searchStatements = new WeakMap<Database, PreparedStatement>();
const datedSearchStatements = new WeakMap<Database, PreparedStatement>();
const unionSearchStatements = new Map<number, WeakMap<Database, PreparedStatement>>();
const datedUnionSearchStatements = new Map<number, WeakMap<Database, PreparedStatement>>();

export interface MemorySearchDateRange {
    from: number;
    to: number;
}

function getSearchStatement(db: Database, dated = false): PreparedStatement {
    const statements = dated ? datedSearchStatements : searchStatements;
    let stmt = statements.get(db);
    if (!stmt) {
        stmt = db.prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid WHERE memories.project_path = ? AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?) AND COALESCE(memories.source_type, '') <> 'dreamer'${dated ? " AND memories.created_at BETWEEN ? AND ?" : ""} AND memories_fts MATCH ? ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
        );
        statements.set(db, stmt);
    }
    return stmt;
}

/**
 * Sanitize a user query for FTS5 MATCH syntax.
 *
 * FTS5 interprets characters like `-`, `:`, `*`, `(`, `)` as operators.
 * This wraps each whitespace-delimited token in double quotes so special
 * characters are treated as literal content rather than query syntax.
 */

function getUnionSearchStatement(db: Database, arity: number, dated = false): PreparedStatement {
    const statementRegistry = dated ? datedUnionSearchStatements : unionSearchStatements;
    let statements = statementRegistry.get(arity);
    if (!statements) {
        statements = new WeakMap<Database, PreparedStatement>();
        statementRegistry.set(arity, statements);
    }
    let stmt = statements.get(db);
    if (!stmt) {
        const placeholders = Array.from({ length: arity }, () => "?").join(", ");
        stmt = db.prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid WHERE memories.project_path IN (${placeholders}) AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${dated ? " AND memories.created_at BETWEEN ? AND ?" : ""} AND memories_fts MATCH ? ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
        );
        statements.set(db, stmt);
    }
    return stmt;
}

function uniqueProjectPaths(projectPaths: readonly string[]): string[] {
    return [...new Set(projectPaths.filter((path) => path.length > 0))];
}

export function relaxedFtsQuery(query: string): string {
    const tokens = [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])]
        .filter((token) => token.length > 2 || /\d/.test(token))
        .slice(0, 16);
    return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
}

export function sanitizeFtsQuery(query: string): string {
    // FTS5 rejects a NUL byte inside a quoted string ("unterminated string"),
    // so treat it as a word break like any other separator.
    const tokens = query
        .replaceAll("\0", " ")
        .split(/\s+/)
        .filter((token) => token.length > 0);
    if (tokens.length === 0) return "";

    return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" ");
}

const CJK_CHAR_REGEX = /\p{Script=Han}/u;
const CJK_RUN_REGEX = /\p{Script=Han}+/gu;
const ASCII_WORD_REGEX = /[A-Za-z0-9_]{2,}/gu;
const CJK_STOP_BIGRAMS = new Set([
    "今天",
    "现在",
    "这里",
    "那里",
    "那边",
    "这边",
    "我们",
    "你们",
    "他们",
    "什么",
    "怎么",
    "可以",
    "好的",
    "因为",
    "所以",
    "一个",
    "一下",
    "农场",
    "牧场",
    "箱子",
    "工具",
]);

const cjkFtsTableCache = new WeakMap<Database, boolean>();

export function hasMemoryCjkFtsTable(db: Database): boolean {
    const cached = cjkFtsTableCache.get(db);
    if (cached === true) return true;
    const exists = Boolean(
        db
            .prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_cjk_fts'",
            )
            .get(),
    );
    if (exists) cjkFtsTableCache.set(db, true);
    return exists;
}

/** Tokenize text into ASCII terms plus overlapping CJK bigrams/trigrams for FTS5 indexing. */
export function tokenizeForCjkFts(text: string): string {
    const tokens = new Set<string>();
    for (const match of text.match(CJK_RUN_REGEX) ?? []) {
        if (match.length === 1) {
            tokens.add(match);
            continue;
        }
        for (let i = 0; i <= match.length - 2; i += 1) {
            tokens.add(match.slice(i, i + 2));
            if (i <= match.length - 3) tokens.add(match.slice(i, i + 3));
        }
    }
    for (const ascii of text.match(ASCII_WORD_REGEX) ?? []) {
        tokens.add(ascii.toLowerCase());
    }
    return [...tokens].join(" ");
}

export function extractDistinctiveCjkQueryTokens(query: string): string[] {
    const tokens: string[] = [];
    const seen = new Set<string>();
    for (const run of query.match(CJK_RUN_REGEX) ?? []) {
        for (let i = 0; i <= run.length - 2; i += 1) {
            const bigram = run.slice(i, i + 2);
            if (CJK_STOP_BIGRAMS.has(bigram) || seen.has(bigram)) continue;
            seen.add(bigram);
            tokens.push(bigram);
        }
    }
    for (const ascii of query.match(ASCII_WORD_REGEX) ?? []) {
        const lower = ascii.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        tokens.push(lower);
    }
    return tokens.slice(0, 16);
}

export function syncMemoryCjkFtsRow(
    db: Database,
    memoryId: number,
    content: string,
    category: string,
): void {
    if (!hasMemoryCjkFtsTable(db)) return;
    const tokens = tokenizeForCjkFts(content);
    db.prepare("DELETE FROM memories_cjk_fts WHERE rowid = ?").run(memoryId);
    if (tokens.length > 0) {
        db.prepare(
            "INSERT INTO memories_cjk_fts(rowid, content_tokens, category) VALUES (?, ?, ?)",
        ).run(memoryId, tokens, category);
    }
}

export function deleteMemoryCjkFtsRow(db: Database, memoryId: number): void {
    if (!hasMemoryCjkFtsTable(db)) return;
    db.prepare("DELETE FROM memories_cjk_fts WHERE rowid = ?").run(memoryId);
}

function scoreCjkTokenOverlap(content: string, queryTokens: readonly string[]): number {
    const lower = content.toLowerCase();
    let hits = 0;
    for (const token of queryTokens) {
        if (lower.includes(token)) hits += 1;
    }
    return hits;
}

function searchMemoriesCjkFts(
    db: Database,
    projectPaths: readonly string[],
    query: string,
    limit: number,
    dateRange: MemorySearchDateRange | null,
    sharingFilter?: { active: boolean; clause: string; params: readonly (string | number)[] },
): Memory[] {
    if (!hasMemoryCjkFtsTable(db) || projectPaths.length === 0 || limit <= 0) {
        return [];
    }
    const queryTokens = extractDistinctiveCjkQueryTokens(query);
    if (queryTokens.length === 0) return [];
    const matchExpr = queryTokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
    const placeholders = projectPaths.map(() => "?").join(", ");
    const extraClause = sharingFilter?.active ? sharingFilter.clause : "";
    const extraParams = sharingFilter?.active ? sharingFilter.params : [];
    const rows = db
        .prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories_cjk_fts INNER JOIN memories ON memories.id = memories_cjk_fts.rowid WHERE memories.project_path IN (${placeholders}) AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${dateRange === null ? "" : " AND memories.created_at BETWEEN ? AND ?"} AND memories_cjk_fts MATCH ?${extraClause} ORDER BY bm25(memories_cjk_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
        )
        .all(
            ...projectPaths,
            Date.now(),
            ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
            matchExpr,
            ...extraParams,
            Math.max(limit * 3, limit),
        )
        .filter(isMemoryRow)
        .map(toMemory);

    const minHits = queryTokens.length >= 4 ? 2 : 1;
    return rows
        .map((memory) => ({
            memory,
            hits: scoreCjkTokenOverlap(memory.content, queryTokens),
        }))
        .filter((entry) => entry.hits >= minHits)
        .sort(
            (left, right) =>
                right.hits - left.hits || right.memory.updatedAt - left.memory.updatedAt,
        )
        .slice(0, limit)
        .map((entry) => entry.memory);
}

function mergeMemoryMatches(
    primary: readonly Memory[],
    secondary: readonly Memory[],
    limit: number,
): Memory[] {
    if (secondary.length === 0) return primary.slice(0, limit);
    const merged: Memory[] = [];
    const seen = new Set<number>();
    for (const memory of [...primary, ...secondary]) {
        if (seen.has(memory.id)) continue;
        seen.add(memory.id);
        merged.push(memory);
        if (merged.length >= limit) break;
    }
    return merged;
}

export function searchMemoriesFTS(
    db: Database,
    projectPath: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
    dateRange: MemorySearchDateRange | null = null,
): Memory[] {
    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0 || limit <= 0) {
        return [];
    }

    const sanitized = sanitizeFtsQuery(trimmedQuery);
    if (sanitized.length === 0) {
        return [];
    }

    let rows = getSearchStatement(db, dateRange !== null)
        .all(
            projectPath,
            Date.now(),
            ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
            sanitized,
            limit,
        )
        .filter(isMemoryRow);
    if (rows.length === 0) {
        const relaxed = relaxedFtsQuery(trimmedQuery);
        if (relaxed)
            rows = getSearchStatement(db, dateRange !== null)
                .all(
                    projectPath,
                    Date.now(),
                    ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
                    relaxed,
                    limit,
                )
                .filter(isMemoryRow);
    }

    const ftsMemories = rows.map(toMemory);
    if (CJK_CHAR_REGEX.test(trimmedQuery)) {
        const cjkMemories = searchMemoriesCjkFts(db, [projectPath], trimmedQuery, limit, dateRange);
        return mergeMemoryMatches(cjkMemories, ftsMemories, limit);
    }

    return ftsMemories;
}

/**
 * ONE SCENE CUE'S OWN READING OF THE POOL: the strict match, and the pool statistics that decide whether the cue is a
 * scene's noun or background noise.
 *
 * <p>
 * THE STATISTICS BELONG HERE, beside the two searches that read the same pool, because a caller that counted documents
 * itself would be a second authority for the pool's own size. `documentRatio` is what replaces a hand-kept stop-word list
 * (`design/architecture/tacit-cooperation-and-scene-memory-recall.md` §2.2): a word that most of the pool already says
 * cannot distinguish one scene from another, whatever language it is in, and no table has to know that `工作台` is
 * generic while `星辰浆果` is not.
 * </p>
 *
 * <p>
 * WHAT `rank` AND `idf` ARE, AND WHY BOTH. `rank` is `-bm25()` of this memory for the cue's own term, so larger is a better
 * match (FTS5's function is negative and ordered ascending). `idf` is the weight of ONE term in this pool, in FTS5's own
 * formula - `ln((N - df + 0.5) / (df + 0.5))`, floored at the `1e-6` FTS5 substitutes for a non-positive weight - because a
 * caller comparing `rank` to a constant would be comparing it to a number the corpus size decides, while
 * `rank / termCount / idf` is BM25's own saturation factor: `1` for a document of average length that says the term once,
 * higher for a repetition and lower for a mention inside a long text.
 * </p>
 */
export interface MemoryCueRecall {
    /** The cue that found this memory, verbatim from the scene line. */
    cue: string;
    memory: Memory;
    /** `-bm25(<index>)` of this memory for the cue's own term: larger is a better match. */
    rank: number;
    /** `ln((N - df + 0.5) / (df + 0.5))`: the pool's weight for one term that `df` of `N` documents hold. */
    idf: number;
    /** How many terms one cue is: a Han noun is its bigrams, an ASCII word is itself. */
    termCount: number;
    /** `df / N`: the share of the pool's documents that hold the cue's term. */
    documentRatio: number;
    /** `N`: the admitted memories the statistics were taken over. */
    documentCount: number;
    /** `df`: how many of those `N` hold the cue's term. */
    documentFrequency: number;
    /** `df / N` scoped to `targetCategories` when supplied, otherwise equal to `documentRatio`. */
    targetDocumentRatio: number;
    /** Admitted memories inside `targetCategories` (or the whole pool when omitted). */
    targetDocumentCount: number;
    /** How many of `targetDocumentCount` hold the cue's term. */
    targetDocumentFrequency: number;
}

/** The index a cue's term is matched against: the bigram companion when the cue carries Han script, else the base lane. */
type CueTermIndex = "memories_fts" | "memories_cjk_fts";

/** FTS5's own floor for a BM25 term weight that would otherwise be zero or negative (`fts5_aux.c`). */
const FTS5_MIN_IDF = 1e-6;

const CUE_HAN_RUN = /\p{Script=Han}+/gu;
const CUE_ASCII_WORD = /[A-Za-z0-9_]{2,}/gu;

/**
 * The strict MATCH expression for one cue, and the index that can hold it.
 *
 * <p>
 * NO RELAXATION AND NO `OR`. `relaxedFtsQuery` widens a query until something matches, which is right for a hint about a
 * natural-language question and wrong for a noun: a cue that matched a memory holding half of its characters is a scene
 * that says she has a strawberry when she has a starfruit. Every token below is quoted, and the tokens of one cue are
 * CONJOINED - FTS5's default operator - so the document must hold all of them.
 * </p>
 *
 * <p>
 * WHY A HAN CUE IS ITS OWN BIGRAMS. `memories_cjk_fts` indexes `tokenizeForCjkFts`'s overlapping bigrams/trigrams because
 * `porter unicode61` reads an uninterrupted Han run as ONE token (§3 of the same design, migration 10_003), so a cue of
 * four characters is not a token that index can hold. Its bigrams are: `星辰浆果` is the conjunction `星辰` `辰浆` `浆果`, which
 * is what "this memory says this noun" means on an index built that way. The ASCII half is lowercased because the porter
 * tokenizer lowercases what it indexes.
 * </p>
 */
function cueTermMatch(
    db: Database,
    cue: string,
): { index: CueTermIndex; match: string; termCount: number } | null {
    if (CJK_CHAR_REGEX.test(cue) && hasMemoryCjkFtsTable(db)) {
        const tokens: string[] = [];
        for (const run of cue.match(CUE_HAN_RUN) ?? []) {
            if (run.length === 1) {
                tokens.push(run);
                continue;
            }
            for (let at = 0; at <= run.length - 2; at += 1) tokens.push(run.slice(at, at + 2));
        }
        for (const ascii of cue.match(CUE_ASCII_WORD) ?? []) tokens.push(ascii.toLowerCase());
        const unique = [...new Set(tokens)];
        if (unique.length === 0) return null;
        return {
            index: "memories_cjk_fts",
            match: unique.map((token) => `"${token.replace(/"/g, '""')}"`).join(" "),
            termCount: unique.length,
        };
    }
    const match = sanitizeFtsQuery(cue);
    if (match.length === 0) return null;
    return { index: "memories_fts", match, termCount: match.split(" ").length };
}

function categoryScopeSql(
    categories?: readonly string[],
    negate = false,
): { clause: string; params: readonly string[] } {
    if (categories === undefined || categories.length === 0) return { clause: "", params: [] };
    const placeholders = categories.map(() => "?").join(", ");
    return {
        clause: negate
            ? ` AND memories.category NOT IN (${placeholders})`
            : ` AND memories.category IN (${placeholders})`,
        params: categories,
    };
}

/** The pool's size: the same admitted rows both searches read, so `df / N` is a share of one population. */
function poolDocumentCount(
    db: Database,
    projectPath: string,
    categories?: readonly string[],
): number {
    const scope = categoryScopeSql(categories);
    const row = db
        .prepare(
            `SELECT COUNT(*) AS total FROM memories WHERE project_path = ? AND status IN ('active', 'permanent') AND (expires_at IS NULL OR expires_at > ?)${scope.clause}`,
        )
        .get(projectPath, Date.now(), ...scope.params) as { total?: unknown } | undefined;
    const total = row?.total;
    if (typeof total === "number") return total;
    return typeof total === "bigint" ? Number(total) : 0;
}

/** How many of the pool's documents hold one cue's term. */
function poolDocumentFrequency(
    db: Database,
    projectPath: string,
    term: { index: CueTermIndex; match: string },
    categories?: readonly string[],
): number {
    const scope = categoryScopeSql(categories);
    const row = db
        .prepare(
            `SELECT COUNT(*) AS total FROM ${term.index} INNER JOIN memories ON memories.id = ${term.index}.rowid WHERE memories.project_path = ? AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${scope.clause} AND ${term.index} MATCH ?`,
        )
        .get(projectPath, Date.now(), ...scope.params, term.match) as
        | { total?: unknown }
        | undefined;
    const total = row?.total;
    if (typeof total === "number") return total;
    return typeof total === "bigint" ? Number(total) : 0;
}

/**
 * The memories one cue's strict term matches, best first.
 *
 * `LIMIT` is per cue rather than per call: one cue naming a noun a hundred memories mention must not spend the caller's
 * whole budget, and the caller decides which cues survive the statistics. When `targetCategories` is specified, matches
 * inside those categories are queried first so non-target episodic rows cannot crowd out target habits before scoring.
 */
function poolCueHits(
    db: Database,
    projectPath: string,
    term: { index: CueTermIndex; match: string },
    limit: number,
    targetCategories?: readonly string[],
): Array<{ memory: Memory; rank: number }> {
    const queryScope = (categories?: readonly string[], negate = false) => {
        const scope = categoryScopeSql(categories, negate);
        const rows = db
            .prepare(
                `SELECT ${getMemorySelectColumns(db)}, bm25(${term.index}) AS cueRank FROM ${term.index} INNER JOIN memories ON memories.id = ${term.index}.rowid WHERE memories.project_path = ? AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${scope.clause} AND ${term.index} MATCH ? ORDER BY bm25(${term.index}), memories.updated_at DESC, memories.id ASC LIMIT ?`,
            )
            .all(projectPath, Date.now(), ...scope.params, term.match, limit) as Array<
            Memory & { cueRank?: unknown }
        >;
        const hits: Array<{ memory: Memory; rank: number }> = [];
        for (const row of rows) {
            if (!isMemoryRow(row)) continue;
            hits.push({
                memory: toMemory(row),
                rank: typeof row.cueRank === "number" ? -row.cueRank : 0,
            });
        }
        return hits;
    };
    if (targetCategories !== undefined && targetCategories.length > 0) {
        const targetHits = queryScope(targetCategories, false);
        if (targetHits.length > 0) return targetHits;
        return queryScope(targetCategories, true);
    }
    return queryScope();
}

export function recallMemoriesForSceneCues(
    db: Database,
    projectPath: string,
    cues: readonly string[],
    limitPerCue = 3,
    options?: Readonly<{ targetCategories?: readonly string[] }>,
): readonly MemoryCueRecall[] {
    if (cues.length === 0 || limitPerCue <= 0) return [];
    const documentCount = poolDocumentCount(db, projectPath);
    if (documentCount === 0) return [];
    const targetCategories =
        options?.targetCategories !== undefined && options.targetCategories.length > 0
            ? options.targetCategories
            : undefined;
    const targetDocumentCount =
        targetCategories === undefined
            ? documentCount
            : poolDocumentCount(db, projectPath, targetCategories);
    const recalls: MemoryCueRecall[] = [];
    for (const cue of cues) {
        const term = cueTermMatch(db, cue);
        if (term === null) continue;
        const documentFrequency = poolDocumentFrequency(db, projectPath, term);
        if (documentFrequency === 0) continue;
        const targetDocumentFrequency =
            targetCategories === undefined
                ? documentFrequency
                : poolDocumentFrequency(db, projectPath, term, targetCategories);
        const targetDocumentRatio =
            targetDocumentCount > 0 ? targetDocumentFrequency / targetDocumentCount : 0;
        const raw = Math.log((documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
        // FTS5 substitutes this floor for a weight that would be zero or negative, which is what a term held by at least
        // half the pool would produce.
        const idf = raw > 0 ? raw : FTS5_MIN_IDF;
        for (const hit of poolCueHits(db, projectPath, term, limitPerCue, targetCategories)) {
            recalls.push({
                cue,
                memory: hit.memory,
                rank: hit.rank,
                idf,
                termCount: term.termCount,
                documentRatio: documentFrequency / documentCount,
                documentCount,
                documentFrequency,
                targetDocumentRatio,
                targetDocumentCount,
                targetDocumentFrequency,
            });
        }
    }
    return recalls;
}

/**
 * THE ONE MEMORY A REUNION MAY SPEAK: the highest-importance standing fact this pool holds.
 *
 * <p>
 * A greeting names no topic, so there is nothing to match: this lane asks the pool a different
 * question - which of the things that are only theirs is most load-bearing - and answers with ONE
 * row. The importance floor is the same protect band the companion classify scale assigns to an
 * agreed nickname, a taught song, a kept ritual, or a stated boundary; below it a row is ordinary
 * conversation and must wait to be asked about.
 * </p>
 *
 * <p>
 * WHAT "NON-MECHANICAL" MEANS HERE, STRUCTURALLY. A memory carrying markup is a rendered block
 * (a world state, a receipt, an injected instruction) that was stored as text, not a relationship
 * line; the pool's own content is the only field this asks, so no language- or game-specific word
 * list is introduced.
 * </p>
 */
/**
 * WHICH MEMORIES WERE ALREADY BROUGHT UP PROACTIVELY IN RECENT SESSIONS OF THIS PROJECT.
 *
 * Read from the durable `auto_search_hint_decisions` JSON column rather than `memories.retrieval_count`, so
 * proactive rotation never inflates explicit `ctx_search` telemetry or mutates memory timestamps.
 */
function recentProactivelyVoicedRanks(
    db: Database,
    projectPath: string,
    maxSessions = 8,
): ReadonlyMap<number, number> {
    const ranks = new Map<number, number>();
    let rows: Array<{ auto_search_hint_decisions?: string | null }> = [];
    try {
        rows = db
            .prepare(
                `SELECT sm.auto_search_hint_decisions
                   FROM session_projects sp
                   INNER JOIN session_meta sm ON sm.session_id = sp.session_id
                  WHERE sp.project_path = ?
                    AND sm.auto_search_hint_decisions IS NOT NULL
                  ORDER BY sp.updated_at DESC
                  LIMIT ?`,
            )
            .all(projectPath, maxSessions) as Array<{ auto_search_hint_decisions?: string | null }>;
    } catch {
        return ranks;
    }
    let recency = 0;
    for (const row of rows) {
        const raw = row.auto_search_hint_decisions;
        if (typeof raw !== "string" || raw.length === 0) continue;
        recency += 1;
        for (const match of raw.matchAll(/#(\d+)\s+\(([^)]+)\)/gu)) {
            if (match[2] === "ONGOING_NOTE") continue;
            const id = Number.parseInt(match[1] ?? "", 10);
            if (Number.isSafeInteger(id) && !ranks.has(id)) {
                ranks.set(id, recency);
            }
        }
    }
    return ranks;
}

/** Rank score where never-voiced (`undefined`) comes first (`0`), then oldest session (larger session distance = smaller rank penalty). */
function proactiveFreshnessKey(ranks: ReadonlyMap<number, number>, id: number): number {
    const rank = ranks.get(id);
    return rank === undefined ? 0 : 1_000_000 - rank;
}

function pickFreshReunionCandidate(
    rows: readonly unknown[],
    visibleIds: ReadonlySet<number> | null | undefined,
    recentRanks: ReadonlyMap<number, number>,
): { anchor: Memory | null; allVisible: boolean } {
    const memories = rows.filter(isMemoryRow).map(toMemory);
    if (memories.length === 0) return { anchor: null, allVisible: false };
    const unseen = memories
        .filter((memory) => visibleIds?.has(memory.id) !== true)
        .sort(
            (left, right) =>
                proactiveFreshnessKey(recentRanks, left.id) -
                    proactiveFreshnessKey(recentRanks, right.id) ||
                right.importance - left.importance ||
                right.updatedAt - left.updatedAt ||
                left.id - right.id,
        );
    if (unseen.length === 0) return { anchor: null, allVisible: true };
    return { anchor: unseen[0] ?? null, allVisible: false };
}

export function recallReunionMemory(
    db: Database,
    projectPath: string,
    minImportance: number,
    visibleIds?: ReadonlySet<number> | null,
    options?: Readonly<{ fallbackMinImportance?: number }>,
): { anchor: Memory | null; allVisible: boolean } {
    const recentRanks = recentProactivelyVoicedRanks(db, projectPath);
    const tierOneRows = db
        .prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories
              WHERE project_path = ?
                AND status IN ('active', 'permanent')
                AND (expires_at IS NULL OR expires_at > ?)
                AND category = 'SEMANTIC_MEMORY'
                AND importance >= ?
                AND instr(content, '<') = 0
              ORDER BY importance DESC, updated_at DESC, id ASC
              LIMIT 100`,
        )
        .all(projectPath, Date.now(), minImportance) as unknown[];
    const tierOne = pickFreshReunionCandidate(tierOneRows, visibleIds, recentRanks);
    if (tierOne.anchor !== null || tierOne.allVisible) return tierOne;
    const fallbackFloor = options?.fallbackMinImportance;
    if (fallbackFloor === undefined) return { anchor: null, allVisible: false };
    const tierTwoRows = db
        .prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories
              WHERE project_path = ?
                AND status IN ('active', 'permanent')
                AND (expires_at IS NULL OR expires_at > ?)
                AND category IN ('SEMANTIC_MEMORY', 'INTERACTION_EPISODE')
                AND COALESCE(importance, 50) >= ?
                AND instr(content, '<') = 0
              ORDER BY COALESCE(importance, 50) DESC, updated_at DESC, id ASC
              LIMIT 100`,
        )
        .all(projectPath, Date.now(), fallbackFloor) as unknown[];
    return pickFreshReunionCandidate(tierTwoRows, visibleIds, recentRanks);
}

/**
 * ONE HIGH-IMPORTANCE MEMORY WHOSE OWN WORDS MEET A TURN'S DELIVERED CUES.
 *
 * <p>
 * The world-drive turns (`idle_intention`, `partner_presence_edge`) carry no player question: they are
 * the moments the companion is free to notice the environment, the hour, the player arriving, or a
 * gift. This lane answers those cues from standing facts and memorable episodes, preferring rows not
 * already voiced in this or recent sessions.
 * </p>
 */
const WORLD_DRIVE_CUE_STOP_BIGRAMS = new Set([
    "今天",
    "现在",
    "这里",
    "那里",
    "我们",
    "你们",
    "他们",
    "什么",
    "怎么",
    "可以",
    "好的",
    "因为",
    "所以",
    "一个",
    "一下",
    "时候",
    "已经",
    "还有",
    "位置",
    "旁边",
    "边的",
    "的人",
    "同伴",
    "伴动",
    "动态",
    "附近",
    "在做",
    "朝向",
    "空闲",
    "空手",
    "世界",
    "闲聊",
    "未戴",
    "未穿",
    "帽子",
    "上衣",
    "裤子",
    "靴子",
    "目击",
]);

function worldDriveCueTokens(cues: readonly string[]): string[] {
    const tokens = new Set<string>();
    for (const cue of cues) {
        for (const run of cue.match(/\p{Script=Han}+/gu) ?? []) {
            if (run.length <= 2) {
                if (!WORLD_DRIVE_CUE_STOP_BIGRAMS.has(run)) tokens.add(run);
                continue;
            }
            for (let index = 0; index <= run.length - 2; index += 1) {
                const token = run.slice(index, index + 2);
                if (!WORLD_DRIVE_CUE_STOP_BIGRAMS.has(token)) tokens.add(token);
            }
        }
        for (const word of cue.match(/[A-Za-z0-9_]{3,}/gu) ?? []) tokens.add(word.toLowerCase());
    }
    return [...tokens];
}

export function recallHighImportanceMemoryForCues(
    db: Database,
    projectPath: string,
    cues: readonly string[],
    minImportance: number,
    excludeIds?: ReadonlySet<number> | null,
    limit = 1,
): Memory[] {
    if (cues.length === 0 || limit <= 0) return [];
    const tokens = worldDriveCueTokens(cues);
    if (tokens.length === 0) return [];
    const recentRanks = recentProactivelyVoicedRanks(db, projectPath);
    const rows = db
        .prepare(
            `SELECT ${getMemorySelectColumns(db)} FROM memories
              WHERE project_path = ?
                AND status IN ('active', 'permanent')
                AND (expires_at IS NULL OR expires_at > ?)
                AND category IN ('SEMANTIC_MEMORY', 'INTERACTION_EPISODE')
                AND COALESCE(importance, 50) >= ?
                AND instr(content, '<') = 0
              ORDER BY COALESCE(importance, 50) DESC, updated_at DESC, id ASC
              LIMIT 200`,
        )
        .all(projectPath, Date.now(), minImportance) as unknown[];
    const scored: Array<{ memory: Memory; hits: number; freshness: number }> = [];
    for (const row of rows) {
        if (!isMemoryRow(row)) continue;
        const memory = toMemory(row);
        if (excludeIds?.has(memory.id) === true) continue;
        const content = memory.content.toLowerCase();
        let hits = 0;
        for (const token of tokens) if (content.includes(token)) hits += 1;
        if (hits > 0) {
            scored.push({
                memory,
                hits,
                freshness: proactiveFreshnessKey(recentRanks, memory.id),
            });
        }
    }
    scored.sort(
        (left, right) =>
            right.hits - left.hits ||
            left.freshness - right.freshness ||
            right.memory.importance - left.memory.importance ||
            right.memory.updatedAt - left.memory.updatedAt ||
            left.memory.id - right.memory.id,
    );
    return scored.slice(0, limit).map((entry) => entry.memory);
}

export function searchMemoriesFTSUnion(
    db: Database,
    projectPaths: readonly string[],
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
    ownIdentities?: readonly string[],
    shareCategories?: readonly string[] | null,
    dateRange: MemorySearchDateRange | null = null,
): Memory[] {
    const identities = uniqueProjectPaths(projectPaths);
    if (identities.length === 0) return [];
    const sharingFilter = buildWorkspaceMemorySqlFilter({
        identities,
        ownIdentities,
        shareCategories,
        tableName: "memories",
        includeClassificationFields: (() => {
            const columns = db.prepare("PRAGMA table_info(memories)").all() as Array<{
                name?: string;
            }>;
            return (
                columns.some((row) => row.name === "shareable") &&
                columns.some((row) => row.name === "scope")
            );
        })(),
    });
    if (identities.length === 1 && !sharingFilter.active) {
        return searchMemoriesFTS(db, identities[0], query, limit, dateRange);
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0 || limit <= 0) return [];
    const sanitized = sanitizeFtsQuery(trimmedQuery);
    if (sanitized.length === 0) return [];

    let rows = sharingFilter.active
        ? db
              .prepare(
                  `SELECT ${getMemorySelectColumns(db)} FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid WHERE memories.project_path IN (${identities.map(() => "?").join(", ")}) AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${dateRange === null ? "" : " AND memories.created_at BETWEEN ? AND ?"} AND memories_fts MATCH ?${sharingFilter.clause} ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
              )
              .all(
                  ...identities,
                  Date.now(),
                  ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
                  sanitized,
                  ...sharingFilter.params,
                  limit,
              )
              .filter(isMemoryRow)
        : getUnionSearchStatement(db, identities.length, dateRange !== null)
              .all(
                  ...identities,
                  Date.now(),
                  ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
                  sanitized,
                  limit,
              )
              .filter(isMemoryRow);

    if (rows.length === 0) {
        const relaxed = relaxedFtsQuery(trimmedQuery);
        if (relaxed) {
            rows = (
                sharingFilter.active
                    ? db.prepare(
                          `SELECT ${getMemorySelectColumns(db)} FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid WHERE memories.project_path IN (${identities.map(() => "?").join(", ")}) AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${dateRange === null ? "" : " AND memories.created_at BETWEEN ? AND ?"} AND memories_fts MATCH ?${sharingFilter.clause} ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
                      )
                    : getUnionSearchStatement(db, identities.length, dateRange !== null)
            )
                .all(
                    ...identities,
                    Date.now(),
                    ...(dateRange === null ? [] : [dateRange.from, dateRange.to]),
                    relaxed,
                    ...sharingFilter.params,
                    limit,
                )
                .filter(isMemoryRow);
        }
    }
    const ftsMemories = rows.map(toMemory);
    if (CJK_CHAR_REGEX.test(trimmedQuery)) {
        const cjkMemories = searchMemoriesCjkFts(
            db,
            identities,
            trimmedQuery,
            limit,
            dateRange,
            sharingFilter,
        );
        return mergeMemoryMatches(cjkMemories, ftsMemories, limit);
    }

    return ftsMemories;
}
