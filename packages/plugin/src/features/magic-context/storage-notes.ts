import { getHarness } from "../../shared/harness";
import { type Database, isTransientSqliteError } from "../../shared/sqlite";
import { managedAuthorityNoteRow } from "./migrations";

/**
 * `session` dies with its session, `smart` waits for an outside checker, and
 * `ongoing` is the cross-session case: a one-off commitment that belongs to a
 * continuity rather than to one conversation, needs no checker, and leaves the
 * pool only when it is dismissed.
 */
export type NoteType = "session" | "smart" | "ongoing";
export type OngoingNoteKind = "aftermath" | "personal_thought";
export type NoteTriggerKind = "scene_bound" | "conversational_follow_up";
export type NoteStatus = "active" | "pending" | "ready" | "dismissed";
export type NoteInvalidationReason =
    | "ttl_expired"
    | "reconciled"
    | "faded"
    | "superseded"
    | "fulfilled"
    | "player_dismissed";
export type AftermathStance = "unresolved" | "softened" | "reconciled" | "faded";
export type ActiveAftermathStance = "unresolved" | "softened";
export type RelationalStance = "none" | "unresolved" | "softened";
export type NoteCheckStatus = "uncompiled" | "compiled" | "failing" | "fallback" | "parked";
export type ConditionCompileStatus = "compiled" | "plain" | "refused";

export interface Note {
    id: number;
    type: NoteType;
    status: NoteStatus;
    content: string;
    sessionId: string | null;
    projectPath: string | null;
    surfaceCondition: string | null;
    compiledProvider: string | null;
    compiledConfig: string | null;
    compiledAt: number | null;
    compileStatus: ConditionCompileStatus | null;
    createdAt: number;
    updatedAt: number;
    lastCheckedAt: number | null;
    readyAt: number | null;
    readyReason: string | null;
    /** Message ordinal of the live tail when the note was written, so the note
     *  can be traced back to the conversation that produced it. The agent reads
     *  this as the upper bound and expands `anchorOrdinal - x .. anchorOrdinal`
     *  via ctx_expand at its own discretion. Null for notes written before this
     *  was tracked, or when the session had no indexed messages yet. */
    anchorOrdinal: number | null;
    compiledCheck: string | null;
    manifestJson: string | null;
    checkHash: string | null;
    checkCron: string | null;
    checkVersion: number | null;
    checkStatus: NoteCheckStatus | null;
    checkFailureCount: number;
    checkNetworkFailureCount: number;
    checkQuarantinedUntil: number | null;
    checkNextDueAt: number | null;
    checkCompiledAt: number | null;
    checkFalseSinceAt: number | null;
    checkLastLivenessAt: number | null;
    policyVersion: number | null;
    /**
     * The session in which this note's topic was already handed to the
     * companion. Equal to the current session id means "constraint still
     * stands, do not raise it again here"; a different id (a later session)
     * surfaces it again with no clock involved.
     */
    voicedSessionId: string | null;
    ongoingKind: OngoingNoteKind | null;
    saveId: string | null;
    writtenAtTotalDays: number | null;
    triggerKind: NoteTriggerKind | null;
    surfaceConditionEmbedding: readonly number[] | null;
    embeddingModelId: string | null;
    stanceState: AftermathStance | null;
    stanceActor: string | null;
    stanceSourceTurnId: string | null;
    stanceEvidence: string | null;
    /**
     * The player's own lock: an ongoing note set here is exempt from the bounded drain (`pruneOngoingNotes`),
     * so a thought the player wants to keep is not expired by the day count the companion's own life uses.
     */
    playerLocked: boolean;
    invalidAtDay: number | null;
    invalidationReason: NoteInvalidationReason | null;
    invalidationEvidence: string | null;
    supersededByNoteId: number | null;
}

const RELATIONAL_STANCE_SLOT = Symbol.for("magic-context.pi.relational-stance");
const relationalStanceAliases = new Map<string, Set<string>>();

function relationalStanceMap(): Map<string, RelationalStance> {
    const g = globalThis as typeof globalThis & {
        [RELATIONAL_STANCE_SLOT]?: Map<string, RelationalStance>;
    };
    if (!g[RELATIONAL_STANCE_SLOT]) {
        g[RELATIONAL_STANCE_SLOT] = new Map<string, RelationalStance>();
    }
    return g[RELATIONAL_STANCE_SLOT];
}

function isRelationalStanceKey(key: unknown): key is string {
    return typeof key === "string" && key.trim().length > 0;
}

export function continuityIdFromProjectPath(projectPath: string): string | null {
    const marker = ":continuity:";
    const index = projectPath.lastIndexOf(marker);
    if (index < 0) return null;
    const value = projectPath.slice(index + marker.length).trim();
    return value.length > 0 ? value : null;
}

export function getActiveRelationalStance(sessionId: string): RelationalStance {
    if (!isRelationalStanceKey(sessionId)) return "none";
    const value = relationalStanceMap().get(sessionId);
    return value === "unresolved" || value === "softened" ? value : "none";
}

export function setActiveRelationalStance(
    sessionId: string,
    stance: RelationalStance,
    aliasKeys?: readonly string[],
): void {
    if (!isRelationalStanceKey(sessionId)) return;
    const map = relationalStanceMap();
    const keys = new Set<string>([sessionId]);
    for (const key of aliasKeys ?? []) {
        if (isRelationalStanceKey(key)) keys.add(key);
    }
    const aliases = relationalStanceAliases.get(sessionId) ?? new Set<string>();
    for (const key of keys) {
        if (key === sessionId) continue;
        aliases.add(key);
        if (stance === "none") map.delete(key);
        else map.set(key, stance);
    }
    relationalStanceAliases.set(sessionId, aliases);
    if (stance === "none") map.delete(sessionId);
    else map.set(sessionId, stance);
}

export const updateActiveRelationalStance = setActiveRelationalStance;

export function clearActiveRelationalStance(key: string): void {
    if (!isRelationalStanceKey(key)) return;
    const map = relationalStanceMap();
    map.delete(key);
    for (const alias of relationalStanceAliases.get(key) ?? []) map.delete(alias);
    relationalStanceAliases.delete(key);
}

export function resetActiveRelationalStancesForTest(): void {
    relationalStanceMap().clear();
    relationalStanceAliases.clear();
}

export function relationalStanceFromAftermathNote(note: Note | null): RelationalStance {
    if (note === null || note.status !== "active" || note.ongoingKind !== "aftermath") {
        return "none";
    }
    if (note.stanceState === "faded" || note.stanceState === "reconciled") return "none";
    return note.stanceState === "softened" ? "softened" : "unresolved";
}

