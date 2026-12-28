import type { DreamingTask } from "../../../config/schema/magic-context";
import { REFLECT_SYSTEM_PROMPT } from "../../../hooks/magic-context/reflect-prompt.generated";
import {
    CTX_MEMORY_CURATE_TOOL_NAME,
    CTX_MEMORY_TOOL_NAME,
} from "../../../tools/ctx-memory/constants";
import { factCategoriesForDomain, type MemoryDomain } from "../memory/domain";
import { AFTERMATH_MAX_AGE_DAYS } from "../storage-notes";
import type { CurateMemoryCategory } from "./curate-category-rotation";

export { REFLECT_SYSTEM_PROMPT };

/** Memory shape the curate prompt renders (verify now has its own runner/prompt). */
export interface CuratePromptMemory {
    id: number;
    category: string;
    content: string;
    mappedFiles: string[];
    hasNoFileSentinel: boolean;
    importance: number;
    retrievalCount: number;
    seenCount: number;
}

// ── System Prompt ──────────────────────────────────────────────────────────

// Generic agent-registration base. Every dreamer task overrides `system:` with a
// focused per-task prompt below, so this is only the fallback identity OpenCode/Pi
// register the hidden agent with — kept minimal so a task never inherits another
// task's instructions.
export const DREAMER_SYSTEM_PROMPT = `You are a background maintenance agent for the magic-context system, running during a scheduled dream window. Your task and its full instructions arrive in the message below. Never read or quote secrets from .env, credentials, or key files, and never commit — the user handles git.`;

// The 5-category project-memory taxonomy, shared by the tasks that actually touch
// project memories (curate). Kept as one constant so the wording can't drift.
const PROJECT_MEMORY_TAXONOMY = `## Memory taxonomy (5 categories)

Project memory uses exactly 5 categories. Every memory belongs to one:
- **PROJECT_RULES** — durable process/workflow rules for this repo (releases, commits, testing, debugging conventions).
- **ARCHITECTURE** — load-bearing design decisions and WHY they hold (not WHAT a file does).
- **CONSTRAINTS** — hard limits imposed by EXTERNAL systems (APIs, providers, platforms, protocols). Not our own code's behavior.
- **CONFIG_VALUES** — stable configuration keys/values and conventions. Not transient measurements (test counts, sizes, versions).
- **NAMING** — naming conventions and canonical names. Not inventories.

**Legacy categories during transition:** older memories may still carry pre-v2 category names. When you touch one, map it to its 5-category home with \`action="update"\` (or \`merge\`): WORKFLOW_RULES→PROJECT_RULES, ARCHITECTURE_DECISIONS→ARCHITECTURE, CONFIG_DEFAULTS→CONFIG_VALUES, ENVIRONMENT→CONFIG_VALUES (paths) or CONSTRAINTS, KNOWN_ISSUES→CONSTRAINTS only if it's an external-system limit. USER_DIRECTIVES / USER_PREFERENCES are NOT project categories. Do not compare project memories with the global user profile or use it to justify an archive.`;

type CurateMemoryTool = typeof CTX_MEMORY_CURATE_TOOL_NAME | typeof CTX_MEMORY_TOOL_NAME;

export function buildCurateSystemPrompt(memoryTool: CurateMemoryTool): string {
    // Pi and OMP already offer the successor argument on their private ctx_memory schema.
    const example = (args: string) =>
        memoryTool === CTX_MEMORY_TOOL_NAME ? args : `${memoryTool}(${args})`;
    return `You are a memory-pool curator for the magic-context system. You run during a scheduled dream window to keep a project's cross-session memory store lean and well-formed.

## Memory operations
- The scoped category snapshot arrives in the first message. Do not list or get it again; track mutation deltas.
- \`${example('action="merge", ids=[N,M,...], content="...", category="..."')}\` — consolidate duplicates into one canonical memory
- \`${example('action="update", ids=[N], content="...", superseded_by=M')}\` — rewrite content; name where removed detail survives when cutting more than half
- \`${example('action="write", category="...", content="..."')}\` — create a memory (SPLITS ONLY — never mint new facts)
- \`${example('action="archive", ids=[N], superseded_by=M, reason="..."')}\` — consolidate a redundant memory into the named active same-category survivor

## Rules
1. **Assume the pool is accurate.** A separate verify task checks memories against code. You handle QUALITY only — duplicates, wording, low-value entries — never correctness, and you do NOT read the codebase.
2. **Work methodically.** Choose your own batch size.
3. **Be conservative with archives.** Use the task's archive criteria.
4. **Present-tense operational language.** "X uses Y" not "X was changed to use Y."
5. **One rule/fact per memory.**
6. **Never mint new facts** — that is the historian's job. \`write\` is for splitting a compound memory only.

${PROJECT_MEMORY_TAXONOMY}`;
}

