/**
 * classify-memories prompt + manifest parser (non-agentic single-shot transform).
 *
 * classify scores each memory's importance (1-100), scope, and shareability from
 * the memory TEXT alone (no code inspection). The reworked task is a PURE
 * transform: the host renders one prompt, the zero-tool dreamer-classifier agent
 * emits ONE XML manifest, and the host batch-applies the columns via
 * setMemoryClassification (cache-neutral). No per-memory tool calls.
 *
 * Importance/scope/shareability GUIDANCE is the harness-validated text (DS4F:
 * 229 importances assigned, correct discrimination, 4/4 private controls held).
 */

import type { MemoryDomain } from "../memory/domain";
import {
    assertManifestCoversExactly,
    assertNoDuplicateManifestIds,
    assertParsedManifestNonEmpty,
    describeUnrecognizedManifestShape,
    extractCompleteManifestBody,
} from "./manifest-parser";

export interface ClassifyPromptMemory {
    id: number;
    category: string;
    content: string;
    importance: number;
    scope: "project" | "ecosystem" | "universe";
    shareable: number | boolean;
}

/** A few already-classified memories shown as scoring ANCHORS in Stage 3 (large
 *  pools), so the model calibrates the new/changed memories against the existing
 *  distribution instead of re-scoring in a vacuum. */
export interface ClassifyAnchorMemory {
    id: number;
    category: string;
    content: string;
    importance: number;
}

const SCORING_GUIDANCE = `### How to score importance (1-100)
Importance decides which memories survive when the injected memory block is over budget: high scores stay in context, low scores drop first. So the score is only useful if it **discriminates** — if most memories land in the same band, you have not classified them, you have just labelled them.

Use judgment, not a formula. Blend:
- **Durability / decay-rate value:** Will this fact still matter weeks from now, across sessions?
- **Operational impact:** Would missing this fact cause wrong code, wasted time, broken workflows, or violated constraints?

Most memories are ordinary working facts — they belong in the middle, not the top. Reserve the high band for the genuinely load-bearing handful a teammate would be sunk without; push routine observations, one-off details, and now-obvious facts down. A "real, true fact" is not automatically important — truth is not importance.

Rough anchors (not quotas — spread naturally within them): transient/obvious observations 1-30, ordinary helpful project facts 40-65, load-bearing rules/architecture/constraints 70-100. A constraint that is a genuine must/never/always rule the project actively depends on floors around 60; but not every memory in a category is load-bearing — a niche, dated, or narrowly-scoped external quirk can sit lower even if it is a "constraint". Score the fact, not the label. If you assigned most of the pool to one band, re-read and differentiate.

One hard floor: an operating rule whose VIOLATION causes a public-facing or irreversible mistake — posting under the wrong identity, committing/pushing without approval, leaking private content, running destructive commands — scores at least 80. These rules only work if they are always in view; a mid-band score silently drops them from context exactly when the pool grows, and the violation happens. Judge by consequence-of-forgetting, not by how mundane the rule text reads.

### Scope
- \`project\` — only meaningful inside this repository/product (default when uncertain).
- \`ecosystem\` — useful to sibling projects in the same stack, harness, provider, or company ecosystem.
- \`universe\` — broadly true outside this codebase (protocol/platform/API facts), still written as a concise memory.

### Shareability
Shareability is about EXPOSURE, not scope: **would a teammate working on THIS SAME project benefit from seeing this memory, and is it free of anything personal, local, or sensitive?** If yes, set \`shareable="true"\`. This is the COMMON case — most project knowledge is exactly what you'd hand a new teammate: architecture, design rules, conventions, constraints, file locations, hard-won gotchas. Mark those shareable even though they are specific to this repo's internals.

Keep \`shareable="false"\` only for what is tied to the USER or their machine rather than the project: personal/absolute paths, usernames, local or private endpoints (e.g. localhost), credentials/secrets/tokens, customer data, machine-specific config, and personal working-style preferences. A fact's scope does NOT decide shareability. The host also fails closed and forces secret/credential/personal-path text to private regardless.`;

