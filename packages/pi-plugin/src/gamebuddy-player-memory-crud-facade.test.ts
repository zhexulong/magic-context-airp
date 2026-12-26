import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryCommandFacade } from "@magic-context/core/features/magic-context/memory/command-facade";
import { openDatabaseAsync } from "@magic-context/core/features/magic-context/storage-db";
import {
	_resetHarnessForTesting,
	setDeclaredProjectIdentity,
} from "@magic-context/core/shared/harness";
import { createTestTempDirFromPath } from "../../plugin/src/shared/test-temp-dir";
import { createGameBuddyPlayerMemoryCrudFacade } from "./gamebuddy-player-memory-crud-facade";
import { resolveGameBuddyMemoryProjectPath } from "./gamebuddy-player-memory-read-projection";

const continuityId = "continuity_01";
const defaultProfile = {
	profileId: "profile_01",
	profileRevision: 1,
};
let root: string | undefined;

afterEach(async () => {
	if (root !== undefined)
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 4,
			retryDelay: 250,
		}).catch(() => undefined);
	root = undefined;
	_resetHarnessForTesting();
});

describe("resolveGameBuddyMemoryProjectPath with a declared partition", () => {
	test("derives a path-independent continuity key regardless of cwd or git ancestry", async () => {
		const gitDir = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-git-"),
		);
		const movedDir = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy memory moved "),
		);
		try {
			const expected = "gamebuddy:continuity:continuity_stable";
			expect(resolveGameBuddyMemoryProjectPath(gitDir, "continuity_stable")).toBe(
				expected,
			);
			expect(
				resolveGameBuddyMemoryProjectPath(movedDir, "continuity_stable"),
			).toBe(expected);
			expect(
				resolveGameBuddyMemoryProjectPath(process.cwd(), "continuity_stable"),
			).toBe(expected);
			expect(
				resolveGameBuddyMemoryProjectPath(movedDir, "continuity_other"),
			).toBe("gamebuddy:continuity:continuity_other");
		} finally {
			await rm(gitDir, { recursive: true, force: true }).catch(() => undefined);
			await rm(movedDir, { recursive: true, force: true }).catch(() => undefined);
		}
	});
	test("is idempotent: the declared full path is returned verbatim", async () => {
		// The render side declares the full path (setDeclaredProjectIdentity). The
		// management CRUD side runs in the same process and must write under that
		// SAME path, not re-wrap it. Before the fix this returned
		// `gamebuddy:gamebuddy:<identity>:continuity:<id>:continuity:<id>` and the
		// render session could never meet the written rows.
		//
		// The runtime root must be a directory that exists on THIS platform. The
		// first call (there is no declaration yet) resolves the base identity from
		// it, and `C:/tmp/runtime` is absolute only on Windows: on POSIX it is a
		// bare relative name that resolves inside the checked-out repository, so
		// the identity resolver finds an ancestor `.git` and rethrows instead of
		// falling back to a directory identity.
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-declared-"),
		);
		const declared = resolveGameBuddyMemoryProjectPath(root, "continuity_x");
		setDeclaredProjectIdentity(declared);
		expect(resolveGameBuddyMemoryProjectPath(root, "continuity_x")).toBe(
			declared,
		);
		// Even a different continuity id cannot change the already-declared path;
		// the declaration is boot-time locked.
		expect(resolveGameBuddyMemoryProjectPath(root, "continuity_y")).toBe(
			declared,
		);
	});
	test("writes land under the declared path, not a doubled one", async () => {
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-crud-declared-"),
		);
		const before = resolveGameBuddyMemoryProjectPath(root, continuityId);
		setDeclaredProjectIdentity(before);
		const facade = createGameBuddyPlayerMemoryCrudFacade({
			continuityId,
			runtimeCwd: root,
			...defaultProfile,
		});
		const created = await facade.create({
			continuityId,
			content: "declared partition row",
			...defaultProfile,
		});
		expect(created.content).toBe("declared partition row");
		// The durable store row must be scoped to the single-wrapped declared path.
		const { openDatabaseAsync: open } = await import(
			"@magic-context/core/features/magic-context/storage-db"
		);
		const db = await open(
			join(root, "data", "cortexkit", "magic-context", "context.db"),
		);
		const row = db
			.prepare("SELECT project_path FROM memories WHERE content = ?")
			.get("declared partition row") as { project_path: string } | undefined;
		expect(row?.project_path).toBe(before);
	});
});