export function syncRelationalStanceAfterAftermathMutation(
    db: Database,
    input: Readonly<{
        projectPath: string;
        note?: Note | null;
        sessionId?: string | null;
        saveId?: string | null;
        currentTotalDays?: number | null;
    }>,
): RelationalStance {
    if (!isRelationalStanceKey(input.projectPath)) return "none";
    const saveId = input.saveId !== undefined ? input.saveId : (input.note?.saveId ?? undefined);
    const activeNote =
        input.note !== undefined &&
        input.note !== null &&
        input.note.status === "active" &&
        input.note.ongoingKind === "aftermath"
            ? input.note
            : getActiveAftermathNote(db, input.projectPath, {
                  ...(saveId === undefined ? {} : { saveId }),
                  ...(input.currentTotalDays === undefined
                      ? {}
                      : { currentTotalDays: input.currentTotalDays }),
              });
    const stance = relationalStanceFromAftermathNote(activeNote);
    const continuityId = continuityIdFromProjectPath(input.projectPath);
    const continuityKeys = [input.projectPath];
    if (continuityId !== null && continuityId !== input.projectPath) {
        continuityKeys.push(continuityId);
    }
    const sessionId =
        typeof input.sessionId === "string" && input.sessionId.trim().length > 0
            ? input.sessionId
            : null;
    const primaryKey = sessionId ?? input.projectPath;
    setActiveRelationalStance(
        primaryKey,
        stance,
        continuityKeys.filter((key) => key !== primaryKey),
    );
    return stance;
}

export interface GetOngoingNotesOptions {
    status?: NoteStatus | NoteStatus[];
    saveId?: string | null;
    currentTotalDays?: number | null;
}

export interface GetNotesOptions {
    sessionId?: string;
    projectPath?: string;
    type?: NoteType;
    status?: NoteStatus | NoteStatus[];
}

export interface NoteMutationScope {
    sessionId: string;
    projectPath: string;
}

export type DismissNoteOutcome = "dismissed" | "not_found" | "not_owned" | "already_dismissed";

export interface DismissNoteResult {
    noteId: number;
    outcome: DismissNoteOutcome;
}

export interface UpdateNoteOptions {
    content?: string;
    sessionId?: string | null;
    projectPath?: string | null;
    surfaceCondition?: string | null;
    triggerKind?: NoteTriggerKind | null;
    surfaceConditionEmbedding?: readonly number[] | null;
    embeddingModelId?: string | null;
    status?: NoteStatus;
    lastCheckedAt?: number | null;
    readyAt?: number | null;
    readyReason?: string | null;
    compiledProvider?: string | null;
    compiledConfig?: string | null;
    compiledAt?: number | null;
    compileStatus?: ConditionCompileStatus | null;
}

interface NoteRow {
    id: number;
    type: string;
    status: string;
    content: string;
    session_id: string | null;
    project_path: string | null;
    surface_condition: string | null;
    compiled_provider?: string | null;
    compiled_config?: string | null;
    compiled_at?: number | null;
    compile_status?: string | null;
    created_at: number;
    updated_at: number;
    last_checked_at: number | null;
    ready_at: number | null;
    ready_reason: string | null;
    anchor_ordinal?: number | null;
    compiled_check?: string | null;
    manifest_json?: string | null;
    check_hash?: string | null;
    check_cron?: string | null;
    check_version?: number | null;
    check_status?: string | null;
    check_failure_count?: number | null;
    check_network_failure_count?: number | null;
    check_quarantined_until?: number | null;
    check_next_due_at?: number | null;
    check_compiled_at?: number | null;
    check_false_since_at?: number | null;
    check_last_liveness_at?: number | null;
    policy_version?: number | null;
    voiced_session_id?: string | null;
    ongoing_kind?: string | null;
    save_id?: string | null;
    written_at_total_days?: number | null;
    trigger_kind?: string | null;
    surface_condition_embedding?: string | null;
    embedding_model_id?: string | null;
    stance_state?: string | null;
    stance_actor?: string | null;
    stance_source_turn_id?: string | null;
    stance_evidence?: string | null;
    player_locked?: number | null;
    invalid_at_day?: number | null;
    invalidation_reason?: string | null;
    invalidation_evidence?: string | null;
    superseded_by_note_id?: number | null;
}

interface SessionNoteInput {
    sessionId: string;
    content: string;
    anchorOrdinal?: number | null;
}

interface OngoingNoteInput {
    /** The continuity partition the note belongs to; never a session id. */
    projectPath: string;
    content: string;
    anchorOrdinal?: number | null;
    ongoingKind?: OngoingNoteKind | null;
    triggerKind?: NoteTriggerKind | null;
    surfaceCondition?: string | null;
    surfaceConditionEmbedding?: readonly number[] | null;
    embeddingModelId?: string | null;
    saveId?: string | null;
    writtenAtTotalDays?: number | null;
    /** When false, a new note does not dismiss an active note of the same kind and save. */
    replaceActive?: boolean;
}

interface SmartNoteInput {
    content: string;
    sessionId?: string;
    projectPath: string;
    surfaceCondition: string;
    anchorOrdinal?: number | null;
    compiledProvider?: string | null;
    compiledConfig?: string | null;
    compiledAt?: number | null;
    compileStatus?: ConditionCompileStatus | null;
}

const NOTE_TYPES = new Set<NoteType>(["session", "smart", "ongoing"]);
const ONGOING_NOTE_KINDS = new Set<OngoingNoteKind>(["aftermath", "personal_thought"]);
const NOTE_TRIGGER_KINDS = new Set<NoteTriggerKind>(["scene_bound", "conversational_follow_up"]);
const NOTE_STATUSES = new Set<NoteStatus>(["active", "pending", "ready", "dismissed"]);
const NOTE_INVALIDATION_REASONS = new Set<NoteInvalidationReason>([
    "ttl_expired",
    "reconciled",
    "faded",
    "superseded",
    "fulfilled",
    "player_dismissed",
]);
const AFTERMATH_STANCES = new Set<AftermathStance>([
    "unresolved",
    "softened",
    "reconciled",
    "faded",
]);
const NOTE_CHECK_STATUSES = new Set<NoteCheckStatus>([
    "uncompiled",
    "compiled",
    "failing",
    "fallback",
    "parked",
]);
const CONDITION_COMPILE_STATUSES = new Set<ConditionCompileStatus>([
    "compiled",
    "plain",
    "refused",
]);
const DEFAULT_SMART_STATUSES: NoteStatus[] = ["pending", "ready"];

function toNullableString(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function toNullableNumber(value: unknown): number | null {
    return typeof value === "number" ? value : null;
}

function isNoteRow(row: unknown): row is NoteRow {
    if (row === null || typeof row !== "object") return false;
    const candidate = row as Record<string, unknown>;
    return (
        typeof candidate.id === "number" &&
        typeof candidate.type === "string" &&
        NOTE_TYPES.has(candidate.type as NoteType) &&
        typeof candidate.status === "string" &&
        NOTE_STATUSES.has(candidate.status as NoteStatus) &&
        typeof candidate.content === "string" &&
        (candidate.session_id === null || typeof candidate.session_id === "string") &&
        (candidate.project_path === null || typeof candidate.project_path === "string") &&
        (candidate.surface_condition === null || typeof candidate.surface_condition === "string") &&
        typeof candidate.created_at === "number" &&
        typeof candidate.updated_at === "number" &&
        (candidate.last_checked_at === null || typeof candidate.last_checked_at === "number") &&
        (candidate.ready_at === null || typeof candidate.ready_at === "number") &&
        (candidate.ready_reason === null || typeof candidate.ready_reason === "string")
    );
}

function parseNoteEmbeddingJson(raw: unknown): readonly number[] | null {
    if (typeof raw !== "string" || raw.trim().length === 0) return null;
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed) || parsed.length === 0) return null;
        const vec: number[] = [];
        for (const item of parsed) {
            if (typeof item !== "number" || !Number.isFinite(item)) return null;
            vec.push(item);
        }
        return vec;
    } catch {
        return null;
    }
}