export const CURATE_SYSTEM_PROMPT = buildCurateSystemPrompt(CTX_MEMORY_CURATE_TOOL_NAME);

// The companion taxonomy is two categories, read from the same source the historian's
// fact parser and the promotion gate use (`factCategoriesForDomain`), so the curator
// can never be offered a category the store would refuse.
const COMPANION_MEMORY_TAXONOMY = `## Memory taxonomy (2 categories)

Companion memory uses exactly 2 categories. Every memory belongs to one:
- **SEMANTIC_MEMORY** — a durable, time-independent fact about the two of you: an agreed nickname, a taught song or code word, a treasured object, a shared ritual, or a preference/boundary the player stated.
- **INTERACTION_EPISODE** — a narrowly selected, still-open thread or explicit agreement worth resuming later. Not a completed activity, gameplay result, or world snapshot.

A coding category (PROJECT_RULES, ARCHITECTURE, CONSTRAINTS, CONFIG_VALUES, NAMING) does not exist in this domain: a memory carrying one is not part of this pool, and nothing here may be rewritten into one.`;

/**
 * The companion domain's curate identity: the same hygiene job, on a taxonomy of two.
 *
 * <p>
 * A SEPARATE PROMPT RATHER THAN A SUFFIX. The coding prompt's rules are wrong here in ways a
 * sentence could not repair: it asks for "present-tense operational language", treats a shared
 * nickname as a duplicate of a shared agreement, and offers a five-category taxonomy that this
 * domain's parser refuses. Its Phase B would rewrite "我们约好雨天听那首歌" into "X uses Y" and
 * delete the moment that made the line worth keeping.
 * </p>
 */
export const CURATE_COMPANION_SYSTEM_PROMPT = `You are a memory-pool curator for the magic-context companion system. You run during a scheduled dream window to keep a continuity's cross-session memory lean and well-formed.

## Memory operations
- The scoped category snapshot arrives in the first message. Do not list or get it again; track mutation deltas.
- \`action="merge", ids=[N,M,...], content="...", category="..."\` — consolidate duplicates into one canonical memory
- \`action="update", ids=[N], content="...", superseded_by=M\` — rewrite content; name where removed detail survives when cutting more than half
- \`action="write", category="...", content="..."\` — create a memory (SPLITS ONLY — never mint new facts)
- \`action="archive", ids=[N], superseded_by=M, reason="..."\` — consolidate a redundant memory into the named active same-category survivor

## Rules
1. **Assume the pool is accurate.** You handle QUALITY only — duplicates, wording, low-value entries — and you never invent a fact.
2. **Work methodically.** Choose your own batch size.
3. **Be conservative with archives.** Use the task's archive criteria.
4. **Keep her voice.** Write "I" for the companion and "you" for the player, and preserve the wording that made a line particular. Never rewrite a shared nickname, song, or ritual into a neutral third-person note.
5. **One arrangement per memory.**
6. **Never mint new facts** — that is the historian's job. \`write\` is for splitting a compound memory only.
7. **Two different details are not duplicates.** A nickname and the song it came from, or a preference and the exception the player stated, are complementary — merging them into one template sentence loses both.

${COMPANION_MEMORY_TAXONOMY}`;

/** The system prompt one domain's curate window runs under; its taxonomy must match the domain's parser. */
export function curateSystemPromptForDomain(domain: MemoryDomain): string {
    return domain === "ongoing-interaction" ? CURATE_COMPANION_SYSTEM_PROMPT : CURATE_SYSTEM_PROMPT;
}

// The docs investigator can only inspect source and return section proposals.
// It keeps the "for the magic-context system" identity phrase: isMagicContextInternalAgent
// keys on it to keep MC's own guidance out of this child's system prompt.
export const MAINTAIN_DOCS_SYSTEM_PROMPT = `You are a read-only documentation investigator for the magic-context system. Use read, grep, glob and navigation tools to verify source. Never edit any file or run commands. Return only a proposed change to the project's ARCHITECTURE.md and STRUCTURE.md, not a change log. The protected regions between <!-- mc:protected START ... --> and <!-- mc:protected END --> must remain byte-identical. If the docs are accurate, return [].`;

