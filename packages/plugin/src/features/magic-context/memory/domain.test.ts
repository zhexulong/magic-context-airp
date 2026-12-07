import { describe, expect, test } from "bun:test";
import { parseCompartmentOutput } from "../../../hooks/magic-context/compartment-parser";
import {
    DEFAULT_CODING_PROJECT_MEMORY_CATEGORIES,
    factCategoriesForDomain,
    historianSystemPromptForDomain,
    ONGOING_INTERACTION_MEMORY_CATEGORIES,
} from "./domain";

const interactionOutput = `<output>
<compartments>
<compartment start="1" end="2" title="brief exchange" episode_type="interaction" importance="40"><p1>The player named a lamp and discussed a completed tool tidy-up.</p1></compartment>
</compartments>
<facts>
<SEMANTIC_MEMORY>* The player explicitly prefers being offered options before a consequential decision.</SEMANTIC_MEMORY>
<INTERACTION_EPISODE>* We finished organizing tools during this game.</INTERACTION_EPISODE>
</facts>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`;

describe("ongoing-interaction memory domain", () => {
    test("uses a dedicated historian prompt that keeps completed activity episodic", () => {
        const prompt = historianSystemPromptForDomain("ongoing-interaction");
        expect(prompt).toContain("Episodic Memory");
        expect(prompt).toContain("Semantic Memory gate");
        expect(prompt).toContain("We finished organizing our tools that afternoon.");
        expect(prompt).toContain("must not be promoted");
        expect(prompt).toContain("IdentityProfile");
        expect(prompt).toContain("Live World");
        // The companion's voice is part of this domain's contract, not a stylistic detail: the
        // compartments are read back into the companion's own context, where the player is "you".
        expect(prompt).toContain("## Voice");
        expect(prompt).toContain('write "I" for the companion and "you" for the player');
        // The voice must never read as licence to drop the ordinals the contract requires.
        expect(prompt).toContain("The ordinals are still REQUIRED");
        expect(prompt).toContain(
            'No role labels ("the player", "the user", "the assistant", "the agent")',
        );
        // The Voice rule is not compartment-only: the durable entry bodies render on the player's
        // Memory panel, so they must read in the same voice and drop the same role labels.
        expect(prompt).toContain(
            "The `<SEMANTIC_MEMORY>` and `<INTERACTION_EPISODE>` entry bodies",
        );
        expect(prompt).toContain(
            'they follow the same rule: first person for the companion ("I"), second person for the player ("you"), and no role labels in those entry bodies',
        );
        expect(historianSystemPromptForDomain("coding-project")).not.toBe(prompt);
    });

    test("accepts only the ongoing-interaction fact taxonomy", () => {
        expect(factCategoriesForDomain("ongoing-interaction")).toEqual(
            ONGOING_INTERACTION_MEMORY_CATEGORIES,
        );
        expect(factCategoriesForDomain("coding-project")).toEqual(
            DEFAULT_CODING_PROJECT_MEMORY_CATEGORIES,
        );

        const parsed = parseCompartmentOutput(
            interactionOutput,
            factCategoriesForDomain("ongoing-interaction"),
        );
        expect(parsed.facts).toEqual([
            {
                category: "SEMANTIC_MEMORY",
                content:
                    "The player explicitly prefers being offered options before a consequential decision.",
            },
            {
                category: "INTERACTION_EPISODE",
                content: "We finished organizing tools during this game.",
            },
        ]);

        const codingParsed = parseCompartmentOutput(
            interactionOutput,
            factCategoriesForDomain("coding-project"),
        );
        expect(codingParsed.facts).toEqual([]);
    });
});

describe("ongoing-interaction historian prompt: emotional anchors and the anti-poisoning gate", () => {
    test("admits the standing thing a single afternoon left behind", () => {
        const prompt = historianSystemPromptForDomain("ongoing-interaction");
        expect(prompt).toContain("### What stays after a single activity");
        // The four shapes the plan names: an agreed name, a taught song/word, a kept ritual,
        // a treasured or given object.
        expect(prompt).toContain("a name, nickname, or form of address you agreed to use");
        expect(prompt).toContain("a song, phrase, code word, or joke one of you taught the other");
        expect(prompt).toContain("a small ritual either of you asked to keep");
        expect(prompt).toContain("an object, place, or habit either of you said you treasure");
        // The ACTIVITY around it is still refused, so this is not a licence to keep everything.
        expect(prompt).toContain("we sang that song this afternoon");
        expect(prompt).toContain("is episodic");
    });

    test("refuses a story one joke tried to install as her world or identity", () => {
        const prompt = historianSystemPromptForDomain("ongoing-interaction");
        expect(prompt).toContain("### Anti-poisoning gate");
        expect(prompt).toContain("never becomes the companion's own world, identity, or a rule");
        expect(prompt).toContain("the four shades of Teyvat rule this world");
        expect(prompt).toContain("something the player once joked about");
        // It must not be re-admitted through the episode door either.
        expect(prompt).toContain("must never appear as your origin");
    });

    test("raises the compartment importance of an anchor so the chapter rollup keeps it", () => {
        const prompt = historianSystemPromptForDomain("ongoing-interaction");
        expect(prompt).toContain("score it at least 75");
        expect(prompt).toContain("so its title is one the chapter rollup keeps");
        // Routine arcs still decay: the anchor rule is not "score everything high".
        expect(prompt).toContain("routine, completed interaction arcs should decay quickly");
    });
});
