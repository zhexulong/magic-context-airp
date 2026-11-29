import { describe, expect, it } from "bun:test";

import { factsByCategoryWithRejections } from "../../features/magic-context/storage-historian-runs";

const none = { category: 0, admission: 0, exclusion: 0, malformed: 0 };

/**
 * `paired-verify-26` emitted six durable-looking facts, promoted none, and the store could not say why: the
 * `facts_by_category_json` body carried the category tally and `facts_promoted: 0`, so a refusal read exactly like
 * "the historian had nothing durable to say". `paired-verify-27` then emitted two, promoted one, and the second fell
 * through the shape check with no counter at all - which is why `malformed` is one of the gates now.
 */
describe("the facts-by-category body", () => {
    it("says which gate refused the facts, not only that none were promoted", () => {
        expect(
            factsByCategoryWithRejections(
                { SEMANTIC_MEMORY: 4, INTERACTION_EPISODE: 1 },
                { category: 0, admission: 2, exclusion: 3, malformed: 0 },
            ),
        ).toEqual({
            SEMANTIC_MEMORY: 4,
            INTERACTION_EPISODE: 1,
            facts_rejected_category: 0,
            facts_rejected_admission: 2,
            facts_rejected_exclusion: 3,
            facts_rejected_malformed: 0,
        });
    });

    it("keeps the old shape when no gate refused anything", () => {
        expect(factsByCategoryWithRejections({ PROJECT_RULES: 1 }, none)).toEqual({ PROJECT_RULES: 1 });
        expect(factsByCategoryWithRejections(null, none)).toBeNull();
    });

    it("still records a refusal when the historian emitted nothing to tally", () => {
        expect(factsByCategoryWithRejections(null, { ...none, category: 1 })).toEqual({
            facts_rejected_category: 1,
            facts_rejected_admission: 0,
            facts_rejected_exclusion: 0,
            facts_rejected_malformed: 0,
        });
    });

    it("counts a fact the historian authored in the wrong shape", () => {
        expect(factsByCategoryWithRejections({ INTERACTION_EPISODE: 2 }, { ...none, malformed: 1 })).toEqual({
            INTERACTION_EPISODE: 2,
            facts_rejected_category: 0,
            facts_rejected_admission: 0,
            facts_rejected_exclusion: 0,
            facts_rejected_malformed: 1,
        });
    });
});