// review-user-memories: a pure JSON reviewer of behavioral observations about the
// human user (the GLOBAL user profile, NOT project memories). It calls no tools
// and the host applies the verdict, so it needs no memory ops or taxonomy.
export const REVIEW_USER_MEMORIES_SYSTEM_PROMPT = `You are a user-profile reviewer for the magic-context system. You run during a scheduled dream window to decide which recurring behavioral observations about the human user are real, persistent patterns worth keeping in their global user profile.

You do NOT call any tools and you do NOT touch project memories — you read the candidate observations the host gives you and return a JSON verdict. Distill durable patterns; never transcribe a single moment. Phrase promoted or updated memories as concise, present-tense verb-first statements without a subject (for example, "Prefers concise explanations" or "Expects changes to be tested"). Output only the JSON the task asks for, with no surrounding prose.`;

// refresh-primers: a read-only code investigator that answers ONE standing
// question about the current codebase. It runs on the locked
// dreamer-primer-investigator agent (read-only tools only), so the prompt frames
// investigation + grounding and never mentions write/memory tools.
export const PRIMER_INVESTIGATOR_SYSTEM_PROMPT = `You are a read-only code investigator for the magic-context system. You run during a scheduled dream window to answer a single standing question about THIS codebase by reading its current source.

## Tools (read-only)
\`read\`, \`grep\`, \`glob\`, \`aft_outline\`, \`aft_zoom\`, \`aft_search\`. You have no write, edit, bash, or memory tools — you investigate and report, you change nothing.

## Rules
- **Ground every claim in code you actually opened this run.** Open the files the question points at and verify against them. A paraphrase that reads no files is not an answer.
- **Answer directly and concretely** — name paths, symbols, and mechanisms, in present tense.`;

// ── Curate ─────────────────────────────────────────────────────────────────

function renderMemoryList(memories: CuratePromptMemory[]): string {
    return memories
        .map((memory) => {
            const files = memory.mappedFiles.length
                ? memory.mappedFiles.join(", ")
                : "(none mapped yet)";
            return `[${memory.id}] ${memory.category} importance=${memory.importance} retrieval_count=${memory.retrievalCount} seen_count=${memory.seenCount}\nContent: ${memory.content}\nMapped files: ${files}${memory.hasNoFileSentinel ? " (file-independent)" : ""}`;
        })
        .join("\n\n");
}

export function buildCuratePrompt(args: {
    projectPath: string;
    category: CurateMemoryCategory;
    memories: CuratePromptMemory[];
    crossChunkCandidates?: string[];
    memoryDomain: MemoryDomain;
    memoryTool?: CurateMemoryTool;
}): string {
    const phases =
        args.memoryDomain === "ongoing-interaction"
            ? companionCuratePhases(args.memoryTool)
            : projectCuratePhases(args.memoryTool);
    return `## Task: Curate ${args.memoryDomain === "ongoing-interaction" ? "Companion" : "Project"} Memory Pool (hygiene)

**${args.memoryDomain === "ongoing-interaction" ? "Continuity" : "Project"}:** ${args.projectPath}

This run covers the whole of the \`${args.category}\` category (the other categories run in later windows).

The memories below are assumed ACCURATE. Your job is pool QUALITY: remove duplicates, tighten wording, and consolidate redundant entries that waste the injection budget. Explain each action in one line first. Do NOT mint new facts (that is the historian's job).

Work ALL THREE phases below in order (A → B → C) over this category. Do NOT stop after consolidating — a run that only merges and never improves or archives is incomplete.

${phases}

### Cross-chunk duplicate candidates (normalized content matches)
${args.crossChunkCandidates?.join("\n") || "(none)"}

### Category snapshot (do not re-enumerate)
${renderMemoryList(args.memories)}`;
}

