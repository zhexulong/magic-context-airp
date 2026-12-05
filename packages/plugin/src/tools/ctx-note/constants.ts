export const CTX_NOTE_DESCRIPTION = `Session notes are pending intentions: work you intend to return to, with its findings attached.

Use notes for:
- A finding to revisit when you return to the intended work
- A decision with its reasoning, when follow-up work remains
- A backlog item with evidence already found
- Something the user explicitly asks you to note

Don't use notes for: the next few steps; a plan you are actively executing; restart/fold insurance; or a record of how things stand (world-state, a design at a point in time) with nothing you intend to do about it — that goes stale silently; a fact worth keeping is memory, the rest is nothing. Use todos for active work. If the detail already lives in a file, record the path and what to inspect — don't copy the file into a note. Durable project facts belong in ctx_memory, not notes.

First line is the title (under 80 chars), followed by detail. Operations:
- write: save a new note (content required)
- read: one row per note — \`#id · age · title\` — ready smart notes first, then newest; rows untouched 30+ days are marked stale. Pass note_ids to read full bodies; limit/offset page; filter selects other statuses.
- update: change one note (note_ids=[N])
- dismiss: retire 1–50 notes (note_ids). Dismiss a note when its work lands or is abandoned; a queue you never dismiss from stops being read.
- surface_condition: make it a smart note — an outside checker periodically tests the condition using only externally verifiable signals (GitHub state, files, git, releases, web), never this conversation or future actions; the note is parked until the condition holds.`;

export const SMART_NOTES_DISABLED_REPLY =
    "Error: Smart notes are disabled; surface_condition is unavailable.";
export const NOTES_FILTER_DESCRIPTION =
    "Read filter: all, active, pending, ready, dismissed. Omitted: active session notes plus every current project note; active shows only active-status notes.";

/** Remove the capability clauses from either built-in note description, leaving ordinary notes intact. */
export function withoutSmartNoteText(description: string): string {
    return description
        .replace("ready smart notes first, then newest", "newest first")
        .split("\n- surface_condition:")[0]
        .split(" surface_condition parks")[0];
}

/** The line the ongoing-interaction domain adds to the read bullet. Coding-project copy has no such
 *  state — a session note simply survives until the session ends — so this sentence is only ever
 *  present on the companion surface. */
const ONGOING_READ_NOTE =
    "Opening one by id is how you take it up: it stops being raised again this session while its rule keeps applying, and you settle it with dismiss when it is done.";

export interface CtxNoteDescriptionOptions {
    smartNotesEnabled?: boolean;
    todowriteEnabled?: boolean;
    memoryDomain?: string;
}

/** Add the cross-session sentence to the read bullet, or append it when the bullet is worded differently. */
function withOngoingReadNote(text: string): string {
    const readBullet = "- read: ";
    const start = text.indexOf(readBullet);
    const end = start < 0 ? -1 : text.indexOf("\n", start);
    if (start < 0 || end < 0) return `${text}\n\n${ONGOING_READ_NOTE}`;
    return `${text.slice(0, end)} ${ONGOING_READ_NOTE}${text.slice(end)}`;
}

/**
 * Derive surface-accurate `ctx_note` copy from the single built-in description.
 * When `todowrite` is disabled, `ctx_note` owns unfinished multi-turn / deferred
 * goals rather than pointing at a non-existent todo tool; when `memoryDomain` is
 * `ongoing-interaction`, repository/file examples give way to cross-session copy.
 */
export function adaptCtxNoteDescription(
    description: string,
    options: CtxNoteDescriptionOptions = {},
): string {
    let text =
        options.smartNotesEnabled === false ? withoutSmartNoteText(description) : description;
    if (options.todowriteEnabled === false) {
        if (text.includes("Use notes for:\n")) {
            const openWorkBullet =
                "- An unfinished goal, remaining count, or deferred commitment that still needs work later or after a break";
            if (!text.includes(openWorkBullet)) {
                text = text.replace(
                    "- Something the user explicitly asks you to note",
                    `- Something the user explicitly asks you to note\n${openWorkBullet}`,
                );
            }
            text = text.replace(
                "Don't use notes for: the next few steps; a plan you are actively executing; restart/fold insurance; or a record of how things stand (world-state, a design at a point in time) with nothing you intend to do about it — that goes stale silently; a fact worth keeping is memory, the rest is nothing. Use todos for active work.",
                "Don't use notes for: the single immediate step right in front of you, or a plain record of how things stand (world-state, a design at a point in time) with nothing left to do — that goes stale silently; a fact worth keeping is memory, the rest is nothing.",
            );
        } else {
            text = text.replace(
                "Not active steps, an executing plan, or restart insurance;",
                "Also for unfinished multi-turn goals, remaining counts, or deferred commitments; not just one immediate next step,",
            );
        }
    }
    if (options.memoryDomain === "ongoing-interaction") {
        text = text
            .replace(
                " If the detail already lives in a file, record the path and what to inspect — don't copy the file into a note.",
                "",
            )
            .replace(
                "Durable project facts belong in ctx_memory, not notes.",
                "Durable cross-session facts belong in ctx_memory, not notes.",
            )
            .replace("GitHub state, files, git, releases, web", "external state")
            .replace("against repo files, git, GitHub or the web", "against external state");
        text = withOngoingReadNote(text);
    }
    return text;
}
