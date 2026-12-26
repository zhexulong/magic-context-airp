import { DREAMER_REFLECT_AGENT } from "../../../agents/dreamer";
import { withContentLanguageDirective } from "../../../agents/language-directive";
import { createChildSessionWithFence } from "../../../hooks/magic-context/child-session-spawn";
import type { HiddenCompletionExecutor } from "../../../hooks/magic-context/compartment-runner-types";
import type { PluginContext } from "../../../plugin/types";
import * as shared from "../../../shared";
import { extractLatestAssistantText } from "../../../shared/assistant-message-extractor";
import { teardownChildSession } from "../../../shared/child-session-teardown";
import { describeError } from "../../../shared/error-message";
import { log } from "../../../shared/logger";
import type { ModelInput } from "../../../shared/model-resolution";
import { modelBodyField } from "../../../shared/resolve-fallbacks";
import type { Database } from "../../../shared/sqlite";
import { durableFactImportanceForDomain, type MemoryDomain } from "../memory/domain";
import { refusesCrossStoryWorldviewTakeover } from "../memory/ongoing-interaction-admission";
import { embedTextForProject } from "../memory/embedding";
import { embedUnembeddedMemoriesForProjectOutcome } from "../project-embedding-registry";
import { getMemoriesByProject, insertMemoryIdempotent } from "../memory/storage-memory";
import type { MemoryCategory } from "../memory/types";
import { recordChildInvocation } from "../subagent-token-capture";
import { runHiddenSingleShotPrompt } from "./hidden-single-shot";
import { type LeaseAcquisition, runLeaseGuardedWrite, startLeaseHeartbeat } from "./lease";
import {
    DreamerModuleFailureError,
    type DreamerModuleRoute,
    writeMemoryLearningsThroughModule,
} from "./module-apply";
import {
    applyRetrospectiveLearnings,
    areNearDuplicateStatements,
    type ParsedRetrospectiveLearning,
    parseRetrospectiveLearnings,
    validateRetrospectiveLearningText,
} from "./retrospective-learnings";
import { getTaskScheduleState } from "./storage-task-schedule";
import {
    addNote,
    getOngoingNotes,
    invalidateOngoingNote,
    type Note,
    type NoteTriggerKind,
    type OngoingNoteKind,
    updateNote,
    updateOngoingNoteCueEmbedding,
} from "../storage-notes";
import {
    buildReflectPrompt,
    REFLECT_SYSTEM_PROMPT,
    type ReflectPromptMemory,
} from "./task-prompts";

/**
 * How many durable memories one reflection reads. The window is the newest slice
 * of the project's own memory stream — never raw game or session state, so the
 * task stays game-agnostic and the prompt stays bounded.
 */
export const REFLECT_WINDOW_LIMIT = 40;

/** The child session title; also the dreamer telemetry task key. */
const REFLECT_TITLE = "magic-context-dream-reflect";

const CLOSED_MECHANICAL_BLOCK_PATTERN =
    /<(world-state|world-facts|execution-result|memory-recall|ctx-search-hint|system-reminder|instruction|lived-game-experience)\b[^>]*>[\s\S]*?<\/\1>/gi;
const TRAILING_MECHANICAL_BLOCK_PATTERN =
    /<(world-state|world-facts|execution-result|memory-recall|ctx-search-hint|system-reminder|instruction|lived-game-experience)\b[\s\S]*$/i;

function stripMechanicalDialogueBlocks(text: string): string {
    return text
        .replace(CLOSED_MECHANICAL_BLOCK_PATTERN, "")
        .replace(TRAILING_MECHANICAL_BLOCK_PATTERN, "")
        .trim();
}

function hasMeaningfulUserDialogue(
    rows: ReadonlyArray<{ role: string | null; content: string | null }>,
): boolean {
    return rows.some((row) => {
        if (row.role !== "user" || typeof row.content !== "string") return false;
        return stripMechanicalDialogueBlocks(row.content).length >= 4;
    });
}

function entryFingerprintRole(entryFingerprint: unknown): string | null {
    if (typeof entryFingerprint !== "string" || entryFingerprint.length === 0) return null;
    try {
        const parsed = JSON.parse(entryFingerprint) as unknown;
        return Array.isArray(parsed) && typeof parsed[2] === "string" ? parsed[2] : null;
    } catch {
        return null;
    }
}

function hasTable(db: Database, name: string): boolean {
    const row = db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
        .get(name) as { present?: number } | undefined;
    return row?.present === 1;
}

function toReflectDialogueMemories(
    rows: ReadonlyArray<{ role: string | null; content: string | null }>,
    limit: number = REFLECT_WINDOW_LIMIT,
): ReflectPromptMemory[] {
    const cleaned = rows
        .map((row) => ({
            role: row.role,
            content:
                typeof row.content === "string" ? stripMechanicalDialogueBlocks(row.content) : "",
        }))
        .filter((row) => row.content.length > 0)
        .slice(0, limit);
    return cleaned.reverse().map((row) => ({
        category: "INTERACTION_EPISODE",
        kind: "session_dialogue" as const,
        content: `${row.role === "assistant" ? "I" : "you"}: ${row.content.slice(0, 600)}`,
    }));
}