const OUTPUT_CONTRACT = `Output ONE XML manifest at the very end and NOTHING else — no narration, no per-memory commentary, no reasoning:
<classify>
<memory id="N" importance="75" scope="project" shareable="true"/>
<memory id="M" importance="20" scope="universe" shareable="false"/>
</classify>

Rules:
- Every memory in the pool below MUST appear exactly once.
- importance is an integer 1-100; scope is one of project|ecosystem|universe; shareable is true|false.`;

export const CLASSIFY_SYSTEM_PROMPT = `You are a memory classifier for the magic-context system. You classify project memories by metadata only. You do NOT rewrite, merge, archive, verify, or create memories, and you do NOT read code — you judge each memory from its own text.

${SCORING_GUIDANCE}

${OUTPUT_CONTRACT}`;

/**
 * The companion domain's importance scale: what a relationship forgets first, not what a
 * repository loses.
 *
 * <p>
 * A SEPARATE SCALE, NOT A FOOTNOTE ON THE CODING ONE. The coding guidance scores a fact by
 * wrong code, wasted time and broken workflows — questions a nickname, a taught song or a
 * stated boundary cannot answer, so the most load-bearing companion memories fell into the
 * "ordinary working fact" band and were evicted first when the injection budget tightened.
 * The protect band below is what keeps an agreed nickname, a shared ritual or a stated
 * boundary in view across a night's gap.
 * </p>
 */
const COMPANION_SCORING_GUIDANCE = `### How to score importance (1-100)
Importance decides which memories survive when the injected memory block is over budget: high scores stay in context, low scores drop first. So the score is only useful if it **discriminates** — if most memories land in the same band, you have not classified them, you have just labelled them.

Score by what would be lost if she forgot it:
- **Would the two of them lose something only they share?** A nickname, a song or phrase one taught the other, a treasured object or place, a ritual they keep.
- **Would forgetting it hurt the player?** A stated preference, a boundary, or something they said they care about.
- **Is it still true next week, in a different session?**

Protect band (**>=75**) — reserve it for the things that are only theirs, or that describe a limit she must never cross:
- an agreed nickname, form of address, or way of calling each other;
- a song, phrase, code word, joke or ritual one of them taught or agreed with the other;
- an object, place, or shared habit either of them said they treasure;
- an important emotional milestone the player stated or confirmed;
- any stated preference or safety boundary: what she must never do, what the player never wants.

Middle band (**40-65**) — ordinary context about how the two of them play together: a routine they fell into, a place they like, a way of working that is useful but not defining.

Low band (**1-30**) — run-of-the-mill session trivia: what happened this afternoon, a completed chore, a transient mood, a passing observation. These are exactly what a decay window should drop first.

One hard floor: a stated boundary or prohibition whose violation would hurt or betray the player scores at least **80**. Judge by consequence-of-forgetting, not by how casually it was said.

### Scope
- \`project\` — this continuity's own memory (the answer for almost every companion memory).
- \`ecosystem\` and \`universe\` almost never apply here: they describe reach outside one continuity, which a relationship memory does not have.

### Shareability
Always set \`shareable="false"\`. These memories describe one player's relationship; surfacing them in another project's memory view would leak that player's life into an unrelated workspace. Nothing in this pool is project knowledge to hand to a teammate.`;

/** The classify system prompt one domain's memories are scored under; its scale must match the domain. */
export function classifySystemPromptForDomain(domain: MemoryDomain): string {
    return domain === "ongoing-interaction"
        ? `You are a memory classifier for the magic-context companion system. You classify companion memories by metadata only. You do NOT rewrite, merge, archive, verify, or create memories — you judge each memory from its own text.\n\n${COMPANION_SCORING_GUIDANCE}\n\n${OUTPUT_CONTRACT}`
        : CLASSIFY_SYSTEM_PROMPT;
}

function renderPool(memories: ClassifyPromptMemory[]): string {
    return memories
        .map(
            (m) =>
                `[${m.id}] ${m.category} (current: importance=${m.importance} scope=${m.scope} shareable=${Boolean(m.shareable)})\n${m.content}`,
        )
        .join("\n\n");
}

function renderAnchors(anchors: ClassifyAnchorMemory[]): string {
    if (anchors.length === 0) return "";
    const list = anchors
        .map((a) => `[${a.id}] ${a.category} importance=${a.importance}\n${a.content}`)
        .join("\n\n");
    return `### Already-classified reference memories (calibrate against these — do NOT re-score them, they are NOT in your output)
${list}

`;
}

