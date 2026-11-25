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
            `SELECT ${getMemorySelectColumns(db)} FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid WHERE memories.project_path = ? AND memories.status IN ('active', 'permanent') AND (memories.expires_at IS NULL OR memories.expires_at > ?)${dated ? " AND memories.created_at BETWEEN ? AND ?" : ""} AND memories_fts MATCH ? ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC LIMIT ?`,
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
	const matchExpr = queryTokens
		.map((token) => `"${token.replace(/"/g, '""')}"`)
		.join(" OR ");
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
		.sort((left, right) => right.hits - left.hits || right.memory.updatedAt - left.memory.updatedAt)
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