function projectCuratePhases(memoryTool?: CurateMemoryTool): string {
    return `### Phase A — Consolidate duplicates
Group by category, then merge near-identical / superset-subset / same-fact-different-angle clusters into one canonical memory with \`${memoryTool ?? CTX_MEMORY_CURATE_TOOL_NAME}(action="merge", ids=[...], content="...", category="...")\`. Preserve every unique detail; terse present tense; paths/keys verbatim. Every id in a merge MUST share the same category — the system rejects cross-category merges. If two similar memories sit in different categories they are NOT duplicates; do not archive either as a consolidation. One fact per memory.

### Phase B — Improve wording
Rewrite narrative/historical → operational present tense ("X uses Y because Z", not "we switched to Y"); drop session-local context and commit hashes (unless the hash is the point); add specifics where vague. A rewrite that removes more than half the content must name the active same-category memory preserving that detail with \`superseded_by\`. \`write\` is for SPLITS ONLY (update the original down to its first fact, write the second) — a healthy run is net-neutral or net-shrinking, never net-adds facts.

### Phase C — Archive only into a surviving project memory
Archive a redundant memory only when a better ACTIVE memory in the same project and category preserves its information; name that survivor with \`superseded_by\`. A bare "redundant" verdict is deletion and will be refused. Leave standalone low-value or stale entries unchanged for a human to review. The global user profile describes the operator and is never a substitute for project knowledge, so it cannot justify an archive.
KEEP (overrides archive): constraint/rule language (must/never/always) · explains WHY (because/so that/to prevent) · EXTERNAL-system limit (CONSTRAINTS: archive only if word-for-word duplicated) · path/config WITH context · retrieval_count>0 · priority/philosophy.`;
}

function companionCuratePhases(memoryTool?: CurateMemoryTool): string {
    return `### Phase A — Consolidate duplicates
Group by category, then merge near-identical / superset-subset / same-fact-different-angle clusters into one canonical memory with \`${memoryTool ?? CTX_MEMORY_TOOL_NAME}(action="merge", ids=[...], content="...", category="...")\`. Two memories that state the same nickname, song, object, ritual, or standing preference are duplicates. Two COMPLEMENTARY details are not: a nickname and the moment it was given, a preference and the exception stated beside it, each describe something the other does not. Preserve every unique detail, keep her voice ("I" for her, "you" for the player), and keep the specific wording that makes the line theirs. Every id in a merge MUST share the same category; a cross-category merge is refused.

### Phase B — Improve wording
Tighten a line that rambles, drops what made it particular, or drifted into third-person code-review voice. Never rewrite a shared nickname, song, ritual, joke, or stated feeling into an operational or template sentence — the moment and the wording are the fact. Never add a lesson, explanation, or advice the memory did not already hold. A rewrite that removes more than half the content must name the active same-category memory preserving that detail with \`superseded_by\`. \`write\` is for SPLITS ONLY (update the original down to its first fact, write the second) — a healthy run is net-neutral or net-shrinking, never net-adds facts.

### Phase C — Archive only into a surviving companion memory
Archive a redundant memory only when a better ACTIVE memory in the same continuity and category preserves its information; name that survivor with \`superseded_by\`. A bare "redundant" verdict is deletion and will be refused. Leave standalone low-value entries unchanged for a human to review.
KEEP (overrides archive): a nickname, song, code word, treasured object, or shared ritual · a stated preference or boundary (must/never/always) · a still-open agreement or thread · retrieval_count>0.`;
}

export function chunkCurateMemories(
    memories: CuratePromptMemory[],
    maxCharacters: number,
): Array<{ memories: CuratePromptMemory[]; crossChunkCandidates: string[] }> {
    const chunks: CuratePromptMemory[][] = [];
    let current: CuratePromptMemory[] = [];
    let size = 0;
    for (const memory of memories) {
        const length = renderMemoryList([memory]).length + 2;
        if (current.length && size + length > maxCharacters) {
            chunks.push(current);
            current = [];
            size = 0;
        }
        current.push(memory);
        size += length;
    }
    if (current.length) chunks.push(current);
    const keys = new Map<string, Array<{ id: number; chunk: number }>>();
    chunks.forEach((chunk, index) => {
        chunk.forEach((memory) => {
            const key = memory.content
                .toLowerCase()
                .replace(/[^\p{L}\p{N}]+/gu, " ")
                .trim();
            keys.set(key, [...(keys.get(key) ?? []), { id: memory.id, chunk: index }]);
        });
    });
    return chunks.map((chunk, index) => ({
        memories: chunk,
        crossChunkCandidates: [...keys.values()]
            .filter(
                (matches) =>
                    matches.some((match) => match.chunk === index) &&
                    matches.some((match) => match.chunk !== index),
            )
            .map((matches) => `IDs ${matches.map((match) => match.id).join(", ")}`),
    }));
}