function readTagSourceDialogueRows(
    db: Database,
    since: number,
    limit: number,
): Array<{ role: string | null; content: string | null }> {
    if (!(hasTable(db, "tags") && hasTable(db, "source_contents"))) return [];
    const rows = db
        .prepare(
            `SELECT t.entry_fingerprint AS entryFingerprint, sc.content AS content
               FROM tags AS t
               JOIN source_contents AS sc ON sc.session_id = t.session_id AND sc.tag_id = t.id
               JOIN session_meta AS s ON s.session_id = t.session_id
              WHERE t.type = 'message'
                AND t.status = 'active'
                AND COALESCE(s.last_response_time, sc.created_at, 0) > ?
              ORDER BY COALESCE(s.last_response_time, sc.created_at, 0) DESC, t.tag_number DESC
              LIMIT ?`,
        )
        .all(since, limit) as Array<{ entryFingerprint: string | null; content: string | null }>;
    return rows
        .map((row) => ({ role: entryFingerprintRole(row.entryFingerprint), content: row.content }))
        .filter((row) => row.role === "user" || row.role === "assistant");
}

/**
 * The memory rows a reflection reads: created or changed since its last run,
 * newest first. The same rows a player sees on the Memory panel — a projection,
 * not the live world.
 */
export function readReflectWindow(
    db: Database,
    _projectIdentity: string,
    since: number,
    limit: number = REFLECT_WINDOW_LIMIT,
): ReflectPromptMemory[] {
    const rows = db
        .prepare(
            `SELECT sequence, title, content, created_at
               FROM compartments
              WHERE created_at > ?
              ORDER BY created_at DESC, sequence DESC
              LIMIT ?`,
        )
        .all(since, limit) as Array<{
        title: string | null;
        content: string | null;
        created_at: number | null;
    }>;
    const compartmentMemories: ReflectPromptMemory[] = rows.map((row) => ({
        category: "INTERACTION_EPISODE",
        content: [row.title, row.content]
            .map((part) => (typeof part === "string" ? part.trim() : ""))
            .filter((part) => part.length > 0)
            .join("\n"),
    }));
    const dialogueSince =
        rows.length > 0
            ? Math.max(
                  since,
                  ...rows.map((row) => (typeof row.created_at === "number" ? row.created_at : 0)),
              )
            : since;

    // Short sessions / early overnight sleep transitions can finish before Historian
    // reaches execute_threshold and before async message_history_fts catches up.
    // Check indexed FTS rows first, then fall back to authoritative tags + source_contents.
    const rawLimit = limit * 4;
    const ftsRows = hasTable(db, "message_history_fts")
        ? (db
              .prepare(
                  `SELECT m.role AS role, m.content AS content
                     FROM message_history_fts AS m
                     JOIN session_meta AS s ON s.session_id = m.session_id
                    WHERE m.role IN ('user', 'assistant')
                      AND COALESCE(s.last_response_time, 0) > ?
                    ORDER BY CAST(m.message_ordinal AS INTEGER) DESC
                    LIMIT ?`,
              )
              .all(dialogueSince, rawLimit) as Array<{ role: string | null; content: string | null }>)
        : [];
    const dialogueMemories = hasMeaningfulUserDialogue(ftsRows)
        ? toReflectDialogueMemories(ftsRows, limit)
        : (() => {
              const sourceRows = readTagSourceDialogueRows(db, dialogueSince, rawLimit);
              return hasMeaningfulUserDialogue(sourceRows)
                  ? toReflectDialogueMemories(sourceRows, limit)
                  : [];
          })();
    return [...compartmentMemories, ...dialogueMemories];
}

/**
 * Parse one reflection answer. Reflection has no obligation to produce anything,
 * so an empty `<learnings>` block is a valid answer — but an answer with no
 * `<learnings>` element at all is a broken contract, and treating it as "nothing
 * to say" would silently turn a garbled reply into a successful run.
 */
export function parseReflectLearnings(
    text: string,
    memoryDomain: MemoryDomain,
): ParsedRetrospectiveLearning[] {
    if (!/<learnings\b/i.test(text)) {
        throw new Error("reflection returned no learnings block");
    }
    // Reflection writes Memory only; an observation line belongs to the user
    // profile and is not this task's output.
    return parseRetrospectiveLearnings(text, memoryDomain).filter(
        (learning) => learning.route === "memory",
    );
}

export type ReflectNoteAction =
    | Readonly<{
          action: "open";
          content: string;
          ongoingKind: OngoingNoteKind;
          cues?: string;
          triggerKind?: NoteTriggerKind;
      }>
    | Readonly<{
          action: "update";
          match: string;
          content?: string;
          cues?: string | null;
          triggerKind?: NoteTriggerKind | null;
      }>
    | Readonly<{ action: "close"; match: string; reason?: string }>;

const MAX_REFLECT_CUES = 5;
const MIN_REFLECT_CUE_CHARS = 2;
const MAX_REFLECT_CUE_CHARS = 16;

function normalizeReflectTrigger(raw?: string): NoteTriggerKind | undefined {
    if (typeof raw !== "string") return undefined;
    const normalized = raw.trim().toLowerCase().replace(/[-\s]+/gu, "_");
    if (normalized === "scene_bound" || normalized === "scene") return "scene_bound";
    if (
        normalized === "follow_up" ||
        normalized === "conversational_follow_up" ||
        normalized === "followup"
    ) {
        return "conversational_follow_up";
    }
    return undefined;
}