function noteColumnExists(db: Database, name: string): boolean {
    try {
        const columns = db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>;
        return columns.some((column) => column.name === name);
    } catch {
        return false;
    }
}

function noteEmbeddingColumnExists(db: Database): boolean {
    return noteColumnExists(db, "surface_condition_embedding");
}

function noteStanceColumnsExist(db: Database): boolean {
    try {
        const columns = db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>;
        return columns.some((column) => column.name === "stance_state");
    } catch {
        return false;
    }
}

function toNote(row: NoteRow): Note {
    const ongoingKind =
        typeof row.ongoing_kind === "string" &&
        ONGOING_NOTE_KINDS.has(row.ongoing_kind as OngoingNoteKind)
            ? (row.ongoing_kind as OngoingNoteKind)
            : null;
    const triggerKind =
        typeof row.trigger_kind === "string" &&
        NOTE_TRIGGER_KINDS.has(row.trigger_kind as NoteTriggerKind)
            ? (row.trigger_kind as NoteTriggerKind)
            : null;
    const parsedStance =
        typeof row.stance_state === "string" &&
        AFTERMATH_STANCES.has(row.stance_state as AftermathStance)
            ? (row.stance_state as AftermathStance)
            : null;
    const stanceState =
        parsedStance ??
        (ongoingKind === "aftermath" && row.status === "active" ? "unresolved" : null);
    return {
        id: row.id,
        type: row.type as NoteType,
        status: row.status as NoteStatus,
        content: row.content,
        sessionId: toNullableString(row.session_id),
        projectPath: toNullableString(row.project_path),
        surfaceCondition: toNullableString(row.surface_condition),
        compiledProvider: toNullableString(row.compiled_provider),
        compiledConfig: toNullableString(row.compiled_config),
        compiledAt: toNullableNumber(row.compiled_at),
        compileStatus:
            typeof row.compile_status === "string" &&
            CONDITION_COMPILE_STATUSES.has(row.compile_status as ConditionCompileStatus)
                ? (row.compile_status as ConditionCompileStatus)
                : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastCheckedAt: toNullableNumber(row.last_checked_at),
        readyAt: toNullableNumber(row.ready_at),
        readyReason: toNullableString(row.ready_reason),
        anchorOrdinal: toNullableNumber(row.anchor_ordinal),
        compiledCheck: toNullableString(row.compiled_check),
        manifestJson: toNullableString(row.manifest_json),
        checkHash: toNullableString(row.check_hash),
        checkCron: toNullableString(row.check_cron),
        checkVersion: toNullableNumber(row.check_version),
        checkStatus:
            typeof row.check_status === "string" &&
            NOTE_CHECK_STATUSES.has(row.check_status as NoteCheckStatus)
                ? (row.check_status as NoteCheckStatus)
                : null,
        checkFailureCount: toNullableNumber(row.check_failure_count) ?? 0,
        checkNetworkFailureCount: toNullableNumber(row.check_network_failure_count) ?? 0,
        checkQuarantinedUntil: toNullableNumber(row.check_quarantined_until),
        checkNextDueAt: toNullableNumber(row.check_next_due_at),
        checkCompiledAt: toNullableNumber(row.check_compiled_at),
        checkFalseSinceAt: toNullableNumber(row.check_false_since_at),
        checkLastLivenessAt: toNullableNumber(row.check_last_liveness_at),
        policyVersion: toNullableNumber(row.policy_version),
        voicedSessionId: toNullableString(row.voiced_session_id),
        ongoingKind,
        saveId: toNullableString(row.save_id),
        writtenAtTotalDays: toNullableNumber(row.written_at_total_days),
        triggerKind,
        surfaceConditionEmbedding: parseNoteEmbeddingJson(row.surface_condition_embedding),
        embeddingModelId: toNullableString(row.embedding_model_id),
        stanceState,
        stanceActor: toNullableString(row.stance_actor),
        stanceSourceTurnId: toNullableString(row.stance_source_turn_id),
        stanceEvidence: toNullableString(row.stance_evidence),
        playerLocked: row.player_locked === 1,
        invalidAtDay: toNullableNumber(row.invalid_at_day),
        invalidationReason:
            typeof row.invalidation_reason === "string" &&
            NOTE_INVALIDATION_REASONS.has(row.invalidation_reason as NoteInvalidationReason)
                ? (row.invalidation_reason as NoteInvalidationReason)
                : null,
        invalidationEvidence: toNullableString(row.invalidation_evidence),
        supersededByNoteId: toNullableNumber(row.superseded_by_note_id),
    };
}

function noteCheckColumnsExist(db: Database): boolean {
    try {
        const rows = db.prepare("PRAGMA table_info(notes)").all() as Array<{ name?: string }>;
        return rows.some((row) => row.name === "compiled_check");
    } catch {
        return false;
    }
}

const PENDING_SESSION_NOTE_PREDICATE =
    "type = 'session' AND status = 'pending' AND surface_condition IS NOT NULL";

/**
 * Return session notes that an older update parked as pending with a condition
 * to active. Runs on every note read.
 *
 * The read side stays read-only: a plain SELECT looks for a row to heal first,
 * and the UPDATE runs only when one exists. An UPDATE needs the SQLite write
 * lock even when it matches no row, so running it unconditionally made every
 * note read, including the note-nudge check on each transform pass, wait for
 * or fail on another connection's write transaction. If the heal itself cannot
 * take the lock it is left for a later read; the caller still gets its notes.
 *
 * Rows of a project whose notes the Rust module owns are skipped. In that
 * table they are a read model the module mirrors from its own store; the module
 * heals the same rows when its store opens and mirrors the result back, and the
 * notes authority triggers abort any unprivileged write to them. Touching one
 * here made every note read fail while the mirror still held an unhealed row,
 * including the note-nudge check a Rust-mode transform pass runs.
 */
function healPendingSessionNotes(db: Database): void {
    let predicate = `${PENDING_SESSION_NOTE_PREDICATE} AND NOT ${managedAuthorityNoteRow("notes")}`;
    let healable: unknown;
    try {
        healable = db.prepare(`SELECT 1 FROM notes WHERE ${predicate} LIMIT 1`).get();
    } catch (error) {
        // A database without the authority tables has no module-owned rows and
        // no authority triggers, so every row is ours to heal.
        if (!(error instanceof Error) || !error.message.includes("no such table")) throw error;
        predicate = PENDING_SESSION_NOTE_PREDICATE;
        healable = db.prepare(`SELECT 1 FROM notes WHERE ${predicate} LIMIT 1`).get();
    }
    if (healable == null) return;
    try {
        db.prepare(
            `UPDATE notes SET status = 'active', surface_condition = NULL WHERE ${predicate}`,
        ).run();
    } catch (error) {
        if (!isTransientSqliteError(error)) throw error;
    }
}

export const SESSION_NOTE_CONDITION_ERROR =
    "Only a note created with a condition can have one. Write a new note with surface_condition, and dismiss this one.";

function getNoteById(db: Database, noteId: number): Note | null {
    healPendingSessionNotes(db);
    const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId);
    return isNoteRow(row) ? toNote(row) : null;
}