/**
 * Build the classify prompt for a batch. `anchors` (optional) are existing
 * classified memories shown for distribution calibration in large pools; they
 * are NOT scored and must NOT appear in the manifest.
 */
export function buildClassifyPrompt(args: {
    projectPath: string;
    memories: ClassifyPromptMemory[];
    anchors?: ClassifyAnchorMemory[];
    memoryDomain: MemoryDomain;
}): string {
    const subject = args.memoryDomain === "ongoing-interaction" ? "Companion" : "Project";
    return `## Task: Classify ${subject} Memories

**Project:** ${args.projectPath}

Score EVERY memory in the pool below. Emit one <classify> manifest covering every id.

${renderAnchors(args.anchors ?? [])}### Memory pool to classify
${renderPool(args.memories)}`;
}

export interface ParsedClassification {
    id: number;
    importance?: number;
    scope?: "project" | "ecosystem" | "universe";
    shareable?: boolean;
}

const SCOPES = new Set(["project", "ecosystem", "universe"]);

function classifyBody(text: string): string {
    try {
        return extractCompleteManifestBody(text, "classify");
    } catch (error) {
        const described = describeUnrecognizedManifestShape(text, "classify", "memory");
        if (!described.startsWith("parsed zero entries")) throw new Error(described);
        throw error;
    }
}

/** Parse the agent's complete `<classify>` manifest. A missing root close tag is
 *  treated as truncation and rejects the whole batch. A well-formed root with
 *  no `<memory>` entries is a format miss, not success. */
export function parseClassifyManifest(text: string): ParsedClassification[] {
    const out: ParsedClassification[] = [];
    const body = classifyBody(text);
    for (const m of body.matchAll(/<memory\b([^>]*)\/?>/g)) {
        const attrs = m[1];
        const idMatch = attrs.match(/\bid\s*=\s*"(\d+)"/);
        if (!idMatch) throw new Error("classify manifest entry missing numeric id");
        const id = Number.parseInt(idMatch[1], 10);
        if (!Number.isInteger(id)) throw new Error("classify manifest entry missing numeric id");

        const entry: ParsedClassification = { id };
        const impMatch = attrs.match(/\bimportance\s*=\s*"(\d+)"/);
        if (impMatch) {
            const imp = Number.parseInt(impMatch[1], 10);
            if (Number.isInteger(imp)) entry.importance = Math.max(1, Math.min(100, imp));
        }
        const scopeMatch = attrs.match(/\bscope\s*=\s*"([a-z]+)"/i);
        if (scopeMatch) {
            const scope = scopeMatch[1].toLowerCase();
            if (!SCOPES.has(scope)) throw new Error(`classify manifest invalid scope ${scope}`);
            entry.scope = scope as ParsedClassification["scope"];
        }
        const shareMatch = attrs.match(/\bshareable\s*=\s*"(true|false|1|0)"/i);
        if (shareMatch) {
            const v = shareMatch[1].toLowerCase();
            entry.shareable = v === "true" || v === "1";
        }
        if (entry.importance === undefined && !entry.scope && entry.shareable === undefined) {
            throw new Error(`classify manifest entry ${id} missing classification fields`);
        }
        out.push(entry);
    }
    if (out.length === 0 && body.trim().length > 0) {
        throw new Error(describeUnrecognizedManifestShape(text, "classify", "memory"));
    }
    assertNoDuplicateManifestIds(
        out.map((entry) => entry.id),
        "classify",
    );
    return out;
}

/** Retry-time contract: non-empty parse + exact id coverage. Apply still
 *  re-asserts coverage as the final belt. */
export function validateClassifyManifest(
    text: string,
    expectedIds: ReadonlySet<number>,
): ParsedClassification[] {
    const parsed = parseClassifyManifest(text);
    assertParsedManifestNonEmpty(parsed.length, expectedIds.size, text, "classify", "memory");
    assertManifestCoversExactly(
        parsed.map((entry) => entry.id),
        expectedIds,
        "classify",
    );
    return parsed;
}
