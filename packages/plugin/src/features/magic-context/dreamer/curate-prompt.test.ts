/// <reference types="bun-types" />

/**
 * GATE 1 — `curate` speaks the active domain's taxonomy, in both the system prompt and the task
 * message.
 *
 * <p>
 * The task message and the system prompt are read together by one model, so a taxonomy offered in
 * one and refused by the store is the whole failure: the curator is told to write `PROJECT_RULES`
 * on a companion continuity, `ctx_memory`'s scope gate refuses it, and the window reports a refusal
 * count instead of a curated pool. These tests pin that both halves of the prompt name the same
 * categories — and only those.
 * </p>
 */
import { describe, expect, test } from "bun:test";

import {
    buildCuratePrompt,
    CURATE_COMPANION_SYSTEM_PROMPT,
    CURATE_SYSTEM_PROMPT,
    curateSystemPromptForDomain,
} from "./task-prompts";

const CODING_CATEGORIES = [
    "PROJECT_RULES",
    "ARCHITECTURE",
    "CONSTRAINTS",
    "CONFIG_VALUES",
    "NAMING",
];

/** The category bullets a prompt actually OFFERS, read from its taxonomy section. */
function taxonomyCategories(prompt: string): string[] {
    return [...prompt.matchAll(/^- \*\*([A-Z_]+)\*\* —/gm)].map((match) => match[1]);
}

function forage(domain: "coding-project" | "ongoing-interaction"): string {
    return buildCuratePrompt({
        projectPath: "git:curate-prompt-gate",
        memoryDomain: domain,
        category: domain === "ongoing-interaction" ? "SEMANTIC_MEMORY" : "PROJECT_RULES",
        memories: [
            {
                id: 7,
                category: domain === "ongoing-interaction" ? "SEMANTIC_MEMORY" : "PROJECT_RULES",
                content: "You named me 阿星 in the rain, and only in the rain.",
                mappedFiles: [],
                hasNoFileSentinel: true,
                importance: 80,
                retrievalCount: 2,
                seenCount: 3,
            },
        ],
    });
}

describe("curate system prompt per domain", () => {
    test("the companion curator is offered the two-category companion taxonomy", () => {
        const prompt = curateSystemPromptForDomain("ongoing-interaction");
        expect(prompt).toBe(CURATE_COMPANION_SYSTEM_PROMPT);
        // THE OFFERED POPULATION IS THE DOMAIN'S TAXONOMY: every category bullet is one the
        // historian/parser/promotion gate can hold, so no category can be offered here and
        // refused by the store.
        expect(taxonomyCategories(prompt)).toEqual(["SEMANTIC_MEMORY", "INTERACTION_EPISODE"]);
        // The companion curator must not be told to strip the voice that makes a line theirs.
        expect(prompt).not.toContain("Present-tense operational language");
    });

    test("the coding curator keeps the five-category project taxonomy", () => {
        const prompt = curateSystemPromptForDomain("coding-project");
        expect(prompt).toBe(CURATE_SYSTEM_PROMPT);
        expect(taxonomyCategories(prompt)).toEqual([...CODING_CATEGORIES]);
        expect(prompt).not.toContain("SEMANTIC_MEMORY");
        expect(prompt).not.toContain("INTERACTION_EPISODE");
    });
});

describe("curate task message per domain", () => {
    test("a companion window merges duplications without flattening complementary details", () => {
        const message = forage("ongoing-interaction");
        expect(message).toContain("## Task: Curate Companion Memory Pool (hygiene)");
        expect(message).toContain("**Continuity:**");
        expect(message).toContain("Two COMPLEMENTARY details are not");
        expect(message).toContain("keep her voice");
        // The coding phase rules would rewrite the very line this window is curating.
        expect(message).not.toContain("Rewrite narrative/historical → operational present tense");
        expect(message).not.toContain("project knowledge");
        expect(message).not.toContain("PROJECT_RULES");
    });

    test("a coding window keeps the operational rewrite and archive criteria it always had", () => {
        const message = forage("coding-project");
        expect(message).toContain("## Task: Curate Project Memory Pool (hygiene)");
        expect(message).toContain("**Project:**");
        expect(message).toContain("Rewrite narrative/historical → operational present tense");
        expect(message).toContain("never a substitute for project knowledge");
        expect(message).not.toContain("keep her voice");
    });
});
