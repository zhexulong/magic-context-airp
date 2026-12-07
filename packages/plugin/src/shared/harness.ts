/**
 * Identifier for the host harness this plugin is running inside.
 *
 * Magic Context's SQLite database lives at a vendor-scoped path
 * (`~/.local/share/cortexkit/magic-context/`) so OpenCode, Pi, and OMP can share
 * project memories, embedding cache, dreamer runs, and other project-scoped
 * state. Session-scoped tables carry a `harness` column populated from this
 * module so we can disambiguate which harness wrote each session row,
 * filter by harness in the dashboard, and (eventually) migrate sessions
 * between harnesses.
 *
 * Each plugin entry point sets this once at boot, before any DB write
 * happens:
 * - OpenCode plugin: relies on the default ("opencode") — no setHarness call
 *   needed
 * - OpenCode 2 plugin: calls `setHarness("opencode2")` before opening the database
 * - Pi-compatible plugin: resolves the host and calls `setHarness("pi" | "omp")` before opening the database
 *
 * NEVER read this from configuration or session state — it is a
 * boot-time constant per plugin instance. Cross-harness leakage is a
 * correctness bug, not a feature.
 */
export type HarnessId = "opencode" | "opencode2" | "pi" | "omp";

/**
 * A host-declared project identity for runtimes that are not repositories.
 *
 * Magic Context normally derives a project identity by walking up from the
 * session cwd looking for a git root. That heuristic is wrong for a product that
 * runs its sessions inside its own private, per-tenant directory: the walk climbs
 * out of the runtime and can land on the USER'S home repository, which yields
 * either a single identity shared by every tenant or - when the home project is
 * disallowed - `undefined`, silently disabling memory injection altogether.
 *
 * A host that owns its session root therefore declares the partition directly.
 * The declared value is used verbatim as the project identity by every path that
 * scopes memory, so several mounts of the same runtime can never disagree about
 * which partition they are reading.
 */
export type DeclaredProjectIdentity = Readonly<{
    identity: string;
}>;

/**
 * The declared project identity lives on a process-wide `Symbol.for` slot, not in a module variable.
 *
 * The embedding Host declares it through the package's `/memory` subpath while the extension reads it from the
 * bundled core - two evaluation paths that can end up with separate module instances. A module variable would
 * then be written on one side and read as `undefined` on the other, and the symptom is silent: the historian
 * seals chapters under a directory-derived identity while the panel reads the declared partition, so the
 * player's chapters are stored somewhere the panel never looks. The same reasoning already put the embedded
 * model registry on a shared slot; this is the second handoff of the same shape.
 */
const DECLARED_IDENTITY_SLOT = Symbol.for("magic-context.pi.declared-project-identity");

type DeclaredIdentitySlot = { value?: string | undefined };

function declaredIdentitySlot(): DeclaredIdentitySlot {
    const host = globalThis as typeof globalThis & {
        [DECLARED_IDENTITY_SLOT]?: DeclaredIdentitySlot;
    };
    const existing = host[DECLARED_IDENTITY_SLOT];
    if (existing !== undefined) return existing;
    const created: DeclaredIdentitySlot = {};
    host[DECLARED_IDENTITY_SLOT] = created;
    return created;
}

function readDeclaredProjectIdentity(): string | undefined {
    return declaredIdentitySlot().value;
}

function writeDeclaredProjectIdentity(value: string | undefined): void {
    declaredIdentitySlot().value = value;
}

let currentHarness: HarnessId = "opencode";
let harnessLocked = false;

/**
 * Set the harness identifier for this plugin instance. Must be called once
 * at boot before any DB write happens. Subsequent calls with a different
 * value throw to prevent accidental mid-session swaps that would corrupt
 * the harness column and break per-harness session scoping.
 *
 * Calling with the same value as the current is a no-op (safe to call
 * defensively).
 */
export function setHarness(value: HarnessId): void {
    if (harnessLocked && currentHarness !== value) {
        throw new Error(
            `Magic Context: harness already locked to "${currentHarness}"; cannot change to "${value}"`,
        );
    }
    currentHarness = value;
    harnessLocked = true;
}

/**
 * Get the current harness identifier. Used by storage modules when
 * INSERTing session-scoped rows so each row is correctly attributed.
 */
export function getHarness(): HarnessId {
    return currentHarness;
}

/**
 * Whether this process may read OpenCode's own session store (opencode.db).
 *
 * Only the OpenCode plugins own that store. A Pi or OMP process keeps its
 * history in Pi JSONL sessions and shares only Magic Context's context.db with
 * OpenCode. Any history read in a Pi process for a session with no Pi provider
 * used to fall through to opencode.db, which let background work load another
 * project's OpenCode sessions into Pi's heap. Pi therefore treats the OpenCode
 * store as absent, the same as on a Pi-only install.
 */
export function harnessOwnsOpenCodeStore(harness: HarnessId = currentHarness): boolean {
    return harness === "opencode" || harness === "opencode2";
}

/**
 * Test-only helper to reset harness state between test cases. Do NOT call
 * from production code paths.
 */
export function _resetHarnessForTesting(): void {
    currentHarness = "opencode";
    harnessLocked = false;
    writeDeclaredProjectIdentity(undefined);
}

/**
 * Declare the project identity this process's sessions must use.
 *
 * Boot-time, like `setHarness`, and locked the same way: a second call with a
 * DIFFERENT value throws, because swapping identities mid-process would silently
 * move reads onto another tenant's partition. Re-declaring the same value is a
 * no-op so a host may call it defensively on every runtime construction.
 *
 * Call with `undefined` to clear (test-only reset).
 */
export function setDeclaredProjectIdentity(value: string | undefined): void {
    if (value === undefined) {
        writeDeclaredProjectIdentity(undefined);
        return;
    }
    if (!isValidDeclaredProjectIdentity(value)) {
        throw new Error(
            "Magic Context: declared project identity must be a non-empty, whitespace-free, bounded string",
        );
    }
    if (readDeclaredProjectIdentity() !== undefined && readDeclaredProjectIdentity() !== value) {
        throw new Error(
            `Magic Context: project identity already declared as "${readDeclaredProjectIdentity()}"; refusing to switch to "${value}"`,
        );
    }
    writeDeclaredProjectIdentity(value);
}

export const MAGIC_CONTEXT_DECLARED_PROJECT_IDENTITY_ENV =
    "MAGIC_CONTEXT_DECLARED_PROJECT_IDENTITY";

/**
 * The host-declared identity, or undefined when this process did not declare one
 * (OpenCode and other repository-driven hosts keep the git heuristic).
 */
export function getDeclaredProjectIdentity(): string | undefined {
    return readDeclaredProjectIdentity();
}

/**
 * Restores a host-declared project identity forwarded to a spawned subagent child
 * process so child tool calls operate on the same continuity partition.
 */
export function adoptDeclaredProjectIdentityFromEnv(
    env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
    const raw = env[MAGIC_CONTEXT_DECLARED_PROJECT_IDENTITY_ENV];
    if (typeof raw !== "string" || raw.length === 0) return getDeclaredProjectIdentity();
    setDeclaredProjectIdentity(raw);
    return getDeclaredProjectIdentity();
}

/** Reject anything that could break storage keys or produce an ambiguous value. */
function isValidDeclaredProjectIdentity(value: string): boolean {
    return value.length > 0 && value.length <= 256 && !/\s/.test(value);
}
