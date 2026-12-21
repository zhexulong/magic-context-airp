import type { ContextDatabase } from "../../features/magic-context/storage";

export type ExpandSessionResolution =
    | { kind: "session"; sessionId: string }
    | { kind: "error"; message: string };

export function resolveExpandSessionId(
    db: ContextDatabase,
    currentSessionId: string,
    requested: string | undefined,
): ExpandSessionResolution {
    if (requested === undefined || requested.length === 0 || requested === currentSessionId) {
        return { kind: "session", sessionId: currentSessionId };
    }
    const projectOf = (sessionId: string): string | null => {
        const row = db
            .prepare("SELECT project_path FROM session_projects WHERE session_id = ? LIMIT 1")
            .get(sessionId) as { project_path?: unknown } | undefined;
        return typeof row?.project_path === "string" && row.project_path.length > 0
            ? row.project_path
            : null;
    };
    const currentProject = projectOf(currentSessionId);
    const requestedProject = projectOf(requested);
    if (currentProject === null || requestedProject === null || currentProject !== requestedProject) {
        return {
            kind: "error",
            message: `Error: session ${requested} is not in this session's continuity; cross-session history is searchable only within the same project.`,
        };
    }
    return { kind: "session", sessionId: requested };
}