describe("GameBuddy player Memory CRUD facade", () => {
	test("is continuity-bound, writes through vendor ownership, and rereads each mutation", async () => {
		root = createTestTempDirFromPath(join(tmpdir(), "gamebuddy-memory-crud-"));
		const facade = createGameBuddyPlayerMemoryCrudFacade({
			continuityId,
			runtimeCwd: root,
			...defaultProfile,
		});

		const created = await facade.create({
			continuityId,
			content: "The farmer likes blueberries.",
			...defaultProfile,
		});
		expect(created.content).toBe("The farmer likes blueberries.");
		expect(created.category).toBe("semantic");
		expect(created.status).toBe("active");

		const updated = await facade.update({
			continuityId,
			stateToken: created.stateToken,
			content: "The farmer prefers strawberries.",
			...defaultProfile,
		});
		expect(updated.content).toBe("The farmer prefers strawberries.");
		expect(updated.stateToken).not.toBe(created.stateToken);

		const archived = await facade.archive({
			continuityId,
			stateToken: updated.stateToken,
			...defaultProfile,
		});
		expect(archived.status).toBe("archived");

		const entries = await facade.listMemories({
			continuityId,
			...defaultProfile,
		});
		expect(entries).toHaveLength(1);
		expect(entries[0]?.content).toBe("The farmer prefers strawberries.");
		expect(entries[0]?.status).toBe("archived");
		await expect(
			facade.listMemories({ continuityId: "other", ...defaultProfile }),
		).rejects.toThrow("gamebuddy_memory_continuity_mismatch");
	});

	test("tells the player's own writing apart from what the companion remembers", async () => {
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-crud-authorship-"),
		);
		// The panel's create: the player types a memory of their own. The durable row cannot say so in
		// `sourceType` (the store reserves "user" and `insertMemory` refuses it from every path that is
		// not the unimplemented dashboard entry), so the store's player-authority stamp is what answers.
		const facade = createGameBuddyPlayerMemoryCrudFacade({
			continuityId,
			runtimeCwd: root,
			...defaultProfile,
		});
		const written = await facade.create({
			continuityId,
			content: "I told her: the farmer likes blueberries.",
			...defaultProfile,
		});
		expect(written.playerAuthored).toBe(true);
		// The companion's own write path: an ordinary historian row with no player authority behind it.
		const db = await openDatabaseAsync(
			join(root, "data", "cortexkit", "magic-context", "context.db"),
		);
		expect(db).toBeTruthy();
		new MemoryCommandFacade(db!).create({
			projectPath: resolveGameBuddyMemoryProjectPath(root, continuityId),
			category: "SEMANTIC_MEMORY",
			content: "She remembers: the mill opens at nine.",
			sourceType: "historian",
			actor: { principal: "companion_agent", delegated: false },
		});
		const rows = await facade.listMemories({ continuityId, ...defaultProfile });
		expect(
			rows.find(
				(row) => row.content === "I told her: the farmer likes blueberries.",
			)?.playerAuthored,
		).toBe(true);
		expect(
			rows.find(
				(row) => row.content === "She remembers: the mill opens at nine.",
			)?.playerAuthored,
		).toBe(false);
	});

	test("isolates continuities and omits unrelated vendor categories from the player projection", async () => {
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-crud-isolation-"),
		);
		const databasePath = join(
			root,
			"data",
			"cortexkit",
			"magic-context",
			"context.db",
		);
		const db = await openDatabaseAsync(databasePath);
		expect(db).toBeTruthy();
		const commands = new MemoryCommandFacade(db!);
		const projectPath = resolveGameBuddyMemoryProjectPath(root, continuityId);
		commands.create({
			projectPath,
			category: "PROJECT_RULES",
			content:
				"This non-player category must not make the safe projection fail.",
			sourceType: "user",
			actor: { principal: "player_direct", delegated: false },
		});
		const first = createGameBuddyPlayerMemoryCrudFacade({
			continuityId,
			runtimeCwd: root,
			...defaultProfile,
		});
		const second = createGameBuddyPlayerMemoryCrudFacade({
			continuityId: "continuity_02",
			runtimeCwd: root,
			...defaultProfile,
		});

		await first.create({
			continuityId,
			content: "Only the first continuity may see this.",
			...defaultProfile,
		});
		expect(
			await first.listMemories({ continuityId, ...defaultProfile }),
		).toMatchObject([{ content: "Only the first continuity may see this." }]);
		expect(
			await second.listMemories({
				continuityId: "continuity_02",
				...defaultProfile,
			}),
		).toEqual([]);
	});

	test("rejects a second write using the stale vendor state token", async () => {
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-crud-cas-"),
		);
		const facade = createGameBuddyPlayerMemoryCrudFacade({
			continuityId,
			runtimeCwd: root,
			...defaultProfile,
		});
		const created = await facade.create({
			continuityId,
			content: "Original",
			...defaultProfile,
		});
		await facade.update({
			continuityId,
			stateToken: created.stateToken,
			content: "First update",
			...defaultProfile,
		});
		await expect(
			facade.update({
				continuityId,
				stateToken: created.stateToken,
				content: "Stale second update",
				...defaultProfile,
			}),
		).rejects.toThrow(/stale|not found/i);
		const rows = await facade.listMemories({ continuityId, ...defaultProfile });
		expect(rows).toMatchObject([{ content: "First update" }]);
	});

	test("validates profile binding and rejects mismatched profile operations", async () => {
		root = createTestTempDirFromPath(
			join(tmpdir(), "gamebuddy-memory-crud-profile-"),
		);
		const validProfile = {
			continuityId,
			runtimeCwd: root,
			profileId: "profile_01",
			profileRevision: 2,
		};
		const facade = createGameBuddyPlayerMemoryCrudFacade(validProfile);

		// Mismatched profileId throws
		await expect(
			facade.create({
				continuityId,
				content: "Test",
				profileId: "mismatched_profile",
				profileRevision: 2,
			}),
		).rejects.toThrow("gamebuddy_memory_profile_mismatch");

		// Mismatched profileRevision throws
		await expect(
			facade.create({
				continuityId,
				content: "Test",
				profileId: "profile_01",
				profileRevision: 99,
			}),
		).rejects.toThrow("gamebuddy_memory_profile_mismatch");

		// The D-02 owner decision removed profileCanonicalHash from ordinary
		// Memory CRUD binding: the facade no longer requires or matches it.
		await expect(
			facade.create({
				continuityId,
				content: "Test",
				profileId: "profile_01",
				profileRevision: 2,
			}),
		).resolves.toBeTruthy();

		// Matching profile succeeds
		const created = await facade.create({
			continuityId,
			content: "Profile bound memory",
			profileId: "profile_01",
			profileRevision: 2,
		});
		expect(created.content).toBe("Profile bound memory");

		// Mismatched profile read throws
		await expect(
			facade.listMemories({
				continuityId,
				profileId: "wrong",
				profileRevision: 2,
			}),
		).rejects.toThrow("gamebuddy_memory_profile_mismatch");

		// Missing profile fields in binding throws
		expect(() =>
			createGameBuddyPlayerMemoryCrudFacade({
				continuityId,
				runtimeCwd: root!,
				profileId: "",
				profileRevision: 1,
			}),
		).toThrow("invalid_memory_profile_binding");
	});

	test("restore returns archived memory to active and delete physically purges memories and embeddings", async () => {
		const { Database } = await import("bun:sqlite");
		root = await createTestTempDirFromPath(join(tmpdir(), "mc-player-crud-del-"));
		const facade = createGameBuddyPlayerMemoryCrudFacade({
			continuityId: "cont_delete_restore",
			runtimeCwd: root!,
			profileId: "profile_del",
			profileRevision: 1,
		});
		const binding = {
			continuityId: "cont_delete_restore",
			profileId: "profile_del",
			profileRevision: 1,
		};
		const created = await facade.create({ ...binding, content: "待归档再恢复的记忆" });
		const archived = await facade.archive({ ...binding, stateToken: created.stateToken });
		expect(archived.status).toBe("archived");

		const restored = await facade.restore({ ...binding, stateToken: archived.stateToken });
		expect(restored.status).toBe("active");

		const dbPath = join(root!, "data", "cortexkit", "magic-context", "context.db");
		const db = new Database(dbPath);
		const row = db
			.prepare("SELECT id FROM memories WHERE content = ?")
			.get("待归档再恢复的记忆") as { id: number };
		db.prepare(
			"INSERT INTO memory_embeddings (memory_id, embedding, model_id) VALUES (?, ?, 'bge-small-zh')",
		).run(row.id, new Uint8Array(8));
		db.close();

		const archivedAgain = await facade.archive({
			...binding,
			stateToken: restored.stateToken,
		});
		await facade.delete({ ...binding, stateToken: archivedAgain.stateToken });

		const after = await facade.listMemories(binding);
		expect(after.some((item) => item.content === "待归档再恢复的记忆")).toBe(false);
		const verifyDb = new Database(dbPath, { readonly: true });
		expect(
			verifyDb.prepare("SELECT COUNT(*) AS count FROM memories WHERE id = ?").get(row.id),
		).toEqual({ count: 0 });
		expect(
			verifyDb
				.prepare("SELECT COUNT(*) AS count FROM memory_embeddings WHERE memory_id = ?")
				.get(row.id),
		).toEqual({ count: 0 });
		verifyDb.close();
	});
});
