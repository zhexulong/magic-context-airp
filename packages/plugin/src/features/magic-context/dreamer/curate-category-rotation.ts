import type { Database } from "../../../shared/sqlite";
import {
    type CodingProjectMemoryCategory,
    type DomainMemoryCategory,
    factCategoriesForDomain,
    type MemoryDomain,
} from "../memory/domain";
import { getTaskScheduleState, writeTaskStateJson } from "./storage-task-schedule";

/**
 * The categories one curate window may touch: the ACTIVE domain's own durable taxonomy.
 *
 * <p>
 * THERE IS NO CURATE CATEGORY LIST OF ITS OWN. A rotation pool hardcoded to the five coding
 * categories made every companion memory invisible to `curate` — `curateCategoryForMemoryCategory`
 * answered `null` for `SEMANTIC_MEMORY`, so the task ran, found no populated category and reported
 * an empty pool while the player's memory panel held dozens of rows. The pool is read from
 * `factCategoriesForDomain`, the same single source the historian's fact parser, the promotion gate
 * and the retrospective parser use, so a category can never be curate-visible in one domain and
 * unpublished in the other.
 * </p>
 */
export function curateMemoryCategoriesForDomain(
    domain: MemoryDomain,
): readonly CurateMemoryCategory[] {
    return factCategoriesForDomain(domain);
}

export type CurateMemoryCategory = DomainMemoryCategory;

/**
 * Legacy pre-v2 category names, mapped into the coding taxonomy when `curate` next touches the row.
 *
 * Scoped to `coding-project`: these names are that domain's history, and a companion partition has
 * no legacy rows to adopt — mapping them into a companion category would invent a memory class the
 * historian never writes.
 */
const LEGACY_CURATE_CATEGORY_BUCKETS: Readonly<Record<string, CodingProjectMemoryCategory>> = {
    ARCHITECTURE_DECISIONS: "ARCHITECTURE",
    CONFIG_DEFAULTS: "CONFIG_VALUES",
    ENVIRONMENT: "CONFIG_VALUES",
    KNOWN_ISSUES: "CONSTRAINTS",
    USER_DIRECTIVES: "PROJECT_RULES",
    USER_PREFERENCES: "PROJECT_RULES",
    WORKFLOW_RULES: "PROJECT_RULES",
};

export function curateCategoryForMemoryCategory(
    category: string,
    domain: MemoryDomain,
): CurateMemoryCategory | null {
    return isCurateMemoryCategory(category, domain)
        ? category
        : domain === "coding-project"
          ? (LEGACY_CURATE_CATEGORY_BUCKETS[category] ?? null)
          : null;
}

interface CurateRotationState {
    cursor: number;
    activeCategory?: CurateMemoryCategory;
}

interface DreamTaskJsonState {
    curate?: CurateRotationState;
    [key: string]: unknown;
}

export interface CurateCategoryScope<T extends { category: string }> {
    category: CurateMemoryCategory;
    memories: T[];
}

function isCurateMemoryCategory(
    value: unknown,
    domain: MemoryDomain,
): value is CurateMemoryCategory {
    return curateMemoryCategoriesForDomain(domain).includes(value as CurateMemoryCategory);
}

function parseTaskState(raw: string | null | undefined): DreamTaskJsonState {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as DreamTaskJsonState)
            : {};
    } catch {
        return {};
    }
}

function normalizedCursor(value: unknown, pool: readonly CurateMemoryCategory[]): number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0
        ? value % pool.length
        : 0;
}

function readState(db: Database, projectIdentity: string): DreamTaskJsonState {
    return parseTaskState(getTaskScheduleState(db, projectIdentity, "curate")?.taskStateJson);
}

/**
 * Where this domain's rotation starts: the saved category when it is still one of the domain's own,
 * otherwise the saved cursor.
 *
 * <p>
 * The `activeCategory` is re-validated against the domain rather than trusted: the same project row
 * can be read under a differently configured runtime, and a stale category from the other taxonomy
 * would otherwise be used as a pool index that does not exist.
 * </p>
 */
function categoryStartIndex(
    state: DreamTaskJsonState,
    populated: Set<string>,
    domain: MemoryDomain,
): number {
    const pool = curateMemoryCategoriesForDomain(domain);
    const active = state.curate?.activeCategory;
    if (isCurateMemoryCategory(active, domain)) {
        const activeIndex = pool.indexOf(active);
        return populated.has(active) ? activeIndex : (activeIndex + 1) % pool.length;
    }
    return normalizedCursor(state.curate?.cursor, pool);
}

export function peekCurateCategoryScope<T extends { category: string }>(
    db: Database,
    projectIdentity: string,
    memories: readonly T[],
    domain: MemoryDomain,
): CurateCategoryScope<T> | null {
    const pool = curateMemoryCategoriesForDomain(domain);
    const populated = new Set(
        memories
            .map((memory) => curateCategoryForMemoryCategory(memory.category, domain))
            .filter((category): category is CurateMemoryCategory => category !== null),
    );
    const start = categoryStartIndex(readState(db, projectIdentity), populated, domain);
    for (let offset = 0; offset < pool.length; offset += 1) {
        const category = pool[(start + offset) % pool.length];
        const scoped = memories.filter(
            (memory) => curateCategoryForMemoryCategory(memory.category, domain) === category,
        );
        if (scoped.length > 0) return { category, memories: scoped };
    }
    return null;
}

export function beginCurateCategoryRun<T extends { category: string }>(
    db: Database,
    projectIdentity: string,
    memories: readonly T[],
    domain: MemoryDomain,
): CurateCategoryScope<T> | null {
    const scope = peekCurateCategoryScope(db, projectIdentity, memories, domain);
    if (!scope) return null;
    const pool = curateMemoryCategoriesForDomain(domain);
    const state = readState(db, projectIdentity);
    writeTaskStateJson(
        db,
        projectIdentity,
        "curate",
        JSON.stringify({
            ...state,
            curate: {
                cursor: normalizedCursor(state.curate?.cursor, pool),
                activeCategory: scope.category,
            },
        }),
    );
    return scope;
}

export function curateTaskStateAfterCategoryTurn(
    db: Database,
    projectIdentity: string,
    category: CurateMemoryCategory,
    domain: MemoryDomain,
): string {
    const pool = curateMemoryCategoriesForDomain(domain);
    const state = readState(db, projectIdentity);
    return JSON.stringify({
        ...state,
        curate: {
            cursor: (pool.indexOf(category) + 1) % pool.length,
        },
    });
}

export function getActiveCurateCategory(
    db: Database,
    projectIdentity: string,
    domain: MemoryDomain,
): CurateMemoryCategory | null {
    const active = readState(db, projectIdentity).curate?.activeCategory;
    return isCurateMemoryCategory(active, domain) ? active : null;
}

export function getCurateCategoryScopeRefusal(args: {
    scope: CurateMemoryCategory;
    action: string;
    requestedCategory?: string;
    ids?: readonly number[];
    categoryForId: (id: number) => string | null;
}): string | null {
    if (args.requestedCategory && args.requestedCategory !== args.scope) {
        return `Error: Curate scope is ${args.scope}; ${args.action} cannot target category ${args.requestedCategory}.`;
    }
    for (const id of args.ids ?? []) {
        const category = args.categoryForId(id);
        if (category && category !== args.scope) {
            return `Error: Curate scope is ${args.scope}; memory ID ${id} is outside the scoped category.`;
        }
    }
    return null;
}
