import { COMPARTMENT_AGENT_SYSTEM_PROMPT } from "../../../hooks/magic-context/historian-prompt.generated";
import { ONGOING_INTERACTION_HISTORIAN_SYSTEM_PROMPT } from "../../../hooks/magic-context/ongoing-interaction-historian-prompt.generated";

export const MEMORY_DOMAINS = ["coding-project", "ongoing-interaction"] as const;
export type MemoryDomain = (typeof MEMORY_DOMAINS)[number];

export const ONGOING_INTERACTION_MEMORY_CATEGORIES = [
    "SEMANTIC_MEMORY",
    "INTERACTION_EPISODE",
] as const;

export const DEFAULT_CODING_PROJECT_MEMORY_CATEGORIES = [
    "PROJECT_RULES",
    "ARCHITECTURE",
    "CONSTRAINTS",
    "CONFIG_VALUES",
    "NAMING",
] as const;

export type OngoingInteractionMemoryCategory =
    (typeof ONGOING_INTERACTION_MEMORY_CATEGORIES)[number];
export type CodingProjectMemoryCategory = (typeof DEFAULT_CODING_PROJECT_MEMORY_CATEGORIES)[number];
/** Every category a domain's durable taxonomy can hold: the vocabulary the parser, the
 *  promotion gate and the dreamer maintenance tasks must all agree on. */
export type DomainMemoryCategory = OngoingInteractionMemoryCategory | CodingProjectMemoryCategory;

export function historianSystemPromptForDomain(domain: MemoryDomain): string {
    return domain === "ongoing-interaction"
        ? ONGOING_INTERACTION_HISTORIAN_SYSTEM_PROMPT
        : COMPARTMENT_AGENT_SYSTEM_PROMPT;
}

/**
 * The importance a DURABLE COMPANION FACT is written with, or null to let the store's own default stand.
 *
 * <p>
 * ONE SPELLING FOR BOTH DOORS. A row reaches `memories` either through the historian's promotion or through the
 * reflect window's memory route, and MEASURED runs show each door has been the one that mattered
 * (`multiplayer-loop-02b13d3b` promotion, `multiplayer-loop-fb8f84d9` reflection). The store's unspecified default is
 * 50 - a judgement nobody made, below every companion surface's band - so the producer states it: a
 * `SEMANTIC_MEMORY` in the companion domain is a thing that lasts, and it is born at the classify scale's protect
 * floor. Transient activity is an `INTERACTION_EPISODE` and admission refuses a time cue outright, so the category is
 * the claim. The classify pass still refines the number in either direction afterwards; this only stops "never judged"
 * from reading as "judged low". The coding domain keeps its own scale's default.
 * </p>
 */
export const COMPANION_ANCHOR_IMPORTANCE = 75;

export function durableFactImportanceForDomain(
    domain: MemoryDomain,
    category: string,
): number | null {
    return domain === "ongoing-interaction" && category === "SEMANTIC_MEMORY"
        ? COMPANION_ANCHOR_IMPORTANCE
        : null;
}

export function factCategoriesForDomain(domain: MemoryDomain): readonly DomainMemoryCategory[] {
    return domain === "ongoing-interaction"
        ? ONGOING_INTERACTION_MEMORY_CATEGORIES
        : DEFAULT_CODING_PROJECT_MEMORY_CATEGORIES;
}