function normalizeReflectCues(raw?: string): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.toLowerCase() === "none") return "none";
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of trimmed.split(/[,，;；、\s]+/u)) {
        const token = part.trim();
        if (token.length < MIN_REFLECT_CUE_CHARS || token.length > MAX_REFLECT_CUE_CHARS) continue;
        const lowered = token.toLowerCase();
        if (seen.has(lowered)) continue;
        seen.add(lowered);
        result.push(token);
        if (result.length >= MAX_REFLECT_CUES) break;
    }
    return result.length > 0 ? result.join(",") : undefined;
}

/**
 * Parse optional `<notes>` instructions for cross-session unresolved emotional/relational threads.
 * Restricted to `ongoing-interaction`; other domains never create or dismiss companion notes here.
 * Bounded to at most one `aftermath` open and one `personal_thought` open per reflect pass.
 */
export function parseReflectNoteActions(
    text: string,
    memoryDomain: MemoryDomain,
): ReflectNoteAction[] {
    if (memoryDomain !== "ongoing-interaction") return [];
    const blockMatch = /<notes\b[^>]*>([\s\S]*?)<\/notes>/i.exec(text);
    if (!blockMatch) return [];
    const actions: ReflectNoteAction[] = [];
    const openedKinds = new Set<OngoingNoteKind>();
    const tagRe = /<note\b([^>]*?)(?:\/>|>([\s\S]*?)<\/note>)/gi;
    for (const match of blockMatch[1].matchAll(tagRe)) {
        const attrs = match[1] ?? "";
        const body = (match[2] ?? "").replace(/\s+/gu, " ").trim();
        const actionAttr = /\baction\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.toLowerCase();
        const kindAttr = /\bkind\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.toLowerCase();
        const rawCues = /\bcues\s*=\s*"([^"]*)"/i.exec(attrs)?.[1];
        const rawTrigger =
            /\btrigger(?:_kind)?\s*=\s*"([^"]*)"/i.exec(attrs)?.[1];
        const normalizedCues = normalizeReflectCues(rawCues);
        const normalizedTrigger = normalizeReflectTrigger(rawTrigger);
        const ongoingKind: OngoingNoteKind =
            kindAttr === "aftermath" ? "aftermath" : "personal_thought";
        if (
            actionAttr === "open" &&
            !openedKinds.has(ongoingKind) &&
            body.length > 0 &&
            !refusesCrossStoryWorldviewTakeover(body)
        ) {
            const validCues =
                normalizedCues && normalizedCues !== "none" ? normalizedCues : undefined;
            const triggerKind =
                ongoingKind === "personal_thought" ? normalizedTrigger : undefined;
            actions.push({
                action: "open",
                content: body,
                ongoingKind,
                ...(validCues ? { cues: validCues } : {}),
                ...(triggerKind ? { triggerKind } : {}),
            });
            openedKinds.add(ongoingKind);
        } else if (actionAttr === "update") {
            const matchAttr = /\bmatch\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.trim() ?? "";
            const nextContent = body.length > 0 ? body : undefined;
            if (matchAttr.length === 0 || (nextContent !== undefined && refusesCrossStoryWorldviewTakeover(nextContent))) {
                continue;
            }
            const nextCues =
                normalizedCues === "none" ? null : normalizedCues;
            const rawTriggerNormalized = rawTrigger?.trim().toLowerCase();
            const nextTrigger: NoteTriggerKind | null | undefined =
                rawTrigger === undefined
                    ? undefined
                    : rawTriggerNormalized === "none" || rawTriggerNormalized === ""
                      ? null
                      : normalizedTrigger;
            if (
                nextContent !== undefined ||
                nextCues !== undefined ||
                nextTrigger !== undefined
            ) {
                actions.push({
                    action: "update",
                    match: matchAttr,
                    ...(nextContent !== undefined ? { content: nextContent } : {}),
                    ...(nextCues !== undefined ? { cues: nextCues } : {}),
                    ...(nextTrigger !== undefined ? { triggerKind: nextTrigger } : {}),
                });
            }
        } else if (actionAttr === "close") {
            const matchAttr = /\bmatch\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.trim() ?? body;
            const reason = /\breason\s*=\s*"([^"]*)"/i.exec(attrs)?.[1]?.trim();
            if (matchAttr.length > 0) {
                actions.push({
                    action: "close",
                    match: matchAttr,
                    ...(reason ? { reason } : {}),
                });
            }
        }
    }
    return actions;
}

type ReflectParsedAnswer = Readonly<{
    learnings: ParsedRetrospectiveLearning[];
    noteActions: ReflectNoteAction[];
}>;

function parseReflectResponse(text: string, memoryDomain: MemoryDomain): ReflectParsedAnswer {
    return {
        learnings: parseReflectLearnings(text, memoryDomain),
        noteActions: parseReflectNoteActions(text, memoryDomain),
    };
}

export type ReflectConflictLearning = Readonly<{
    route?: string;
    category?: MemoryCategory | string | null;
    content: string;
}>;

export type ReflectNoteApplyContext = Readonly<{
    saveId?: string | null;
    totalDays?: number | null;
    sourceTurnId?: string | null;
    learnings?: readonly ReflectConflictLearning[];
    deferConflictProjection?: boolean;
}>;

export type ReflectNoteApplyResult = Array<{ noteId: number; cues: string }> & {
    openedAftermathNotes: Note[];
};

export const reflectAftermathProjectionFallbackCounter = {
    written: 0,
    existing: 0,
};