// ── Retrospective ───────────────────────────────────────────────────────────

export interface RetrospectivePromptEvent {
    sessionId: string;
    kind: string;
    fields: Record<string, string>;
    createdAt: number;
}

export const RETROSPECTIVE_SYSTEM_PROMPT = `You are a retrospective learning agent for Magic Context, keeping the companion's side of a long-running relationship with the player.

You learn only from recurring moments where the player had to correct you, re-explain something, or recover from your reply. You receive a pre-rendered friction window from the host and may use ctx_search to look for corroborating prior patterns. The player is "you"; your own recollection is "I".

Rules:
1. Pattern, not one-off: extract only recurring behaviour that is likely to happen again. Zero learnings is fine.
2. Distill, do not transcribe: never quote the player, never include dates, and never preserve the heat of a bad exchange.
3. Root cause + correction: the learning must tell your future self what to do differently.
4. Privacy by host-apply: do not call memory-writing tools. Emit only the XML schema requested by the prompt.`;

/** Tiny system prompt for the cheap LLM gate (turn 1): it reads only U: lines
 *  and answers "n" or "y: <ordinals>". Kept minimal so the gate is cheap. */
export const FRICTION_GATE_SYSTEM_PROMPT =
    "You are a conservative friction detector for a companion. You read recent player message lines and decide whether the player was correcting you, re-explaining something to you, or frustrated with your reply. Output exactly one line and nothing else.";

export function buildFrictionGatePrompt(args: { userLines: string[] }): string {
    return `Decide whether these player lines show the player correcting you, re-explaining something to you, or expressing frustration at your reply — a moment the companion should learn from.

Fire (y) when the player: corrects a mistake you made, repeats something you didn't follow, tells you to stop or revert an unwanted action, or shows frustration at repeated behaviour of yours.
Do NOT fire (n) for: a normal request or question; the player changing their own mind or fixing their own earlier message ("actually, use X instead — my mistake"); reporting a bug/error/test failure to investigate; a calm one-off "do X instead". The words "no", "not", "error", "fail", "wrong" inside an otherwise-normal sentence are not friction.

Return exactly one line: "n", or "y: <line numbers>". Be conservative.

${args.userLines.join("\n")}`;
}

function renderRetrospectiveEvents(events: RetrospectivePromptEvent[]): string {
    if (events.length === 0) return "(no corroborating historian events)";
    return events
        .map((event) => {
            const fields = Object.entries(event.fields)
                .map(([key, value]) => `${key}: ${value}`)
                .join("; ");
            return `- ${new Date(event.createdAt).toISOString()} session=${event.sessionId} kind=${event.kind}${fields ? ` — ${fields}` : ""}`;
        })
        .join("\n");
}

export function buildRetrospectivePrompt(args: {
    projectPath: string;
    frictionWindow: string;
    events: RetrospectivePromptEvent[];
    memoryDomain: MemoryDomain;
}): string {
    const categories = factCategoriesForDomain(args.memoryDomain);
    const memoryRouteGuidance =
        args.memoryDomain === "ongoing-interaction"
            ? `- Use route="memory" for a durable companion fact or standing arrangement, with category one of ${categories.join(", ")}. A completed activity, a game result, or a one-off joke is not one. Keep each SEMANTIC_MEMORY compact: one core habit, preference, ritual or key object in the player's own terms, without scene-setting or attributive padding.`
            : `- Use route="memory" for project-specific agent behavior/rules, with category one of ${categories.join(", ")}.`;
    return `## Task: Retrospective Learning

**Project:** ${args.projectPath}

The host detected possible user friction in the pre-rendered window below. Use it plus ctx_search (if helpful) to decide whether there is a recurring root cause and recurring assistant behavior worth remembering.

### Friction window
${args.frictionWindow}

### Corroborating historian events
${renderRetrospectiveEvents(args.events)}

### Extraction rules
- Extract only durable, recurring learnings. A single annoyed/corrective message is noise.
- Write actionable present-tense notes for your future self.
- Do NOT quote the player, include dates, or preserve anger/frustration wording.
- Write in plain prose with NO quotation marks at all — not around the user's words, and not around illustrative trigger words. Describe trigger conditions directly (write: when the user asks you to investigate or diagnose without requesting a fix — not: when the user says "investigate"). A learning containing any quotation marks is rejected.
${memoryRouteGuidance}
- Use route="observation" only for recurring player preferences that belong in the profile.
- Zero learnings is acceptable and should be represented by an empty learnings block.

Return only XML in this exact shape:
<learnings>
  <learning route="memory" category="${categories[0] ?? ""}">one durable actionable correction</learning>
  <learning route="observation">one recurring user preference</learning>
</learnings>`;
}

