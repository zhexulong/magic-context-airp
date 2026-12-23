import type { Database } from "../../../shared/sqlite";
import { unescapeXml } from "../../../shared/xml-unescape";
import {
    durableFactImportanceForDomain,
    factCategoriesForDomain,
    type MemoryDomain,
} from "../memory/domain";
import { computeNormalizedHash } from "../memory/normalize-hash";
import { refusesCrossStoryWorldviewTakeover } from "../memory/ongoing-interaction-admission";
import {
    getMemoriesByProject,
    getMemoryByHash,
    insertMemory,
    supersededMemory,
} from "../memory/storage-memory";
import { extractDistinctiveCjkQueryTokens } from "../memory/storage-memory-fts";
import type { MemoryCategory } from "../memory/types";
import { insertUserMemoryCandidates } from "../user-memory/storage-user-memory";

/**
 * A durable learning must not preserve session-local anger/friction language
 * verbatim ("distill, don't transcribe"). This catches the strongest correction
 * phrases + repeated no/wrong/again/stop runs + punctuation bursts.
 */
const FRUSTRATION_MARKER_REGEX =
    /\b(?:not what i asked|i already (?:said|told you|explained)|you (?:ignored|missed)|that'?s wrong|this is wrong|stop (?:doing|claiming|using)|(?:no|wrong|again|stop)(?:\W+\b(?:no|wrong|again|stop)\b)+)\b|[!?]{3,}/i;

export type RetrospectiveLearningRoute = "memory" | "observation";

export interface ParsedRetrospectiveLearning {
    route: RetrospectiveLearningRoute;
    content: string;
    category?: MemoryCategory;
    supersedes?: string;
}

export interface RetrospectiveApplyResult {
    memoryWritten: number;
    observationsInserted: number;
    observationsDropped: number;
    rejected: Array<{ content: string; reason: string }>;
}

const LEARNINGS_BLOCK_REGEX = /<learnings\b[^>]*>(.*?)<\/learnings>/is;
const LEARNING_REGEX = /<learning\b([^>]*)>(.*?)<\/learning>/gis;
const ATTR_REGEX = /([a-zA-Z_:-]+)\s*=\s*"([^"]*)"/g;
const RAW_QUOTE_REGEX = /["“”][^"“”]{4,}["“”]|'[^']{4,}'/;
const DATE_REGEX =
    /\b(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/20\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+20\d{2})\b/i;

/**
 * A `route="memory"` learning is accepted only for a category the ACTIVE memory
 * domain already owns. The accepted set is read from `factCategoriesForDomain`,
 * the single definition of each domain's durable taxonomy that the historian's
 * fact parser validates against and that the promotion/admission gates act on
 * (`SEMANTIC_MEMORY` + `INTERACTION_EPISODE` for ongoing-interaction,
 * `PROJECT_RULES`…`NAMING` for coding-project). Reading it here instead of
 * hardcoding a list is what lets an ongoing-interaction lesson land at all while
 * still refusing a category the active domain cannot hold.
 */
export function parseRetrospectiveLearnings(
    text: string,
    memoryDomain: MemoryDomain,
): ParsedRetrospectiveLearning[] {
    const block = text.match(LEARNINGS_BLOCK_REGEX)?.[1];
    if (!block) return [];

    const categories: readonly string[] = factCategoriesForDomain(memoryDomain);
    const learnings: ParsedRetrospectiveLearning[] = [];
    for (const match of block.matchAll(LEARNING_REGEX)) {
        const attrs = parseAttributes(match[1] ?? "");
        const route = attrs.route;
        if (route !== "memory" && route !== "observation") continue;
        const content = unescapeXml((match[2] ?? "").trim())
            .replace(/\s+/g, " ")
            .trim();
        if (!content) continue;

        if (route === "memory") {
            const category = attrs.category;
            if (!categories.includes(category)) continue;
            const supersedes = attrs.supersedes?.trim();
            learnings.push({
                route,
                category: category as MemoryCategory,
                content,
                ...(supersedes ? { supersedes } : {}),
            });
        } else {
            learnings.push({ route, content });
        }
    }
    return learnings;
}

// A learning that shares a long verbatim run of words with a source user message
// is a transcription, not a distillation — reject it. (Privacy: the durable
// memory must be the third-person LESSON, never the user's own words.)
export const MAX_SOURCE_WORD_RUN = 7;
export const MAX_SOURCE_WORD_RUN_RATIO = 0.5;
// The LEARNING is short by nature (a one-line lesson); cap it as defense. The
// SOURCE is NOT capped — see hasHighSourceOverlap: the n-gram membership check is
// O(source) time / O(learning) memory, so the whole source is scanned and a
// verbatim run anywhere in it is caught (no leading-window truncation gap).
export const MAX_OVERLAP_LEARNING_WORDS = 200;

function toWords(text: string, cap?: number): string[] {
    const words = text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((word) => word.length > 0);
    return cap !== undefined && words.length > cap ? words.slice(0, cap) : words;
}

/**
 * True when `content` reads as a near-transcription of any source user line:
 * it shares a contiguous run of ≥ runCap words (an absolute cap of
 * MAX_SOURCE_WORD_RUN, or half the learning's own length for very short
 * learnings). This is the structural enforcement of "distill, don't transcribe"
 * — the regexes catch quotes/dates/anger; this catches a lightly-reworded user
 * sentence that would otherwise pass.
 *
 * Implementation: since runCap ≤ MAX_SOURCE_WORD_RUN (small), "a shared run ≥
 * runCap exists" is equivalent to "some runCap-gram of the learning occurs in the
 * source". We build the learning's runCap-grams once (≤ learning length) and
 * stream each FULL source past them — O(Σ source words) time, O(learning) memory,
 * with NO source truncation (a verbatim run at any offset is caught).
 */
export function hasHighSourceOverlap(content: string, sourceUserTexts: string[]): boolean {
    const learningWords = toWords(content, MAX_OVERLAP_LEARNING_WORDS);
    if (learningWords.length === 0) return false;
    const runCap = Math.min(
        MAX_SOURCE_WORD_RUN,
        Math.max(3, Math.ceil(learningWords.length * MAX_SOURCE_WORD_RUN_RATIO)),
    );
    if (learningWords.length < runCap) return false;

    // All runCap-length contiguous grams of the learning (joined on \u0000 so
    // word boundaries are unambiguous).
    const learningGrams = new Set<string>();
    for (let i = 0; i + runCap <= learningWords.length; i++) {
        learningGrams.add(learningWords.slice(i, i + runCap).join("\u0000"));
    }
    if (learningGrams.size === 0) return false;

    for (const source of sourceUserTexts) {
        const words = toWords(source);
        for (let i = 0; i + runCap <= words.length; i++) {
            if (learningGrams.has(words.slice(i, i + runCap).join("\u0000"))) return true;
        }
    }
    return false;
}

export function validateRetrospectiveLearningText(
    content: string,
    sourceUserTexts: readonly string[] = [],
): string | null {
    if (RAW_QUOTE_REGEX.test(content)) return "raw_quote";
    if (DATE_REGEX.test(content)) return "date";
    if (FRUSTRATION_MARKER_REGEX.test(content)) return "frustration_marker";
    if (hasHighSourceOverlap(content, [...sourceUserTexts])) return "source_overlap";
    return null;
}

const NEAR_DUPLICATE_MIN_SHARED_TOKENS = 4;
const NEAR_DUPLICATE_MIN_OVERLAP_RATIO = 0.42;

/**
 * True when two durable statements (memories or personal wishes) share enough distinctive CJK bigrams
 * and ASCII terms relative to the shorter line that adding the second one would restate the first.
 */
function normalizedTopicTokens(text: string): Set<string> {
    const normalized = text.normalize("NFKC").toLowerCase();
    const tokens = new Set<string>();
    for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
        if (run.length === 1) {
            tokens.add(run);
            continue;
        }
        for (let index = 0; index <= run.length - 2; index += 1) {
            tokens.add(run.slice(index, index + 2));
        }
    }
    for (const word of normalized.match(/[a-z0-9]{2,}/gu) ?? []) tokens.add(word);
    return tokens;
}

