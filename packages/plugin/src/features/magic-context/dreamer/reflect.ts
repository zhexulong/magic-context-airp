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
import type { MemoryDomain } from "../memory/domain";
import { refusesCrossStoryWorldviewTakeover } from "../memory/ongoing-interaction-admission";
import { embedTextForProject } from "../memory/embedding";
import { getMemoriesByProject } from "../memory/storage-memory";
import { recordChildInvocation } from "../subagent-token-capture";
import { runHiddenSingleShotPrompt } from "./hidden-single-shot";
import { type LeaseAcquisition, runLeaseGuardedWrite, startLeaseHeartbeat } from "./lease";
import { type DreamerModuleRoute, writeMemoryLearningsThroughModule } from "./module-apply";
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
    dismissNote,
    getOngoingNotes,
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
    /<(world-state|world-facts|execution-result|memory-recall|ctx-search-hint|system-reminder|instruction)\b[^>]*>[\s\S]*?<\/\1>/gi;
const TRAILING_MECHANICAL_BLOCK_PATTERN =
    /<(world-state|world-facts|execution-result|memory-recall|ctx-search-hint|system-reminder|instruction)\b[\s\S]*$/i;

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
        .all(since, limit) as Array<{ title: string | null; content: string | null }>;
    if (rows.length > 0) {
        return rows.map((row) => ({
            category: "INTERACTION_EPISODE",
            content: [row.title, row.content]
                .map((part) => (typeof part === "string" ? part.trim() : ""))
                .filter((part) => part.length > 0)
                .join("\n"),
        }));
    }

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
              .all(since, rawLimit) as Array<{ role: string | null; content: string | null }>)
        : [];
    if (hasMeaningfulUserDialogue(ftsRows)) return toReflectDialogueMemories(ftsRows, limit);
    const sourceRows = readTagSourceDialogueRows(db, since, rawLimit);
    if (hasMeaningfulUserDialogue(sourceRows)) return toReflectDialogueMemories(sourceRows, limit);
    return [];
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
    | Readonly<{ action: "open"; content: string; ongoingKind: OngoingNoteKind; cues?: string }>
    | Readonly<{ action: "update"; match: string; content?: string; cues?: string | null }>
    | Readonly<{ action: "close"; match: string }>;

const MAX_REFLECT_CUES = 5;
const MIN_REFLECT_CUE_CHARS = 2;
const MAX_REFLECT_CUE_CHARS = 16;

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
        const normalizedCues = normalizeReflectCues(rawCues);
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
            actions.push({
                action: "open",
                content: body,
                ongoingKind,
                ...(validCues ? { cues: validCues } : {}),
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
            if (nextContent !== undefined || nextCues !== undefined) {
                actions.push({
                    action: "update",
                    match: matchAttr,
                    ...(nextContent !== undefined ? { content: nextContent } : {}),
                    ...(nextCues !== undefined ? { cues: nextCues } : {}),
                });
            }
        } else if (actionAttr === "close") {
            const matchAttr = /\bmatch\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]?.trim() ?? body;
            if (matchAttr.length > 0) actions.push({ action: "close", match: matchAttr });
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

export function applyReflectNoteActions(
    db: Database,
    projectIdentity: string,
    actions: readonly ReflectNoteAction[],
    context?: Readonly<{ saveId?: string | null; totalDays?: number | null }>,
): Array<{ noteId: number; cues: string }> {
    if (actions.length === 0) return [];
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
    const notesNeedingEmbedding: Array<{ noteId: number; cues: string }> = [];
    for (const item of actions) {
        if (item.action === "close") {
            const idx = active.findIndex(
                (note) => note.content.includes(item.match) || String(note.id) === item.match,
            );
            if (idx >= 0) {
                const hit = active[idx]!;
                dismissNote(db, hit.id, { projectPath: projectIdentity, sessionId: "reflect" });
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
                    },
                    { sessionId: "reflect", projectPath: projectIdentity },
                );
                if (updated) {
                    active[idx] = updated;
                    if (updated.surfaceCondition) {
                        notesNeedingEmbedding.push({
                            noteId: updated.id,
                            cues: updated.surfaceCondition,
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
                const created = addNote(db, "ongoing", {
                    projectPath: projectIdentity,
                    content: item.content,
                    ongoingKind: item.ongoingKind,
                    surfaceCondition: item.cues ?? null,
                    saveId,
                    writtenAtTotalDays: totalDays,
                    replaceActive: false,
                });
                active.push(created);
                if (created.surfaceCondition) {
                    notesNeedingEmbedding.push({
                        noteId: created.id,
                        cues: created.surfaceCondition,
                    });
                }
            }
        }
    }
    return notesNeedingEmbedding;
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
    if (windowMemories.length === 0 && frictionSummary.length === 0) {
        log("[dreamer] reflect: no durable memory or friction to reflect on");
        return result;
    }

    const keptContents = new Set(windowMemories.map((memory) => memory.content));
    const existingKept: ReflectPromptMemory[] =
        args.memoryDomain === "ongoing-interaction"
            ? getMemoriesByProject(args.db, args.projectIdentity)
                  .slice(0, REFLECT_WINDOW_LIMIT)
                  .filter((memory) => !keptContents.has(memory.content))
                  .map((memory) => ({
                      category: memory.category,
                      content: memory.content,
                      kind: "kept_memory" as const,
                  }))
            : [];
    const memories = [...existingKept, ...windowMemories];

    const openNotes =
        args.memoryDomain === "ongoing-interaction"
            ? getOngoingNotes(args.db, args.projectIdentity).map(
                  (note) =>
                      `[id=${String(note.id)} kind=${note.ongoingKind ?? "personal_thought"} cues=${note.surfaceCondition ?? "none"} voiced=${note.voicedSessionId ? "yes" : "no"}] ${note.content}`,
              )
            : [];

    const prompt = buildReflectPrompt({
        projectIdentity: args.projectIdentity,
        memoryDomain: args.memoryDomain,
        memories,
        openNotes,
        frictionSummary,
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
                pendingNoteEmbeddings = runLeaseGuardedWrite(
                    args.db,
                    args.holderId,
                    args.leaseKey,
                    () =>
                        applyReflectNoteActions(
                            args.db,
                            args.projectIdentity,
                            parsedAnswer.noteActions,
                            noteContext,
                        ),
                );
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
                        pendingNoteEmbeddings = applyReflectNoteActions(
                            args.db,
                            args.projectIdentity,
                            parsedAnswer.noteActions,
                            noteContext,
                        );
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
                    updateOngoingNoteCueEmbedding(args.db, item.noteId, Array.from(embedded.vector));
                }
            } catch {
                // Best-effort write-time embedding: lexical/morphological matching always remains active.
            }
        }
        const rejectedSuffix =
            rejectedReasons.length > 0 ? ` rejectedReasons=${rejectedReasons.join(",")}` : "";
        log(
            `[dreamer] reflect: learnings=${result.learnings} memory=${result.memoryWritten} rejected=${result.rejected}${rejectedSuffix}`,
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
