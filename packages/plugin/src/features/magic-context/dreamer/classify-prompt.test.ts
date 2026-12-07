import { describe, expect, it } from "bun:test";

import {
    buildClassifyPrompt,
    CLASSIFY_SYSTEM_PROMPT,
    classifySystemPromptForDomain,
    parseClassifyManifest,
    validateClassifyManifest,
} from "./classify-prompt";

describe("parseClassifyManifest", () => {
    it("parses importance/scope/shareable, clamping and normalizing", () => {
        const text = `noise
<classify>
<memory id="1" importance="75" scope="project" shareable="true"/>
<memory id="2" importance="200" scope="universe" shareable="false"/>
<memory shareable="1" scope="ecosystem" importance="40" id="3"/>
</classify>`;
        const out = parseClassifyManifest(text);
        expect(out).toEqual([
            { id: 1, importance: 75, scope: "project", shareable: true },
            { id: 2, importance: 100, scope: "universe", shareable: false }, // clamped to 100
            { id: 3, importance: 40, scope: "ecosystem", shareable: true },
        ]);
    });

    it("rejects invalid scope", () => {
        expect(() =>
            parseClassifyManifest(
                `<classify><memory id="5" importance="50" scope="bogus" shareable="true"/></classify>`,
            ),
        ).toThrow(/invalid scope/);
    });

    it("still accepts an empty classify body (no unrecognized children)", () => {
        expect(parseClassifyManifest(`<classify></classify>`)).toEqual([]);
    });

    it("rejects a well-formed root with no recognized entries", () => {
        expect(() =>
            parseClassifyManifest(`<classify><item id="1" importance="50"/></classify>`),
        ).toThrow(/root <item> unrecognized; expected <classify> with <memory> entries/);
        expect(() =>
            parseClassifyManifest(`<classify>[{ "id": 1, "importance": 50 }]</classify>`),
        ).toThrow(/JSON array unrecognized; expected <classify> with <memory> entries/);
    });

    it("rejects truncated, duplicate, and invalid entries", () => {
        expect(() => parseClassifyManifest(`<classify><memory id="5" importance="50"/>`)).toThrow(
            /closing root/,
        );
        expect(() =>
            parseClassifyManifest(
                `<classify><memory id="5" importance="50"/><memory id="5" shareable="true"/></classify>`,
            ),
        ).toThrow(/duplicate id/);
        expect(() =>
            parseClassifyManifest(`<classify><memory id="x" importance="50"/></classify>`),
        ).toThrow(/numeric id/);
        expect(() => parseClassifyManifest(`<classify><memory id="9"/></classify>`)).toThrow(
            /classification fields/,
        );
    });
});

describe("validateClassifyManifest", () => {
    it("rejects an empty parse against a non-empty batch", () => {
        expect(() => validateClassifyManifest(`<classify></classify>`, new Set([1]))).toThrow(
            /parsed zero entries; expected <classify> with <memory> entries/,
        );
    });

    it("rejects missing and extra ids at retry time", () => {
        expect(() =>
            validateClassifyManifest(
                `<classify><memory id="1" importance="50"/></classify>`,
                new Set([1, 2]),
            ),
        ).toThrow(/missing id 2/);
        expect(() =>
            validateClassifyManifest(
                `<classify><memory id="1" importance="50"/><memory id="9" importance="20"/></classify>`,
                new Set([1]),
            ),
        ).toThrow(/unknown id 9/);
    });
});

describe("buildClassifyPrompt", () => {
    it("renders the pool and instructs a single <classify> manifest", () => {
        const prompt = buildClassifyPrompt({
            projectPath: "git:abc",
            memoryDomain: "coding-project",
            memories: [
                {
                    id: 1,
                    category: "ARCHITECTURE",
                    content: "foo",
                    importance: 50,
                    scope: "project",
                    shareable: false,
                },
            ],
        });
        expect(prompt).toContain("[1] ARCHITECTURE");
        expect(prompt).toContain("Emit one <classify> manifest");
        // No anchors block when none given.
        expect(prompt).not.toContain("Already-classified reference memories");
    });

    it("renders the anchor block when anchors are provided (Stage 3)", () => {
        const prompt = buildClassifyPrompt({
            projectPath: "git:abc",
            memoryDomain: "coding-project",
            memories: [
                {
                    id: 2,
                    category: "CONSTRAINTS",
                    content: "bar",
                    importance: 50,
                    scope: "project",
                    shareable: false,
                },
            ],
            anchors: [{ id: 99, category: "ARCHITECTURE", content: "anchor", importance: 80 }],
        });
        expect(prompt).toContain("Already-classified reference memories");
        expect(prompt).toContain("[99] ARCHITECTURE importance=80");
        expect(prompt).toContain("do NOT re-score them");
    });
});

describe("classify prompt is scored on the active domain's scale", () => {
    it("gives the companion pool an emotional-anchor protect band and not the coding scale", () => {
        const companion = classifySystemPromptForDomain("ongoing-interaction");
        // The protect band the coding scale lacks: a nickname/song/ritual or a stated boundary
        // floors high enough to survive a budget squeeze.
        expect(companion).toContain("Protect band (**>=75**)");
        expect(companion).toContain("an agreed nickname");
        expect(companion).toContain("a song, phrase, code word");
        expect(companion).toContain("a stated boundary or prohibition");
        expect(companion).toContain("scores at least **80**");
        expect(companion).toContain("Low band (**1-30**)");
        // A companion memory is never shared into another project's view.
        expect(companion).toContain('Always set `shareable="false"`');
        // The coding questions must not be the scale a relationship is scored on.
        expect(companion).not.toContain("wrong code, wasted time");
        expect(companion).not.toContain("would a teammate working on THIS SAME project");
    });

    it("keeps the upstream coding scale for the coding domain", () => {
        expect(classifySystemPromptForDomain("coding-project")).toBe(CLASSIFY_SYSTEM_PROMPT);
        expect(CLASSIFY_SYSTEM_PROMPT).toContain("wrong code, wasted time");
        // Nor does the companion scale leak the other way.
        expect(CLASSIFY_SYSTEM_PROMPT).not.toContain("Protect band (**>=75**)");
    });

    it("names the pool by domain so the two prompts cannot be confused in a trace", () => {
        const memory = {
            id: 1,
            category: "SEMANTIC_MEMORY",
            content: "你给我起的小名叫阿星。",
            importance: 50,
            scope: "project" as const,
            shareable: false,
        };
        expect(
            buildClassifyPrompt({
                projectPath: "git:companion",
                memoryDomain: "ongoing-interaction",
                memories: [memory],
            }),
        ).toContain("## Task: Classify Companion Memories");
        expect(
            buildClassifyPrompt({
                projectPath: "git:project",
                memoryDomain: "coding-project",
                memories: [{ ...memory, category: "PROJECT_RULES", content: "Run the suite." }],
            }),
        ).toContain("## Task: Classify Project Memories");
    });
});