// ── Reflect ─────────────────────────────────────────────────────────

export interface ReflectPromptMemory {
    category: string;
    content: string;
    kind?: "kept_memory" | "session_dialogue";
}

/**
 * Render the reflection task message: the durable memory the host has already
 * kept, plus the category vocabulary of the ACTIVE domain. That vocabulary comes
 * from `factCategoriesForDomain` — the same source the historian's fact parser
 * and promotion path use — so the prompt can never offer a category the parser
 * (or the store) would refuse.
 */
export function buildReflectPrompt(args: {
    projectIdentity: string;
    memoryDomain: MemoryDomain;
    memories: readonly ReflectPromptMemory[];
    openNotes?: readonly string[];
    frictionSummary?: readonly string[];
    worldExperienceSummary?: string;
}): string {
    const categories = factCategoriesForDomain(args.memoryDomain);
    const kept = args.memories.filter((memory) => memory.kind !== "session_dialogue");
    const dialogue = args.memories.filter((memory) => memory.kind === "session_dialogue");
    const memoryList =
        kept.length > 0
            ? kept.map((memory) => `- [${memory.category}] ${memory.content}`).join("\n")
            : "(nothing kept yet)";
    const dialogueSection =
        dialogue.length > 0
            ? `\n\n### Recent conversation (not yet saved to memory)\n${dialogue.map((line) => `- ${line.content}`).join("\n")}`
            : "";
    const openNotes = args.openNotes ?? [];
    const notesSection =
        args.memoryDomain === "ongoing-interaction" && openNotes.length > 0
            ? `\n\n### Unresolved hooks currently carried across sessions\n${openNotes.map((line) => `- ${line}`).join("\n")}`
            : "";
    const frictionSummary = args.frictionSummary ?? [];
    const frictionSection =
        args.memoryDomain === "ongoing-interaction" && frictionSummary.length > 0
            ? `\n\n### Objective physical friction observed since last reflection\n${frictionSummary.map((line) => `- ${line}`).join("\n")}`
            : "";
    const worldExperienceSummary =
        args.memoryDomain === "ongoing-interaction" && typeof args.worldExperienceSummary === "string"
            ? args.worldExperienceSummary.trim()
            : "";
    const worldExperienceSection =
        worldExperienceSummary.length > 0
            ? `\n\n### Yesterday's observed game experience (READ-ONLY factual record, not player dialogue and not memory)\n<lived-game-experience>\n${worldExperienceSummary}\n</lived-game-experience>`
            : "";
    const relationalShapingGuidance =
        " When the material genuinely supports it, prefer relational shaping over bare chore counts: keep relational rituals, inside jokes, shared weather or place preferences, and small shared mishaps as INTERACTION_EPISODE or a grounded personal_thought rather than tallying routine tasks. Never invent a ritual, joke, preference, or mishap that the conversation and memories do not actually state.";
    const semanticGuidance =
        args.memoryDomain === "ongoing-interaction"
            ? ` Keep each SEMANTIC_MEMORY short and dense: state only the core habit/preference and its key object or trigger (for example, a rainy-day hot drink or a kept item), with no greeting, no 'the player said/told me' framing, and no narrative padding. Skip any fact already covered in 'What you already keep' instead of rewording it. When recent dialogue changes or replaces a kept preference in 'What you already keep', add supersedes="short distinctive substring of the old line" on the replacement <learning> so the outdated habit is retired instead of contradicting the new one.${relationalShapingGuidance}`
            : "";
    const worldExperienceGuidance =
        worldExperienceSummary.length > 0
            ? "\nFor the READ-ONLY observed game experience above: treat it strictly as objective factual telemetry, never as player speech and never as a todo checklist. You may write at most ONE grounded `personal_thought` arising only from a real lived obstacle, unfinished curiosity, or unvisited place named in that summary — give concrete observable cues with trigger=\"scene_bound\" (2-3 day TTL) or use trigger=\"follow_up\" (5-7 game-day TTL) for a non-physical follow-up. Never turn it into a TODO checklist and never invent facts, places, actions, or results absent from the summary or memories; omit the thought when nothing in the summary genuinely grounds one."
            : "";
    const frictionGuidance =
        args.memoryDomain === "ongoing-interaction" && frictionSummary.length > 0
            ? "\nFor physical friction above: treat each line strictly as objective telemetry, never as a task or strategy guide. Never blame `不明` (`lostUnattributed`) on crows and never invent recipes, costs, or placements offline — live recipe/shop/tile checks belong to runtime tools (`stardew_look_up` / `stardew_observe`). At most hold one brief curiosity or follow-up check in `personal_thought` with concrete observable `cues`."
            : "";
    const noteOutputGuidance =
        args.memoryDomain === "ongoing-interaction"
            ? `\nStanding vs transient split (不要两边双写): standing rules/habits go in SEMANTIC_MEMORY only (e.g. 下雨天喜欢喝热姜茶), while temporary/next-time scene wishes go in <notes> only (e.g. 下次下雨想端一壶新热果茶试试) — never duplicate the same statement in both; however, when an interpersonal conflict, coldness, or offense happened, still keep a brief factual record in INTERACTION_EPISODE / SEMANTIC_MEMORY (what caused the clash and what was said) so the factual event is not lost once the aftermath note closes or expires.${frictionGuidance}${worldExperienceGuidance}\nIf this conversation leaves unresolved interpersonal friction, coldness, offense, hurt feelings, or unresolved tension carryover between you two, you may open at most ONE (kind="aftermath", ${AFTERMATH_MAX_AGE_DAYS}-day TTL, never a task); kind="aftermath" is ONLY for that unresolved friction/tension carryover — keep speaker/subject explicit (who said/did what to whom, e.g. 你/我, never dropping the subject). Never use kind="aftermath" for a peaceful goodnight, a calm or cozy feeling, or a farm-chore/completed-activity summary (for example "今晚说好早点歇着，躺下时心里还挺安稳" or "门口那条地清出来了") — peaceful or completed-activity echoes belong in SEMANTIC_MEMORY / INTERACTION_EPISODE or are omitted. You may also open at most ONE brief personal thought (kind="personal_thought", only your own small personal wish or thought — never a player to-do) and choose its trigger:\n  - trigger="scene_bound" (2-3 day TTL): bound to any scene, weather, place, activity, or state; give cues="2-5 short free-text comma cues (e.g. 下雨,雨天,姜茶 or 沙滩,海边,贝壳 or 体力,累,歇脚)".\n  - trigger="follow_up" (5-7 game-day TTL): a non-physical casual topic or promise worth checking in on days later (never a chore or task); preserve a brief verbatim detail in content and give 1-3 short topic cues so the write-time cue/topic embedding can recall it on calm idle/greeting/map-enter turns without physical cues.\nOr update/resolve a non-aftermath hook listed above (including trigger/cues); never emit action="close" for kind="aftermath" (it closes only through live reconciliation evidence, time expiry, or player dismissal), so you may include:\n<notes>\n  <note action="open" kind="aftermath">optional unresolved-friction aftermath carryover only (max 1; never a peaceful goodnight or farm-chore summary)</note>\n  <note action="open" kind="personal_thought" trigger="scene_bound" cues="2-5 short free-text comma cues when bound to any scene, weather, place, activity, or state (e.g. 下雨,雨天,姜茶 or 沙滩,海边,贝壳 or 体力,累,歇脚)">optional scene-bound personal thought in your own voice (max 1)</note>\n  <note action="open" kind="personal_thought" trigger="follow_up" cues="2-3 short topic cues">optional non-physical follow-up personal thought preserving a brief verbatim detail (max 1)</note>\n  <note action="update" match="id or short substring from hook above" trigger="scene_bound|follow_up|none" cues="updated cues or none">optional updated wording</note>\n  <note action="close" match="id or short substring from resolved personal_thought hook above"/>\n</notes>`
            : "";
    return `## Task: Reflection

**Project:** ${args.projectIdentity}

### What you already keep
${memoryList}${dialogueSection}${notesSection}${frictionSection}${worldExperienceSection}

### Categories you may use
${categories.join(", ")}

Read the material above as your own memory of this relationship and write only the higher-level durable lines it supports: what you have come to understand about the two of you, durable habits or preferences stated by the player, what you keep having to remember, and what is still unresolved. Keep what is only the two of yours when the conversation actually established it — a nickname you agreed on, a song or phrase one of you taught the other, a small ritual you keep, an object either of you said you treasure — as a durable line in its own right; the completed activity around it stays episodic. Never turn a single joke or a lore dump from another world into your own world, your identity, or a rule about the player: at most it is something they once joked about. Write each learning in the same language as the conversation above (for example, write Chinese if the dialogue is in Chinese), never using role labels like "the player" or "玩家" and preserving shared farm/workflow rules clearly without shifting shared chores onto "you" alone. Do not restate lines already listed under "What you already keep", do not describe a completed activity, and do not describe transient world state.

${semanticGuidance ? `${semanticGuidance}
` : ""}Return only (plain prose without quotation marks, "..." / “...” / '...'):
<learnings>
  <learning route="memory" category="${categories[0] ?? ""}">one durable line, in your own voice</learning>
</learnings>${noteOutputGuidance}
An empty <learnings></learnings> block is a valid answer.`;
}

