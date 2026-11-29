import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MagicContextConfigSchema } from "../../config/schema/magic-context";
import { getChannel2NudgeState } from "../../features/magic-context/storage";
import { runMigrations } from "../../features/magic-context/migrations";
import { initializeDatabase } from "../../features/magic-context/storage-db";
import { closeQuietly } from "../../shared/sqlite-helpers";
import { Database } from "../../shared/sqlite";
import { armChannel2CeilingNudge } from "./channel2-arm";

/**
 * The surface policy for the delivered ceiling nudge.
 *
 * <p>
 * MEASURED (`paired-verify-24`): four `magic-context:ceiling-nudge` messages reached a Game session and the four turns
 * after them ran `ctx_reduce` and nothing else. The message opens a turn on Pi (`triggerTurn: true`), so the harness was
 * spending the surface's turns on its own housekeeping - 4 of 105 model turns, each re-sending a ~50k-token context.
 * The product's rule is that the harness may INFORM a turn the product already opened and may not open one of its own,
 * and the tool stays mounted so the companion can still clear its own desk when it decides to.
 * </p>
 * <p>
 * WHAT THIS HOLDS: the lease is the whole authority - the Pi delivery no-ops unless the intent is `pending` - so "no
 * arm" is exactly "no turn opened". The pairing is read here (disabled => no pending) rather than asserted in prose.
 * </p>
 */

describe("the ceiling-nudge surface policy", () => {
    let db: Database;
    const sessionId = "ses-ceiling";

    beforeEach(() => {
        db = new Database(":memory:");
        initializeDatabase(db);
        runMigrations(db);
    });

    afterEach(() => {
        closeQuietly(db);
    });

    it("arms nothing when the host's surface opens its own turns", () => {
        const armed = armChannel2CeilingNudge({ db, sessionId, ceilingNudgeDisabled: true });
        expect(armed).toBe(false);
        expect(getChannel2NudgeState(db, sessionId)).not.toBe("pending");
    });

    it("arms the pending intent for a surface that asks for the reminder", () => {
        const armed = armChannel2CeilingNudge({ db, sessionId, ceilingNudgeDisabled: false });
        expect(armed).toBe(true);
        expect(getChannel2NudgeState(db, sessionId)).toBe("pending");
    });

    it("carries the rust module's directive text with the arm, and drops it when opted out", () => {
        const directiveTextBySession = new Map<string, string>();
        armChannel2CeilingNudge(
            { db, sessionId, ceilingNudgeDisabled: false, directiveTextBySession },
            "reduce the spent outputs",
        );
        expect(directiveTextBySession.get(sessionId)).toBe("reduce the spent outputs");

        armChannel2CeilingNudge({ db, sessionId, ceilingNudgeDisabled: true, directiveTextBySession });
        expect(directiveTextBySession.has(sessionId)).toBe(false);
    });

    it("defaults to the reminder, so a host that says nothing keeps upstream's behaviour", () => {
        expect(MagicContextConfigSchema.parse({}).ceiling_nudge).toBe(true);
        expect(MagicContextConfigSchema.parse({ ceiling_nudge: false }).ceiling_nudge).toBe(false);
    });
});
