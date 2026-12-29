import { sessionLog } from "../../../shared/logger";
import type { Database } from "../../../shared/sqlite";
import { CATEGORY_DEFAULT_TTL, PROMOTABLE_CATEGORIES } from "./constants";
import { durableFactImportanceForDomain, type MemoryDomain } from "./domain";
import { embedTextForProject } from "./embedding";
import { computeNormalizedHash } from "./normalize-hash";
import { isOngoingInteractionDurableFactAdmissible } from "./ongoing-interaction-admission";
import { areEquivalentOngoingSemanticMemories } from "./semantic-equivalence";
import { areMemorySourcesEligible } from "./source-exclusion";
import {
    getMemoriesByProject,
    getMemoryByHash,
    getMemoryById,
    insertMemory,
    updateMemorySeenCount,
} from "./storage-memory";
import { saveEmbeddingIfHashMatches } from "./storage-memory-embeddings";
import type { MemoryCategory, MemoryInput } from "./types";

interface SessionFact {
    category: string;
    content: string;
    /** Optional adapter-supplied opaque source refs; never parsed from Historian XML. */
    sourceRefs?: readonly string[];
}

export interface PromotedMemoryRef {
    memoryId: number;
    content: string;
}

export interface PromoteSessionFactsDurableResult {
    /** Newly inserted memories that still need embedding. */
    newMemoryRefs: PromotedMemoryRef[];
    /** Valid promotable facts that inserted a row or updated an existing row. */
    factsPromoted: number;
    /**
     * What the gates above refused, by the gate that refused it.
     *
     * `paired-verify-24` emitted three durable-looking facts across its historian runs, promoted none, and nothing on the
     * store could say which gate ate them: the only trace was one `[promotion]` log line, unqueryable after the run, so a
     * zero could not be told from a refusal. The design's own precondition before any of these patterns is touched is a
     * measured rejection population (`design/architecture/magic-context-airp-adaptation.md`, WP-B), and this is the
     * durable half of it: `historian_runs.facts_by_category_json` carries these three counts beside `facts_promoted`.
     */
    factsRejected: Readonly<{
        category: number;
        admission: number;
        exclusion: number;
        malformed: number;
    }>;
}

function isPromotableCategory(
    category: string,
    domain: MemoryDomain = "coding-project",
): category is MemoryCategory {
    // The two domains have disjoint durable taxonomies, and the gate must be no wider than the taxonomy a
    // domain actually has. Both directions matter: a coding category promoted into a companion continuity
    // would be permanent contamination no later parser can undo, and `PROMOTABLE_CATEGORIES` still lists
    // SEMANTIC_MEMORY for the legacy shape, so the ongoing categories have to be excluded explicitly on the
    // coding side too rather than falling through to that list.
    const ongoingOnly = category === "SEMANTIC_MEMORY" || category === "INTERACTION_EPISODE";
    if (domain === "ongoing-interaction") return ongoingOnly;
    return (
        !ongoingOnly &&
        PROMOTABLE_CATEGORIES.some((promotableCategory) => promotableCategory === category)
    );
}

function resolveExpiresAt(category: MemoryCategory): number | null {
    const ttl = CATEGORY_DEFAULT_TTL[category];
    return ttl === undefined ? null : Date.now() + ttl;
}

/**
 * Synchronously promote eligible session facts to cross-session memories.
 *
 * Transaction contract: callers may run this inside their publish transaction.
 * Storage failures deliberately propagate so the enclosing publication rolls
 * back atomically with the boundary; malformed/unpromotable facts are validation
 * skips and do not abort the publish.
 */
