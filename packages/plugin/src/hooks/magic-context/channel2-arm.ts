import type { Database } from "../../shared/sqlite";
import { sessionLog } from "../../shared/logger";
import { casChannel2NudgeState } from "../../features/magic-context/storage-meta-persisted";

/**
 * Arming the Channel 2 ceiling nudge, in ONE place, so the surface policy cannot be honoured by one path and not another.
 *
 * <p>
 * Channel 2 is the delivered nudge: it reaches the model as a custom message and, on Pi, can OPEN a turn
 * (`ctx-reduce-nudge-pi.ts`, `triggerTurn: true`). Every other channel only appends to a turn the product already opened.
 * A host whose surface owns its own turns - a game loop, a chat turn the player asked for - therefore sets
 * `ceiling_nudge: false`, and this function is the whole of what that setting governs: the `ctx_reduce` TOOL stays
 * mounted, the agent may still clear its own desk, and the harness stops asking.
 * </p>
 * <p>
 * MEASURED (`paired-verify-24`): a Game session reached the ceiling band four times, four `magic-context:ceiling-nudge`
 * messages were delivered, and the four turns after them ran `ctx_reduce` and nothing else - 4 of 105 model turns spent
 * on the harness's housekeeping, each one re-sending a ~50k-token context to do it.
 * </p>
 */

export interface CeilingNudgeArmDeps {
    db: Database;
    sessionId: string;
    /** `ceiling_nudge: false` in the resolved config, boot-resolved by the hook. */
    ceilingNudgeDisabled?: boolean;
    /** The rust module's directive text, when the arm came from the module rather than the TypeScript evaluator. */
    directiveTextBySession?: Map<string, string>;
}

/**
 * Arm the pending intent, unless the host's surface opens its own turns.
 *
 * Returns whether an intent was armed. The lease CAS is best-effort like every other Channel 2 write: a failure leaves
 * the lease as it was and the next evaluation pass retries it.
 */
export function armChannel2CeilingNudge(
    deps: CeilingNudgeArmDeps,
    directiveText?: string,
): boolean {
    if (deps.ceilingNudgeDisabled === true) {
        // Nothing is armed, so nothing can be delivered. A directive text left by an earlier pass is dropped with it.
        deps.directiveTextBySession?.delete(deps.sessionId);
        return false;
    }
    try {
        casChannel2NudgeState(deps.db, deps.sessionId, "", "pending");
        if (directiveText !== undefined) deps.directiveTextBySession?.set(deps.sessionId, directiveText);
        return true;
    } catch (error) {
        sessionLog(deps.sessionId, "channel2 pending-intent CAS failed (ignored):", error);
        return false;
    }
}