export function resetReflectAftermathProjectionFallbackCounterForTest(): void {
    reflectAftermathProjectionFallbackCounter.written = 0;
    reflectAftermathProjectionFallbackCounter.existing = 0;
}

const AFTERMATH_CONFLICT_TENSION_PATTERN =
    /(?:冲突|争执|吵|冲我|冲你|冲着|冲了|语气冲|发火|说重|冒犯|生气|委屈|难过|受伤|冷战|冷着|疏远|疏离|芥蒂|心结|堵|没顺|顺不过|缓和|别扭|不对劲|道歉|赔不是|解释|误会|不和|不快|摩擦|埋怨|责备|指责|顶撞|顶(?:嘴|回|了|我|你|他|她|人)|添乱|磨蹭|指望不上|挤兑|破事|翻篇|气话|狠话|冷淡|忽略|不理|作对|赌气|隔阂|和好|(?<!热)闹(?!钟|市)|ignore|argu|quarrel|fight|conflict|tension|cold|offend|hurt|upset|angry|annoy|misunderstand|apolog|clash|friction|silent|distant|resent)/iu;

const AFTERMATH_OVERLAP_STOP_BIGRAMS = new Set([
    "今天",
    "明天",
    "昨天",
    "现在",
    "这里",
    "那里",
    "我们",
    "你们",
    "他们",
    "什么",
    "怎么",
    "可以",
    "好的",
    "因为",
    "所以",
    "一个",
    "一下",
    "还是",
    "已经",
    "但是",
    "然后",
    "就是",
    "自己",
    "时候",
]);

function aftermathOverlapTokens(text: string): Set<string> {
    const normalized = text.normalize("NFKC").toLowerCase();
    const tokens = new Set<string>();
    for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
        for (let index = 0; index + 1 < run.length; index += 1) {
            const bigram = run.slice(index, index + 2);
            if (!AFTERMATH_OVERLAP_STOP_BIGRAMS.has(bigram)) tokens.add(bigram);
        }
    }
    for (const word of normalized.match(/[a-z0-9]{3,}/gu) ?? []) tokens.add(word);
    return tokens;
}

function aftermathMemorySharesBigrams(memoryContent: string, noteContent: string): boolean {
    const memoryTokens = aftermathOverlapTokens(memoryContent);
    const noteTokens = aftermathOverlapTokens(noteContent);
    if (memoryTokens.size === 0 || noteTokens.size === 0) return false;
    let shared = 0;
    for (const token of memoryTokens) {
        if (noteTokens.has(token)) shared += 1;
    }
    if (shared < 3) return false;
    return shared / Math.min(memoryTokens.size, noteTokens.size) >= 0.3;
}

function conflictContentCarriesAftermathTension(
    content: string,
    aftermathContent: string,
): boolean {
    return (
        AFTERMATH_CONFLICT_TENSION_PATTERN.test(content) ||
        aftermathMemorySharesBigrams(content, aftermathContent)
    );
}

function learningCarriesConflictTension(
    learning: ReflectConflictLearning,
    aftermathContent: string,
): boolean {
    if (learning.route !== undefined && learning.route !== "memory") return false;
    const category = typeof learning.category === "string" ? learning.category : "";
    if (category !== "INTERACTION_EPISODE" && category !== "SEMANTIC_MEMORY") return false;
    return conflictContentCarriesAftermathTension(learning.content, aftermathContent);
}

function activeMemoryCarriesConflictTension(
    db: Database,
    projectIdentity: string,
    aftermathId: number,
    aftermathContent: string,
): boolean {
    const marker = `[aftermath:#${String(aftermathId)}]`;
    return getMemoriesByProject(db, projectIdentity).some((memory) => {
        if (
            memory.category !== "INTERACTION_EPISODE" &&
            memory.category !== "SEMANTIC_MEMORY"
        ) {
            return false;
        }
        if (memory.content.includes(marker)) return true;
        return conflictContentCarriesAftermathTension(memory.content, aftermathContent);
    });
}

function buildAftermathConflictEpisodeContent(note: Note): string {
    const summary = note.content.replace(/\s+/gu, " ").trim().slice(0, 240);
    return `[aftermath:#${String(note.id)}] ${summary}`;
}

function projectAftermathConflictEpisodeDirect(
    db: Database,
    projectIdentity: string,
    note: Note,
    learnings: readonly ReflectConflictLearning[] | undefined,
): "existing" | "written" {
    if (
        learnings?.some((learning) =>
            learningCarriesConflictTension(learning, note.content),
        ) === true ||
        activeMemoryCarriesConflictTension(db, projectIdentity, note.id, note.content)
    ) {
        reflectAftermathProjectionFallbackCounter.existing += 1;
        return "existing";
    }
    const content = buildAftermathConflictEpisodeContent(note);
    const inserted = insertMemoryIdempotent(db, {
        projectPath: projectIdentity,
        category: "INTERACTION_EPISODE",
        content,
        sourceSessionId: "reflect",
        sourceType: "dreamer",
        importance: durableFactImportanceForDomain("ongoing-interaction", "INTERACTION_EPISODE"),
        metadataJson: JSON.stringify({ source: "reflect", aftermathNoteId: note.id, fallback: true }),
    });
    if (!inserted.inserted) {
        reflectAftermathProjectionFallbackCounter.existing += 1;
        return "existing";
    }
    reflectAftermathProjectionFallbackCounter.written += 1;
    log(
        `[dreamer] reflect: aftermath conflict episode fallback=written aftermath=#${String(note.id)} memory=#${String(inserted.memory.id)} category=INTERACTION_EPISODE`,
    );
    return "written";
}