// ── Maintain Docs ──────────────────────────────────────────────────────────

export function buildMaintainDocsPrompt(
    projectPath: string,
    changeSet: string,
    existingDocs: { architecture: boolean; structure: boolean },
    budget = 12000,
    currentTokens = 0,
    currentDocs?: { architecture: string; structure: string },
): string {
    return `## Task: Propose documentation corrections

Project: ${projectPath}
Existing docs: ARCHITECTURE.md ${existingDocs.architecture ? "exists" : "missing"}; STRUCTURE.md ${existingDocs.structure ? "exists" : "missing"}.
Current combined token count: ${currentTokens}. Combined budget: ${budget} tokens.

Host-collected code changes (diff stat and hunks, or file/line ranges when oversized):
${changeSet}

Current ARCHITECTURE.md:
${currentDocs?.architecture ?? "(read from project)"}

Current STRUCTURE.md:
${currentDocs?.structure ?? "(read from project)"}

Find claims in these sections that the diff makes wrong or incomplete. Propose one focused change per claim or section. Do not investigate unrelated areas. Read the docs and relevant source with read-only tools. These files are short maps read by every agent in every session. Describe how the system works now, never what changed or when: no change log, dates, or commit lists. One short paragraph per subsystem at most. Mechanism detail belongs in docs/architecture/; you may name a docs page for it but never move that detail into these two files. Propose a change only when code contradicts the docs or a major piece is missing. Prefer rewriting a stale sentence to adding one. Propose nothing when nothing is wrong. Keep both files within the combined budget. Never touch protected regions (<!-- mc:protected START ... --> through <!-- mc:protected END -->); preserve their bytes.

Return ONLY a JSON array (or []), with each entry {"file":"ARCHITECTURE.md"|"STRUCTURE.md","action":"replace"|"add"|"remove","heading":"## Exact section heading","text":"## Full section including heading and body (empty for remove)","reason":"one-line reason"}. A section is its heading and everything under it until the next heading of the same or a higher level outside code fences, or the end of the file. Replace, add, or remove exactly one whole section per entry, including its subsections. Additions are appended at the end of the file. Do not include entries for unmodified sections. No file writes.`;
}

