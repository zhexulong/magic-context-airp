import { describe, expect, it } from "bun:test";

import { buildNodeSqliteDatabaseClass, loadSqliteModule } from "../../../shared/sqlite";
import { areMemorySourcesEligible, isMemorySourceExcluded } from "./source-exclusion";

/**
 * The exclusion gate on the backend Pi and the desktop Host actually run.
 *
 * <p>
 * `paired-verify-26` emitted six durable-looking facts, promoted none, and its promotion log said
 * `rejected_exclusion=3` while `memory_source_exclusions` held zero rows. The read was
 * `db.prepare(...).get(...) !== null`, and `node:sqlite` answers "no row" with `undefined` - so every
 * source reference was judged excluded and no fact could ever become a Memory on this runtime, while
 * the same code is correct on `bun:sqlite`, which answers `null`.
 * </p>
 */
const projectPath = "gamebuddy:git:af3b2e4984f32d22e3a6bda69cbbc979d63f8e3a:continuity:paired-run";
const sourceRef = "pi-range:01a22735-9c0e-73ef-b015-a2d62e060dd6:71:75";

const SCHEMA = `
  CREATE TABLE memory_source_exclusions (
    project_path TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_path, source_ref)
  );
`;

async function nodeDatabase() {
  const module = await loadSqliteModule("Node.js");
  const Database = buildNodeSqliteDatabaseClass(module.DatabaseSync);
  const database = new Database(":memory:");
  database.exec(SCHEMA);
  return database;
}

describe("the exclusion gate on node:sqlite", () => {
  it("reads 'no row' as not excluded, because node:sqlite answers undefined rather than null", async () => {
    const database = await nodeDatabase();
    const row = database
      .prepare("SELECT 1 FROM memory_source_exclusions WHERE project_path = ? AND source_ref = ?")
      .get(projectPath, sourceRef);
    expect(row).toBeNull();
    expect(isMemorySourceExcluded(database, { projectPath, sourceRef })).toBe(false);
    expect(areMemorySourcesEligible(database, projectPath, [sourceRef])).toBe(true);
  });

  it("still refuses a source the player actually excluded", async () => {
    const database = await nodeDatabase();
    database
      .prepare("INSERT INTO memory_source_exclusions (project_path, source_ref, created_at) VALUES (?, ?, ?)")
      .run(projectPath, sourceRef, 1);
    expect(isMemorySourceExcluded(database, { projectPath, sourceRef })).toBe(true);
    expect(areMemorySourcesEligible(database, projectPath, [sourceRef])).toBe(false);
    expect(areMemorySourcesEligible(database, projectPath, ["pi-range:other:1:2"])).toBe(true);
  });
});
