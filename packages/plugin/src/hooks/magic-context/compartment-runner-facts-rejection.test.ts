import { describe, expect, it } from "bun:test";

import { factsByCategoryWithRejections } from "./compartment-runner-incremental";

/**
 * `paired-verify-26` emitted six durable-looking facts, promoted none, and the store could not say why: the
 * `facts_by_category_json` body carried the category tally and `facts_promoted: 0`, so a refusal read exactly like
 * "the historian had nothing durable to say". The rejection counts belong beside the tally.
 */
describe("the facts-by-category body", () => {
    it("says which gate refused the facts, not only that none were promoted", () => {
        expect(
            factsByCategoryWithRejections(
                { SEMANTIC_MEMORY: 4, INTERACTION_EPISODE: 1 },
                { category: 0, admission: 2, exclusion: 3 },
            ),
        ).toEqual({
            SEMANTIC_MEMORY: 4,
            INTERACTION_EPISODE: 1,
            facts_rejected_category: 0,
            facts_rejected_admission: 2,
            facts_rejected_exclusion: 3,
        });
    });

    it("keeps the old shape when no gate refused anything", () => {
        expect(
            factsByCategoryWithRejections({ PROJECT_RULES: 1 }, { category: 0, admission: 0, exclusion: 0 }),
        ).toEqual({ PROJECT_RULES: 1 });
        expect(factsByCategoryWithRejections(null, { category: 0, admission: 0, exclusion: 0 })).toBeNull();
    });

    it("still records a refusal when the historian emitted nothing to tally", () => {
        expect(
            factsByCategoryWithRejections(null, { category: 1, admission: 0, exclusion: 0 }),
        ).toEqual({ facts_rejected_category: 1, facts_rejected_admission: 0, facts_rejected_exclusion: 0 });
    });
});
