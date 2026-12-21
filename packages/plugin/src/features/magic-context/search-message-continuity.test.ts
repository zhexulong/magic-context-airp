import { afterEach, describe, expect, it } from "bun:test";
import type { RawMessage } from "../../hooks/magic-context/read-session-raw";
import { setRawMessageProvider } from "../../hooks/magic-context/read-session-chunk";
import { Database } from "../../shared/sqlite";
import { closeQuietly } from "../../shared/sqlite-helpers";
import { indexSingleMessage } from "./message-index";
import { runMigrations } from "./migrations";
import { formatSearchResults, searchMessageHistory } from "./search";
import { initializeDatabase } from "./storage-db";
import { createCtxExpandTools } from "../../tools/ctx-expand/tools";

function createDb(): Database {
    const db = new Database(":memory:");
    initializeDatabase(db);
    runMigrations(db);
    db.prepare(
        "INSERT INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, 1)",
    ).run("ses-a", "dir:continuity-one");
    db.prepare(
        "INSERT INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, 2)",
    ).run("ses-b", "dir:continuity-one");
    db.prepare(
        "INSERT INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, 3)",
    ).run("ses-c", "dir:continuity-other");
    return db;
}

function message(ordinal: number, id: string, role: "user" | "assistant", text: string): RawMessage {
    return { ordinal, id, role, parts: [{ type: "text", text }] } as unknown as RawMessage;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("continuity-scoped message search", () => {
    it("finds an earlier session in the same project_path and never another project", () => {
        const db = createDb();
        cleanups.push(() => closeQuietly(db));
        indexSingleMessage(db, "ses-a", message(1, "a-sunfish", "user", "昨天钓到一条太阳鱼，还捡了把生锈的剑。"));
        indexSingleMessage(db, "ses-b", message(1, "b-today", "user", "今天先去镇上买防风草种子。"));
        indexSingleMessage(db, "ses-c", message(1, "c-foreign", "user", "太阳鱼和生锈的剑在另一个项目里。"));

        const outcome = searchMessageHistory(db, {
            sessionId: "ses-b",
            query: "太阳鱼 生锈的剑",
            limit: 5,
            probes: [],
            collectDiagnostics: false,
            dateRange: null,
        });
        const hits = outcome.results.filter((result) => result.source === "message");
        expect(hits.map((hit) => hit.messageId)).toContain("a-sunfish");
        expect(hits.map((hit) => hit.sessionId)).toContain("ses-a");
        expect(hits.map((hit) => hit.messageId)).not.toContain("c-foreign");
        expect(hits.find((hit) => hit.messageId === "a-sunfish")?.sessionId).toBe("ses-a");
        const rendered = formatSearchResults("太阳鱼", hits, "ses-b");
        expect(rendered).toContain("session=ses-a");
        expect(rendered).toContain("ctx_expand(start, end, session=<session-id>)");
    });

    it("expands an earlier session's hit with the printed session id and refuses other projects", async () => {
        const db = createDb();
        cleanups.push(() => closeQuietly(db));
        cleanups.push(
            setRawMessageProvider("ses-a", {
                readMessages: () => [message(1, "a-full", "user", "昨天钓到一条太阳鱼。")],
            }),
        );
        cleanups.push(setRawMessageProvider("ses-b", { readMessages: () => [] }));
        cleanups.push(
            setRawMessageProvider("ses-c", {
                readMessages: () => [message(1, "c-full", "user", "另一个项目的太阳鱼。")],
            }),
        );
        const tools = createCtxExpandTools({ db });
        const expanded = await tools.ctx_expand.execute(
            { message: 1, session: "ses-a" },
            { sessionID: "ses-b" } as never,
        );
        expect(expanded).toContain("昨天钓到一条太阳鱼。");
        const refused = await tools.ctx_expand.execute(
            { message: 1, session: "ses-c" },
            { sessionID: "ses-b" } as never,
        );
        expect(refused).toContain("not in this session's continuity");
    });
});