export function promoteSessionFactsDurable(
    db: Database,
    sessionId: string,
    projectPath: string,
    facts: SessionFact[],
    domain: MemoryDomain = "coding-project",
): PromoteSessionFactsDurableResult {
    const newMemoryRefs: PromotedMemoryRef[] = [];
    let factsPromoted = 0;
    let rejectedCategory = 0;
    let rejectedAdmission = 0;
    let rejectedExclusion = 0;
    // A fact the historian authored in the wrong shape is still a fact the run emitted, so it has to be counted here
    // or `promoted + refused == emitted` can never be checked: `paired-verify-27` emitted two and promoted one, and
    // the missing one fell through this `continue` with no trace at all.
    let rejectedMalformed = 0;
    const activeSemanticMemories =
        domain === "ongoing-interaction"
            ? getMemoriesByProject(db, projectPath).filter(
                  (memory) => memory.category === "SEMANTIC_MEMORY",
              )
            : [];
    for (const fact of facts) {
        if (
            !fact ||
            typeof fact.category !== "string" ||
            typeof fact.content !== "string" ||
            fact.content.trim().length === 0
        ) {
            rejectedMalformed += 1;
            continue;
        }
        if (!isPromotableCategory(fact.category, domain)) {
            rejectedCategory += 1;
            continue;
        }
        if (
            domain === "ongoing-interaction" &&
            !isOngoingInteractionDurableFactAdmissible(fact.category, fact.content)
        ) {
            rejectedAdmission += 1;
            continue;
        }
        // Candidate-time exclusion check. A second check immediately before
        // insertion closes the asynchronous/candidate-to-commit race.
        if (!areMemorySourcesEligible(db, projectPath, fact.sourceRefs)) {
            rejectedExclusion += 1;
            continue;
        }

        const normalizedHash = computeNormalizedHash(fact.content);
        const existingMemory = getMemoryByHash(db, projectPath, fact.category, normalizedHash);

        if (existingMemory) {
            updateMemorySeenCount(db, existingMemory.id);
            factsPromoted += 1;
            continue;
        }

        if (domain === "ongoing-interaction" && fact.category === "SEMANTIC_MEMORY") {
            const equivalentMemory = activeSemanticMemories.find((memory) =>
                areEquivalentOngoingSemanticMemories(memory.content, fact.content),
            );
            if (equivalentMemory) {
                updateMemorySeenCount(db, equivalentMemory.id);
                factsPromoted += 1;
                continue;
            }
        }

        // Commit-time recheck: a player may exclude the source after a
        // candidate has been parsed but before this publish transaction writes.
        if (!areMemorySourcesEligible(db, projectPath, fact.sourceRefs)) {
            continue;
        }

        const memoryInput: MemoryInput = {
            projectPath,
            category: fact.category,
            content: fact.content,
            sourceSessionId: sessionId,
            sourceType: "historian",
            expiresAt: resolveExpiresAt(fact.category),
            // A STANDING FACT IS BORN IN THE PROTECT BAND, for the companion domain only.
            //
            // `insertMemory` defaults an unspecified importance to 50 ("ordinary working fact"), which is a judgement
            // nobody made: the row exists, the classify pass has not run yet, and 50 is below the band every companion
            // surface reads. MEASURED `multiplayer-loop-02b13d3b` (2026-12-07): the reunion lane reached the Day-2
            // greeting and answered `no_anchor` over a store whose only SEMANTIC_MEMORY row carried that default - the
            // one morning the lane exists for, refused by a number no producer chose. The historian is told to keep
            // only things that last out of this category (transient activity is an INTERACTION_EPISODE and admission
            // refuses a time cue outright), so the category itself is the protect-band claim here. The classify pass
            // still refines it later in either direction; this only stops "never judged" from reading as "judged low".
            importance: durableFactImportanceForDomain(domain, fact.category),
            // Preserve only adapter-supplied opaque refs. The historian XML
            // cannot manufacture provenance, and this durable metadata lets
            // later source exclusion find already-promoted memories.
            metadataJson:
                fact.sourceRefs === undefined
                    ? null
                    : JSON.stringify({ source_refs: [...fact.sourceRefs] }),
        };

        const memory = insertMemory(db, memoryInput);
        if (domain === "ongoing-interaction" && fact.category === "SEMANTIC_MEMORY") {
            activeSemanticMemories.push(memory);
        }
        newMemoryRefs.push({ memoryId: memory.id, content: memory.content });
        factsPromoted += 1;
    }

    if (
        rejectedCategory > 0 ||
        rejectedAdmission > 0 ||
        rejectedExclusion > 0 ||
        rejectedMalformed > 0
    ) {
        sessionLog(
            sessionId,
            `[promotion] domain=${domain} candidates=${facts.length} promoted=${factsPromoted} rejected_category=${rejectedCategory} rejected_admission=${rejectedAdmission} rejected_exclusion=${rejectedExclusion} rejected_malformed=${rejectedMalformed}`,
        );
    }

    return {
        newMemoryRefs,
        factsPromoted,
        factsRejected: {
            category: rejectedCategory,
            admission: rejectedAdmission,
            exclusion: rejectedExclusion,
            malformed: rejectedMalformed,
        },
    };
}

/**
 * Best-effort asynchronous embedding for newly promoted facts. Must run after
 * the durable publish transaction commits.
 */
export async function embedPromotedFacts(
    db: Database,
    sessionId: string,
    projectPath: string,
    refs: PromotedMemoryRef[],
): Promise<void> {
    for (const ref of refs) {
        await embedAndStoreMemory(db, sessionId, projectPath, ref.memoryId);
    }
}

async function embedAndStoreMemory(
    db: Database,
    sessionId: string,
    projectPath: string,
    memoryId: number,
): Promise<void> {
    try {
        // A queued memory can change while an earlier fact is embedding. Read
        // its text and hash from the same row; the guarded save rejects any
        // later edit while this provider call is in flight.
        const memory = getMemoryById(db, memoryId);
        if (!memory?.normalizedHash) {
            return;
        }
        const result = await embedTextForProject(projectPath, memory.content);
        if (result) {
            db.transaction(() => {
                saveEmbeddingIfHashMatches(
                    db,
                    memoryId,
                    result.vector,
                    result.modelId,
                    memory.normalizedHash,
                );
            }).immediate();
        }
    } catch (error) {
        sessionLog(sessionId, `memory embedding failed for memory ${memoryId}:`, error);
    }
}