export function getNoteByIdInScope(
    db: Database,
    noteId: number,
    scope: NoteMutationScope,
): Note | null {
    const note = getNoteById(db, noteId);
    return note && noteBelongsToScope(note, scope) ? note : null;
}

function noteBelongsToScope(note: Note, scope: NoteMutationScope): boolean {
    if (note.type === "session") {
        return note.sessionId === scope.sessionId;
    }

    return note.projectPath === scope.projectPath;
}

function buildStatusClause(status: GetNotesOptions["status"]): {
    sql: string;
    params: NoteStatus[];
} | null {
    if (status === undefined) {
        return null;
    }
    const statuses = Array.isArray(status) ? status : [status];
    if (statuses.length === 0) {
        return null;
    }
    const placeholders = statuses.map(() => "?").join(", ");
    return {
        sql: `status IN (${placeholders})`,
        params: statuses,
    };
}

export function getNotes(db: Database, options: GetNotesOptions = {}): Note[] {
    healPendingSessionNotes(db);
    const clauses: string[] = [];
    const params: Array<string | NoteStatus> = [];

    if (options.sessionId !== undefined) {
        clauses.push("session_id = ?");
        params.push(options.sessionId);
    }
    if (options.projectPath !== undefined) {
        clauses.push("project_path = ?");
        params.push(options.projectPath);
    }
    if (options.type !== undefined) {
        clauses.push("type = ?");
        params.push(options.type);
    }

    const statusClause = buildStatusClause(options.status);
    if (statusClause) {
        clauses.push(statusClause.sql);
        params.push(...statusClause.params);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return (
        db
            .prepare(`SELECT * FROM notes${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as unknown[]
    )
        .filter(isNoteRow)
        .map(toNote);
}

export function addNote(db: Database, type: "session", options: SessionNoteInput): Note;
export function addNote(db: Database, type: "smart", options: SmartNoteInput): Note;
export function addNote(db: Database, type: "ongoing", options: OngoingNoteInput): Note;
export function addNote(
    db: Database,
    type: NoteType,
    options: SessionNoteInput | SmartNoteInput | OngoingNoteInput,
): Note {
    const now = Date.now();
    const result =
        type === "session"
            ? db
                  .prepare(
                      "INSERT INTO notes (type, status, content, session_id, created_at, updated_at, harness, anchor_ordinal) VALUES ('session', 'active', ?, ?, ?, ?, ?, ?) RETURNING *",
                  )
                  .get(
                      options.content,
                      (options as SessionNoteInput).sessionId,
                      now,
                      now,
                      getHarness(),
                      (options as SessionNoteInput).anchorOrdinal ?? null,
                  )
            : type === "ongoing"
              ? (() => {
                    const ongoing = options as OngoingNoteInput;
                    const kind = ongoing.ongoingKind ?? null;
                    const triggerKind =
                        ongoing.triggerKind !== undefined &&
                        ongoing.triggerKind !== null &&
                        NOTE_TRIGGER_KINDS.has(ongoing.triggerKind)
                            ? ongoing.triggerKind
                            : null;
                    const saveId = ongoing.saveId ?? null;
                    const writtenAtTotalDays = ongoing.writtenAtTotalDays ?? null;
                    const existingSameKind =
                        kind !== null && ongoing.replaceActive !== false
                            ? getOngoingNotes(db, ongoing.projectPath, {
                                  status: "active",
                                  ...(saveId === null ? {} : { saveId }),
                              }).filter(
                                  (n) =>
                                      n.ongoingKind === kind &&
                                      (n.saveId ?? null) === saveId,
                              )
                            : [];
                    const embeddingJson = Array.isArray(ongoing.surfaceConditionEmbedding)
                        ? JSON.stringify(ongoing.surfaceConditionEmbedding)
                        : null;
                    const columns = [
                        "type",
                        "status",
                        "content",
                        "project_path",
                        "surface_condition",
                    ];
                    const values: Array<string | number | null> = [
                        "ongoing",
                        "active",
                        options.content,
                        ongoing.projectPath,
                        ongoing.surfaceCondition?.trim() || null,
                    ];
                    if (noteEmbeddingColumnExists(db)) {
                        columns.push("surface_condition_embedding");
                        values.push(embeddingJson);
                    }
                    if (noteColumnExists(db, "embedding_model_id")) {
                        columns.push("embedding_model_id");
                        values.push(ongoing.embeddingModelId ?? null);
                    }
                    if (noteColumnExists(db, "trigger_kind")) {
                        columns.push("trigger_kind");
                        values.push(triggerKind);
                    }
                    columns.push(
                        "created_at",
                        "updated_at",
                        "harness",
                        "anchor_ordinal",
                        "ongoing_kind",
                        "save_id",
                        "written_at_total_days",
                    );
                    values.push(
                        now,
                        now,
                        getHarness(),
                        ongoing.anchorOrdinal ?? null,
                        kind,
                        saveId,
                        writtenAtTotalDays,
                    );
                    if (noteStanceColumnsExist(db)) {
                        columns.push(
                            "stance_state",
                            "stance_actor",
                            "stance_source_turn_id",
                            "stance_evidence",
                        );
                        values.push(kind === "aftermath" ? "unresolved" : null, null, null, null);
                    }
                    const placeholders = columns.map(() => "?").join(", ");
                    const inserted = db
                        .prepare(
                            `INSERT INTO notes (${columns.join(", ")}) VALUES (${placeholders}) RETURNING *`,
                        )
                        .get(...values);
                    if (isNoteRow(inserted)) {
                        for (const prior of existingSameKind) {
                            invalidateOngoingNoteInTransaction(db, {
                                projectPath: ongoing.projectPath,
                                noteId: prior.id,
                                atTotalDays: writtenAtTotalDays,
                                reason: "superseded",
                                supersededByNoteId: inserted.id,
                            });
                        }
                    }
                    return inserted;
                })()
              : db
                    .prepare(
                        "INSERT INTO notes (type, status, content, session_id, project_path, surface_condition, compiled_provider, compiled_config, compiled_at, compile_status, created_at, updated_at, harness, anchor_ordinal) VALUES ('smart', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
                    )
                    .get(
                        options.content,
                        (options as SmartNoteInput).sessionId ?? null,
                        (options as SmartNoteInput).projectPath,
                        (options as SmartNoteInput).surfaceCondition,
                        (options as SmartNoteInput).compiledProvider ?? null,
                        (options as SmartNoteInput).compiledConfig ?? null,
                        (options as SmartNoteInput).compiledAt ?? null,
                        (options as SmartNoteInput).compileStatus ?? null,
                        now,
                        now,
                        getHarness(),
                        (options as SmartNoteInput).anchorOrdinal ?? null,
                    );

    if (!isNoteRow(result)) {
        throw new Error("[notes] failed to insert note");
    }

    return toNote(result);
}

export function getSessionNotes(db: Database, sessionId: string): Note[] {
    return getNotes(db, { sessionId, type: "session", status: "active" });
}

/**
 * The continuity's cross-session notes, newest last. Everything about this pool
 * comes from `project_path`; a note in it is never addressed by `session_id`,
 * which is why a later session - a different `piSessionId` - still sees it.
 */
export interface OngoingNoteValidityOptions {
    saveId?: string | null;
    currentTotalDays?: number | null;
}

export function isOngoingNoteValidOnDay(
    note: Note,
    options: OngoingNoteValidityOptions,
): boolean {
    if (
        typeof options.saveId === "string" &&
        note.saveId !== null &&
        note.saveId !== options.saveId
    ) {
        return false;
    }
    if (options.saveId === null && note.saveId !== null) return false;
    if (note.invalidationReason === "player_dismissed") return false;
    if (note.status === "dismissed" && note.invalidAtDay === null) return false;
    if (typeof options.currentTotalDays === "number") {
        if (note.writtenAtTotalDays !== null && note.writtenAtTotalDays > options.currentTotalDays) {
            return false;
        }
        if (note.invalidAtDay !== null && note.invalidAtDay <= options.currentTotalDays) {
            return false;
        }
        return true;
    }
    return note.status === "active" && note.invalidAtDay === null;
}

export function getOngoingNotes(
    db: Database,
    projectPath: string,
    statusOrOptions?: NoteStatus | GetOngoingNotesOptions,
): Note[] {
    const opts: GetOngoingNotesOptions =
        typeof statusOrOptions === "string"
            ? { status: statusOrOptions }
            : (statusOrOptions ?? {});
    const dayMode = typeof opts.currentTotalDays === "number";
    const queryStatus =
        opts.status ?? (dayMode ? (["active", "dismissed"] as NoteStatus[]) : "active");
    const rows = getNotes(db, { projectPath, type: "ongoing", status: queryStatus });
    return rows.filter((note) => {
        if (opts.status !== undefined) {
            if (opts.saveId === null && note.saveId !== null) return false;
            if (
                typeof opts.saveId === "string" &&
                note.saveId !== null &&
                note.saveId !== opts.saveId
            ) {
                return false;
            }
            if (
                typeof opts.currentTotalDays === "number" &&
                typeof note.writtenAtTotalDays === "number" &&
                note.writtenAtTotalDays > opts.currentTotalDays
            ) {
                return false;
            }
            return true;
        }
        return isOngoingNoteValidOnDay(note, opts);
    });
}

/**
 * Bounded drain for game-scoped ongoing notes:
 * - aftermath fades after 2 full game days (ageDays > 2), independent of any
 *   cross-surface voicing marker
 * - conversational_follow_up personal_thought expires after 7 game days
 *   (5-7 day window), other personal_thought after 3 game days
 */
export const AFTERMATH_MAX_AGE_DAYS = 2;
const CONVERSATIONAL_FOLLOW_UP_TTL_DAYS = 7;
const PERSONAL_THOUGHT_TTL_DAYS = 3;
export function pruneOngoingNotes(
    db: Database,
    projectPath: string,
    options: Readonly<{ saveId?: string | null; currentTotalDays: number }>,
): number {
    const active = getOngoingNotes(db, projectPath, { status: "active" });
    let dismissed = 0;
    for (const note of active) {
        if (typeof options.saveId === "string" && note.saveId !== null && note.saveId !== options.saveId) {
            continue;
        }
        if (options.saveId === null && note.saveId !== null) continue;
        if (typeof note.writtenAtTotalDays !== "number") continue;
        if (note.writtenAtTotalDays > options.currentTotalDays) continue;
        const ageDays = options.currentTotalDays - note.writtenAtTotalDays;
        const expiredAftermath =
            note.ongoingKind === "aftermath" && ageDays > AFTERMATH_MAX_AGE_DAYS;
        const thoughtTtlDays =
            note.triggerKind === "conversational_follow_up"
                ? CONVERSATIONAL_FOLLOW_UP_TTL_DAYS
                : PERSONAL_THOUGHT_TTL_DAYS;
        const expiredThought = note.ongoingKind === "personal_thought" && ageDays > thoughtTtlDays;
        if (note.playerLocked) {
            if (expiredAftermath) {
                transitionAftermathStance(db, {
                    projectPath,
                    noteId: note.id,
                    to: "faded",
                    preserveRow: true,
                });
            }
            continue;
        }
        if (expiredAftermath) {
            if (
                invalidateOngoingNoteInTransaction(db, {
                    projectPath,
                    noteId: note.id,
                    atTotalDays: options.currentTotalDays,
                    reason: "faded",
                }) !== null
            ) {
                dismissed += 1;
            }
        } else if (expiredThought) {
            if (
                invalidateOngoingNoteInTransaction(db, {
                    projectPath,
                    noteId: note.id,
                    atTotalDays: options.currentTotalDays,
                    reason: "ttl_expired",
                }) !== null
            ) {
                dismissed += 1;
            }
        }
    }
    return dismissed;
}

export interface GetActiveAftermathNoteOptions {
    saveId?: string | null;
    currentTotalDays?: number | null;
}

function normalizedOptionalText(value: unknown): string | null {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export interface AftermathStanceTransitionInput {
    projectPath: string;
    noteId?: number;
    saveId?: string | null;
    currentTotalDays?: number | null;
    to?: AftermathStance;
    next?: AftermathStance;
    state?: AftermathStance;
    target?: AftermathStance;
    actor?: string | null;
    sourceTurnId?: string | null;
    turnId?: string | null;
    evidence?: string | null;
    preserveRow?: boolean;
}

export interface AftermathTransitionResult {
    ok: boolean;
    outcome: "updated" | "noop" | "rejected" | "not_found";
    reason?: string;
    note: Note | null;
    id?: number;
    status?: NoteStatus;
    stanceState?: AftermathStance | null;
    stanceActor?: string | null;
    stanceSourceTurnId?: string | null;
    stanceEvidence?: string | null;
}

function aftermathTransitionResult(
    ok: boolean,
    outcome: AftermathTransitionResult["outcome"],
    note: Note | null,
    reason?: string,
): AftermathTransitionResult {
    return {
        ok,
        outcome,
        ...(reason === undefined ? {} : { reason }),
        note,
        ...(note === null
            ? {}
            : {
                  id: note.id,
                  status: note.status,
                  stanceState: note.stanceState,
                  stanceActor: note.stanceActor,
                  stanceSourceTurnId: note.stanceSourceTurnId,
                  stanceEvidence: note.stanceEvidence,
              }),
    };
}

/**
 * The active aftermath note for a continuity, independent of any voicing marker.
 * Returns the newest active note if legacy data holds more than one.
 */
export function getActiveAftermathNote(
    db: Database,
    projectPath: string,
    options: GetActiveAftermathNoteOptions = {},
): Note | null {
    const validity = {
        ...(options.saveId === undefined ? {} : { saveId: options.saveId }),
        ...(options.currentTotalDays === undefined
            ? {}
            : { currentTotalDays: options.currentTotalDays }),
    };
    const active = getOngoingNotes(db, projectPath, validity).filter(
        (note) =>
            note.ongoingKind === "aftermath" &&
            isOngoingNoteValidOnDay(note, validity) &&
            (note.stanceState === null ||
                note.stanceState === "unresolved" ||
                note.stanceState === "softened"),
    );
    return active.length > 0 ? active[active.length - 1]! : null;
}

/**
 * The only SQL writer for an aftermath note's stance and terminal status.
 * `reconciled` requires actor + sourceTurnId + non-empty evidence; terminal
 * notes are never revived.
 */
export function transitionAftermathStance(
    db: Database,
    input: AftermathStanceTransitionInput,
): AftermathTransitionResult {
    const target = input.to ?? input.next ?? input.state ?? input.target;
    if (target === undefined || !AFTERMATH_STANCES.has(target)) {
        return aftermathTransitionResult(false, "rejected", null, "invalid_target_stance");
    }
    const note =
        input.noteId !== undefined
            ? getNoteById(db, input.noteId)
            : getActiveAftermathNote(db, input.projectPath, {
                  ...(input.saveId === undefined ? {} : { saveId: input.saveId }),
                  ...(input.currentTotalDays === undefined
                      ? {}
                      : { currentTotalDays: input.currentTotalDays }),
              });
    if (note === null || note.projectPath !== input.projectPath) {
        return aftermathTransitionResult(false, "not_found", null, "not_found");
    }
    if (note.type !== "ongoing" || note.ongoingKind !== "aftermath") {
        return aftermathTransitionResult(false, "rejected", note, "not_aftermath");
    }
    const preserveRow = input.preserveRow === true;
    const current: AftermathStance =
        note.status === "dismissed"
            ? (note.stanceState ?? "faded")
            : (note.stanceState ?? "unresolved");
    if (
        note.status === "dismissed" ||
        current === "reconciled" ||
        current === "faded"
    ) {
        if (target === current) {
            const canDismissActiveTerminal =
                !preserveRow &&
                note.status === "active" &&
                (target === "reconciled" || target === "faded");
            if (!canDismissActiveTerminal) {
                return aftermathTransitionResult(true, "noop", note);
            }
        } else {
            return aftermathTransitionResult(false, "rejected", note, "terminal_stance");
        }
    }
    const actor = normalizedOptionalText(input.actor);
    const sourceTurnId = normalizedOptionalText(input.sourceTurnId ?? input.turnId);
    const evidence = normalizedOptionalText(input.evidence);
    if (target === "unresolved") {
        if (current === "unresolved") {
            return aftermathTransitionResult(true, "noop", note);
        }
        return aftermathTransitionResult(false, "rejected", note, "invalid_transition");
    }
    if (target === "softened") {
        if (current !== "unresolved" && current !== "softened") {
            return aftermathTransitionResult(false, "rejected", note, "invalid_transition");
        }
    }
    if (target === "reconciled") {
        if (actor === null) {
            return aftermathTransitionResult(false, "rejected", note, "actor_required");
        }
        if (sourceTurnId === null) {
            return aftermathTransitionResult(false, "rejected", note, "source_turn_id_required");
        }
        if (evidence === null) {
            return aftermathTransitionResult(false, "rejected", note, "evidence_required");
        }
    }
    const now = Date.now();
    const sets: string[] = ["updated_at = ?"];
    const params: Array<string | number | null> = [now];
    if (noteStanceColumnsExist(db)) {
        sets.push("stance_state = ?");
        params.push(target);
        if (target === "reconciled" || target === "softened") {
            sets.push("stance_actor = ?");
            params.push(actor ?? note.stanceActor);
            sets.push("stance_source_turn_id = ?");
            params.push(sourceTurnId ?? note.stanceSourceTurnId);
            sets.push("stance_evidence = ?");
            params.push(evidence ?? note.stanceEvidence);
        } else if (target === "faded") {
            if (actor !== null) {
                sets.push("stance_actor = ?");
                params.push(actor);
            }
            if (sourceTurnId !== null) {
                sets.push("stance_source_turn_id = ?");
                params.push(sourceTurnId);
            }
            if (evidence !== null) {
                sets.push("stance_evidence = ?");
                params.push(evidence);
            }
        }
    }
    if (!preserveRow && (target === "reconciled" || target === "faded")) {
        sets.push("status = 'dismissed'");
        if (noteColumnExists(db, "invalidation_reason")) {
            sets.push("invalidation_reason = ?");
            params.push(target);
        }
    }
    params.push(note.id);
    const result = db
        .prepare(`UPDATE notes SET ${sets.join(", ")} WHERE id = ? AND status = 'active' RETURNING *`)
        .get(...params);
    if (!isNoteRow(result)) {
        return aftermathTransitionResult(false, "not_found", null, "not_found");
    }
    const updatedNote = toNote(result);
    syncRelationalStanceAfterAftermathMutation(db, {
        projectPath: input.projectPath,
        note: updatedNote,
    });
    return aftermathTransitionResult(true, "updated", updatedNote);
}

export interface InvalidateOngoingNoteInput {
    projectPath: string;
    noteId: number;
    atTotalDays?: number | null;
    reason: NoteInvalidationReason;
    evidence?: string | null;
    supersededByNoteId?: number | null;
    actor?: string | null;
    sourceTurnId?: string | null;
}

export interface SupersedeOngoingNoteInput {
    projectPath: string;
    oldNoteId: number;
    newNote: Omit<OngoingNoteInput, "projectPath" | "replaceActive">;
    atTotalDays?: number | null;
    evidence?: string | null;
}

function invalidateOngoingNoteInTransaction(
    db: Database,
    input: InvalidateOngoingNoteInput,
): Note | null {
    const note = getNoteById(db, input.noteId);
    if (note === null || note.type !== "ongoing" || note.projectPath !== input.projectPath) {
        return null;
    }
    if (note.ongoingKind === "aftermath") {
        const target: AftermathStance = input.reason === "reconciled" ? "reconciled" : "faded";
        transitionAftermathStance(db, {
            projectPath: input.projectPath,
            noteId: input.noteId,
            to: target,
            preserveRow: false,
            actor:
                input.actor ??
                (input.reason === "reconciled"
                    ? "invalidation"
                    : input.reason === "player_dismissed"
                      ? "dismiss"
                      : null),
            sourceTurnId:
                input.sourceTurnId ??
                (input.reason === "reconciled"
                    ? "invalidate_ongoing_note"
                    : input.reason === "player_dismissed"
                      ? "dismiss_notes"
                      : null),
            evidence:
                input.evidence ??
                (input.reason === "reconciled"
                    ? "reconciled"
                    : input.reason === "player_dismissed"
                      ? "dismissed"
                      : null),
        });
    }
    const result = db
        .prepare(
            "UPDATE notes SET status = 'dismissed', invalid_at_day = ?, invalidation_reason = ?, invalidation_evidence = ?, superseded_by_note_id = ?, updated_at = ? WHERE id = ? AND type = 'ongoing' RETURNING *",
        )
        .get(
            input.atTotalDays ?? null,
            input.reason,
            note.ongoingKind === "aftermath" ? null : (input.evidence ?? null),
            input.supersededByNoteId ?? null,
            Date.now(),
            input.noteId,
        );
    return isNoteRow(result) ? toNote(result) : null;
}

export function invalidateOngoingNote(
    db: Database,
    input: InvalidateOngoingNoteInput,
): Note | null {
    return db
        .transaction(() => invalidateOngoingNoteInTransaction(db, input))
        .immediate();
}

export function supersedeOngoingNote(
    db: Database,
    input: SupersedeOngoingNoteInput,
): Note {
    return db
        .transaction(() => {
            const atTotalDays = input.atTotalDays ?? null;
            const created = addNote(db, "ongoing", {
                ...input.newNote,
                projectPath: input.projectPath,
                writtenAtTotalDays: atTotalDays,
                replaceActive: false,
            });
            invalidateOngoingNoteInTransaction(db, {
                projectPath: input.projectPath,
                noteId: input.oldNoteId,
                atTotalDays,
                reason: "superseded",
                evidence: input.evidence ?? null,
                supersededByNoteId: created.id,
            });
            return created;
        })
        .immediate();
}

export interface ReconcileRelationalStanceFromTurnInput
    extends Omit<AftermathStanceTransitionInput, "to" | "next" | "state" | "target"> {
    db?: Database;
    sessionId?: string;
    to?: AftermathStance;
    next?: AftermathStance;
    state?: AftermathStance;
    target?: AftermathStance;
    targetStance?: AftermathStance;
    stance?: AftermathStance;
    playerText?: string;
}

/**
 * One validated reconciliation entry point backed by transitionAftermathStance.
 * Accepts either (db, input) or a single input object carrying `db`.
 */
export function reconcileRelationalStanceFromTurn(
    db: Database,
    input: ReconcileRelationalStanceFromTurnInput,
): AftermathTransitionResult;
export function reconcileRelationalStanceFromTurn(
    input: ReconcileRelationalStanceFromTurnInput & { db: Database },
): AftermathTransitionResult;
export function reconcileRelationalStanceFromTurn(
    dbOrInput: Database | (ReconcileRelationalStanceFromTurnInput & { db: Database }),
    maybeInput?: ReconcileRelationalStanceFromTurnInput,
): AftermathTransitionResult {
    let db: Database;
    let input: ReconcileRelationalStanceFromTurnInput;
    if (maybeInput !== undefined) {
        db = dbOrInput as Database;
        input = maybeInput;
    } else {
        const { db: embeddedDb, ...rest } = dbOrInput as ReconcileRelationalStanceFromTurnInput & {
            db: Database;
        };
        db = embeddedDb;
        input = rest;
    }
    const target =
        input.to ??
        input.next ??
        input.state ??
        input.target ??
        input.targetStance ??
        input.stance ??
        "reconciled";
    return transitionAftermathStance(db, {
        ...input,
        to: target,
        evidence: input.evidence ?? input.playerText ?? null,
    });
}

/**
 * Record that the current session has taken this topic up, so later turns in the
 * same session keep the note's constraint without re-raising it. The comparison
 * is against the caller's own session id, never a boolean: a later session
 * differs by id, so it surfaces the note again with no clock involved.
 *
 * A second call in the same session writes nothing at all - the row already
 * carries the fact, and an unconditional UPDATE would take the write lock on
 * every note read (the same reason `healPendingSessionNotes` looks first). A
 * dismissed note is never revived.
 */
export function voiceNote(db: Database, noteId: number, scope: NoteMutationScope): Note | null {
    const existing = getNoteByIdInScope(db, noteId, scope);
    if (existing?.type !== "ongoing" || existing.status === "dismissed") {
        return null;
    }
    if (existing.voicedSessionId === scope.sessionId) {
        return existing;
    }
    const result = db
        .prepare(
            "UPDATE notes SET voiced_session_id = ?, updated_at = ? WHERE id = ? AND type = 'ongoing' AND status != 'dismissed' RETURNING *",
        )
        .get(scope.sessionId, Date.now(), noteId);
    return isNoteRow(result) ? toNote(result) : null;
}

/**
 * The same fact for the notes an envelope ACTUALLY CARRIED, keyed on their own ids.
 *
 * <p>
 * `voiceNote` answers "a reader opened this note", and the nudger's envelope is a different event: the note was placed
 * in front of the model whether or not it then read the id. Without recording that, a pushed-but-unread note is unvoiced
 * again on the next boundary and is pushed every time - the repeated speaking §2.3 forbids, arriving by the one path that
 * had no fact written for it. Measured 2026-12-06: the nudge pushed an ongoing note and nothing in the row changed, so the
 * constraint half could never replace the push half.
 * </p>
 *
 * <p>
 * IDS, NOT A PROJECT SCAN: one store holds several continuities' pools (the tests rely on it), so a bulk update by
 * `project_path` would voice another continuity's notes. A dismissed note is never revived here either - delivery is not
 * the thing the player settled.
 * </p>
 */
export function voiceDeliveredNotes(
    db: Database,
    noteIds: readonly number[],
    sessionId: string,
): number {
    if (noteIds.length === 0) return 0;
    const now = Date.now();
    const statement = db.prepare(
        "UPDATE notes SET voiced_session_id = ?, updated_at = ? WHERE id = ? AND type = 'ongoing' AND status != 'dismissed' AND (voiced_session_id IS NULL OR voiced_session_id != ?)",
    );
    let changed = 0;
    for (const noteId of noteIds) {
        changed += statement.run(sessionId, now, noteId, sessionId).changes;
    }
    return changed;
}

export function getSmartNotes(db: Database, projectPath: string, status?: NoteStatus): Note[] {
    return getNotes(db, {
        projectPath,
        type: "smart",
        status: status ?? DEFAULT_SMART_STATUSES,
    });
}

export function getPendingSmartNotes(db: Database, projectPath: string): Note[] {
    return getSmartNotes(db, projectPath, "pending");
}

export function getReadySmartNotes(db: Database, projectPath: string): Note[] {
    return getSmartNotes(db, projectPath, "ready");
}

export function updateNote(
    db: Database,
    noteId: number,
    updates: UpdateNoteOptions,
    scope: NoteMutationScope,
): Note | null {
    const existing = getNoteByIdInScope(db, noteId, scope);
    if (!existing) {
        return null;
    }
    if (updates.surfaceCondition !== undefined && existing.type !== "smart" && existing.type !== "ongoing") {
        return null;
    }

    const now = Date.now();
    const sets: string[] = ["updated_at = ?"];
    const params: Array<string | number | null> = [now];

    if (updates.content !== undefined) {
        sets.push("content = ?");
        params.push(updates.content);
    }
    if (updates.sessionId !== undefined) {
        sets.push("session_id = ?");
        params.push(updates.sessionId);
    }
    const smartConditionChanged =
        existing.type === "smart" &&
        updates.surfaceCondition !== undefined &&
        updates.surfaceCondition !== existing.surfaceCondition;

    if (updates.status !== undefined && !smartConditionChanged) {
        sets.push("status = ?");
        params.push(updates.status);
    }

    if (existing.type === "ongoing") {
        const contentChanged =
            updates.content !== undefined && updates.content !== existing.content;
        const nextSurfaceCondition =
            updates.surfaceCondition === undefined
                ? undefined
                : updates.surfaceCondition?.trim() || null;
        const surfaceChanged =
            updates.surfaceCondition !== undefined &&
            nextSurfaceCondition !== existing.surfaceCondition;
        if (updates.surfaceCondition !== undefined) {
            sets.push("surface_condition = ?");
            params.push(nextSurfaceCondition ?? null);
        }
        if (updates.triggerKind !== undefined && noteColumnExists(db, "trigger_kind")) {
            sets.push("trigger_kind = ?");
            params.push(
                updates.triggerKind !== null && NOTE_TRIGGER_KINDS.has(updates.triggerKind)
                    ? updates.triggerKind
                    : null,
            );
        }
        const providesEmbedding = updates.surfaceConditionEmbedding !== undefined;
        if ((contentChanged || surfaceChanged) && !providesEmbedding) {
            if (noteEmbeddingColumnExists(db)) {
                sets.push("surface_condition_embedding = NULL");
            }
            if (noteColumnExists(db, "embedding_model_id")) {
                sets.push("embedding_model_id = NULL");
            }
        }
        if (providesEmbedding && noteEmbeddingColumnExists(db)) {
            sets.push("surface_condition_embedding = ?");
            params.push(
                Array.isArray(updates.surfaceConditionEmbedding)
                    ? JSON.stringify(updates.surfaceConditionEmbedding)
                    : null,
            );
            if (noteColumnExists(db, "embedding_model_id")) {
                sets.push("embedding_model_id = ?");
                params.push(updates.embeddingModelId ?? null);
            }
        } else if (updates.embeddingModelId !== undefined && noteColumnExists(db, "embedding_model_id")) {
            sets.push("embedding_model_id = ?");
            params.push(updates.embeddingModelId);
        }
    }

    if (existing.type === "smart") {
        if (updates.projectPath !== undefined) {
            sets.push("project_path = ?");
            params.push(updates.projectPath);
        }
        if (updates.surfaceCondition !== undefined) {
            sets.push("surface_condition = ?");
            params.push(updates.surfaceCondition);
        }
        if (smartConditionChanged) {
            // A new trigger has not been evaluated yet; clear stale readiness so
            // the note cannot keep surfacing under the previous condition.
            sets.push(
                "status = 'pending'",
                "last_checked_at = NULL",
                "ready_at = NULL",
                "ready_reason = NULL",
            );
            sets.push(
                "compiled_provider = ?",
                "compiled_config = ?",
                "compiled_at = ?",
                "compile_status = ?",
            );
            params.push(
                updates.compiledProvider ?? null,
                updates.compiledConfig ?? null,
                updates.compiledAt ?? null,
                updates.compileStatus ?? null,
            );
            if (noteCheckColumnsExist(db)) {
                sets.push(
                    "compiled_check = NULL",
                    "manifest_json = NULL",
                    "check_hash = NULL",
                    "check_cron = NULL",
                    "check_version = 0",
                    "check_status = 'uncompiled'",
                    "check_failure_count = 0",
                    "check_network_failure_count = 0",
                    "check_quarantined_until = NULL",
                    "check_next_due_at = NULL",
                    "check_compiled_at = NULL",
                    "check_false_since_at = NULL",
                    "check_last_liveness_at = NULL",
                );
            }
        } else {
            if (updates.lastCheckedAt !== undefined) {
                sets.push("last_checked_at = ?");
                params.push(updates.lastCheckedAt);
            }
            if (updates.readyAt !== undefined) {
                sets.push("ready_at = ?");
                params.push(updates.readyAt);
            }
            if (updates.readyReason !== undefined) {
                sets.push("ready_reason = ?");
                params.push(updates.readyReason);
            }
        }
    }

    if (sets.length === 1) {
        return null;
    }

    params.push(noteId);
    const result = db
        .prepare(`UPDATE notes SET ${sets.join(", ")} WHERE id = ? RETURNING *`)
        .get(...params);
    return isNoteRow(result) ? toNote(result) : null;
}

export function updateOngoingNoteCueEmbedding(
    db: Database,
    noteId: number,
    embedding: readonly number[] | null,
    modelId?: string | null,
): void {
    if (!noteEmbeddingColumnExists(db)) return;
    const encoded = Array.isArray(embedding) && embedding.length > 0 ? JSON.stringify(embedding) : null;
    const hasModelColumn = noteColumnExists(db, "embedding_model_id");
    if (hasModelColumn) {
        db.prepare(
            "UPDATE notes SET surface_condition_embedding = ?, embedding_model_id = ?, updated_at = ? WHERE id = ? AND type = 'ongoing'",
        ).run(encoded, encoded === null ? null : (modelId ?? null), Date.now(), noteId);
        return;
    }
    db.prepare("UPDATE notes SET surface_condition_embedding = ?, updated_at = ? WHERE id = ? AND type = 'ongoing'")
        .run(encoded, Date.now(), noteId);
}

export function dismissNotes(
    db: Database,
    noteIds: readonly number[],
    scope: NoteMutationScope,
): DismissNoteResult[] {
    const now = Date.now();
    return db
        .transaction(() =>
            noteIds.map((noteId): DismissNoteResult => {
                const existing = getNoteById(db, noteId);
                if (!existing) return { noteId, outcome: "not_found" };
                if (!noteBelongsToScope(existing, scope)) {
                    return { noteId, outcome: "not_owned" };
                }
                if (existing.status === "dismissed") {
                    return { noteId, outcome: "already_dismissed" };
                }
                if (existing.type === "ongoing") {
                    const invalidated = invalidateOngoingNoteInTransaction(db, {
                        projectPath: scope.projectPath,
                        noteId,
                        reason: "player_dismissed",
                    });
                    if (existing.ongoingKind === "aftermath" && invalidated !== null) {
                        syncRelationalStanceAfterAftermathMutation(db, {
                            projectPath: scope.projectPath,
                            note: invalidated,
                            sessionId: scope.sessionId,
                            saveId: existing.saveId,
                        });
                    }
                    return {
                        noteId,
                        outcome: invalidated !== null ? "dismissed" : "already_dismissed",
                    };
                }

                const result = db
                    .prepare(
                        "UPDATE notes SET status = 'dismissed', updated_at = ? WHERE id = ? AND status != 'dismissed'",
                    )
                    .run(now, noteId);
                return {
                    noteId,
                    outcome: result.changes > 0 ? "dismissed" : "already_dismissed",
                };
            }),
        )
        .immediate();
}

export function dismissNote(db: Database, noteId: number, scope: NoteMutationScope): boolean {
    return dismissNotes(db, [noteId], scope)[0]?.outcome === "dismissed";
}

export function markNoteReady(db: Database, noteId: number, reason?: string): void {
    const now = Date.now();
    db.prepare(
        "UPDATE notes SET status = 'ready', ready_at = ?, ready_reason = ?, updated_at = ?, last_checked_at = ? WHERE id = ? AND type = 'smart'",
    ).run(now, reason ?? null, now, now, noteId);
}

export function markNoteChecked(db: Database, noteId: number): void {
    const now = Date.now();
    db.prepare(
        "UPDATE notes SET last_checked_at = ?, updated_at = ? WHERE id = ? AND type = 'smart'",
    ).run(now, now, noteId);
}

export function deleteNote(db: Database, noteId: number): boolean {
    const result = db.prepare("DELETE FROM notes WHERE id = ?").run(noteId);
    return result.changes > 0;
}

export function replaceAllSessionNotes(db: Database, sessionId: string, notes: string[]): void {
    const now = Date.now();
    db.transaction(() => {
        db.prepare("DELETE FROM notes WHERE session_id = ? AND type = 'session'").run(sessionId);
        const insert = db.prepare(
            "INSERT INTO notes (type, status, content, session_id, created_at, updated_at, harness) VALUES ('session', 'active', ?, ?, ?, ?, ?)",
        );
        for (const note of notes) {
            insert.run(note, sessionId, now, now, getHarness());
        }
    }).immediate();
}