async function projectAftermathConflictEpisodeThroughModule(args: {
    moduleRoute: DreamerModuleRoute;
    db: Database;
    projectIdentity: string;
    note: Note;
    learnings: readonly ReflectConflictLearning[] | undefined;
}): Promise<"existing" | "written"> {
    if (
        args.learnings?.some((learning) =>
            learningCarriesConflictTension(learning, args.note.content),
        ) === true ||
        activeMemoryCarriesConflictTension(
            args.db,
            args.projectIdentity,
            args.note.id,
            args.note.content,
        )
    ) {
        reflectAftermathProjectionFallbackCounter.existing += 1;
        return "existing";
    }
    const content = buildAftermathConflictEpisodeContent(args.note);
    try {
        const response = await args.moduleRoute.moduleClient.call({
            sessionId: args.moduleRoute.moduleSessionId,
            projectRoot: args.moduleRoute.moduleProjectRoot,
            method: "ctx_memory",
            body: {
                name: "ctx_memory",
                arguments: {
                    action: "write",
                    memory_project: args.projectIdentity,
                    category: "INTERACTION_EPISODE",
                    content,
                    command_id: `${args.moduleRoute.moduleCommandId}:aftermath:${String(args.note.id)}`,
                },
            },
        });
        const body = ((response as { result?: unknown })?.result ?? response) as {
            ok?: unknown;
            error?: unknown;
        };
        if (body?.ok === false || body?.error) {
            throw new Error("module rejected the aftermath conflict episode");
        }
    } catch (error) {
        throw new DreamerModuleFailureError("ctx_memory aftermath conflict episode", error);
    }
    reflectAftermathProjectionFallbackCounter.written += 1;
    log(
        `[dreamer] reflect: aftermath conflict episode fallback=written module=1 aftermath=#${String(args.note.id)} category=INTERACTION_EPISODE`,
    );
    return "written";
}

export function applyReflectNoteActions(
    db: Database,
    projectIdentity: string,
    actions: readonly ReflectNoteAction[],
    context?: ReflectNoteApplyContext,
): ReflectNoteApplyResult {
    const notesNeedingEmbedding: Array<{ noteId: number; cues: string }> = [];
    const openedAftermathNotes: Note[] = [];
    const result = notesNeedingEmbedding as ReflectNoteApplyResult;
    Object.defineProperty(result, "openedAftermathNotes", {
        value: openedAftermathNotes,
        enumerable: false,
        writable: false,
    });
    if (actions.length === 0) return result;
    const saveId =
        context?.saveId !== undefined
            ? context.saveId
            : process.env.GAMEBUDDY_SAVE_ID?.trim() || null;
    const envTotalDays = Number(process.env.GAMEBUDDY_TOTAL_DAYS);
    const totalDays =
        context?.totalDays !== undefined
            ? context.totalDays
            : Number.isFinite(envTotalDays) && envTotalDays > 0
              ? Math.trunc(envTotalDays)
              : null;
    const inScope = (note: { saveId: string | null }): boolean =>
        saveId === null || note.saveId === null || note.saveId === saveId;
    const active = getOngoingNotes(db, projectIdentity, { status: "active" }).filter(inScope);
    const recentDismissedThoughts = getOngoingNotes(db, projectIdentity, { status: "dismissed" })
        .filter((note) => note.ongoingKind === "personal_thought" && inScope(note))
        .slice(-20);
    for (const item of actions) {
        if (item.action === "close") {
            const idx = active.findIndex(
                (note) => note.content.includes(item.match) || String(note.id) === item.match,
            );
            if (idx >= 0) {
                const hit = active[idx]!;
                // Aftermath lifecycle is single-authority (explicit reconciliation evidence,
                // time-based TTL prune, or explicit player dismissal); Dreamer reflect never
                // closes/fades it unilaterally (nor any player-locked note).
                if (hit.ongoingKind === "aftermath" || hit.playerLocked) {
                    continue;
                }
                invalidateOngoingNote(db, {
                    projectPath: projectIdentity,
                    noteId: hit.id,
                    atTotalDays: totalDays,
                    reason: "fulfilled",
                    evidence: item.reason || "reflect_close",
                });
                active.splice(idx, 1);
            }
        } else if (item.action === "update") {
            const idx = active.findIndex(
                (note) => note.content.includes(item.match) || String(note.id) === item.match,
            );
            if (idx >= 0) {
                const hit = active[idx]!;
                const updated = updateNote(
                    db,
                    hit.id,
                    {
                        ...(item.content !== undefined ? { content: item.content } : {}),
                        ...(item.cues !== undefined ? { surfaceCondition: item.cues } : {}),
                        ...(item.triggerKind !== undefined
                            ? { triggerKind: item.triggerKind }
                            : {}),
                    },
                    { sessionId: "reflect", projectPath: projectIdentity },
                );
                if (updated) {
                    active[idx] = updated;
                    if (
                        updated.surfaceCondition ||
                        updated.triggerKind === "conversational_follow_up"
                    ) {
                        notesNeedingEmbedding.push({
                            noteId: updated.id,
                            cues: updated.surfaceCondition ?? updated.content,
                        });
                    }
                }
            }
        } else if (item.action === "open") {
            const duplicateActive = active.some(
                (note) =>
                    note.ongoingKind === item.ongoingKind &&
                    (note.content === item.content ||
                        areNearDuplicateStatements(note.content, item.content)),
            );
            const duplicateDismissedThought =
                item.ongoingKind === "personal_thought" &&
                recentDismissedThoughts.some(
                    (note) =>
                        note.content === item.content ||
                        areNearDuplicateStatements(note.content, item.content),
                );
            const activeSameKind = active.some((note) => note.ongoingKind === item.ongoingKind);
            if (!duplicateActive && !duplicateDismissedThought && !activeSameKind) {
                const inferredTrigger: NoteTriggerKind | undefined =
                    item.triggerKind ??
                    (item.ongoingKind === "personal_thought" && item.cues
                        ? "scene_bound"
                        : undefined);
                const created = addNote(db, "ongoing", {
                    projectPath: projectIdentity,
                    content: item.content,
                    ongoingKind: item.ongoingKind,
                    triggerKind: inferredTrigger ?? null,
                    surfaceCondition: item.cues ?? null,
                    saveId,
                    writtenAtTotalDays: totalDays,
                    replaceActive: false,
                });
                active.push(created);
                if (created.ongoingKind === "aftermath") {
                    openedAftermathNotes.push(created);
                }
                if (
                    created.surfaceCondition ||
                    created.triggerKind === "conversational_follow_up"
                ) {
                    notesNeedingEmbedding.push({
                        noteId: created.id,
                        cues: created.surfaceCondition ?? created.content,
                    });
                }
            }
        }
    }
    if (context?.deferConflictProjection !== true) {
        for (const note of openedAftermathNotes) {
            projectAftermathConflictEpisodeDirect(db, projectIdentity, note, context?.learnings);
        }
    }
    return result;
}