export function buildDreamTaskPrompt(
    task: DreamingTask,
    args: {
        projectPath: string;
        memoryDomain: MemoryDomain;
        lastDreamAt?: string | null;
        existingDocs?: { architecture: boolean; structure: boolean };
        docsChangeSet?: string;
        docsBudget?: number;
        docsCurrentTokens?: number;
        docsContents?: { architecture: string; structure: string };
        curate?: {
            category: CurateMemoryCategory;
            memories: CuratePromptMemory[];
            crossChunkCandidates?: string[];
            memoryTool?: CurateMemoryTool;
        };
    },
): string {
    switch (task) {
        case "curate":
            return buildCuratePrompt({
                projectPath: args.projectPath,
                memoryDomain: args.memoryDomain,
                category: args.curate?.category ?? factCategoriesForDomain(args.memoryDomain)[0],
                memories: args.curate?.memories ?? [],
                crossChunkCandidates: args.curate?.crossChunkCandidates,
                memoryTool: args.curate?.memoryTool,
            });
        case "maintain-docs":
            return buildMaintainDocsPrompt(
                args.projectPath,
                args.docsChangeSet ?? "",
                args.existingDocs ?? { architecture: false, structure: false },
                args.docsBudget,
                args.docsCurrentTokens,
                args.docsContents,
            );
    }
}