export function areNearDuplicateStatements(a: string, b: string): boolean {
    const normalizedA = a.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    const normalizedB = b.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    if (normalizedA.length > 0 && normalizedA === normalizedB) return true;
    const tokensA = normalizedTopicTokens(a);
    const tokensB = normalizedTopicTokens(b);
    if (tokensA.size === 0 || tokensB.size === 0) return false;
    let shared = 0;
    for (const token of tokensA) {
        if (tokensB.has(token)) shared += 1;
    }
    if (shared < NEAR_DUPLICATE_MIN_SHARED_TOKENS) return false;
    const minSize = Math.min(tokensA.size, tokensB.size);
    const unionSize = tokensA.size + tokensB.size - shared;
    return shared / minSize >= NEAR_DUPLICATE_MIN_OVERLAP_RATIO || (shared / unionSize >= 0.5 && shared >= 6);
}

export function applyRetrospectiveLearnings(args: {
    db: Database;
    projectIdentity: string;
    sourceSessionId: string;
    learnings: ParsedRetrospectiveLearning[];
    userMemoryCollectionEnabled: boolean;
    /** The raw source user lines, for the near-transcription reject check. */
    sourceUserTexts?: readonly string[];
    /** Provenance tag stored on the written rows; names the task that asked for them. */
    source?: string;
    /** The active memory domain; the companion domain also asks the cross-story gate. */
    memoryDomain?: MemoryDomain;
}): RetrospectiveApplyResult {
    const result: RetrospectiveApplyResult = {
        memoryWritten: 0,
        observationsInserted: 0,
        observationsDropped: 0,
        rejected: [],
    };
    const observations: Array<{ content: string; sessionId: string }> = [];
    const sourceUserTexts = args.sourceUserTexts ?? [];
    // Idempotence: dedupe identical-content learnings within this batch, and
    // skip a memory that already exists (the model can re-emit a learning across
    // runs). A duplicate is a no-op, never a fatal UNIQUE throw that would abort
    // the whole apply and retry the same window.
    const seenContent = new Set<string>();
    const activeSemanticMemories =
        args.memoryDomain === "ongoing-interaction"
            ? getMemoriesByProject(args.db, args.projectIdentity).filter(
                  (memory) => memory.category === "SEMANTIC_MEMORY",
              )
            : [];
    const keptSemanticContents = activeSemanticMemories.map((memory) => memory.content);

    for (const learning of args.learnings) {
        const dedupeKey = `${learning.route}:${learning.category ?? ""}:${learning.content}`;
        if (seenContent.has(dedupeKey)) continue;
        seenContent.add(dedupeKey);

        const rejectReason = validateRetrospectiveLearningText(learning.content, sourceUserTexts);
        if (rejectReason) {
            result.rejected.push({ content: learning.content, reason: rejectReason });
            continue;
        }
        // A durable companion line that installs another story's world is refused here too: the
        // historian's promotion gate is not the only door into `memories`, and the same joke must
        // not survive by arriving through reflection instead.
        if (
            args.memoryDomain === "ongoing-interaction" &&
            refusesCrossStoryWorldviewTakeover(learning.content)
        ) {
            result.rejected.push({ content: learning.content, reason: "cross_story_takeover" });
            continue;
        }

        if (learning.route === "memory") {
            if (!learning.category) continue;
            // Skip an already-stored identical memory rather than throwing on the
            // UNIQUE(project_path, category, normalized_hash) constraint.
            const existing = getMemoryByHash(
                args.db,
                args.projectIdentity,
                learning.category,
                computeNormalizedHash(learning.content),
            );
            if (existing) continue;
            if (
                !learning.supersedes &&
                args.memoryDomain === "ongoing-interaction" &&
                learning.category === "SEMANTIC_MEMORY" &&
                keptSemanticContents.some((prev) => areNearDuplicateStatements(prev, learning.content))
            ) {
                continue;
            }
            const inserted = insertMemory(args.db, {
                projectPath: args.projectIdentity,
                category: learning.category,
                content: learning.content,
                sourceSessionId: args.sourceSessionId,
                sourceType: "dreamer",
                // SAME PROTECT-BAND RULE AS PROMOTION: a companion standing fact is born where every companion
                // surface reads it, whichever door wrote it. `multiplayer-loop-fb8f84d9` (2026-12-07) went through
                // this door, so the row still carried the unspecified default of 50 and the reunion lane answered
                // `no_anchor` on the morning after the night that produced it.
                importance: durableFactImportanceForDomain(
                    args.memoryDomain ?? "coding-project",
                    learning.category,
                ),
                metadataJson: JSON.stringify({ source: args.source ?? "retrospective" }),
            });
            if (
                args.memoryDomain === "ongoing-interaction" &&
                learning.category === "SEMANTIC_MEMORY"
            ) {
                keptSemanticContents.push(learning.content);
                if (learning.supersedes) {
                    for (const prev of activeSemanticMemories) {
                        if (
                            prev.id !== inserted.id &&
                            (prev.content.includes(learning.supersedes) ||
                                areNearDuplicateStatements(prev.content, learning.supersedes))
                        ) {
                            supersededMemory(args.db, prev.id, inserted.id);
                        }
                    }
                }
            }
            result.memoryWritten += 1;
            continue;
        }

        if (args.userMemoryCollectionEnabled) {
            observations.push({ content: learning.content, sessionId: args.sourceSessionId });
        } else {
            result.observationsDropped += 1;
        }
    }

    if (observations.length > 0) {
        insertUserMemoryCandidates(args.db, observations);
        result.observationsInserted = observations.length;
    }

    return result;
}

function parseAttributes(raw: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (const match of raw.matchAll(ATTR_REGEX)) {
        attrs[match[1]] = unescapeXml(match[2] ?? "");
    }
    return attrs;
}