export interface ReflectTaskArgs {
    db: Database;
    /** Filesystem-relative identity of the project the reflection writes under. */
    projectIdentity: string;
    client?: PluginContext["client"];
    hiddenCompletionExecutor?: HiddenCompletionExecutor;
    parentSessionId: string | undefined;
    sessionDirectory: string | undefined;
    holderId: string;
    leaseKey: string;
    deadline: number;
    leaseAcquisition?: LeaseAcquisition;
    /** The active memory domain; its taxonomy is the category vocabulary. */
    memoryDomain: MemoryDomain;
    /** Set when the Rust module owns this project's memories; it gets the writes. */
    moduleRoute?: DreamerModuleRoute;
    readReflectFrictionSummary?: (args: {
        since: number;
    }) => readonly string[] | Promise<readonly string[]>;
    resolveNoteContext?: () => Readonly<{ saveId?: string | null; totalDays?: number | null }>;
    /** Read-only factual lived-game-experience summary forwarded to the reflect prompt when present. */
    worldExperienceSummary?: string | null;
    model?: ModelInput;
    fallbackModels?: readonly ModelInput[];
    language?: string;
}

export interface ReflectTaskResult {
    learnings: number;
    memoryWritten: number;
    rejected: number;
}

export async function runReflectTask(args: ReflectTaskArgs): Promise<ReflectTaskResult> {
    const result: ReflectTaskResult = { learnings: 0, memoryWritten: 0, rejected: 0 };

    const lastRunAt = getTaskScheduleState(args.db, args.projectIdentity, "reflect")?.lastRunAt;
    const since = lastRunAt ?? 0;
    const windowMemories = readReflectWindow(args.db, args.projectIdentity, since);
    const frictionSummary =
        args.memoryDomain === "ongoing-interaction" && args.readReflectFrictionSummary
            ? await args.readReflectFrictionSummary({ since })
            : [];
    const worldExperienceSummary =
        args.memoryDomain === "ongoing-interaction" && typeof args.worldExperienceSummary === "string"
            ? args.worldExperienceSummary.trim()
            : "";
    if (windowMemories.length === 0 && frictionSummary.length === 0 && worldExperienceSummary.length === 0) {
        log("[dreamer] reflect: no durable memory or friction to reflect on");
        return result;
    }

    const keptContents = new Set(windowMemories.map((memory) => memory.content));
    const existingKept: ReflectPromptMemory[] =
        args.memoryDomain === "ongoing-interaction"
            ? getMemoriesByProject(args.db, args.projectIdentity)
                  .filter((memory) => !keptContents.has(memory.content))
                  .sort((left, right) => {
                      const leftRank = left.category === "SEMANTIC_MEMORY" ? 0 : 1;
                      const rightRank = right.category === "SEMANTIC_MEMORY" ? 0 : 1;
                      if (leftRank !== rightRank) return leftRank - rightRank;
                      return (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.id - right.id;
                  })
                  .slice(0, REFLECT_WINDOW_LIMIT)
                  .map((memory) => ({
                      category: memory.category,
                      content: memory.content,
                      kind: "kept_memory" as const,
                  }))
            : [];
    const memories = [...existingKept, ...windowMemories];

    const openNotes =
        args.memoryDomain === "ongoing-interaction"
            ? getOngoingNotes(args.db, args.projectIdentity).map((note) => {
                  const kind = note.ongoingKind ?? "personal_thought";
                  const lifecycleTag =
                      kind === "aftermath"
                          ? ` stance=${note.stanceState ?? "unresolved"} (read-only; do not close)`
                          : note.playerLocked
                            ? " (locked; do not close)"
                            : "";
                  return `[id=${String(note.id)} kind=${kind} trigger=${note.triggerKind ?? "none"} cues=${note.surfaceCondition ?? "none"} voiced=${note.voicedSessionId ? "yes" : "no"}${lifecycleTag}] ${note.content}`;
              })
            : [];

    const prompt = buildReflectPrompt({
        projectIdentity: args.projectIdentity,
        memoryDomain: args.memoryDomain,
        memories,
        openNotes,
        frictionSummary,
        worldExperienceSummary,
    });
    const noteContext = args.resolveNoteContext?.();

    let agentSessionId: string | null = null;
    let promptSettled = false;
    const startedAt = Date.now();
    let invocationRecorded = false;
    const recordInvocation = (params: {
        status: "completed" | "failed";
        messages?: unknown[];
        error?: unknown;
    }) => {
        if (!args.parentSessionId || invocationRecorded) return;
        invocationRecorded = true;
        recordChildInvocation({
            db: args.db,
            parentSessionId: args.parentSessionId,
            harness: args.hiddenCompletionExecutor?.capabilities.harness ?? "opencode",
            subagent: "dreamer",
            // Must match the dream_runs row name so the dashboard's task GROUP BY
            // join lines up.
            task: "reflect",
            startedAt,
            status: params.status,
            messages: params.messages,
            error: params.error,
        });
    };

    const abortController = new AbortController();
    const heartbeat = startLeaseHeartbeat(
        args.db,
        args.holderId,
        args.leaseKey,
        (reason) => {
            log(`[dreamer] reflect: lease lost (${reason}) — aborting`);
            abortController.abort();
        },
        args.leaseAcquisition,
    );

    try {
        const remainingBudgetMs = Math.max(0, args.deadline - Date.now());
        let parsedAnswer: ReflectParsedAnswer;
        if (args.hiddenCompletionExecutor) {
            const run = await runHiddenSingleShotPrompt({
                executor: args.hiddenCompletionExecutor,
                parentSessionId: args.parentSessionId,
                sessionDirectory: args.sessionDirectory ?? "",
                agent: DREAMER_REFLECT_AGENT,
                system: REFLECT_SYSTEM_PROMPT,
                prompt,
                title: REFLECT_TITLE,
                callContext: "dreamer:reflect",
                model: args.model,
                fallbackModels: args.fallbackModels,
                language: args.language,
                timeoutMs: remainingBudgetMs,
                signal: abortController.signal,
                metadata: { task: "reflect" },
                parse: (text) => parseReflectResponse(text, args.memoryDomain),
            });
            promptSettled = true;
            recordInvocation({ status: "completed", messages: run.completion.messages });
            parsedAnswer = run.validated;
        } else {
            const client = args.client;
            if (!client) {
                throw new Error("Reflection needs a client or a completion carrier.");
            }
            const createResponse = await createChildSessionWithFence({
                client,
                db: args.db,
                parentSessionId: args.parentSessionId,
                title: REFLECT_TITLE,
                directory: args.sessionDirectory,
            });
            const created = shared.normalizeSDKResponse(
                createResponse,
                null as { id?: string } | null,
                { preferResponseOnMissingData: true },
            );
            agentSessionId = typeof created?.id === "string" ? created.id : null;
            if (!agentSessionId) {
                const error = new Error("Could not create reflection session.");
                recordInvocation({ status: "failed", error });
                throw error;
            }

            const childSessionId = agentSessionId;
            const reflectRun = await shared.promptSyncWithValidatedOutputRetry(
                client,
                {
                    path: { id: childSessionId },
                    query: { directory: args.sessionDirectory },
                    body: {
                        agent: DREAMER_REFLECT_AGENT,
                        system: withContentLanguageDirective(REFLECT_SYSTEM_PROMPT, args.language),
                        ...modelBodyField(args.model),
                        parts: [{ type: "text", text: prompt, synthetic: true }],
                    },
                },
                {
                    timeoutMs: remainingBudgetMs,
                    signal: abortController.signal,
                    fallbackModels: args.fallbackModels,
                    callContext: "dreamer:reflect",
                    fetchOutput: async () => {
                        const messagesResponse = await client.session.messages({
                            path: { id: childSessionId },
                            query: { directory: args.sessionDirectory, limit: 50 },
                        });
                        return shared.normalizeSDKResponse(messagesResponse, [] as unknown[], {
                            preferResponseOnMissingData: true,
                        });
                    },
                    validateOutput: (messages) =>
                        parseReflectResponse(
                            extractLatestAssistantText(messages) ?? "",
                            args.memoryDomain,
                        ),
                },
            );
            promptSettled = true;
            recordInvocation({ status: "completed", messages: reflectRun.output });
            parsedAnswer = reflectRun.validated;
        }

        const learnings = parsedAnswer.learnings;
        result.learnings = learnings.length;
        const sourceSessionId = "reflect";
        let rejectedReasons: string[] = [];
        let pendingNoteEmbeddings: Array<{ noteId: number; cues: string }> = [];
        let noteApplyResult: ReflectNoteApplyResult | null = null;
        if (args.moduleRoute) {
            // Module-managed project: the module owns these rows, so the reflection
            // must never also write them with the TypeScript store.
            const writable = learnings.filter((learning) => {
                const textReason = validateRetrospectiveLearningText(learning.content);
                const reason =
                    textReason ??
                    (refusesCrossStoryWorldviewTakeover(learning.content)
                        ? "cross_story_takeover"
                        : null);
                if (reason || !learning.category) {
                    result.rejected += 1;
                    rejectedReasons.push(reason ?? "missing_category");
                    return false;
                }
                return true;
            });
            result.memoryWritten = await writeMemoryLearningsThroughModule({
                moduleRoute: args.moduleRoute,
                projectIdentity: args.projectIdentity,
                learnings: writable.flatMap((learning) =>
                    learning.category
                        ? [{ category: learning.category, content: learning.content }]
                        : [],
                ),
            });
            if (args.memoryDomain === "ongoing-interaction" && parsedAnswer.noteActions.length > 0) {
                noteApplyResult = runLeaseGuardedWrite(
                    args.db,
                    args.holderId,
                    args.leaseKey,
                    () => {
                        const applied = applyReflectNoteActions(
                            args.db,
                            args.projectIdentity,
                            parsedAnswer.noteActions,
                            {
                                ...(noteContext ?? {}),
                                learnings: parsedAnswer.learnings,
                                deferConflictProjection: true,
                            },
                        );
                        noteApplyResult = applied;
                        return applied;
                    },
                );
                pendingNoteEmbeddings = noteApplyResult;
                for (const note of noteApplyResult.openedAftermathNotes) {
                    await projectAftermathConflictEpisodeThroughModule({
                        moduleRoute: args.moduleRoute,
                        db: args.db,
                        projectIdentity: args.projectIdentity,
                        note,
                        learnings: parsedAnswer.learnings,
                    });
                }
            }
        } else {
            const applied = runLeaseGuardedWrite(
                args.db,
                args.holderId,
                args.leaseKey,
                (): ReturnType<typeof applyRetrospectiveLearnings> => {
                    const memoryApply = applyRetrospectiveLearnings({
                        db: args.db,
                        projectIdentity: args.projectIdentity,
                        sourceSessionId,
                        learnings,
                        // Reflection writes Memory; a user-profile observation is not
                        // this task's output and parseReflectLearnings already dropped it.
                        userMemoryCollectionEnabled: false,
                        source: "reflect",
                        memoryDomain: args.memoryDomain,
                    });
                    if (args.memoryDomain === "ongoing-interaction") {
                        noteApplyResult = applyReflectNoteActions(
                            args.db,
                            args.projectIdentity,
                            parsedAnswer.noteActions,
                            {
                                ...(noteContext ?? {}),
                                learnings: parsedAnswer.learnings,
                            },
                        );
                        pendingNoteEmbeddings = noteApplyResult;
                    }
                    return memoryApply;
                },
            );
            result.memoryWritten = applied.memoryWritten;
            result.rejected += applied.rejected.length;
            rejectedReasons = applied.rejected.map((entry) => entry.reason);
        }
        for (const item of pendingNoteEmbeddings) {
            try {
                const embedded = await embedTextForProject(
                    args.projectIdentity,
                    item.cues.replace(/[,，;；]+/gu, " "),
                    abortController.signal,
                    "passage",
                );
                if (embedded && embedded.vector.length > 0) {
                    updateOngoingNoteCueEmbedding(
                        args.db,
                        item.noteId,
                        Array.from(embedded.vector),
                        embedded.modelId ?? null,
                    );
                }
            } catch {
                // Best-effort write-time embedding: lexical/morphological matching always remains active.
            }
        }
        let memoryEmbedStatus = "";
        if (result.memoryWritten > 0) {
            try {
                const embedOutcome = await embedUnembeddedMemoriesForProjectOutcome(
                    args.db,
                    args.projectIdentity,
                    Math.max(10, result.memoryWritten),
                );
                if (embedOutcome.kind === "embedded") {
                    memoryEmbedStatus = ` embed=embedded:${String(embedOutcome.count)}`;
                } else if (embedOutcome.kind === "unavailable") {
                    memoryEmbedStatus = ` embed=unavailable:${embedOutcome.reason}`;
                } else if (embedOutcome.kind === "failed") {
                    memoryEmbedStatus = ` embed=failed:${describeError(embedOutcome.error).brief}`;
                } else {
                    memoryEmbedStatus = ` embed=${embedOutcome.kind}`;
                }
            } catch (error) {
                memoryEmbedStatus = ` embed=error:${describeError(error).brief}`;
                // Best-effort write-time embedding: lexical matching and scheduled backfill remain active.
            }
        }
        const rejectedSuffix =
            rejectedReasons.length > 0 ? ` rejectedReasons=${rejectedReasons.join(",")}` : "";
        log(
            `[dreamer] reflect: learnings=${result.learnings} memory=${result.memoryWritten} rejected=${result.rejected}${memoryEmbedStatus}${rejectedSuffix}`,
        );
        return result;
    } catch (error) {
        const errorDescription = describeError(error);
        log(
            `[dreamer] reflect: failed: ${errorDescription.brief}`,
            errorDescription.stackHead ? { stackHead: errorDescription.stackHead } : undefined,
        );
        recordInvocation({ status: "failed", error });
        // Rethrow so the executor records a failed run and the scheduler does not
        // advance past work the reflection never saw.
        throw error;
    } finally {
        heartbeat.stop();
        if (args.client) {
            await teardownChildSession({
                client: args.client,
                sessionId: agentSessionId,
                sessionDirectory: args.sessionDirectory,
                promptSettled,
                privacySensitive: true,
                context: "[dreamer] reflect",
                log,
            });
        }
    }
}
