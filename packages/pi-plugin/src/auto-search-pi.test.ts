import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
	spyOn,
} from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as embeddingModule from "@magic-context/core/features/magic-context/memory/embedding";
import { insertMemory } from "@magic-context/core/features/magic-context/memory";
import type { UnifiedSearchResult } from "@magic-context/core/features/magic-context/search";
import {
	appendAutoSearchHintDecision,
	getAutoSearchHintDecisions,
} from "@magic-context/core/features/magic-context/storage";
import { AUTO_SEARCH_TIMEOUT_MS } from "@magic-context/core/hooks/magic-context/auto-search-deadline";
import {
	createAutoSearchReplayFixture,
	replayHint,
	replayPrompt,
	replayScenarios,
} from "@magic-context/core/hooks/magic-context/auto-search-replay.fixture";
import { autoSearchTestSnapshot } from "@magic-context/core/hooks/magic-context/auto-search-snapshot.fixture";
import * as searchModule from "@magic-context/core/hooks/magic-context/auto-search-worker-client";
import { indexMessagesAfterOrdinal } from "@magic-context/core/features/magic-context/message-index";
import { getUnpublishedAutoSearchNoHint } from "@magic-context/core/shared/auto-search-lifecycle";
import { closeQuietly } from "@magic-context/core/shared/sqlite-helpers";
import {
	clearAutoSearchForPiSession,
	isGreetingSmallTalkStatement,
	isReunionGreeting,
	runAutoSearchHintForPi,
} from "./auto-search-pi";
import { injectM0M1Pi, materializeM0Pi } from "./inject-compartments-pi";
import {
	clearTurnRecallContext,
	type MemoryRecallObservation,
	registerMemoryRecallObserver,
	setTurnRecallContext,
} from "./tavern-narrative-gate-marker";
import { PiContextBudget, PiContextDeadlineError } from "./pi-context-budget";
import {
	assistantMessage,
	assistantToolCall,
	createTestDb,
	textOf,
	userMessage,
} from "./test-utils.test";

const baseOptions = {
	enabled: true,
	scoreThreshold: 0.6,
	minPromptChars: 12,
	projectPath: "git:test",
	memoryEnabled: true,
	embeddingEnabled: false,
	gitCommitsEnabled: false,
};

function memoryResult(
	score = 0.9,
	content = "historian cache wiring details",
): UnifiedSearchResult {
	return {
		source: "memory",
		content,
		score,
		memoryId: 1,
		category: "WORKFLOW_RULES",
		matchType: "fts",
	};
}

it("review exception CAS failure still freezes served omission pi", async () => {
	const fixture = createAutoSearchReplayFixture("pi", "failed-omission-save");
	const { sessionId, projectPath } = fixture;
	const snapshot = spyOn(
		embeddingModule,
		"getProjectEmbeddingSnapshot",
	).mockReturnValue(autoSearchTestSnapshot(projectPath));
	const search = spyOn(searchModule, "searchAutoHint")
		.mockResolvedValue([replayHint])
		.mockImplementationOnce(async () => {
			throw new Error("transient search failure");
		});
	const invoke = async (database = fixture.db, id = "served") => {
		const messages = [userMessage(replayPrompt, 1)];
		await runAutoSearchHintForPi({
			db: database,
			sessionId,
			messages,
			entryIds: [id],
			options: { ...baseOptions, projectPath },
		});
		return JSON.stringify(messages[0]);
	};
	try {
		fixture.db.exec(
			`CREATE TRIGGER review_fail_cas BEFORE UPDATE OF auto_search_hint_decisions ON session_meta BEGIN SELECT RAISE(IGNORE); END;`,
		);
		const first = await invoke();
		expect(first).not.toContain("<ctx-search-hint>");
		expect(getAutoSearchHintDecisions(fixture.db, sessionId)).toEqual([]);
		clearAutoSearchForPiSession(sessionId);
		fixture.db.exec("DROP TRIGGER review_fail_cas");
		fixture.reopen(true);
		expect(await invoke()).toBe(first);
		expect(search).toHaveBeenCalledTimes(1);
		expect(getAutoSearchHintDecisions(fixture.db, sessionId)).toEqual([
			{ messageId: "served", decision: "no-hint", reason: "error" },
		]);
		expect(getUnpublishedAutoSearchNoHint(sessionId, "served")).toBeUndefined();
		fixture.db.exec(
			`CREATE TRIGGER review_fail_cas BEFORE UPDATE OF auto_search_hint_decisions ON session_meta BEGIN SELECT RAISE(IGNORE); END;`,
		);
		const failedHintSave = await invoke(fixture.db, "hint-save-failed");
		expect(failedHintSave).not.toContain("<ctx-search-hint>");
		expect(await invoke(fixture.db, "hint-save-failed")).toBe(failedHintSave);
		expect(search).toHaveBeenCalledTimes(2);
		expect(getUnpublishedAutoSearchNoHint(sessionId, "hint-save-failed")).toBe(
			"error",
		);
		fixture.db.exec("DROP TRIGGER review_fail_cas");
		expect(await invoke(fixture.db, "hint-save-failed")).toBe(failedHintSave);
		expect(
			getUnpublishedAutoSearchNoHint(sessionId, "hint-save-failed"),
		).toBeUndefined();
		expect(await invoke(fixture.db, "new-user")).toContain(
			"Independent search-only hint",
		);
		expect(search).toHaveBeenCalledTimes(3);
	} finally {
		search.mockRestore();
		snapshot.mockRestore();
		fixture.close();
	}
});

for (const scenario of replayScenarios) {
	it(`pi search exception preserves served user bytes after ${scenario}`, async () => {
		const fixture = createAutoSearchReplayFixture("pi", scenario);
		const { sessionId, projectPath } = fixture;
		const snapshot = spyOn(
			embeddingModule,
			"getProjectEmbeddingSnapshot",
		).mockReturnValue(autoSearchTestSnapshot(projectPath));
		const search = spyOn(searchModule, "searchAutoHint")
			.mockResolvedValue([replayHint])
			.mockImplementationOnce(async () => {
				throw new Error("transient search failure");
			});
		const state = (modelKey = "anthropic/claude") => ({
			sessionId,
			projectIdentity: projectPath,
			projectDirectory: fixture.directory,
			injectDocs: false,
			injectionBudgetTokens: 8000,
			historyBudgetTokens: 60000,
			hardSignals: fixture.renderOptions(modelKey).hardSignals,
		});
		const pair = () => {
			const messages: Parameters<typeof injectM0M1Pi>[2] = [];
			injectM0M1Pi(state(), fixture.db, messages, undefined, false);
			return messages.map(textOf);
		};
		const invoke = async (id: string, answered = false) => {
			const messages = [userMessage(replayPrompt, 1)];
			if (answered) messages.push(assistantMessage("Answer", 2));
			await runAutoSearchHintForPi({
				db: fixture.db,
				sessionId,
				messages,
				entryIds: answered ? [id, "answer"] : [id],
				options: { ...baseOptions, projectPath },
			});
			return JSON.stringify(messages[0]);
		};
		try {
			materializeM0Pi(state(), fixture.db);
			const baseline = pair();
			expect(baseline[0]).toContain("Pair baseline distinct from hint.");
			const served = await invoke("u1");
			expect(served).not.toContain("<ctx-search-hint>");
			expect(pair()).toEqual(baseline);
			if (scenario === "revert") expect(await invoke("u1", true)).toBe(served);
			if (scenario === "reopen") {
				clearAutoSearchForPiSession(sessionId);
				fixture.reopen();
			}
			if (scenario === "model fold") {
				const fold = materializeM0Pi(state("anthropic/other"), fixture.db);
				expect(fold.snapshotMarkers.modelKey).toBe("anthropic/other");
			}
			expect(await invoke("u1")).toBe(served);
			expect(search).toHaveBeenCalledTimes(1);
			expect(getAutoSearchHintDecisions(fixture.db, sessionId)).toEqual([
				{ messageId: "u1", decision: "no-hint", reason: "error" },
			]);
			expect(await invoke("u2")).toContain("Independent search-only hint");
			expect(search).toHaveBeenCalledTimes(2);
		} finally {
			search.mockRestore();
			snapshot.mockRestore();
			clearAutoSearchForPiSession(sessionId);
			fixture.close();
		}
	});
}

describe("runAutoSearchHintForPi", () => {
	let clock: ReturnType<typeof spyOn<typeof performance, "now">> | undefined;
	function useSearchClock() {
		jest.useFakeTimers({ doNotFake: ["setImmediate", "performance"] });
		const started = Date.now();
		clock = spyOn(performance, "now").mockImplementation(
			() => Date.now() - started,
		);
	}

	const flushSearch = () =>
		new Promise<void>((resolve) => setImmediate(resolve));

	let snapshotSpy: ReturnType<
		typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">
	>;
	beforeEach(() => {
		snapshotSpy = spyOn(
			embeddingModule,
			"getProjectEmbeddingSnapshot",
		).mockReturnValue(autoSearchTestSnapshot(baseOptions.projectPath));
	});
	afterEach(() => {
		clock?.mockRestore();
		clock = undefined;
		jest.useRealTimers();
		snapshotSpy.mockRestore();
		clearAutoSearchForPiSession("ses-auto");
		clearAutoSearchForPiSession("ses-auto-2");
	});

	it("coalesces concurrent Pi passes and replays into each caller's own array", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockResolvedValue([
			memoryResult(),
		]);
		try {
			const first = [userMessage("explain the historian cache wiring", 1)];
			const second = [userMessage("explain the historian cache wiring", 1)];
			const results = await Promise.all([
				runAutoSearchHintForPi({
					db,
					sessionId: "ses-auto",
					messages: first,
					entryIds: ["same-user"],
					decisions: [],
					options: baseOptions,
				}),
				runAutoSearchHintForPi({
					db,
					sessionId: "ses-auto",
					messages: second,
					entryIds: ["same-user"],
					decisions: [],
					options: baseOptions,
				}),
			]);
			expect(results[0]).toBe(first);
			expect(results[1]).toBe(second);
			expect(textOf(first[0])).toContain("<ctx-search-hint>");
			expect(textOf(second[0])).toBe(textOf(first[0]));
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does not publish a worker hint beyond the pass optional cutoff", async () => {
		const db = createTestDb();
		let now = 0;
		const budget = new PiContextBudget(0, () => now);
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => {
				now = 21_001;
				return [memoryResult()];
			},
		);
		const messages = [userMessage("explain the historian cache wiring", 1)];
		try {
			await expect(
				runAutoSearchHintForPi({
					db,
					sessionId: "ses-auto",
					messages,
					entryIds: ["cutoff-user"],
					options: baseOptions,
					passGuard: { assert: budget.assert, wait: budget.wait },
				}),
			).rejects.toBeInstanceOf(PiContextDeadlineError);
			expect(spy).toHaveBeenCalledTimes(1);
			expect(textOf(messages[0])).not.toContain("<ctx-search-hint>");
			expect(getAutoSearchHintDecisions(db, "ses-auto")).toEqual([]);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does not replay a coalesced hint into an expired joining pass", async () => {
		const db = createTestDb();
		let now = 0;
		const budget = new PiContextBudget(0, () => now);
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => {
				now = 21_001;
				return [memoryResult()];
			},
		);
		const owner = [userMessage("explain the historian cache wiring", 1)];
		const joined = [userMessage("explain the historian cache wiring", 1)];
		try {
			const first = runAutoSearchHintForPi({
				db,
				sessionId: "ses-auto",
				messages: owner,
				entryIds: ["joined-user"],
				options: baseOptions,
			});
			const second = runAutoSearchHintForPi({
				db,
				sessionId: "ses-auto",
				messages: joined,
				entryIds: ["joined-user"],
				options: baseOptions,
				passGuard: { assert: budget.assert, wait: budget.wait },
			});
			await first;
			await expect(second).rejects.toBeInstanceOf(PiContextDeadlineError);
			expect(spy).toHaveBeenCalledTimes(1);
			expect(textOf(owner[0])).toContain("<ctx-search-hint>");
			expect(textOf(joined[0])).not.toContain("<ctx-search-hint>");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("reuses the per-turn cached hint for the same user message id", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			const firstMessages = [
				userMessage("explain the historian cache wiring", 1),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: firstMessages,
				options: baseOptions,
			});

			const replayMessages = [
				userMessage("explain the historian cache wiring", 1),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: replayMessages,
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(textOf(replayMessages[0])).toContain("<ctx-search-hint>");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("excludes Primers from transform-time auto-search hints", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [],
		);
		try {
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: [
					userMessage("explain how durable primer questions are maintained", 1),
				],
				options: baseOptions,
			});

			const options = spy.mock.calls[0]?.[4];
			expect(options?.sources).toEqual(["memory", "message", "git_commit"]);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("replays persisted hints but skips fresh decisions when strict entry ids fail", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			appendAutoSearchHintDecision(db, "ses-auto", {
				messageId: "entry-replay",
				decision: "hint",
				text: "\n\n<ctx-search-hint>stored hint</ctx-search-hint>",
			});
			const replay = [
				{ ...userMessage("explain cached hint", 1), id: "entry-replay" },
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: replay as never,
				entryIds: null,
				options: baseOptions,
			});
			expect(textOf(replay[0] as never)).toContain("stored hint");

			const fresh = [
				{ ...userMessage("explain new hint", 2), id: "entry-fresh" },
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: fresh as never,
				entryIds: null,
				options: baseOptions,
			});

			expect(spy).not.toHaveBeenCalled();
			expect(textOf(fresh[0] as never)).not.toContain("<ctx-search-hint>");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("resolves the anchor by reference when the positional entryIds is stale (post-splice)", async () => {
		// Simulates the runPipeline splice: `entryIds` was resolved against a
		// PRE-splice array where the latest user message sat at a higher index.
		// After the splice, the latest user message is at index 0 of the current
		// array, but the stale positional entryIds[0] points at a DIFFERENT,
		// now-removed message's id ("entry-OLD-WRONG"). The reference-keyed map
		// must win and anchor the hint to the real id ("entry-REAL").
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			const latest = userMessage("explain the historian cache wiring", 1);
			const currentMessages = [latest];
			// Stale positional array (wrong id at index 0).
			const stalePositionalEntryIds = ["entry-OLD-WRONG"];
			// Splice-safe reference map: the actual current message -> real id.
			const entryIdByRef = new Map<object, string>([
				[latest as object, "entry-REAL"],
			]);

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: currentMessages,
				entryIds: stalePositionalEntryIds,
				entryIdByRef,
				options: baseOptions,
			});

			// The hint was injected onto the latest message...
			expect(textOf(currentMessages[0])).toContain("<ctx-search-hint>");
			// ...and the persisted decision is keyed to the REAL id, not the stale
			// positional one — proving reference resolution took precedence.
			const decisions = getAutoSearchHintDecisions(db, "ses-auto");
			expect(decisions.some((d) => d.messageId === "entry-REAL")).toBe(true);
			expect(decisions.some((d) => d.messageId === "entry-OLD-WRONG")).toBe(
				false,
			);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does NOT fall back to stale positional entryIds when the ref-map MISSES", async () => {
		// When a ref-map is supplied but the current latest user message is NOT in
		// it (e.g. an injection-cloned object, or a synthetic prepend), the resolver
		// must treat it as unresolved — NOT silently use the stale positional
		// entryIds[i], which after a splice points at a different message. A wrong
		// anchor would persist a decision against the wrong turn and replay the hint
		// onto the wrong message on later passes.
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			const latest = userMessage("explain the historian cache wiring", 1);
			const currentMessages = [latest];
			const stalePositionalEntryIds = ["entry-STALE-WRONG"];
			// Ref-map present but does NOT contain `latest` (simulates a clone/
			// synthetic the map was not built for).
			const entryIdByRef = new Map<object, string>([
				[{} as object, "entry-SOMETHING-ELSE"],
			]);

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: currentMessages,
				entryIds: stalePositionalEntryIds,
				entryIdByRef,
				options: baseOptions,
			});

			// No hint injected (unresolved → degraded, no fresh anchor)...
			expect(textOf(currentMessages[0])).not.toContain("<ctx-search-hint>");
			// ...and crucially NO decision was persisted to the stale positional id.
			const decisions = getAutoSearchHintDecisions(db, "ses-auto");
			expect(decisions.some((d) => d.messageId === "entry-STALE-WRONG")).toBe(
				false,
			);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("runs a fresh search for a new user message id", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: [userMessage("first long prompt", 1)],
				options: baseOptions,
			});
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: [userMessage("second long prompt", 2)],
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("skips a steer-only user message after the latest real prompt", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockResolvedValue([
			memoryResult(),
		]);
		try {
			const messages = [
				userMessage("explain the historian cache wiring", 1),
				userMessage(
					[
						"<system-reminder>",
						"[BACKGROUND BASH COMPLETED]",
						"</system-reminder>",
						"<!-- OMO_INTERNAL_INITIATOR -->",
						"<ctx-search-hint>injected hint</ctx-search-hint>",
						"<instruction>injected instruction</instruction>",
					].join("\n"),
					2,
				),
			];
			const before = JSON.stringify(messages);

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				entryIds: ["entry-real-prompt", "entry-steer"],
				decisions: [],
				options: baseOptions,
			});

			expect(spy).not.toHaveBeenCalled();
			expect(getAutoSearchHintDecisions(db, "ses-auto")).toEqual([]);
			expect(JSON.stringify(messages)).toBe(before);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("replays a persisted hint unchanged when a steer message follows it", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockResolvedValue([
			memoryResult(),
		]);
		try {
			const originalMessage = userMessage(
				"explain the historian cache wiring",
				1,
			);
			const original = [originalMessage];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: original,
				entryIds: ["entry-real-prompt"],
				options: baseOptions,
			});
			const replay = [
				originalMessage,
				userMessage(
					"<system-reminder><channel-notice>continue</channel-notice></system-reminder>",
					2,
				),
			];
			const before = JSON.stringify(replay);

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: replay,
				entryIds: ["entry-real-prompt", "entry-steer"],
				decisions: getAutoSearchHintDecisions(db, "ses-auto"),
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(replay)).toBe(before);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does not append a hint when top score is below threshold", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult(0.2)],
		);
		try {
			const messages = [userMessage("long prompt with weak matches", 1)];

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(textOf(messages[0])).not.toContain("<ctx-search-hint>");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("skips empty user messages", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: [userMessage("   ", 1)],
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(0);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("skips stacked search augmentation without searching", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			const messages = [
				userMessage(
					"Implement this\n\n<ctx-search-hint>context</ctx-search-hint>",
					1,
				),
			];

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(0);
			expect(textOf(messages[0])).toBe(
				"Implement this\n\n<ctx-search-hint>context</ctx-search-hint>",
			);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("strips plugin markers from the prompt before searching", async () => {
		const db = createTestDb();
		let capturedPrompt = "";
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async (_db, _session, _project, prompt) => {
				capturedPrompt = prompt;
				return [];
			},
		);
		try {
			const messages = [
				userMessage(
					[
						"§42§ <!-- +5m -->",
						"<system-reminder>outer <system-reminder>inner</system-reminder> tail</system-reminder>",
						"</system-reminder>",
						'<instruction name="ctx_reduce_turn_cleanup">drop</instruction>',
						"<custom-tag>actual project prompt survives</custom-tag>",
						"<!-- arbitrary <tag> commented noise -->",
						"<!-- OMO_INTERNAL_INITIATOR -->",
						"<!-- ALFONSO_INTERNAL_INITIATOR -->",
					].join("\n"),
					1,
				),
			];

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});

			expect(capturedPrompt).toBe("actual project prompt survives");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does not append a recovered hint to a buried user message", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint")
			.mockImplementationOnce(async () => {
				throw new Error("temporary search failure");
			})
			.mockImplementationOnce(async () => [memoryResult()]);
		try {
			const firstPass = [userMessage("explain the historian cache wiring", 1)];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: firstPass,
				entryIds: ["entry-user"],
				options: baseOptions,
			});

			const secondPass = [
				userMessage("explain the historian cache wiring", 1),
				assistantMessage("already served answer", 2),
			];
			const beforeHash = createHash("sha256")
				.update(JSON.stringify(secondPass))
				.digest("hex");
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: secondPass,
				entryIds: ["entry-user", "entry-assistant"],
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(
				createHash("sha256").update(JSON.stringify(secondPass)).digest("hex"),
			).toBe(beforeHash);
			expect(getAutoSearchHintDecisions(db, "ses-auto")).toEqual([
				{ messageId: "entry-user", decision: "no-hint", reason: "error" },
			]);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("freezes a no-hint decision when a search error serves the user message", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => {
				throw new Error("temporary search failure");
			},
		);
		try {
			const messages = [userMessage("explain the historian cache wiring", 1)];

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(getAutoSearchHintDecisions(db, "ses-auto")).toEqual([
				{
					messageId: "test-entry-0:1",
					decision: "no-hint",
					reason: "error",
				},
			]);
			expect(textOf(messages[0])).not.toContain("<ctx-search-hint>");
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("persists a sticky no-hint decision after serving a deadline skip", async () => {
		const db = createTestDb();
		useSearchClock();
		const entered = Promise.withResolvers<void>();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(() => {
			entered.resolve();
			return new Promise<UnifiedSearchResult[]>(() => undefined);
		});
		try {
			const messages = [userMessage("explain the historian cache wiring", 1)];
			let done = false;
			const pending = runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			}).then(() => {
				done = true;
			});
			await Promise.race([entered.promise, pending]);
			expect(spy).toHaveBeenCalledTimes(1);
			jest.advanceTimersByTime(999);
			await flushSearch();
			expect(done).toBe(false);
			jest.advanceTimersByTime(1);
			await flushSearch();
			expect(done).toBe(true);
			await pending;
			expect(getAutoSearchHintDecisions(db, "ses-auto")[0]?.reason).toBe(
				"timeout",
			);
			expect(textOf(messages[0])).not.toContain("<ctx-search-hint>");

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	}, 10_000);

	it("does not serve a synchronous search result after the whole-operation deadline", async () => {
		const db = createTestDb();
		useSearchClock();
		let searchSignal: AbortSignal | undefined;
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async (_db, _session, _project, _prompt, options) => {
				searchSignal = options?.signal;
				expect(searchSignal?.aborted).toBe(false);
				// A synchronous search can overrun without letting the timer callback run.
				jest.setSystemTime(Date.now() + 1_000);
				expect(searchSignal?.aborted).toBe(false);
				return [memoryResult()];
			},
		);
		try {
			const messages = [userMessage("What's the current status ?", 1)];
			const before = JSON.stringify(messages);
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				entryIds: ["user"],
				options: baseOptions,
			});
			expect(searchSignal?.aborted).toBe(true);
			expect(JSON.stringify(messages)).toBe(before);
			expect(getAutoSearchHintDecisions(db, "ses-auto")[0]?.reason).toBe(
				"timeout",
			);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	}, 6000);

	it("aborts at the embedding checkpoint before an overdue search can scan vectors", async () => {
		const db = createTestDb();
		useSearchClock();
		let observedAborted = false;
		const embed = spyOn(
			embeddingModule,
			"embedTextForProject",
		).mockImplementation(async (_project, _text, signal) => {
			expect(signal?.aborted).toBe(false);
			// Simulate synchronous embedding reaching the original deadline without
			// running its timer; the checkpoint must abort before search resumes.
			jest.setSystemTime(Date.now() + 1);
			expect(signal?.aborted).toBe(false);
			return null;
		});
		const search = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async (_db, _session, _project, prompt, options) => {
				jest.setSystemTime(Date.now() + AUTO_SEARCH_TIMEOUT_MS - 1);
				expect(options?.signal?.aborted).toBe(false);
				await options?.embedQuery?.(prompt, options.signal);
				observedAborted = options?.signal?.aborted ?? false;
				return [memoryResult()];
			},
		);
		try {
			const messages = [userMessage("What's the current status ?", 1)];
			const before = JSON.stringify(messages);
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				entryIds: ["user"],
				options: baseOptions,
			});
			expect(embed).toHaveBeenCalledTimes(1);
			expect(observedAborted).toBe(true);
			expect(JSON.stringify(messages)).toBe(before);
			expect(getAutoSearchHintDecisions(db, "ses-auto")[0]?.reason).toBe(
				"timeout",
			);
		} finally {
			embed.mockRestore();
			search.mockRestore();
			closeQuietly(db);
		}
	});

	it("cold preparation is deferred and a later registered turn can hint", async () => {
		snapshotSpy.mockReturnValue(null);
		const db = createTestDb();
		useSearchClock();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		const preparation = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		try {
			const messages = [userMessage("What's the current status ?", 1)];
			const before = JSON.stringify(messages);
			const pass = runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				entryIds: ["user"],
				options: baseOptions,
				ensureProjectRegistered: () => {
					entered.resolve();
					return preparation.promise;
				},
			});
			const result = await Promise.race([
				pass.then(() => "served"),
				flushSearch().then(() => "still waiting for registration"),
			]);
			expect(result).toBe("served");
			expect(JSON.stringify(messages)).toBe(before);
			expect(getAutoSearchHintDecisions(db, "ses-auto")[0]?.reason).toBe(
				"empty",
			);
			jest.runOnlyPendingTimers();
			await entered.promise;
			preparation.resolve();
			await flushSearch();
			expect(spy).toHaveBeenCalledTimes(0);
			snapshotSpy.mockReturnValue(
				autoSearchTestSnapshot(baseOptions.projectPath),
			);
			const next = [
				...messages,
				assistantMessage("already served", 2),
				userMessage("Let's go with the implementation.", 3),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: next,
				entryIds: ["user", "assistant", "next-user"],
				options: baseOptions,
			});
			expect(JSON.stringify(next.slice(0, 1))).toBe(before);
			expect(textOf(next[2])).toContain("<ctx-search-hint>");
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			preparation.resolve();
			spy.mockRestore();
			closeQuietly(db);
		}
	}, 6000);

	it("does not double-append an already present cached hint", async () => {
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockImplementation(
			async () => [memoryResult()],
		);
		try {
			const messages = [userMessage("explain the historian cache wiring", 1)];

			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages,
				options: baseOptions,
			});

			expect(spy).toHaveBeenCalledTimes(1);
			expect(textOf(messages[0]).match(/<ctx-search-hint>/g)).toHaveLength(1);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("inlines vectorless FTS5 <memory-recall> at tail for ongoing-interaction dialogue and skips mechanical receipt turns", async () => {
		snapshotSpy.mockReturnValue(null);
		const db = createTestDb();
		const spy = spyOn(searchModule, "searchAutoHint").mockResolvedValue([
			memoryResult(),
		]);
		const projectIdentity = baseOptions.projectPath;
		insertMemory(db, {
			projectPath: projectIdentity,
			category: "SEMANTIC_MEMORY",
			content: "我喜欢把草莓种子和洒水器放在北边蓝箱子里。",
		});
		try {
			const ongoingOptions = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			const dialogueTurn = [
				userMessage(
					"<world-state>Day 2 06:00\n<world-facts>farm clear</world-facts></world-state>\n等下我们要去北边蓝箱子拿草莓种子吗？",
					1,
				),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto",
				db,
				messages: dialogueTurn,
				options: ongoingOptions,
			});

			const recalled = textOf(dialogueTurn[0]);
			expect(recalled).toContain("<memory-recall>");
			expect(recalled).toContain("草莓种子");
			expect(recalled.startsWith("<world-state>")).toBe(true);
			expect(recalled.endsWith("</memory-recall>")).toBe(true);
			expect(spy).toHaveBeenCalledTimes(0);

			const mechanicalTurn = [
				userMessage(
					"<world-state>Day 2 09:00</world-state>\n<execution-result>stardew_plan_work settled</execution-result>",
					2,
				),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-auto-2",
				db,
				messages: mechanicalTurn,
				options: ongoingOptions,
			});
			expect(textOf(mechanicalTurn[0])).not.toContain("<memory-recall>");
			expect(spy).toHaveBeenCalledTimes(0);
		} finally {
			spy.mockRestore();
			closeQuietly(db);
		}
	});

	it("ongoing-interaction falls back to prior-session CJK message history when no semantic memory row holds a promise or anecdote", async () => {
		snapshotSpy.mockReturnValue(null);
		const projectIdentity = `git:test-cross-session-${Date.now()}`;
		const db = createTestDb();
		try {
			const now = Date.now();
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-day1", projectIdentity, now - 10_000);
			for (let i = 0; i < 10; i += 1) {
				db.prepare(
					"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
				).run(`ses-empty-subsession-${i}`, projectIdentity, now - 1_000 + i);
			}
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-day2", projectIdentity, now);
			indexMessagesAfterOrdinal(
				db,
				"ses-day1",
				[
					{
						id: "m1",
						ordinal: 1,
						role: "user",
						createdAt: now - 9_000,
						parts: [
							{
								type: "text",
								text: "玩家「MockPlayer」在游戏聊天里对你说：记住我们说好的：地里那棵长了青苔的树先别动，等我回来一起看。（你的话只有写在游戏聊天里，对方才听得到）",
							},
						],
					},
					{
						id: "m2",
						ordinal: 2,
						role: "user",
						createdAt: now - 8_000,
						parts: [
							{
								type: "text",
								text: "玩家「MockPlayer」在游戏聊天里对你说：悄悄告诉你个个人偏好：一到下雨天我从不喝冰水，只喜欢泡一大杯热姜茶暖暖手。（你的话只有写在游戏聊天里，对方才听得到）",
							},
						],
					},
				],
				0,
			);

			const ongoingOptions = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			const covenantTurn = [
				userMessage(
					"玩家「MockPlayer」在游戏聊天里对你说：我们昨天说好的那件事，你还记得吗？说给我听。（你的话只有写在游戏聊天里，对方才听得到）<world-state>21:30</world-state>",
					1,
				),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-day2",
				db,
				messages: covenantTurn,
				options: ongoingOptions,
			});
			expect(textOf(covenantTurn[0])).toContain("<memory-recall>");
			expect(textOf(covenantTurn[0])).toContain("长了青苔的树");

			const anecdoteTurn = [
				...covenantTurn,
				assistantMessage("记得，那棵长了青苔的树我留着没动。", 2),
				userMessage(
					"玩家「MockPlayer」在游戏聊天里对你说：还记得我昨天跟你聊过，下雨天我一般不喝什么、独爱哪一口热饮吗？（你的话只有写在游戏聊天里，对方才听得到）<world-state>21:50</world-state>",
					3,
				),
			];
			await runAutoSearchHintForPi({
				sessionId: "ses-day2",
				db,
				messages: anecdoteTurn,
				options: ongoingOptions,
			});
			expect(textOf(anecdoteTurn[2])).toContain("<memory-recall>");
			expect(textOf(anecdoteTurn[2])).toContain("热姜茶");
		} finally {
			closeQuietly(db);
		}
	});
});

/**
 * SCENE-CUE RECALL, AS THE DESIGN'S GATES RATHER THAN AS A HAPPY PATH.
 *
 * <p>
 * `design/tasks/active/tacit-cooperation-and-live-evaluation-plan.md` Task 2 names two gates and a falsifier each. They are
 * about the two experience disasters the design exists to prevent: a companion who touches what was never agreed (a generic
 * word pulling an unrelated memory), and one who repeats the same rule every time the player stands still (a frame that did
 * not change recalling again). Neither can be measured against Stardew's own vocabulary, so every entity below is invented
 * and the words that must stay quiet are the ones every game has.
 * </p>
 */

const SCENE_SOURCE_PATH = fileURLToPath(new URL("./auto-search-pi.ts", import.meta.url));

/** One frame of the Host's delivery: the reading's own header, the paragraph, and the machine line as the LAST line. */
function sceneFrame(cues: readonly string[], speech = "", header = "世界（revision 1205，刚刚更新）"): string {
	const lines = [header, "体力: 82", "身体: 空闲 · 持有: 未知 · 下一步: 下一回合"];
	if (cues.length > 0) lines.push(`场景名词：${cues.join("；")}`);
	return `<world-state>${lines.join("\n")}</world-state>${speech}`;
}

/**
 * THE INVENTED POOL, and why each row is in it.
 *
 * `星辰浆果` is one standing habit and appears in exactly one memory. `工作台` and `地面` are the two generic words and each
 * appears in two of the four, so each is half the pool - the design's "high document frequency" without a stop-word list.
 */
function seedScenePool(db: ReturnType<typeof createTestDb>, projectPath: string): void {
	insertMemory(db, {
		projectPath,
		category: "SEMANTIC_MEMORY",
		content: "星辰浆果留着进量子发酵罐酿，别直接卖。",
	});
	insertMemory(db, {
		projectPath,
		category: "INTERACTION_EPISODE",
		content: "工作台旁边堆着还没修好的农具。",
	});
	insertMemory(db, {
		projectPath,
		category: "INTERACTION_EPISODE",
		content: "工作台和地面都是昨天擦过的。",
	});
	insertMemory(db, {
		projectPath,
		category: "INTERACTION_EPISODE",
		content: "地面上的东西别乱捡，等我自己收。",
	});
}

describe("scene-cue recall", () => {
	let snapshotSpy: ReturnType<typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">>;
	const sessionIds: string[] = [];
	beforeEach(() => {
		// The vectorless lane: `embedding.provider === "off"` is the one configuration WP-C lets inline a recall.
		snapshotSpy = spyOn(embeddingModule, "getProjectEmbeddingSnapshot").mockReturnValue(null);
	});
	afterEach(() => {
		snapshotSpy.mockRestore();
		for (const sessionId of sessionIds.splice(0)) clearAutoSearchForPiSession(sessionId);
	});

	function optionsFor(projectPath: string) {
		return { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const };
	}

	function sessionId(name: string): string {
		const id = `ses-scene-${name}-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`;
		sessionIds.push(id);
		return id;
	}

	async function deliver(
		db: ReturnType<typeof createTestDb>,
		sessionId: string,
		projectPath: string,
		message: ReturnType<typeof userMessage>,
		entryId: string,
	) {
		const messages = [message];
		await runAutoSearchHintForPi({
			db,
			sessionId,
			messages,
			entryIds: [entryId],
			decisions: [],
			options: optionsFor(projectPath),
		});
		return textOf(messages[0]);
	}

	/**
	 * GATE 2A (i) AND THE OUTPUT CONTRACT.
	 *
	 * The scene names the invented noun and nothing else does: the player typed two characters, the reading is this turn's,
	 * and the memory holding the habit comes back. The block is TRANSIENT - appended after `</world-state>` - and it carries
	 * the direction an execution habit is read with, because a preference restated as a task is the nagging the design
	 * forbids.
	 */
	it("summons a standing habit for an invented noun, at the tail and with its direction", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-a`;
		seedScenePool(db, projectPath);
		const sid = sessionId("a");
		try {
			const delivered = await deliver(db, sid, projectPath, userMessage(sceneFrame(["星辰浆果"], "在吗"), 1), "entry-a1");

			expect(delivered.startsWith("<world-state>")).toBe(true);
			expect(delivered).toContain("星辰浆果留着进量子发酵罐酿");
			expect(delivered.endsWith("</memory-recall>")).toBe(true);
			expect(delivered.indexOf("<memory-recall>")).toBeGreaterThan(
				delivered.indexOf("</world-state>"),
			);
			expect(delivered).toContain("(SEMANTIC_MEMORY)");
			expect(delivered).not.toContain("默契喜好");
			// At most two memories, and never a memory of a generic word in the same block.
			expect(delivered.match(/^- #/gmu)?.length ?? 0).toBe(1);
			process.stdout.write(`scene_cue_recall: ${delivered.slice(delivered.indexOf("<memory-recall>"))}\n`);
		} finally {
			closeQuietly(db);
		}
	});

	it("recognizes 刚刚更新 freshness when Host places a newline right after <world-state>", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-multiline`;
		seedScenePool(db, projectPath);
		const sid = sessionId("multiline");
		const multilineFrame = [
			"<world-state>",
			"世界（revision 30，刚刚更新）",
			"12:10（中午）；位置: 农场",
			"场景名词：星辰浆果",
			"</world-state>",
		].join("\n");
		try {
			const delivered = await deliver(db, sid, projectPath, userMessage(multilineFrame, 1), "entry-ml1");
			expect(delivered).toContain("<memory-recall>");
			expect(delivered).toContain("星辰浆果留着进量子发酵罐酿");
		} finally {
			closeQuietly(db);
		}
	});

	/**
	 * GATE 2A (ii): THE POOL'S STATISTICS ARE THE STOP-WORD LIST.
	 *
	 * The same pool, the same plumbing, and a scene line that names only words half the pool already says: nothing is
	 * recalled. The zero is not "the pool was empty" - the assertion beside it recalls the specific noun from the same rows.
	 */
	it("recalls nothing for a scene line of words the pool itself calls background", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-b`;
		seedScenePool(db, projectPath);
		try {
			const generic = await deliver(
				db,
				sessionId("b1"),
				projectPath,
				userMessage(sceneFrame(["工作台", "地面"]), 1),
				"entry-b1",
			);
			expect(generic).not.toContain("<memory-recall>");

			// THE FALSIFIER FOR THAT ZERO: the identical path, one specific cue.
			const specific = await deliver(
				db,
				sessionId("b2"),
				projectPath,
				userMessage(sceneFrame(["星辰浆果"]), 1),
				"entry-b2",
			);
			expect(specific).toContain("<memory-recall>");
			process.stdout.write(
				`scene_cue_generic_refused: generic=${String(generic.includes("<memory-recall>"))}` +
					` specific=${String(specific.includes("<memory-recall>"))}\n`,
			);
		} finally {
			closeQuietly(db);
		}
	});

	/**
	 * GATE 2A (iii): NO PRIOR-SESSION CHAT IN THIS BRANCH.
	 *
	 * A day-1 message in another session says the same words and says them at length, and the pool holds no memory of the
	 * noun at all. The forbidden fallback - `searchPriorOngoingChatHistory`, which the intent branch above still owns - would
	 * return that row here; this branch must answer nothing, because a transcript line is not a standing preference.
	 */
	it("never answers a scene cue from another session's transcript", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-c`;
		const now = Date.now();
		db.prepare(
			"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
		).run("ses-scene-yesterday", projectPath, now - 10_000);
		indexMessagesAfterOrdinal(
			db,
			"ses-scene-yesterday",
			[
				{
					id: "m1",
					ordinal: 1,
					role: "user",
					createdAt: now - 9_000,
					parts: [
						{
							type: "text",
							text: "玩家「MockPlayer」在游戏聊天里对你说：星辰浆果全都留着进量子发酵罐，剩下的才拿去卖。（你的话只有写在游戏聊天里，对方才听得到）",
						},
					],
				},
			],
			0,
		);
		// The pool says the same words about something else, so the branch has a pool to search and no row about the noun.
		insertMemory(db, { projectPath, category: "INTERACTION_EPISODE", content: "工作台和地面都是昨天擦过的。" });
		try {
			const delivered = await deliver(
				db,
				sessionId("c"),
				projectPath,
				userMessage(sceneFrame(["星辰浆果"]), 1),
				"entry-c1",
			);
			expect(delivered).not.toContain("<memory-recall>");
			expect(delivered).not.toContain("PAST_CHAT");
			process.stdout.write(`scene_cue_past_chat: ${String(delivered.includes("PAST_CHAT"))}\n`);
		} finally {
			closeQuietly(db);
		}
	});

	/**
	 * GATE 2A (iv): THE LANE IS VOCABULARY-FREE, IN BOTH DIRECTIONS.
	 *
	 * A second, disjoint pair of invented nouns recalls exactly as the first does - which no hardcoded crop name could
	 * manage - and the source of the whole section holds no noun at all: the Han literals in its code are the four protocol
	 * words (the head, the separator, the freshness word, the direction sentence) and nothing else. The population is read
	 * from the file, printed, and blocked at zero.
	 */
	it("recalls a second, disjoint invented vocabulary", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-d`;
		// A pool large enough to have a background at all: one memory in a store of one is indistinguishable from the whole
		// corpus, so the scene noun has to be one of several before its frequency means anything.
		for (const filler of ["石灯笼的灯泡又坏了。", "北边的桥要先修栅栏扶手。", "那把旧锄头换了个木柄。"])
			insertMemory(db, { projectPath, category: "INTERACTION_EPISODE", content: filler });
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "冰霜晶核要先送去沙漏磨坊磨一遍，别直接吃。",
		});
		try {
			const delivered = await deliver(
				db,
				sessionId("d"),
				projectPath,
				userMessage(sceneFrame(["冰霜晶核"]), 1),
				"entry-d1",
			);
			expect(delivered).toContain("冰霜晶核要先送去沙漏磨坊磨一遍");
		} finally {
			closeQuietly(db);
		}
	});

	it("holds no game noun in the scene-cue code path", () => {
		// source-invariant: `auto-search-pi.ts` declares the scene-cue lane between two markers, and the Han string literals
		// it contains are protocol words. The checked population is every Han-bearing literal in that section's CODE (comments
		// stripped), so a new noun fails here whether it is a comparison, a lookup table, or a default.
		// source-expiry: the day the Host and this file share a generated contract for the line, the head and the freshness
		// word stop being literals here and this gate loses its subject; delete it then rather than widening it.
		const source = readFileSync(SCENE_SOURCE_PATH, "utf8");
		const start = source.indexOf("// --- scene cues");
		const end = source.indexOf("// --- end scene cues");
		assert.ok(
			start >= 0 && end > start,
			"the scene-cue section markers moved: this gate reads the code between them and nothing else",
		);
		const code: string[] = [];
		let inBlockComment = false;
		for (const line of source.slice(start, end).split("\n")) {
			const trimmed = line.trim();
			if (inBlockComment) {
				if (trimmed.includes("*/")) inBlockComment = false;
				continue;
			}
			if (trimmed.startsWith("/*")) {
				if (!trimmed.includes("*/")) inBlockComment = true;
				continue;
			}
			if (trimmed.startsWith("//")) continue;
			code.push(line);
		}
		const PROTOCOL_LITERALS = new Set([
			"场景名词：",
			"刚刚更新",
		]);
		const found = [
			...code.join("\n").matchAll(/"([^"\n]*\p{Script=Han}[^"\n]*)"|`([^`\n]*\p{Script=Han}[^`\n]*)`/gu),
		].map((match) => (match[1] ?? match[2]) as string);
		const nouns = found.filter((literal) => !PROTOCOL_LITERALS.has(literal));
		process.stdout.write(
			`scene_cue_source_literals: examined ${String(found.length)} · protocol ${String(found.length - nouns.length)}` +
				` · game nouns ${String(nouns.length)}\n`,
		);
		assert.ok(found.length > 0, "no Han-bearing literal was read from the section, so nothing was measured");
		assert.deepEqual(
			nouns,
			[],
			`a game noun reached the scene-cue path: ${nouns.join(", ")} - the lane must read the line and nothing else`,
		);
	});

	/**
	 * GATE 2B: THE GAP DRAINS AND THE FRAME DOES NOT REPEAT, WITHOUT A TIMER.
	 *
	 * Four frames of one session: the scene changes and recalls; the same line again recalls nothing; the crop is taken and
	 * the item is in the machine, so the line is gone and there is nothing to recall; and the scene returns, which recalls
	 * again because the empty frame was recorded rather than ignored.
	 */
	it("recalls once per changed scene, and again when the scene comes back", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-e`;
		seedScenePool(db, projectPath);
		const sid = sessionId("e");
		try {
			const first = await deliver(db, sid, projectPath, userMessage(sceneFrame(["星辰浆果"]), 1), "entry-e1");
			expect(first).toContain("<memory-recall>");

			const unchanged = await deliver(db, sid, projectPath, userMessage(sceneFrame(["星辰浆果"]), 2), "entry-e2");
			expect(unchanged).not.toContain("<memory-recall>");

			const harvested = await deliver(db, sid, projectPath, userMessage(sceneFrame([]), 3), "entry-e3");
			expect(harvested).not.toContain("<memory-recall>");

			const returned = await deliver(db, sid, projectPath, userMessage(sceneFrame(["星辰浆果"]), 4), "entry-e4");
			expect(returned).toContain("<memory-recall>");
			process.stdout.write(
				`scene_cue_delta: changed=${String(first.includes("<memory-recall>"))}` +
					` unchanged=${String(unchanged.includes("<memory-recall>"))}` +
					` cleared=${String(harvested.includes("<memory-recall>"))}` +
					` returned=${String(returned.includes("<memory-recall>"))}\n`,
			);
		} finally {
			closeQuietly(db);
		}
	});

	/**
	 * THE TWO TURN GATES ARE NOT THE SAME QUESTION, AND CONFLATING THEM REFUSED THE WAKE.
	 *
	 * A re-stated reading (`本轮无新观察`) is a frame the model has already seen. A mechanical receipt is an
	 * `<execution-result>` whose reading is not this turn's - a call's settlement and nothing else. `<world-facts>` is neither:
	 * it is how the host states world progression, and the day-two `day_started` wake the design exists for arrives there. So
	 * this case pins BOTH directions - the stale reading and the bare settlement stay refused, and a day starts recall.
	 */
	it("recalls nothing on a re-stated reading or on a bare settlement, and a day starting does recall", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-f`;
		seedScenePool(db, projectPath);
		try {
			const stale = await deliver(
				db,
				sessionId("f1"),
				projectPath,
				userMessage(sceneFrame(["星辰浆果"], "", "世界（revision 1205，本轮无新观察）"), 1),
				"entry-f1",
			);
			expect(stale).not.toContain("<memory-recall>");

			const receipt = await deliver(
				db,
				sessionId("f2"),
				projectPath,
				userMessage(
					`${sceneFrame(["星辰浆果"], "", "世界（revision 1205，本轮无新观察）")}\n<execution-result>stardew_plan_work settled</execution-result>`,
					1,
				),
				"entry-f2",
			);
			expect(receipt).not.toContain("<memory-recall>");

			const dayStarted = await deliver(
				db,
				sessionId("f3"),
				projectPath,
				userMessage(
					`${sceneFrame(["星辰浆果"])}\n<world-facts>\n- 新的一天：第 2 天\n</world-facts>`,
					1,
				),
				"entry-f3",
			);
			expect(dayStarted).toContain("<memory-recall>");
			process.stdout.write(
				`scene_cue_turn_gates: stale=${String(stale.includes("<memory-recall>"))}` +
					` bare_settlement=${String(receipt.includes("<memory-recall>"))}` +
					` day_started=${String(dayStarted.includes("<memory-recall>"))}\n`,
			);
		} finally {
			closeQuietly(db);
		}
	});
});

/**
 * THE CATEGORY GATE: A SCENE ROUSES AN EXECUTION HABIT AND NOTHING ELSE.
 *
 * <p>
 * `multiplayer-loop-b0df17fa`'s pool is the shape this refuses: three rows, two of them `INTERACTION_EPISODE` one-time
 * agreements ("the mossy tree stays until we look at it together", "ask at the smithy on your way past"). A scene gate that
 * could return those would rouse the anecdote every time she walks past the tree - the over-speaking §2.3 category C
 * forbids, because an open thread belongs to `notes` and its `visible_in_session` state, not to a passing noun.
 * </p>
 *
 * <p>
 * THE EPISODE BELOW HOLDS THE SAME NOUN and a pool small enough that its frequency and its BM25 weight both pass, so the
 * category is the only thing that can refuse it. The second half proves the refusal is about the CATEGORY and not about the
 * row: the player's own words still reach it through the ongoing-interaction path above.
 * </p>
 */
describe("scene-cue recall: the category gate", () => {
	let snapshotSpy: ReturnType<typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">>;
	const sessionIds: string[] = [];
	beforeEach(() => {
		snapshotSpy = spyOn(embeddingModule, "getProjectEmbeddingSnapshot").mockReturnValue(null);
	});
	afterEach(() => {
		snapshotSpy.mockRestore();
		for (const sessionId of sessionIds.splice(0)) clearAutoSearchForPiSession(sessionId);
	});

	function sid(name: string): string {
		const id = `ses-scene-cat-${name}-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`;
		sessionIds.push(id);
		return id;
	}

	it("refuses a one-time episode the scene names, and the player's own words still reach it", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-cat`;
		for (const filler of ["石灯笼的灯泡又坏了。", "北边的桥要先修栅栏扶手。", "那把旧锄头换了个木柄。"])
			insertMemory(db, { projectPath, category: "INTERACTION_EPISODE", content: filler });
		insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "我们说好：星辰浆果先别摘，等我回来一起看。",
		});
		const options = { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const };
		try {
			const sessionId = sid("episode");
			const observations: MemoryRecallObservation[] = [];
			const unregister = registerMemoryRecallObserver(sessionId, (observation) =>
				observations.push(observation),
			);
			const sceneTurn = [userMessage(sceneFrame(["星辰浆果"]), 1)];
			await runAutoSearchHintForPi({
				db,
				sessionId,
				messages: sceneTurn,
				entryIds: ["entry-cat-1"],
				decisions: [],
				options,
			});
			unregister();

			expect(textOf(sceneTurn[0])).not.toContain("<memory-recall>");
			expect(observations).toHaveLength(1);
			expect(observations[0]?.skipReason).toBe("not_a_habit");
			expect(observations[0]?.memoryIds).toEqual([]);

			const spokenTurn = [
				userMessage(sceneFrame(["星辰浆果"], "你还记得我们说好的星辰浆果那件事吗？"), 1),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid("spoken"),
				messages: spokenTurn,
				entryIds: ["entry-cat-2"],
				decisions: [],
				options,
			});
			expect(textOf(spokenTurn[0])).toContain("<memory-recall>");
			expect(textOf(spokenTurn[0])).toContain("(INTERACTION_EPISODE)");
		} finally {
			closeQuietly(db);
		}
	});
});

/**
 * THE TRACE NAMES THE GATE, ONCE PER TURN.
 *
 * A measured run's `run-trace.json` held 0 `memory.recall` spans and nothing in the tree said whether the habit does not
 * exist, the reading was old, or the word was background. Every decision below is therefore reported, `fragments: 0` and
 * the reason on the observation, and a success reports the real ids instead.
 */
describe("scene-cue recall: the observation", () => {
	let snapshotSpy: ReturnType<typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">>;
	let sessionId = "";
	beforeEach(() => {
		snapshotSpy = spyOn(embeddingModule, "getProjectEmbeddingSnapshot").mockReturnValue(null);
		sessionId = `ses-scene-trace-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`;
	});
	afterEach(() => {
		snapshotSpy.mockRestore();
		clearAutoSearchForPiSession(sessionId);
	});

	it("reports every gate by name, and a success with its own ids", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-trace`;
		seedScenePool(db, projectPath);
		const options = { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const };
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sessionId, (observation) =>
			observations.push(observation),
		);
		let timestamp = 0;
		async function frame(text: string): Promise<string> {
			timestamp += 1;
			const messages = [userMessage(text, timestamp)];
			await runAutoSearchHintForPi({
				db,
				sessionId,
				messages,
				entryIds: [`entry-trace-${String(timestamp)}`],
				decisions: [],
				options,
			});
			return textOf(messages[0]);
		}
		try {
			// A6: the reading is not this turn's.
			await frame(sceneFrame(["星辰浆果"], "", "世界（revision 1205，本轮无新观察）"));
			// A6: a mechanical receipt - a call's settlement whose reading is not this turn's.
			await frame(
				`${sceneFrame(["量子发酵罐"], "", "世界（revision 1205，本轮无新观察）")}\n<execution-result>stardew_plan_work settled</execution-result>`,
			);
			// THE HABIT: the first frame whose scene is a decision point.
			const recalled = await frame(sceneFrame(["星辰浆果"]));
			// The same scene again.
			await frame(sceneFrame(["星辰浆果"]));
			// Words the pool itself calls background.
			await frame(sceneFrame(["工作台", "地面"]));
			// A noun the pool holds no document of.
			await frame(sceneFrame(["冰霜晶核"]));
			// The gap drained.
			await frame(sceneFrame([]));
			// A steer with no reading at all: two characters of greeting, which is not a recall intent.
			await frame("在吗");
			unregister();

			expect(recalled).toContain("<memory-recall>");
			expect(observations.map((entry) => entry.skipReason ?? "recalled")).toEqual([
				"reading_stale",
				"receipt_turn",
				"recalled",
				"cues_unchanged",
				"generic_cue",
				"no_hit",
				"no_cues",
				"no_cues",
			]);
			for (const skipped of observations.filter((entry) => entry.skipReason !== undefined)) {
				expect(skipped.mode).toBe("scene_cues");
				expect(skipped.fragments).toBe(0);
				expect(skipped.memoryIds).toEqual([]);
				expect(skipped.entries).toEqual([]);
				expect(skipped.chars).toBe(0);
			}
			const success = observations.find((entry) => entry.skipReason === undefined);
			expect(success?.memoryIds).toEqual([1]);
			expect(success?.categories).toEqual(["SEMANTIC_MEMORY"]);
			expect(success?.chars ?? 0).toBeGreaterThan(0);
			process.stdout.write(
				`scene_cue_trace: ${observations.map((entry) => entry.skipReason ?? "recalled").join(" · ")}\n`,
			);
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls a cue held by one of two rows, while a cue shared by both stays generic", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-tiny`;
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "星辰浆果留着进量子发酵罐酿，别直接卖。",
		});
		insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "今天下午修好了三把锄头。",
		});
		const sid = `ses-scene-tiny-${String(Date.now())}`;
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sid, (observation) =>
			observations.push(observation),
		);
		const messages = [userMessage(sceneFrame(["星辰浆果"]), 1)];
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages,
				entryIds: ["entry-tiny-1"],
				decisions: [],
				options: { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const },
			});
			unregister();
			expect(textOf(messages[0])).toContain("<memory-recall>");
			expect(observations[0]?.memoryIds).toEqual([1]);
		} finally {
			closeQuietly(db);
		}
	});

	it("re-surfaces an m[0]-visible habit at the scene in the tail", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-visible`;
		seedScenePool(db, projectPath);
		const options = {
			...baseOptions,
			projectPath,
			memoryDomain: "ongoing-interaction" as const,
			// m[0] is the stable prefix; the scene tail is the decision anchor and still names the habit.
			visibleMemoryIds: new Set([1]),
		};
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sessionId, (observation) =>
			observations.push(observation),
		);
		const messages = [userMessage(sceneFrame(["星辰浆果"]), 1)];
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId,
				messages,
				entryIds: ["entry-visible-1"],
				decisions: [],
				options,
			});
			unregister();

			expect(textOf(messages[0])).toContain("<memory-recall>");
			expect(observations[0]?.skipReason).toBeUndefined();
			expect(observations[0]?.memoryIds).toEqual([1]);
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls a single-habit Day-1 pool without muting it as generic_cue", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-single`;
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "星辰浆果留着进量子发酵罐酿，别直接卖。",
		});
		const sid = `ses-scene-single-${String(Date.now())}`;
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sid, (observation) =>
			observations.push(observation),
		);
		const messages = [userMessage(sceneFrame(["星辰浆果"]), 1)];
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages,
				entryIds: ["entry-single-1"],
				decisions: [],
				options: { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const },
			});
			unregister();

			expect(textOf(messages[0])).toContain("<memory-recall>");
			expect(observations[0]?.skipReason).toBeUndefined();
			expect(observations[0]?.memoryIds).toEqual([1]);
		} finally {
			closeQuietly(db);
		}
	});

	it("keeps a distinct habit recallable even when daily episodes repeatedly mention the same noun", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-${String(Date.now())}-multiday`;
		const habit = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "星辰浆果留着进量子发酵罐酿，别直接卖。",
		});
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "下雨天只泡热姜茶，不喝冰水。",
		});
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "工作台旁边的铜矿留着打洒水器。",
		});
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "工作台上的绿茶别整组清掉。",
		});
		for (let day = 1; day <= 6; day += 1) {
			insertMemory(db, {
				projectPath,
				category: "INTERACTION_EPISODE",
				content: `第${String(day)}天：采了星辰浆果。`,
			});
		}
		const sid = `ses-scene-multiday-${String(Date.now())}`;
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sid, (observation) =>
			observations.push(observation),
		);
		const m1 = [userMessage(sceneFrame(["星辰浆果"]), 1)];
		const m2 = [userMessage(sceneFrame(["工作台"]), 2)];
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: m1,
				entryIds: ["entry-md-1"],
				decisions: [],
				options: { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const },
			});
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: m2,
				entryIds: ["entry-md-2"],
				decisions: [],
				options: { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const },
			});
			unregister();

			expect(textOf(m1[0])).toContain("星辰浆果留着进量子发酵罐酿");
			expect(observations[0]?.skipReason).toBeUndefined();
			expect(observations[0]?.memoryIds).toEqual([habit.id]);
			expect(textOf(m2[0])).not.toContain("<memory-recall>");
			expect(observations[1]?.skipReason).toBe("generic_cue");
		} finally {
			closeQuietly(db);
		}
	});
});

/**
 * GATE 3 — the reunion lane: one line, once, only when the meeting is the message.
 *
 * <p>
 * A companion whose memory only answers questions is never the one who remembers; but a lane that
 * speaks every morning is the nagging §2.3 forbids. These tests pin both edges: the first greeting
 * of a new session brings out ONE high-importance standing fact, and nothing after it does — not a
 * later turn, not a second pass in the same session, not a memory already in front of her.
 * </p>
 */
describe("reunion-greeting recall", () => {
	let snapshotSpy: ReturnType<typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">>;
	const sessionIds: string[] = [];
	beforeEach(() => {
		snapshotSpy = spyOn(embeddingModule, "getProjectEmbeddingSnapshot").mockReturnValue(null);
	});
	afterEach(() => {
		snapshotSpy.mockRestore();
		for (const sessionId of sessionIds.splice(0)) clearAutoSearchForPiSession(sessionId);
	});

	const ANCHOR = "你给我起的小名叫阿星，只有下雨天这么叫。";
	const TRIVIA = "今天下午修好了三把锄头。";
	const EPISODE = "我们约好雨停了就去矿洞。";
	const DIRECTION = "<memory-recall>";

	function optionsFor(projectPath: string) {
		return { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const };
	}

	function sessionId(name: string): string {
		const id = `ses-reunion-${name}-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`;
		sessionIds.push(id);
		return id;
	}

	function seedReunionPool(db: ReturnType<typeof createTestDb>, projectPath: string): void {
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: ANCHOR,
			importance: 88,
		});
		// Below the protect band: ordinary conversation, never volunteered.
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: TRIVIA,
			importance: 30,
		});
		// Above the band but the wrong category: a one-time thread is not a reunion line.
		insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: EPISODE,
			importance: 95,
		});
	}

	async function deliver(
		db: ReturnType<typeof createTestDb>,
		sessionId: string,
		projectPath: string,
		messages: ReturnType<typeof userMessage>[],
		entryIds: string[],
		extraOptions: Record<string, unknown> = {},
	) {
		await runAutoSearchHintForPi({
			db,
			sessionId,
			messages,
			entryIds,
			decisions: [],
			options: { ...optionsFor(projectPath), ...extraOptions },
		});
	}

	it("speaks one anchor on a first greeting, and never again in the same session", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-once`;
		const sid = sessionId("once");
		seedReunionPool(db, projectPath);
		try {
			const first = [userMessage("早安", 1)];
			await deliver(db, sid, projectPath, first, ["entry-reunion-1"]);
			const firstText = textOf(first[0]);
			expect(firstText).toContain(ANCHOR);
			expect(firstText).toContain(DIRECTION);
			// Exactly one line, and only the anchor: neither the trivia below the band nor the
			// one-time thread may ride along.
			expect(firstText.match(/<memory-recall>/gu)?.length ?? 0).toBe(1);
			expect(firstText).not.toContain(TRIVIA);
			expect(firstText).not.toContain(EPISODE);
			// The payload is a TAIL on the player's own message, never a rewrite of it.
			expect(firstText.startsWith("早安")).toBe(true);

			// A second greeting in the same continuous session says nothing (and is a later turn).
			const second = [
				...first,
				assistantMessage("早安，今天想先做点什么？", 2),
				userMessage("早安", 3),
			];
			await deliver(db, sid, projectPath, second, [
				"entry-reunion-1",
				"entry-reunion-2",
				"entry-reunion-3",
			]);
			expect(textOf(second[2])).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("stays silent for the rest of the session even when a fresh pass sees only one user turn", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-voiced`;
		const sid = sessionId("voiced");
		seedReunionPool(db, projectPath);
		try {
			await deliver(db, sid, projectPath, [userMessage("早安", 1)], ["entry-voiced-1"]);
			// A restart of the context array: the first turn's decision is durable, so the lane
			// reads "already spoken this session" instead of repeating it.
			const again = [userMessage("早上好", 2)];
			await deliver(db, sid, projectPath, again, ["entry-voiced-2"]);
			expect(textOf(again[0])).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("reads a topic, a later turn and a below-band pool as no reunion at all", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-silence`;
		const sid = sessionId("silence");
		seedReunionPool(db, projectPath);
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sid, (observation) =>
			observations.push(observation),
		);
		try {
			// A topic in the player's own words is answered by that lane, never by a reunion.
			const chatter = [userMessage("我把篱笆修了一下", 1)];
			await deliver(db, sid, projectPath, chatter, ["entry-reunion-chatter"]);
			expect(textOf(chatter[0])).not.toContain(DIRECTION);
			unregister();

			// A fresh session over a pool with nothing above the protect band: the lane ran and its
			// gate is named, so "she had nothing to bring up" is distinguishable from "it never ran".
			const barePath = `git:reunion-${String(Date.now())}-bare`;
			insertMemory(db, {
				projectPath: barePath,
				category: "SEMANTIC_MEMORY",
				content: TRIVIA,
				importance: 20,
			});
			const bareSid = sessionId("bare");
			const bareObservations: MemoryRecallObservation[] = [];
			const unregisterBare = registerMemoryRecallObserver(bareSid, (observation) =>
				bareObservations.push(observation),
			);
			const greeting = [userMessage("早安", 1)];
			await deliver(db, bareSid, barePath, greeting, ["entry-reunion-bare"]);
			unregisterBare();
			expect(textOf(greeting[0])).not.toContain("<memory-recall>");
			expect(
				bareObservations.find((entry) => entry.mode === "reunion_greeting")?.skipReason,
			).toBe("no_anchor");
		} finally {
			closeQuietly(db);
		}
	});


	it("reads the greeting this product actually sends, and still refuses an errand behind one", async () => {
		// MEASURED `multiplayer-loop-67c8dbb2` (2026-12-07): the Day-2 line is "早啊，昨晚睡得还行吗？" and the lane
		// required a bare greeting, so the one turn the path exists for skipped as `not_a_greeting` on a real
		// two-day run. These assertions are the shape that fixes it, both directions.
		expect(isReunionGreeting("早啊，昨晚睡得还行吗？")).toBe(true);
		expect(isReunionGreeting("早安")).toBe(true);
		expect(isReunionGreeting("早上好呀！")).toBe(true);
		expect(isReunionGreeting("good morning! how did you sleep?")).toBe(true);
		// A task behind a greeting carries a topic and belongs to the player's own words lane.
		expect(isReunionGreeting("早啊，把草莓收了吧")).toBe(false);
		expect(isReunionGreeting("早安，我们先把篱笆修一下")).toBe(false);
		// A paragraph is a conversation, not a reunion.
		expect(
			isReunionGreeting(
				"早啊，昨晚睡得还行吗？我今天想先把东边那块地翻了，然后去镇上买点种子，你要一起来吗？",
			),
		).toBe(false);
		// Nothing to do with the two of them.
		expect(isReunionGreeting("我把篱笆修了一下")).toBe(false);

		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-day-two`;
		const sid = sessionId("day-two");
		seedReunionPool(db, projectPath);
		try {
			// The real line, through the real lane: it brings the anchor out exactly once.
			const greeting = [userMessage("早啊，昨晚睡得还行吗？", 1)];
			await deliver(db, sid, projectPath, greeting, ["entry-day-two-1"]);
			const text = textOf(greeting[0]);
			expect(text).toContain(ANCHOR);
			expect(text).toContain(DIRECTION);
			expect(text.startsWith("早啊，昨晚睡得还行吗？")).toBe(true);

			// The same session's next greeting stays silent even when the pass sees only one user turn.
			const next = [userMessage("早安", 2)];
			await deliver(db, sid, projectPath, next, ["entry-day-two-2"]);
			expect(textOf(next[0])).not.toContain(DIRECTION);
		} finally {
			closeQuietly(db);
		}
	});


	it("speaks a standing fact the producer promoted into the protect band, and refuses a classified low one", async () => {
		// MEASURED multiplayer-loop-02b13d3b (2026-12-07): the lane reached the Day-2 greeting and answered no_anchor,
		// because the historian's row had been stored with the unspecified default of 50. The fix is at the producer
		// (promotion writes 75 for a companion SEMANTIC_MEMORY), so this case pins the lane's half of that contract:
		// a row at the band speaks, a row the classify pass placed below it stays silent even when it is the only row.
		const db = createTestDb();
		try {
			const bandedPath = `git:reunion-${String(Date.now())}-banded`;
			insertMemory(db, {
				projectPath: bandedPath,
				category: "SEMANTIC_MEMORY",
				content: ANCHOR,
				importance: 75,
			});
			const sid = sessionId("banded");
			const greeting = [userMessage("早啊，昨晚睡得还行吗？", 1)];
			await deliver(db, sid, bandedPath, greeting, ["entry-banded-1"]);
			expect(textOf(greeting[0])).toContain(ANCHOR);
			expect(textOf(greeting[0])).toContain(DIRECTION);

			const lowPath = `git:reunion-${String(Date.now())}-classified-low`;
			insertMemory(db, {
				projectPath: lowPath,
				category: "SEMANTIC_MEMORY",
				content: TRIVIA,
				importance: 30,
			});
			const lowSid = sessionId("classified-low");
			const observations: MemoryRecallObservation[] = [];
			const unregister = registerMemoryRecallObserver(lowSid, (observation) =>
				observations.push(observation),
			);
			const lowGreeting = [userMessage("早安", 1)];
			await deliver(db, lowSid, lowPath, lowGreeting, ["entry-classified-low-1"]);
			unregister();
			expect(textOf(lowGreeting[0])).not.toContain("<memory-recall>");
			expect(observations.find((entry) => entry.mode === "reunion_greeting")?.skipReason).toBe(
				"no_anchor",
			);
		} finally {
			closeQuietly(db);
		}
	});

	it("does not repeat an anchor already in front of her", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-visible`;
		const sid = sessionId("visible");
		seedReunionPool(db, projectPath);
		const anchorId = (
			db
				.prepare(
					"SELECT id FROM memories WHERE project_path = ? AND category = 'SEMANTIC_MEMORY' ORDER BY importance DESC LIMIT 1",
				)
				.get(projectPath) as { id: number }
		).id;
		const observations: MemoryRecallObservation[] = [];
		const unregister = registerMemoryRecallObserver(sid, (observation) =>
			observations.push(observation),
		);
		const greeting = [userMessage("早安", 1)];
		try {
			await deliver(db, sid, projectPath, greeting, ["entry-reunion-visible"], {
				visibleMemoryIds: new Set([anchorId]),
			});
			unregister();
			expect(textOf(greeting[0])).not.toContain("<memory-recall>");
			expect(
				observations.find((entry) => entry.mode === "reunion_greeting")?.skipReason,
			).toBe("already_visible");
		} finally {
			closeQuietly(db);
		}
	});

	it("keeps the scene lane's habit and the reunion anchor together without a scene short-circuit", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-scene-first`;
		const sid = sessionId("scene-first");
		seedReunionPool(db, projectPath);
		seedScenePool(db, projectPath);
		try {
			const sceneTurn = [
				userMessage(
					[
						"早安",
						"<world-state>",
						"世界（revision 30，刚刚更新）",
						"场景名词：星辰浆果",
						"</world-state>",
					].join("\n"),
					1,
				),
			];
			await deliver(db, sid, projectPath, sceneTurn, ["entry-reunion-scene"]);
			const sceneText = textOf(sceneTurn[0]);
			expect(sceneText).toContain("星辰浆果留着进量子发酵罐酿");
			expect(sceneText).toContain(ANCHOR);
			expect(sceneText).toContain(DIRECTION);
			expect(sceneText.match(/<memory-recall>/gu)?.length ?? 0).toBe(1);
			expect(sceneText.match(/^- #/gmu)?.length ?? 0).toBe(2);
		} finally {
			closeQuietly(db);
		}
	});

	it("opens a protected reunion anchor on first-turn companion_arrival without waiting for player words", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-arrival`;
		const sid = sessionId("arrival");
		seedReunionPool(db, projectPath);
		const arrivalBatch = [
			"<world-state>",
			"世界（revision 1，刚刚更新）",
			"06:10（清晨）；1年第4天 春季；天气：晴天；位置: 农舍",
			"</world-state>",
			"<world-facts>",
			"- 她到了",
			"</world-facts>",
		].join("\n");
		try {
			const first = [userMessage(arrivalBatch, 1)];
			await deliver(db, sid, projectPath, first, ["entry-arrival-1"]);
			const firstText = textOf(first[0]);
			expect(firstText).toContain(ANCHOR);
			expect(firstText).toContain(DIRECTION);
			expect(firstText).not.toContain(TRIVIA);
			expect(firstText).not.toContain(EPISODE);

			const laterPlayer = [
				...first,
				assistantMessage("早啊，昨晚我还惦记着那件事呢。", 2),
				userMessage("早安", 3),
			];
			await deliver(db, sid, projectPath, laterPlayer, [
				"entry-arrival-1",
				"entry-arrival-2",
				"entry-arrival-3",
			]);
			expect(textOf(laterPlayer[2])).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("does not mistake non-arrival world_facts for a reunion opening", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-non-arrival`;
		const sid = sessionId("non-arrival");
		seedReunionPool(db, projectPath);
		const idleBatch = [
			"<world-state>",
			"世界（revision 5，刚刚更新）",
			"10:20（上午）；1年第4天 春季；天气：晴天；位置: 农场",
			"</world-state>",
			"<world-facts>",
			"- 又过了一个时辰",
			"</world-facts>",
		].join("\n");
		try {
			const msg = [userMessage(idleBatch, 1)];
			await deliver(db, sid, projectPath, msg, ["entry-idle-1"]);
			expect(textOf(msg[0])).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("skips visible top anchors to recall an off-prefix protected reunion anchor", async () => {
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-offprefix`;
		const sid = sessionId("offprefix");
		const visibleRow = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "已经在常驻前排里的一条高分准则。",
			importance: 95,
		});
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: ANCHOR,
			importance: 88,
		});
		const msg = [userMessage("早安", 1)];
		try {
			await deliver(db, sid, projectPath, msg, ["entry-offprefix-1"], {
				visibleMemoryIds: new Set([visibleRow.id]),
			});
			expect(textOf(msg[0])).toContain(ANCHOR);
			expect(textOf(msg[0])).toContain(DIRECTION);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces one unvoiced ongoing personal_thought on matching weather, re-surfaces it until spoken, then marks it voiced", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:sensory-${String(Date.now())}-ongoing-note`;
		const sid = sessionId("sensory-note");
		const content = "下回再落雨，我也想泡上一杯热姜茶，捧着手坐到那张木椅旁，陪你暖一会儿。";
		const previousSaveId = process.env.GAMEBUDDY_SAVE_ID;
		delete process.env.GAMEBUDDY_SAVE_ID;
		const written = addNote(db, "ongoing", {
			projectPath,
			content,
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const msg = [
			userMessage(
				"把农场上的桶和熔炉都用起来，等出了成品再收回来。 <world-state>\n世界（revision 1，刚刚更新） 06:10（清晨）；1年第8天 春季；天气：雨天；位置: 农场\n</world-state>",
				1,
			),
		];
		try {
			await deliver(db, sid, projectPath, msg, ["entry-sensory-1"]);
			const deliveredText = textOf(msg[0]);
			expect(deliveredText).toContain("ONGOING_NOTE");
			expect(deliveredText).toContain(content);
			expect(deliveredText).not.toContain("先自然带出这半句");
			expect(deliveredText).not.toContain("别只报任务进度");
			const [afterInjection] = getOngoingNotes(db, projectPath);
			expect(afterInjection?.id).toBe(written.id);
			expect(afterInjection?.voicedSessionId).toBeNull();
			const toolFactsFollow = [
				userMessage(
					"<world-state>\n世界（revision 2，刚刚更新） 12:00；1年第8天 春季；天气：雨天；位置: 农场\n</world-state>",
					11,
				),
				assistantMessage("先清这块地。", 12),
				userMessage("<world-facts>\n- cut_weeds 没做成\n</world-facts>", 13),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: toolFactsFollow,
				options: optionsFor(projectPath),
			});
			expect(textOf(toolFactsFollow[2])).toContain("ONGOING_NOTE");
			const [afterToolFacts] = getOngoingNotes(db, projectPath);
			expect(afterToolFacts?.voicedSessionId).toBeNull();
			const worldStateOnly = [
				assistantMessage("这台熔炉放得正好。", 21),
				userMessage(
					"<world-state>\n世界（revision 2，刚刚更新） 12:00；1年第8天 春季；天气：雨天；位置: 农场\n</world-state>",
					22,
				),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: worldStateOnly,
				options: optionsFor(projectPath),
			});
			expect(textOf(worldStateOnly[1])).toContain("ONGOING_NOTE");
			const [afterWorldStateUnspoken] = getOngoingNotes(db, projectPath);
			expect(afterWorldStateUnspoken?.voicedSessionId).toBeNull();
			const unspokenFollow = [
				assistantMessage("这台熔炉放得正好。", 2),
				userMessage(
					"今天先歇一会儿吧 <world-state>\n世界（revision 2，刚刚更新） 12:00；天气：雨天\n</world-state>",
					3,
				),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: unspokenFollow,
				options: optionsFor(projectPath),
			});
			expect(textOf(unspokenFollow[1])).toContain("ONGOING_NOTE");
			const [afterUnspoken] = getOngoingNotes(db, projectPath);
			expect(afterUnspoken?.voicedSessionId).toBeNull();
			const follow = [
				assistantMessage("来，先喝口热姜茶暖暖手吧。", 41),
				userMessage(
					"<world-state>\n世界（revision 3，刚刚更新） 12:20；1年第8天 春季；天气：雨天；位置: 农场\n</world-state>",
					42,
				),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: follow,
				options: optionsFor(projectPath),
			});
			const [afterSpeech] = getOngoingNotes(db, projectPath);
			expect(afterSpeech?.voicedSessionId).toBe(sid);
			expect(textOf(follow[1])).not.toContain("ONGOING_NOTE");
		} finally {
			if (previousSaveId === undefined) delete process.env.GAMEBUDDY_SAVE_ID;
			else process.env.GAMEBUDDY_SAVE_ID = previousSaveId;
			closeQuietly(db);
		}
	});

	it("surfaces one unvoiced ongoing note at reunion when no protected semantic anchor matches, and marks it voiced", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:reunion-${String(Date.now())}-ongoing-note`;
		const sid = sessionId("ongoing-note");
		const written = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚约好今天早起一块去海边吹风",
		});
		const msg = [userMessage("早啊", 1)];
		try {
			await deliver(db, sid, projectPath, msg, ["entry-ongoing-1"]);
			const deliveredText = textOf(msg[0]);
			expect(deliveredText).toContain("ONGOING_NOTE");
			expect(deliveredText).toContain("昨晚约好今天早起一块去海边吹风");
			expect(deliveredText).toContain(DIRECTION);
			const [after] = getOngoingNotes(db, projectPath);
			expect(after?.id).toBe(written.id);
			expect(after?.voicedSessionId).toBe(sid);
		} finally {
			closeQuietly(db);
		}
	});
});


describe("greeting small talk does not swallow the scene-cue lane", () => {
	it("classifies a greeting followed by a weather statement as small talk, not an ongoing-interaction request", () => {
		expect(isGreetingSmallTalkStatement("早呀，今天天气不错。")).toBe(true);
		expect(
			isGreetingSmallTalkStatement("早呀，今天天气不错。 [发话位置(tick 11942)] 在 FarmHouse (9,9) 面朝东 (10,9)（与你不同图）"),
		).toBe(true);
		expect(isGreetingSmallTalkStatement("早，今天风挺舒服的。")).toBe(true);
		expect(isGreetingSmallTalkStatement("早啊，昨晚睡得还行吗？")).toBe(false);
		expect(isGreetingSmallTalkStatement("早啊，把草莓收了吧")).toBe(false);
		expect(isGreetingSmallTalkStatement("北边那个红色箱子只放种子")).toBe(false);
	});
});


describe("ongoing recall lane composition and world-drive cues", () => {
	let snapshotSpy: ReturnType<typeof spyOn<typeof embeddingModule, "getProjectEmbeddingSnapshot">>;
	const sessionIds: string[] = [];
	beforeEach(() => {
		snapshotSpy = spyOn(embeddingModule, "getProjectEmbeddingSnapshot").mockReturnValue(null);
	});
	afterEach(() => {
		snapshotSpy.mockRestore();
		for (const sessionId of sessionIds.splice(0)) clearAutoSearchForPiSession(sessionId);
	});

	function optionsFor(projectPath: string, extra: Record<string, unknown> = {}) {
		return { ...baseOptions, projectPath, memoryDomain: "ongoing-interaction" as const, ...extra };
	}

	function sessionId(name: string): string {
		const id = `ses-compose-${name}-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`;
		sessionIds.push(id);
		return id;
	}

	async function deliver(
		db: ReturnType<typeof createTestDb>,
		sid: string,
		projectPath: string,
		message: ReturnType<typeof userMessage>,
		entryId: string,
		extraOptions: Record<string, unknown> = {},
	) {
		const messages = [message];
		await runAutoSearchHintForPi({
			db,
			sessionId: sid,
			messages,
			entryIds: [entryId],
			decisions: [],
			options: optionsFor(projectPath, extraOptions),
		});
		return textOf(messages[0]);
	}

	it("combines scene, reunion and sensory recall in one block instead of short-circuiting", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-lanes`;
		const sid = sessionId("lanes");
		seedScenePool(db, projectPath);
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你给我起的小名叫阿星，只有下雨天这么叫。",
			importance: 88,
		});
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "下回再落雨，我也想泡上一杯热姜茶，捧着手坐到那张木椅旁。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		try {
			const msg = userMessage(
				[
					"早安",
					"<world-state>",
					"世界（revision 1，刚刚更新） 07:30（清晨）；1年第8天 春季；天气：雨天",
					"场景名词：星辰浆果",
					"</world-state>",
				].join("\n"),
				1,
			);
			const text = await deliver(db, sid, projectPath, msg, "entry-compose-lanes");
			expect(text).toContain("星辰浆果留着进量子发酵罐酿");
			expect(text).toContain("你给我起的小名叫阿星");
			expect(text).toContain("ONGOING_NOTE");
			expect(text).toContain(note.content);
			expect(text.match(/<memory-recall>/gu)?.length ?? 0).toBe(1);
			expect(text.match(/^- #/gmu)?.length ?? 0).toBe(3);
			const [after] = getOngoingNotes(db, projectPath);
			expect(after?.voicedSessionId).toBeNull();
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls one high-importance memory from idle_intention cues and does not repeat it in the session", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-idle`;
		const sid = sessionId("idle");
		const rain = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "下雨天你总爱泡一杯热姜茶捧着手坐在木椅旁。",
			importance: 88,
		});
		const lowRain = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "下雨天你也会把木椅擦干净。",
			importance: 40,
		});
		const unrelated = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你总把工具按长短排整齐。",
			importance: 90,
		});
		const prompt = (revision: number) =>
			[
				"<world-state>",
				`世界（revision ${revision}，刚刚更新） 18:30（傍晚）；1年第5天 春季；天气：雨天；位置: 农场`,
				"</world-state>",
				"<world-facts>",
				"- 18:30 眼下没人等你回话；想挑件自己的小事做就去做，想歇着就歇着，也不必报备（天色渐渐沉下来了）",
				"</world-facts>",
			].join("\
");
		try {
			const firstTurn = userMessage(prompt(1), 1);
			const first = await deliver(db, sid, projectPath, firstTurn, "entry-idle-1");
			expect(first).toContain(`- #${rain.id} (SEMANTIC_MEMORY)`);
			expect(first).toContain(rain.content);
			expect(first).toContain("眼前场景刚好勾起这件旧事");
			expect(first).not.toContain(lowRain.content);
			expect(first).not.toContain(unrelated.content);
			expect(first.match(/<memory-recall>/gu)?.length ?? 0).toBe(1);
			expect(first.match(/^- #/gmu)?.length ?? 0).toBe(1);

			const secondTurn = userMessage(prompt(2), 3);
			const secondMessages = [
				firstTurn,
				assistantMessage(`下雨天你总爱泡一杯热姜茶捧着手坐在木椅旁，我记着呢。`, 2),
				secondTurn,
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: secondMessages,
				entryIds: ["entry-idle-1", "assistant-idle-1", "entry-idle-2"],
				decisions: [],
				options: optionsFor(projectPath),
			});
			const second = textOf(secondTurn);
			expect(second).not.toContain(rain.content);
			expect(second).not.toContain("<memory-recall>");

			const visibleOnly = sessionId("idle-visible");
			const hidden = await deliver(
				db,
				visibleOnly,
				projectPath,
				userMessage(prompt(3), 3),
				"entry-idle-visible",
				{ visibleMemoryIds: new Set([rain.id]) },
			);
			expect(hidden).not.toContain(rain.content);
			expect(hidden).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("re-surfaces an injected world-drive memory after stardew_yield_turn until spoken or capped at four surfaces", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-voiced-until-spoken`;
		const memory = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你喜欢在测试镇慢慢散步，总爱买一袋糖炒栗子。",
			importance: 88,
		});
		const prompt = (revision: number) =>
			[
				"<world-state>",
				`世界（revision ${revision}，刚刚更新） 18:30（傍晚）；1年第5天 春季；位置: 测试镇`,
				"</world-state>",
				"<world-facts>",
				"- 18:30 眼下没人等你回话；想挑件自己的小事做就去做",
				"</world-facts>",
			].join("\n");
		type Conversation = {
			messages: Parameters<typeof runAutoSearchHintForPi>[0]["messages"];
			entryIds: string[];
		};
		const turn = async (
			sid: string,
			state: Conversation,
			revision: number,
			assistant?: ReturnType<typeof assistantToolCall> | ReturnType<typeof assistantMessage>,
		) => {
			if (assistant) {
				state.messages.push(assistant);
				state.entryIds.push(`assistant-${sid}-${String(revision)}`);
			}
			const user = userMessage(prompt(revision), revision * 10);
			state.messages.push(user);
			state.entryIds.push(`user-${sid}-${String(revision)}`);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: state.messages,
				entryIds: state.entryIds,
				decisions: [],
				options: optionsFor(projectPath),
			});
			return textOf(user);
		};
		try {
			const yieldSid = sessionId("voiced-yield");
			const yieldState: Conversation = { messages: [], entryIds: [] };
			const first = await turn(yieldSid, yieldState, 1);
			expect(first).toContain(`- #${memory.id} (SEMANTIC_MEMORY)`);
			expect(first).toContain(memory.content);
			expect(first).toContain("眼前场景刚好勾起这件旧事");

			const afterYield = await turn(
				yieldSid,
				yieldState,
				2,
				assistantToolCall("yield-swallowed-1", "stardew_yield_turn", {}, 25),
			);
			expect(afterYield).toContain(`- #${memory.id} (SEMANTIC_MEMORY)`);
			expect(afterYield).toContain(memory.content);

			const afterSay = await turn(
				yieldSid,
				yieldState,
				3,
				assistantToolCall("say-voiced-1", "stardew_say", { text: "我刚在测试镇买了一袋糖炒栗子。" }, 35),
			);
			expect(afterSay).not.toContain(memory.content);
			expect(afterSay).not.toContain("<memory-recall>");

			const textSid = sessionId("voiced-text");
			const textState: Conversation = { messages: [], entryIds: [] };
			expect(await turn(textSid, textState, 1)).toContain(memory.content);
			const afterText = await turn(
				textSid,
				textState,
				2,
				assistantMessage("我刚在测试镇买了一袋糖炒栗子。", 26),
			);
			expect(afterText).not.toContain(memory.content);
			expect(afterText).not.toContain("<memory-recall>");

			const capSid = sessionId("voiced-cap");
			const capState: Conversation = { messages: [], entryIds: [] };
			for (let revision = 1; revision <= 5; revision += 1) {
				const assistant =
					revision === 1
						? undefined
						: assistantToolCall(
							`yield-cap-${String(revision)}`,
							"stardew_yield_turn",
							{},
							revision * 10 + 5,
						);
				const delivered = await turn(capSid, capState, revision, assistant);
				if (revision <= 4) {
					expect(delivered).toContain(memory.content);
				} else {
					expect(delivered).not.toContain(memory.content);
					expect(delivered).not.toContain("<memory-recall>");
				}
			}
		} finally {
			closeQuietly(db);
		}
	});

	it("admits a busy world_transition while walking on move_to_tile and blocks mid-labor, receipt, and stale readings", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-busy-transition`;
		const sid = sessionId("busy-transition");
		const lighthouse = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "你们约好在旧灯塔下看雨夜归船。",
			importance: 88,
		});
		const quarry = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "在旧矿场入口你们埋过一小罐黑莓酱。",
			importance: 88,
		});
		const depot = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "在旧水塔顶你们挂过一只铜铃。",
			importance: 88,
		});
		const world = (args: {
			revision: number;
			location: string;
			weather: string;
			body: string;
			header?: string;
			result?: string;
		}) =>
			[
				"<world-state>",
				`世界（revision ${args.revision}，${args.header ?? "刚刚更新"}）`,
				`18:00（傍晚）；1年第8天 春季；天气：${args.weather}；位置: ${args.location}；身体: ${args.body}`,
				"</world-state>",
				...(args.result === undefined ? [] : [`<execution-result>${args.result}</execution-result>`]),
			].join("\n");
		const deliver = async (sidValue: string, entryId: string, raw: string) => {
			const turn = userMessage(raw, 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: sidValue,
				messages: [turn],
				entryIds: [entryId],
				decisions: [],
				options: optionsFor(projectPath),
			});
			return textOf(turn);
		};
		try {
			const prime = await deliver(
				sid,
				"u-prime",
				world({ revision: 1, location: "农场", weather: "晴天", body: "空闲" }),
			);
			expect(prime).not.toContain("<memory-recall>");

			const walking = await deliver(
				sid,
				"u-walk",
				world({
					revision: 2,
					location: "旧灯塔（第 1 层）",
					weather: "雨天",
					body: "执行中 move_to_tile（running） · 可由指令接管: 否 · 下一步: 等结算",
				}),
			);
			expect(walking).toContain(`- #${lighthouse.id} (INTERACTION_EPISODE)`);
			expect(walking).toContain(lighthouse.content);
			expect(walking).toContain("眼前场景刚好勾起这件旧事");

			const labor = await deliver(
				sid,
				"u-labor",
				world({
					revision: 3,
					location: "旧矿场",
					weather: "阴天",
					body: "执行中 break_resource_clump（running） · 可由指令接管: 否 · 下一步: 等结算",
				}),
			);
			expect(labor).not.toContain(quarry.content);
			expect(labor).not.toContain("<memory-recall>");

			const receipt = await deliver(
				sid,
				"u-receipt",
				world({
					revision: 4,
					location: "旧水塔",
					weather: "雨天",
					body: "执行中 move_to_tile（running） · 可由指令接管: 否 · 下一步: 等结算",
					result: "move_to_tile settled",
				}),
			);
			expect(receipt).not.toContain(depot.content);
			expect(receipt).not.toContain("<memory-recall>");

			const stale = await deliver(
				sid,
				"u-stale",
				world({
					revision: 5,
					location: "旧水塔",
					weather: "雨天",
					body: "执行中 move_to_tile（running） · 可由指令接管: 否 · 下一步: 等结算",
					header: "本轮无新观察",
				}),
			);
			expect(stale).not.toContain(depot.content);
			expect(stale).not.toContain("<memory-recall>");
		} finally {
			closeQuietly(db);
		}
	});

	it("falls back to discrete semantic vector recall in world_drive when 2-gram misses while honoring the clean query, threshold, and excludeIds", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-semantic-fallback`;
		const snapshot = autoSearchTestSnapshot(projectPath);
		snapshotSpy.mockReturnValue(snapshot);
		const modelId = snapshot.modelId;
		const target = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "地底黑影里你们拉过勾，实在撑不住就先喝掉红药水再往回走。",
			importance: 82,
		});
		const distractor = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "每天早起给菜地浇水，顺手把歪倒的篱笆扶正修好。",
			importance: 90,
		});
		let queryVector = new Float32Array([1, 0, 0]);
		const targetVector = new Float32Array([1, 0, 0]);
		const distractorVector = new Float32Array([0, 0, 1]);
		const capturedQueries: string[] = [];
		const embedSpy = spyOn(embeddingModule, "embedTextForProject").mockImplementation(
			async (_project, text, _model, purpose) => {
				if (purpose === "query") {
					capturedQueries.push(text);
					return { vector: queryVector, modelId };
				}
				if (text.includes("地底黑影")) return { vector: targetVector, modelId };
				return { vector: distractorVector, modelId };
			},
		);
		const prompt = (revision: number) =>
			[
				"<world-state>",
				`世界（revision ${revision}，刚刚更新）`,
				"17:10（傍晚）；1年第8天 春季；天气：晴天；位置: 矿井（第 1 层）；脚下: (4, 5)；手持: 十字镐；体力: 186/270；血量: 100/100；金币: 1420；身体: 空闲",
				"场景名词：矿洞；楼梯；深处",
				"</world-state>",
				"<world-facts>",
				"- 17:15 眼下没人等你回话；想挑件自己的小事做就去做",
				"</world-facts>",
			].join("\n");
		try {
			const hitTurn = userMessage(prompt(1), 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("sem-idle"),
				messages: [hitTurn],
				entryIds: ["u-sem-hit"],
				decisions: [],
				options: optionsFor(projectPath),
			});
			const hit = textOf(hitTurn);
			expect(hit).toContain(`- #${target.id} (INTERACTION_EPISODE)`);
			expect(hit).toContain(target.content);
			expect(hit).not.toContain(distractor.content);
			expect(capturedQueries.at(-1)).toBe("矿井 矿洞 楼梯 深处");

			queryVector = new Float32Array([0, 1, 0]);
			const lowTurn = userMessage(prompt(2), 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("sem-low"),
				messages: [lowTurn],
				entryIds: ["u-sem-low"],
				decisions: [],
				options: optionsFor(projectPath),
			});
			const low = textOf(lowTurn);
			expect(low).not.toContain(target.content);
			expect(low).not.toContain(distractor.content);

			queryVector = new Float32Array([1, 0, 0]);
			const excludedTurn = userMessage(prompt(3), 3);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("sem-excluded"),
				messages: [excludedTurn],
				entryIds: ["u-sem-excluded"],
				decisions: [],
				options: optionsFor(projectPath, { visibleMemoryIds: new Set([target.id]) }),
			});
			const excluded = textOf(excludedTurn);
			expect(excluded).not.toContain(target.content);
			expect(excluded).not.toContain(distractor.content);
		} finally {
			embedSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("recalls one high-importance memory from partner_presence_edge gift cues", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-gift`;
		const sid = sessionId("gift");
		const gift = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "上回收下你送的小礼物，她把包装纸折好夹进了抽屉。",
			importance: 86,
		});
		const lowGift = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "你送的小礼物盒子有点沉。",
			importance: 45,
		});
		const unrelated = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "农舍门口总摆着一双旧雨靴。",
			importance: 92,
		});
		const msg = userMessage(
			[
				"<world-state>",
				"世界（revision 3，刚刚更新） 10:00（上午）；1年第5天 春季；天气：晴天；位置: 农场",
				"同伴动态: 玩家走近，手里递来一份小礼物",
				"</world-state>",
				"<execution-result>gift_accepted</execution-result>",
				"<world-facts>",
				"- 10:00 你刚顺眼留意到同伴过来了、坐下歇脚了、显出疲态或换了装扮（见下方[同伴动态]）；觉得自然就顺口搭半句或点个头，不想说话静默结束即可",
				"</world-facts>",
			].join("\n"),
			1,
		);
		try {
			const text = await deliver(db, sid, projectPath, msg, "entry-gift-1");
			expect(text).toContain(`- #${gift.id} (INTERACTION_EPISODE)`);
			expect(text).toContain(gift.content);
			expect(text).not.toContain(lowGift.content);
			expect(text).not.toContain(unrelated.content);
			expect(text.match(/<memory-recall>/gu)?.length ?? 0).toBe(1);
			expect(text.match(/^- #/gmu)?.length ?? 0).toBe(1);
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls a concise multi-clause Day-1 semantic rule from scene_cues alongside shorter neighbors without dropping it as below_threshold", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-small-pool`;
		const sid = sessionId("small-pool");
		for (const shortHabit of ["矿洞带镐子", "下午喂牛", "早上看信箱", "晚上收蛋"]) {
			insertMemory(db, {
				projectPath,
				category: "SEMANTIC_MEMORY",
				content: shortHabit,
				importance: 75,
			});
		}
		const agreement = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "今天刚记下，铜矿石和煤炭还有小桶产出都先留着别急着卖掉，攒够了再一起打锭酿果。",
			importance: 80,
		});
		const msg = userMessage(
			["<world-state>", "世界（revision 4，刚刚更新） 09:20；1年第8天 春季；天气：晴天；位置: 农场", "场景名词：小桶", "</world-state>"].join(
				"\n",
			),
			1,
		);
		try {
			const text = await deliver(db, sid, projectPath, msg, "entry-small-pool-1");
			expect(text).toContain(`- #${agreement.id} (SEMANTIC_MEMORY)`);
			expect(text).toContain(agreement.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("matches weather morphology variants on day_started and location cues on companion_arrival", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-weather-place`;
		const sid = sessionId("weather-place");
		const rainMemory = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "一下雨我就习惯早点回家，在壁炉边泡杯热姜茶暖手。",
			importance: 80,
		});
		const mineMemory = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "进矿井五层前记得先清背包，入口箱子里留着备用铜镐。",
			importance: 82,
		});
		try {
			const rainMorning = await deliver(
				db,
				sid,
				projectPath,
				userMessage(
					[
						"<world-state>",
						"世界（revision 1，刚刚更新） 06:00（清晨）；1年第8天 春季；天气：雨天；位置: 农场",
						"</world-state>",
						"<world-facts>",
						"- 06:00 新的一天：第 8 天",
						"</world-facts>",
					].join("\n"),
					1,
				),
				"entry-day-rain",
			);
			expect(rainMorning).toContain(`- #${rainMemory.id} (SEMANTIC_MEMORY)`);
			expect(rainMorning).toContain(rainMemory.content);

			const mineArrival = await deliver(
				db,
				sid,
				projectPath,
				userMessage(
					[
						"<world-state>",
						"世界（revision 2，刚刚更新） 11:20（上午）；1年第8天 春季；天气：晴天；位置: 矿井",
						"</world-state>",
						"<world-facts>",
						"- 11:20 同伴刚来到矿井",
						"</world-facts>",
					].join("\n"),
					2,
				),
				"entry-arrival-mine",
			);
			expect(mineArrival).toContain(`- #${mineMemory.id} (SEMANTIC_MEMORY)`);
			expect(mineArrival).toContain(mineMemory.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("holds proactive ONGOING_NOTE and world-drive cues while companion body is busy and surfaces them when idle", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-pro-memory`;
		const sid = sessionId("pro-memory");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "下回再落雨，我也想泡上一杯热姜茶。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const busyMsg = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 10:10；1年第8天 春季；天气：雨天；位置: 农场；身体: 推进程序 [程序#1·5s] (余 3/4 步)",
				"</world-state>",
				"<world-facts>",
				"- 10:10 眼下没人等你回话；想挑件自己的小事做就去做",
				"</world-facts>",
			].join("\n"),
			1,
		);
		const idleMsg = userMessage(
			[
				"<world-state>",
				"世界（revision 2，刚刚更新） 10:30；1年第8天 春季；天气：雨天；位置: 农场；身体: 空闲",
				"</world-state>",
				"<world-facts>",
				"- 10:30 眼下没人等你回话；想挑件自己的小事做就去做",
				"</world-facts>",
			].join("\n"),
			2,
		);
		try {
			const duringWork = await deliver(db, sid, projectPath, busyMsg, "entry-busy-1");
			expect(duringWork).not.toContain("ONGOING_NOTE");
			expect(duringWork).not.toContain(note.content);
			expect(getOngoingNotes(db, projectPath)[0]?.voicedSessionId).toBeNull();

			const onceFree = await deliver(db, sid, projectPath, idleMsg, "entry-idle-free");
			expect(onceFree).toContain("ONGOING_NOTE");
			expect(onceFree).toContain(note.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces one unvoiced note during a non-labor modal hold (LevelUpMenu) instead of blanket busy suppression", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-modal-busy`;
		const sid = sessionId("modal-busy");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "等忙完这阵，想给发小泡杯热姜茶暖暖手。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const modalTurn = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 09:00；1年第3天 春季；天气：晴天；身体: 忙 · 持有: modal/LevelUpMenu · 可由指令接管: 是 · 下一步: 响应弹窗可解除",
				"</world-state>",
			].join("\n"),
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, modalTurn, "entry-modal-busy", {
				recallContext: {
					triggers: [],
					cues: [],
					weatherCues: ["晴天"],
					companionBusy: true,
					playerText: "",
					sceneCues: [],
					sceneFresh: true,
				},
			});
			expect(delivered).toContain("ONGOING_NOTE");
			expect(delivered).toContain(note.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces an unresolved aftermath during an event cutscene hold instead of blanket busy suppression", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-event-busy`;
		const sid = sessionId("event-busy");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
			ongoingKind: "aftermath",
			saveId: "447088730",
		});
		const eventTurn = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 12:30；1年第3天 春季；天气：晴天；身体: 忙 · 持有: event · 可由指令接管: 否 · 下一步: 下一回合",
				"</world-state>",
			].join("\n"),
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, eventTurn, "entry-event-busy", {
				recallContext: {
					triggers: [],
					cues: [],
					weatherCues: ["晴天"],
					companionBusy: true,
					playerText: "",
					sceneCues: [],
					sceneFresh: true,
				},
			});
			expect(delivered).toContain("<emotional-aftermath>");
			expect(delivered).toContain(note.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces one unvoiced note on a salient partner_presence_edge trigger while active labor is busy", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-salient-busy`;
		const sid = sessionId("salient-busy");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "等忙完这阵，想给发小泡杯热姜茶暖暖手。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const busyTurn = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 10:10；1年第8天 春季；天气：晴天；位置: 农场；身体: 推进程序 [程序#1·5s] (余 3/4 步)",
				"</world-state>",
			].join("\n"),
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, busyTurn, "entry-salient-busy", {
				recallContext: {
					triggers: ["partner_presence_edge"],
					cues: ["草帽"],
					weatherCues: ["晴天"],
					companionBusy: true,
					playerText: "",
					sceneCues: [],
					sceneFresh: true,
				},
			});
			expect(delivered).toContain("ONGOING_NOTE");
			expect(delivered).toContain(note.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces an unresolved aftermath during active labor even without a salient trigger while keeping ambient thoughts held", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-labor-aftermath-busy`;
		const sid = sessionId("labor-aftermath-busy");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚话赶话冲了你，我心里还堵着没顺过来。",
			ongoingKind: "aftermath",
			saveId: "447088730",
		});
		const busyTurn = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 10:10；1年第8天 春季；天气：晴天；位置: 农场；身体: 推进程序 [程序#1·5s] (余 3/4 步)",
				"</world-state>",
			].join("\n"),
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, busyTurn, "entry-labor-aftermath", {
				recallContext: {
					triggers: [],
					cues: [],
					weatherCues: ["晴天"],
					companionBusy: true,
					playerText: "",
					sceneCues: [],
					sceneFresh: true,
				},
			});
			expect(delivered).toContain("<emotional-aftermath>");
			expect(delivered).toContain(note.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls scene cues and contextual partner memories during casual multi-character chat instead of dropping them", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-casual-scene-partner`;
		seedScenePool(db, projectPath);
		const cafeMemory = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "上周你戴着草帽在广场碰到潘妮，拿着咖啡笑个不停。",
			importance: 50,
		});
		const sidScene = sessionId("casual-scene");
		const sidPartner = sessionId("casual-partner");
		try {
			const sceneChat = await deliver(
				db,
				sidScene,
				projectPath,
				userMessage(
					[
						"刚从地里回来，看看这会儿先忙什么",
						"<world-state>",
						"世界（revision 2，刚刚更新） 09:00（上午）；1年第8天 春季；天气：晴天；位置: 农场",
						"场景名词：星辰浆果",
						"</world-state>",
					].join("\n"),
					1,
				),
				"entry-casual-scene",
			);
			expect(sceneChat).toContain("星辰浆果留着进量子发酵罐酿");

			const partnerChat = await deliver(
				db,
				sidPartner,
				projectPath,
				userMessage(
					[
						"我回来啦，你今天怎么样",
						"<world-state>",
						"世界（revision 3，刚刚更新） 10:00（上午）；1年第8天 春季；天气：晴天；位置: 广场",
						"</world-state>",
					].join("\n"),
					1,
				),
				"entry-casual-partner",
				{
					recallContext: {
						triggers: ["player_input", "partner_presence_edge"],
						cues: ["广场", "潘妮", "咖啡", "草帽"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "我回来啦，你今天怎么样",
					},
				},
			);
			expect(partnerChat).toContain(`- #${cafeMemory.id} (INTERACTION_EPISODE)`);
			expect(partnerChat).toContain(cafeMemory.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("consumes Host-pushed TurnRecallContext via session registration without Chinese prose regexes", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-host-bridge`;
		const sid = sessionId("host-bridge");
		const cafeMemory = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "You promised to try that roasted blend at Plaza with Penny.",
			importance: 50,
		});
		setTurnRecallContext(sid, {
			triggers: ["player_input", "partner_presence_edge"],
			cues: ["Plaza", "Penny", "Coffee"],
			weatherCues: ["sunny"],
			companionBusy: false,
			playerText: "Just swung by, how is everything?",
		});
		try {
			const delivered = await deliver(
				db,
				sid,
				projectPath,
				userMessage("Just swung by, how is everything?", 1),
				"entry-host-bridge",
			);
			expect(delivered).toContain(`- #${cafeMemory.id} (INTERACTION_EPISODE)`);
			expect(delivered).toContain(cafeMemory.content);
		} finally {
			clearTurnRecallContext(sid);
			closeQuietly(db);
		}
	});

	it("wakes companion_arrival on actual Host wording ('她到了') and recalls a default-band episode anecdote when no top semantic anchor exists", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-arrival-episode`;
		const sid = sessionId("arrival-episode");
		const anecdote = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "前几天你说喜欢知更鸟，还说下周要考四级。",
			importance: 50,
		});
		const trivia = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "修了两下坏栅栏。",
			importance: 30,
		});
		const arrivalBatch = userMessage(
			[
				"<world-state>",
				"世界（revision 1，刚刚更新） 06:10（清晨）；1年第4天 春季；天气：晴天；位置: 农舍",
				"</world-state>",
				"<world-facts>",
				"- 06:10 她到了",
				"</world-facts>",
			].join("\n"),
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, arrivalBatch, "entry-arrival-ep");
			expect(delivered).toContain(`- #${anecdote.id} (INTERACTION_EPISODE)`);
			expect(delivered).toContain(anecdote.content);
			expect(delivered).not.toContain(trivia.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("rotates unvoiced reunion anchors across consecutive sessions instead of repeating the top anchor every day", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-rotate`;
		const first = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你说最喜欢清晨窗边的知更鸟。",
			importance: 88,
		});
		const second = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你说下个月要考英语四级，让我有空多问你进度。",
			importance: 85,
		});
		const sidDay2 = sessionId("rotate-day2");
		const sidDay3 = sessionId("rotate-day3");
		const now = Date.now();
		db.prepare(
			"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
		).run(sidDay2, projectPath, now - 10_000);
		db.prepare(
			"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
		).run(sidDay3, projectPath, now);
		try {
			const day2Text = await deliver(db, sidDay2, projectPath, userMessage("早安", 1), "entry-rot-2");
			expect(day2Text).toContain(`- #${first.id} (SEMANTIC_MEMORY)`);

			const day3Text = await deliver(db, sidDay3, projectPath, userMessage("早安", 1), "entry-rot-3");
			expect(day3Text).toContain(`- #${second.id} (SEMANTIC_MEMORY)`);
			expect(day3Text).not.toContain(first.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("does not block reunion_greeting when an earlier world tick logged no-hint before the player spoke", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-prior-nohint`;
		const sid = sessionId("prior-nohint");
		const anchor = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "你说每天早上都要喝一口热的才精神。",
			importance: 85,
		});
		try {
			const worldTick = await deliver(
				db,
				sid,
				projectPath,
				userMessage(
					"<world-state>\n世界（revision 1，刚刚更新） 06:00；天气：晴天\n</world-state>\n<world-facts>\n- 又过了一个时辰\n</world-facts>",
					1,
				),
				"entry-tick-1",
			);
			expect(worldTick).not.toContain("<memory-recall>");

			const playerHello = await deliver(db, sid, projectPath, userMessage("早安", 2), "entry-tick-2");
			expect(playerHello).toContain(`- #${anchor.id} (SEMANTIC_MEMORY)`);
			expect(playerHello).toContain(anchor.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("matches structured post-transition outfit cues without touching the removed item", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-after-edge`;
		const sid = sessionId("after-edge");
		insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "那顶旧晴雨帽早就压箱底了。",
			importance: 90,
		});
		const straw = insertMemory(db, {
			projectPath,
			category: "INTERACTION_EPISODE",
			content: "那顶草帽还是去年花舞节顺手挑的。",
			importance: 60,
		});
		const edgeTurn = userMessage(
			"<world-state>\n世界（revision 4，刚刚更新） 11:00；1年第8天 春季；天气：晴天；位置: 农场\n</world-state>",
			1,
		);
		try {
			const delivered = await deliver(db, sid, projectPath, edgeTurn, "entry-after-edge", {
				recallContext: {
					triggers: ["partner_presence_edge"],
					cues: ["农场", "草帽"],
					weatherCues: ["晴天"],
					companionBusy: false,
					playerText: "",
				},
			});
			const recallPart = delivered.slice(delivered.indexOf("<memory-recall>"));
			expect(recallPart).toContain(`- #${straw.id} (INTERACTION_EPISODE)`);
			expect(recallPart).not.toContain("晴雨帽");
		} finally {
			closeQuietly(db);
		}
	});

	it("drives scene_cues from structured TurnRecallContext.sceneCues and sceneFresh without prose headers", async () => {
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-struct-scene`;
		const sid = sessionId("struct-scene");
		seedScenePool(db, projectPath);
		const strawberry = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "熟透的草莓可以先收进红箱子，留着做果酱。",
			importance: 60,
		});
		try {
			const delivered = await deliver(db, sid, projectPath, userMessage("现在去田里转转", 1), "entry-struct-scene", {
				recallContext: {
					triggers: ["idle_intention"],
					cues: ["农场", "草莓"],
					weatherCues: ["晴天"],
					companionBusy: false,
					playerText: "",
					sceneCues: ["草莓"],
					sceneFresh: true,
				},
			});
			expect(delivered).toContain(`- #${strawberry.id} (SEMANTIC_MEMORY)`);
		} finally {
			closeQuietly(db);
		}
	});

	it("recalls a conversational_follow_up note on a direct player question with recall intent", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-followup-question`;
		const sid = sessionId("followup-question");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "那部老电影说好改天一起看，别忙忘了。",
			ongoingKind: "personal_thought",
			triggerKind: "conversational_follow_up",
			surfaceCondition: "老电影",
			saveId: "447088730",
		});
		const question = "那部老电影说好一起看，你还记得吗？";
		try {
			const delivered = await deliver(
				db,
				sid,
				projectPath,
				userMessage(question, 1),
				"entry-followup-question",
				{
					recallContext: {
						triggers: ["player_input"],
						cues: [],
						weatherCues: [],
						companionBusy: false,
						playerText: question,
						sceneCues: [],
						sceneFresh: true,
					},
				},
			);
			expect(delivered).toContain(`- #${note.id} (ONGOING_NOTE)`);
			expect(delivered).toContain("那部老电影");
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces an unvoiced non-sensory personal_thought once per session on sunny casual chat and avoids nagging turn 2", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-personal-concern`;
		const sid1 = sessionId("personal-concern-s1");
		const sid2 = sessionId("personal-concern-s2");
		const note = addNote(db, "ongoing", {
			projectPath,
			content: "玩家说下周要考英语四级，最近复习有点紧张。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const sunnyTick = userMessage("<world-state>\n世界（revision 1，刚刚更新） 11:00；天气：晴天\n</world-state>", 1);
		try {
			const tickOut = await deliver(db, sid1, projectPath, sunnyTick, "entry-p-tick", {
				recallContext: {
					triggers: ["partner_presence_edge"],
					cues: ["农场"],
					weatherCues: ["晴天"],
					companionBusy: false,
					playerText: "",
					sceneCues: [],
					sceneFresh: true,
				},
			});
			expect(tickOut).toContain(`- #${note.id} (ONGOING_NOTE)`);

			const secondTurnSameSession = await deliver(
				db,
				sid1,
				projectPath,
				userMessage("今天风挺大的，走吧", 2),
				"entry-p-second",
				{
					recallContext: {
						triggers: ["player_input"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "今天风挺大的，走吧",
						sceneCues: [],
						sceneFresh: true,
					},
				},
			);
			expect(secondTurnSameSession).not.toContain(`- #${note.id} (ONGOING_NOTE)`);

			const freshSession = await deliver(
				db,
				sid2,
				projectPath,
				userMessage("我回来啦，累死了", 1),
				"entry-p-fresh",
				{
					recallContext: {
						triggers: ["player_input"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "我回来啦，累死了",
						sceneCues: [],
						sceneFresh: true,
					},
				},
			);
			expect(freshSession).toContain(`- #${note.id} (ONGOING_NOTE)`);
		} finally {
			closeQuietly(db);
		}
	});

	it("does not mark newly reflected aftermath or personal_thought voiced from pre-creation speech or private ctx_note calls", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-precreation-voicing`;
		const sid = sessionId("precreation-voicing");
		const noteCreatedAt = 1_797_957_005_733;
		const aftermath = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚你心里堵、话也冲，我嘴上没让，回头还惦记着这口气顺没顺。",
			ongoingKind: "aftermath",
			saveId: "447088730",
		});
		const thought = addNote(db, "ongoing", {
			projectPath,
			content: "明天你一整天不在，我自个儿排一天，倒想看看不把活排满能闲出点什么来。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
		});
		const workPlan = addNote(db, "ongoing", {
			projectPath,
			content: "第6天（你进城一整天，自己安排）：铜矿石先留着。",
		});
		db.prepare("UPDATE notes SET created_at = ?, updated_at = ? WHERE id IN (?, ?)").run(
			noteCreatedAt,
			noteCreatedAt,
			aftermath.id,
			thought.id,
		);
		const day1SpeechBeforeReflection = assistantMessage(
			"行，明天你一整天不在，我还省心了。昨晚那事你自己忙你的。",
			noteCreatedAt - 120_000,
		);
		const day2PrivateNoteUpdate = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "call_note_1",
					name: "ctx_note",
					arguments: {
						action: "update",
						content: "第6天（你进城一整天，自己安排）昨晚心里堵的事先记着，回头排一天清闲。",
					},
				},
			],
			api: "test-api",
			provider: "test-provider",
			model: "test-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			stopReason: "toolUse" as const,
			timestamp: noteCreatedAt + 10_000,
		};
		const day2QuestionTurn = userMessage("你那边进展怎么样了？", noteCreatedAt + 20_000);
		const day2PresenceTurn = userMessage(
			"<world-state>\n世界（revision 2，刚刚更新） 12:10；天气：晴天\n</world-state>",
			noteCreatedAt + 22_000,
		);
		const messagesOnQuestion = [
			userMessage("明天我进城不在", noteCreatedAt - 130_000),
			day1SpeechBeforeReflection,
			day2PrivateNoteUpdate,
			day2QuestionTurn,
		];
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: messagesOnQuestion,
				entryIds: ["u-d1", "a-d1", "a-note", "u-d2-q"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["player_input"],
						cues: ["矿井"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "你那边进展怎么样了？",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(day2QuestionTurn)).toContain("<emotional-aftermath>");
			expect(textOf(day2QuestionTurn)).toContain(aftermath.content);
			expect(textOf(day2QuestionTurn)).not.toContain(thought.content);

			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [...messagesOnQuestion, assistantMessage("在矿洞第二层敲石头呢。", noteCreatedAt + 21_000), day2PresenceTurn],
				entryIds: ["u-d1", "a-d1", "a-note", "u-d2-q", "a-d2-q", "u-d2-p"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["partner_presence_edge"],
						cues: ["农舍"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			const notesAfterTurn1 = getOngoingNotes(db, projectPath);
			expect(notesAfterTurn1.find((n) => n.id === aftermath.id)?.voicedSessionId).toBeNull();
			expect(notesAfterTurn1.find((n) => n.id === thought.id)?.voicedSessionId).toBeNull();
			expect(notesAfterTurn1.find((n) => n.id === workPlan.id)?.voicedSessionId).toBeNull();
			expect(textOf(day2PresenceTurn)).toContain("<emotional-aftermath>");
			expect(textOf(day2PresenceTurn)).toContain(aftermath.content);
			expect(textOf(day2PresenceTurn)).not.toContain(workPlan.content);

			const day2SpokenAftermath = {
				role: "assistant" as const,
				content: [
					{
						type: "toolCall" as const,
						id: "call_say_2",
						name: "stardew_say",
						arguments: { text: "昨晚你心里堵、话也冲，我也一直惦记着你这口气顺没顺。" },
					},
				],
				api: "test-api",
				provider: "test-provider",
				model: "test-model",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				stopReason: "toolUse" as const,
				timestamp: noteCreatedAt + 30_000,
			};
			const day2NextTurn = userMessage("今天风不错", noteCreatedAt + 40_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [...messagesOnQuestion, day2PresenceTurn, day2SpokenAftermath, day2NextTurn],
				entryIds: ["u-d1", "a-d1", "a-note", "u-d2-q", "u-d2-p", "a-say", "u-d2b"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["player_input"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "今天风不错",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			const notesAfterSpeaking = getOngoingNotes(db, projectPath);
			expect(notesAfterSpeaking.find((n) => n.id === aftermath.id)?.voicedSessionId).toBeNull();
			expect(notesAfterSpeaking.find((n) => n.id === thought.id)?.voicedSessionId).toBeNull();
			// The volatile tail replays the unresolved aftermath even after a spoken callback;
			// it is never muted by the old weak-bigram voicing heuristic.
			expect(textOf(day2NextTurn)).toContain("<emotional-aftermath>");
			expect(textOf(day2NextTurn)).toContain(aftermath.content);
			expect(textOf(day2NextTurn)).toContain("stance: unresolved");
		} finally {
			closeQuietly(db);
		}
	});

	it("does not voice an unresolved aftermath on weak overlap or a callback and softens via reconcileRelationalStanceFromTurn on apology", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-aftermath-weak-mention`;
		const sid = sessionId("aftermath-weak-mention");
		const aftermath = addNote(db, "ongoing", {
			projectPath,
			content: "昨晚你心里堵、话也冲，我嘴上没让，回头还惦记着这口气顺没顺。",
			ongoingKind: "aftermath",
			saveId: "447088730",
			writtenAtTotalDays: 1,
		});
		const presenceTurn = userMessage(
			"<world-state>\n世界（revision 2，刚刚更新） 12:10；天气：晴天；身体: 空闲\n</world-state>",
			1_000_000_020_000,
		);
		const presenceRecall = {
			triggers: ["partner_presence_edge"] as const,
			cues: ["农舍"],
			weatherCues: ["晴天"],
			companionBusy: false,
			playerText: "",
			sceneCues: [],
			sceneFresh: true,
		};
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [presenceTurn],
				entryIds: ["u-presence"],
				decisions: [],
				options: optionsFor(projectPath, { recallContext: presenceRecall }),
			});
			expect(textOf(presenceTurn)).toContain("<emotional-aftermath>");
			expect(textOf(presenceTurn)).toContain(aftermath.content);

			const weakTurn = userMessage("今天风不错。", 1_000_000_030_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [presenceTurn, assistantMessage("昨晚话也说得重。", 1_000_000_025_000), weakTurn],
				entryIds: ["u-presence", "a-weak", "u-weak"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						...presenceRecall,
						triggers: ["player_input"],
						playerText: "今天风不错。",
					},
				}),
			});
			expect(
				getOngoingNotes(db, projectPath).find((note) => note.id === aftermath.id)?.voicedSessionId,
			).toBeNull();

			const genuineTurn = userMessage("再歇会儿。", 1_000_000_040_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [
					presenceTurn,
					assistantMessage("昨晚话也说得重。", 1_000_000_025_000),
					weakTurn,
					assistantMessage("昨晚你心里堵、话也冲，我心里也惦记着这口气顺没顺。", 1_000_000_035_000),
					genuineTurn,
				],
				entryIds: ["u-presence", "a-weak", "u-weak", "a-genuine", "u-genuine"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						...presenceRecall,
						triggers: ["player_input"],
						playerText: "再歇会儿。",
					},
				}),
			});
			const callbackNote = getOngoingNotes(db, projectPath).find(
				(note) => note.id === aftermath.id,
			);
			expect(callbackNote?.voicedSessionId).toBeNull();
			expect(callbackNote?.stanceState).toBe("unresolved");
			expect(textOf(genuineTurn)).toContain("stance: unresolved");

			const apologyTurn = userMessage("昨晚是我话说重了，对不起。", 1_000_000_050_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [
					presenceTurn,
					assistantMessage("昨晚话也说得重。", 1_000_000_025_000),
					weakTurn,
					assistantMessage("昨晚你心里堵、话也冲，我心里也惦记着这口气顺没顺。", 1_000_000_035_000),
					genuineTurn,
					apologyTurn,
				],
				entryIds: ["u-presence", "a-weak", "u-weak", "a-genuine", "u-genuine", "u-apology"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						...presenceRecall,
						triggers: ["player_input"],
						playerText: "昨晚是我话说重了，对不起。",
					},
				}),
			});
			const softenedNote = getOngoingNotes(db, projectPath).find(
				(note) => note.id === aftermath.id,
			);
			expect(softenedNote?.voicedSessionId).toBeNull();
			expect(softenedNote?.status).toBe("active");
			expect(softenedNote?.stanceState).toBe("softened");
			expect(softenedNote?.stanceEvidence).toContain("对不起");
			expect(softenedNote?.stanceSourceTurnId).toBe("u-apology");
			expect(textOf(apologyTurn)).toContain("stance: softened");
		} finally {
			closeQuietly(db);
		}
	});

	it("withholds condition-bound personal_thought on sunny idle turns and triggers it via write-time surfaceCondition cues when rain arrives", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-conditional-cues`;
		const sid = sessionId("conditional-cues");
		// Body intentionally avoids literal "雨" so recall MUST use write-time surfaceCondition cues.
		const rainyDrink = addNote(db, "ongoing", {
			projectPath,
			content: "记得给发小端一杯热姜茶捂手，冰水一概不碰。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "下雨,雨天",
		} as never);
		const sunnyIdleTurn = userMessage(
			"<world-state>\n世界（revision 1，刚刚更新） 10:00；天气：晴天\n</world-state>",
			1,
		);
		const rainyTurn = userMessage(
			"<world-state>\n世界（revision 2，刚刚更新） 06:10；天气：雨天\n</world-state>",
			2,
		);
		try {
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [sunnyIdleTurn],
				entryIds: ["u-sunny"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(sunnyIdleTurn)).not.toContain(rainyDrink.content);

			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [sunnyIdleTurn, assistantMessage("早风真舒服。", 1_500), rainyTurn],
				entryIds: ["u-sunny", "a-sunny", "u-rain"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["day_started"],
						cues: ["农场"],
						weatherCues: ["雨天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(rainyTurn)).toContain(rainyDrink.content);
		} finally {
			closeQuietly(db);
		}
	});

	it("withholds condition-bound personal_thought from unconditioned reunion greetings, matches playerText + embedding cues semantically, and keeps player_chat_context recall active alongside FTS hits", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const { insertMemory } = await import("@magic-context/core/features/magic-context/memory/storage-memory");
		const embedding = await import("@magic-context/core/features/magic-context/memory/embedding");
		const { spyOn } = await import("bun:test");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-recall-seams`;
		const sid = sessionId("recall-seams");

		const beachNote = addNote(db, "ongoing", {
			projectPath,
			content: "找个傍晚去听浪吹风，把那只贝壳顺手带给你。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "海边,吹风",
		} as never);
		const rainyMemory = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "下雨天别浇地了，咱俩去星露谷酒吧喝碗热姜茶暖暖身子。",
			sourceSessionId: "s-prev",
			sourceType: "dreamer",
			importance: 85,
		});
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "前天我们在木工店附近散步聊天。",
			sourceSessionId: "s-prev",
			sourceType: "dreamer",
			importance: 30,
		});

		const embedSpy = spyOn(embedding, "embedTextForProject").mockImplementation(async (_p, text) => {
			if (text.includes("海边") || text.includes("沙滩")) {
				return { vector: new Float32Array([1, 0, 0]), modelId: "test-embed", dimensions: 3 } as never;
			}
			return { vector: new Float32Array([0, 1, 0]), modelId: "test-embed", dimensions: 3 } as never;
		});

		try {
			// 1. Sunny reunion arrival must NOT surface a condition-bound ("海边,吹风") note.
			const reunionTurn = userMessage(
				"<world-facts>\n刚刚回到游戏世界。\n</world-facts>\n我上线啦，今天农场晴空万里。",
				1,
			);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [reunionTurn],
				entryIds: ["u-reunion"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["companion_arrival"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "我上线啦，今天农场晴空万里。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(reunionTurn)).not.toContain(beachNote.content);

			const sid2 = sessionId("recall-seams-chat");
			// 2. Semantic embedding match via playerText ("沙滩" matching surfaceCondition "海边,吹风") +
			// player_chat_context weather recall even when an incidental low-importance FTS hit ("散步") exists.
			const chatTurn = userMessage("走，咱去沙滩散步看雨！", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid2,
				messages: [chatTurn],
				entryIds: ["u-chat"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: [],
						cues: [],
						weatherCues: ["雨天"],
						companionBusy: false,
						playerText: "走，咱去沙滩散步看雨！",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(chatTurn)).toContain(beachNote.content);
			expect(textOf(chatTurn)).toContain(rainyMemory.content);
		} finally {
			embedSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("rejects single-char Han false matches, negation, and noisy small-talk while supporting write-time note embeddings, separate playerText threshold, and surfaced vs voiced separation", async () => {
		const { addNote, getOngoingNotes } = await import("@magic-context/core/features/magic-context/storage-notes");
		const embedding = await import("@magic-context/core/features/magic-context/memory/embedding");
		const { spyOn } = await import("bun:test");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-precision-recall`;

		// Note 1: "海滩" (shares ONLY 1 char "滩" with "沙滩" -> must NOT match lexically without embedding;
		// matches via write-time surfaceConditionEmbedding when embedding matches "海滩" <-> "沙滩").
		const beachNote = addNote(db, "ongoing", {
			projectPath,
			content: "等咱们歇脚去海滩拾几个光滑的白贝壳攒着。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "海滩,吹海风",
			surfaceConditionEmbedding: [1, 0, 0],
		} as never);
		const barNote = addNote(db, "ongoing", {
			projectPath,
			content: "想着挑个傍晚去酒吧点杯格斯刚热好的苹果酒慢悠悠暖暖手。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "酒吧小坐",
			surfaceConditionEmbedding: [0, 1, 0],
			replaceActive: false,
		} as never);
		// Note 2: "下雨" -> must match "下小雨" via morphology, must NOT match "晴天干农活" or "没下雨".
		const rainNote = addNote(db, "ongoing", {
			projectPath,
			content: "想端一壶新煮的热果茶给你焐手。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "下雨,雨天",
			replaceActive: false,
		} as never);

		const embedSpy = spyOn(embedding, "embedTextForProject").mockImplementation(async (_p, text) => {
			if (text.includes("格斯的热酒") || text.includes("酒吧小坐")) {
				return { vector: new Float32Array([0, 1, 0]), modelId: "test-embed", dimensions: 3 } as never;
			}
			if (text.includes("沙滩") && !text.includes("没") && !text.includes("别")) {
				return { vector: new Float32Array([1, 0, 0]), modelId: "test-embed", dimensions: 3 } as never;
			}
			if (text.includes("下雨") && !text.includes("没")) {
				return { vector: new Float32Array([0, 0, 1]), modelId: "test-embed", dimensions: 3 } as never;
			}
			return { vector: new Float32Array([0, 0, 0]), modelId: "test-embed", dimensions: 3 } as never;
		});

		try {
			// Negative 1: Single-char "滩" coincidence ("泥滩真滑") with zero embedding similarity -> NO match.
			const singleCharTurn = userMessage("脚下这泥滩真滑。", 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("neg-single-char"),
				messages: [singleCharTurn],
				entryIds: ["u-neg-1"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["player_input"],
						cues: ["泥滩"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "脚下这泥滩真滑。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(singleCharTurn)).not.toContain(beachNote.content);

			// Negative 2: Sunny farm chores / general small-talk -> NO rain or beach match.
			const sunnyTurn = userMessage("嗯嗯，今天天气真不错，接着收地吧。", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("neg-sunny"),
				messages: [sunnyTurn],
				entryIds: ["u-neg-2"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["草莓", "农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "嗯嗯，今天天气真不错，接着收地吧。",
						sceneCues: ["草莓"],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(sunnyTurn)).not.toContain(rainNote.content);
			expect(textOf(sunnyTurn)).not.toContain(beachNote.content);

			// Negative 3: Explicit negation ("今天没下雨，也别去沙滩") -> NO rain or beach match.
			const negatedTurn = userMessage("今天没下雨，咱也别去沙滩了。", 3);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("neg-antonym"),
				messages: [negatedTurn],
				entryIds: ["u-neg-3"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["player_input"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "今天没下雨，咱也别去沙滩了。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(negatedTurn)).not.toContain(rainNote.content);
			expect(textOf(negatedTurn)).not.toContain(beachNote.content);

			// Positive 1: "下小雨" triggers "下雨,雨天" rainNote.
			const drizzleTurn = userMessage("外面开始下小雨啦。", 4);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("pos-drizzle"),
				messages: [drizzleTurn],
				entryIds: ["u-pos-1"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["day_started"],
						cues: ["农场"],
						weatherCues: ["下小雨"],
						companionBusy: false,
						playerText: "外面开始下小雨啦。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(drizzleTurn)).toContain(rainNote.content);

			// Positive 2: Pre-recall unrelated assistant line containing 2 casual words from beachNote
			// MUST NOT falsely mark beachNote as voicedSessionId before beachNote was ever surfaced;
			// AND pre-stored surfaceConditionEmbedding allows "沙滩" location to match "海滩"!
			const sidCooldown = sessionId("surfaced-vs-voiced");
			const priorUnrelatedAssistant = assistantMessage("刚才我去歇脚拾了点木头，白贝壳先放着。", 1_000_000_001_000);
			const beachTurn1 = userMessage("<world-state>\n世界 17:00；位置：沙滩\n</world-state>", 1_000_000_002_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sidCooldown,
				messages: [
					userMessage("先忙完田里。", 1_000_000_000_500),
					priorUnrelatedAssistant,
					beachTurn1,
				],
				entryIds: ["u-b0", "a-b0", "u-b1"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["沙滩"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(beachTurn1)).toContain(beachNote.content);
			const activeBeachAfterFirstSurface = getOngoingNotes(db, projectPath, { saveId: "447088730" }).find(
				(note) => note.id === beachNote.id,
			);
			expect(activeBeachAfterFirstSurface?.voicedSessionId).toBeNull();

			// Negative 4: Once an unvoiced note reaches the per-session surface cap (4 turns), stop nagging.
			const capMessages: unknown[] = [
				userMessage("先忙完田里。", 1_000_000_000_500),
				priorUnrelatedAssistant,
				beachTurn1,
			];
			const capEntryIds: string[] = ["u-b0", "a-b0", "u-b1"];
			for (let turn = 2; turn <= 4; turn += 1) {
				const fillerAssistant = assistantMessage("好。", 1_000_000_000_000 + turn * 2_000);
				const nextBeachTurn = userMessage(`继续在海风里歇脚 #${turn}`, 1_000_000_000_000 + turn * 2_000 + 500);
				capMessages.push(fillerAssistant, nextBeachTurn);
				capEntryIds.push(`a-b${turn - 1}`, `u-b${turn}`);
				await runAutoSearchHintForPi({
					db,
					sessionId: sidCooldown,
					messages: [...capMessages] as never,
					entryIds: [...capEntryIds],
					decisions: [],
					options: optionsFor(projectPath, {
						recallContext: {
							triggers: ["idle_intention"],
							cues: ["沙滩"],
							weatherCues: ["晴天"],
							companionBusy: false,
							playerText: "",
							sceneCues: [],
							sceneFresh: true,
						},
					}),
				});
				expect(textOf(nextBeachTurn)).toContain(beachNote.content);
			}
			const cappedTurn = userMessage("走几步看海浪。", 1_000_000_020_000);
			capMessages.push(assistantMessage("好。", 1_000_000_019_000), cappedTurn);
			capEntryIds.push("a-b4", "u-b5");
			await runAutoSearchHintForPi({
				db,
				sessionId: sidCooldown,
				messages: [...capMessages] as never,
				entryIds: [...capEntryIds],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["沙滩"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "走几步看海浪。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(cappedTurn)).not.toContain(beachNote.content);

			// Positive 3: "格斯的热酒" semantic player cue hits write-time embedding for "酒吧小坐".
			const barTurn = userMessage("走，咱去星露谷喝点格斯的热酒暖和一下。", 5);
			await runAutoSearchHintForPi({
				db,
				sessionId: sessionId("pos-bar-semantic"),
				messages: [barTurn],
				entryIds: ["u-bar-1"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["player_input"],
						cues: ["农场"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "走，咱去星露谷喝点格斯的热酒暖和一下。",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(barTurn)).toContain(barNote.content);

			// Positive 4: Reply AFTER surfacing with matching content marks note voicedSessionId (fresh session).
			const sidVoiced = sessionId("surfaced-then-voiced");
			const beachFirstTurn = userMessage("<world-state>\n世界 17:00；位置：沙滩\n</world-state>", 1_000_000_002_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sidVoiced,
				messages: [priorUnrelatedAssistant, beachFirstTurn],
				entryIds: ["a-pre", "u-v1"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["沙滩"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			expect(textOf(beachFirstTurn)).toContain(beachNote.content);
			const voicedBeachBefore = getOngoingNotes(db, projectPath, { saveId: "447088730" }).find(
				(note) => note.id === beachNote.id,
			);
			expect(voicedBeachBefore?.voicedSessionId).toBeNull();
			const beachFollowTurn = userMessage("今天风可真大呀。", 1_000_000_006_000);
			await runAutoSearchHintForPi({
				db,
				sessionId: sidVoiced,
				messages: [
					priorUnrelatedAssistant,
					beachFirstTurn,
					assistantMessage("好，等咱们歇脚就去海滩拾几个光滑的白贝壳。", 1_000_000_004_000),
					beachFollowTurn,
				],
				entryIds: ["a-pre", "u-v1", "a-v1", "u-v2"],
				decisions: [],
				options: optionsFor(projectPath, {
					recallContext: {
						triggers: ["idle_intention"],
						cues: ["沙滩"],
						weatherCues: ["晴天"],
						companionBusy: false,
						playerText: "",
						sceneCues: [],
						sceneFresh: true,
					},
				}),
			});
			const voicedBeach = getOngoingNotes(db, projectPath, { saveId: "447088730" }).find(
				(note) => note.id === beachNote.id,
			);
			expect(voicedBeach?.voicedSessionId).toBe(sidVoiced);
		} finally {
			embedSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("keeps saveId=null ongoing personal_thought notes alongside a save-scoped aftermath note and re-runs scene_cues when a new semantic memory lands", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:compose-${String(Date.now())}-save-null-and-watermark`;
		const sid = sessionId("save-null-and-watermark");
		const previousSaveId = process.env.GAMEBUDDY_SAVE_ID;
		delete process.env.GAMEBUDDY_SAVE_ID;
		addNote(db, "ongoing", {
			projectPath,
			content: "昨晚心里堵，只想在外头吹会儿风喘口气。",
			ongoingKind: "aftermath",
			saveId: "447088730",
		});
		const thought = addNote(db, "ongoing", {
			projectPath,
			content: "雨天不用浇水，正好不紧不慢地下矿洞多摸两层。",
			ongoingKind: "personal_thought",
			saveId: null,
			surfaceCondition: "下雨,雨天,矿洞,空闲",
			replaceActive: false,
		} as never);
		try {
			const rainyFrame = userMessage(
				[
					"<world-state>",
					"世界（revision 1，刚刚更新）",
					"08:00；天气：雨天；身体: 空闲",
					"场景名词：铜矿石；小桶",
					"</world-state>",
				].join("\n"),
				1,
			);
			const firstTurn = await deliver(db, sid, projectPath, rainyFrame, "entry-save-null-1", {
				recallContext: {
					triggers: [],
					cues: ["铜矿石", "小桶"],
					weatherCues: ["雨天", "下雨"],
					companionBusy: false,
					playerText: "",
					sceneCues: ["铜矿石", "小桶"],
					sceneFresh: true,
				},
			});
			expect(firstTurn).toContain(thought.content);

			// Background Dreamer adds a new SEMANTIC_MEMORY while the exact same sceneCues persist on the next turn.
			const oreRule = insertMemory(db, {
				projectPath,
				category: "SEMANTIC_MEMORY",
				content: "铜矿石、煤炭和小桶里的东西都不卖出，攒着打东西用。",
				importance: 75,
			});
			const sameFrameAfterDream = userMessage(
				[
					"<world-state>",
					"世界（revision 2，刚刚更新）",
					"08:20；天气：雨天；身体: 空闲",
					"场景名词：铜矿石；小桶",
					"</world-state>",
				].join("\n"),
				2,
			);
			const secondTurn = await deliver(db, sid, projectPath, sameFrameAfterDream, "entry-watermark-2", {
				recallContext: {
					triggers: [],
					cues: ["铜矿石", "小桶"],
					weatherCues: ["雨天", "下雨"],
					companionBusy: false,
					playerText: "",
					sceneCues: ["铜矿石", "小桶"],
					sceneFresh: true,
				},
			});
			expect(secondTurn).toContain(`- #${oreRule.id} (SEMANTIC_MEMORY)`);
		} finally {
			if (previousSaveId === undefined) delete process.env.GAMEBUDDY_SAVE_ID;
			else process.env.GAMEBUDDY_SAVE_ID = previousSaveId;
			closeQuietly(db);
		}
	});

	it("recalls rainy-day SEMANTIC_MEMORY via weatherCues in both structured turnContext and <world-state> fallback scene_cues", async () => {
		const db = createTestDb();
		const projectPath = `git:scene-cue-weather-${String(Date.now())}`;
		const sidStructured = sessionId("weather-structured");
		const sidFallback = sessionId("weather-fallback");
		for (const filler of [
			"昨天跟发小一起看了南边水塘边上的野草。",
			"罗宾木匠铺九点开门，买木头得赶早。",
			"广场旁边有张长椅可以坐着发呆。",
		]) {
			insertMemory(db, { projectPath, category: "INTERACTION_EPISODE", content: filler });
		}
		insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "铜矿石、煤炭和小桶里的东西都不卖出。",
			importance: 75,
		});
		const rainyTea = insertMemory(db, {
			projectPath,
			category: "SEMANTIC_MEMORY",
			content: "下雨天在矿洞或外头走动别着凉，记得顺手泡杯热姜茶暖暖身子。",
			importance: 80,
		});
		try {
			const sceneObservations: MemoryRecallObservation[] = [];
			const unregister = registerMemoryRecallObserver(sidStructured, (observation) =>
				sceneObservations.push(observation),
			);
			const structuredFrame = userMessage(
				[
					"<world-state>",
					"世界（revision 10，刚刚更新）",
					"06:30；天气：雨天；身体: 忙碌",
					"场景名词：草莓；小桶",
					"</world-state>",
				].join("\n"),
				1,
			);
			const structuredDelivered = await deliver(
				db,
				sidStructured,
				projectPath,
				structuredFrame,
				"entry-weather-structured-1",
				{
					recallContext: {
						triggers: [],
						cues: ["草莓", "小桶"],
						weatherCues: ["雨天", "下雨"],
						companionBusy: true,
						playerText: "",
						sceneCues: ["草莓", "小桶"],
						sceneFresh: true,
					},
				},
			);
			unregister();
			expect(structuredDelivered).toContain("<memory-recall>");
			expect(structuredDelivered).toContain(`- #${rainyTea.id} (SEMANTIC_MEMORY)`);
			expect(structuredDelivered).toContain("热姜茶");
			expect(sceneObservations[0]?.mode).toBe("scene_cues");
			expect(sceneObservations[0]?.memoryIds).toContain(rainyTea.id);

			const fallbackFrame = userMessage(
				[
					"<world-state>",
					"世界（revision 11，刚刚更新）",
					"06:40；天气：雨天；身体: 空闲",
					"场景名词：草莓；小桶",
					"</world-state>",
				].join("\n"),
				2,
			);
			const fallbackDelivered = await deliver(
				db,
				sidFallback,
				projectPath,
				fallbackFrame,
				"entry-weather-fallback-1",
			);
			expect(fallbackDelivered).toContain("<memory-recall>");
			expect(fallbackDelivered).toContain(`- #${rainyTea.id} (SEMANTIC_MEMORY)`);
		} finally {
			closeQuietly(db);
		}
	});

	it("surfaces at most one active personal_thought once per session on a fresh day_started morning even when scene cues do not match or the body is busy", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const db = createTestDb();
		const projectPath = `git:morning-thought-${String(Date.now())}`;
		const sid = sessionId("morning-thought");
		const freshSid = sessionId("morning-thought-fresh");
		const mineThought = addNote(db, "ongoing", {
			projectPath,
			content: "梦里还惦记着矿洞深处那道没走到的石阶。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			surfaceCondition: "矿井,矿洞",
		} as never);
		const beachThought = addNote(db, "ongoing", {
			projectPath,
			content: "想找个傍晚去海边听听浪。",
			ongoingKind: "personal_thought",
			saveId: "447088730",
			triggerKind: "conversational_follow_up",
			surfaceCondition: "海边,沙滩",
		} as never);
		const nestedMorningFacts = [
			"<world-state>",
			"世界（revision 1，刚刚更新） 06:10（清晨）；1年第8天 春季；天气：晴天；位置: 农场；身体: 推进程序 [程序#1·5s] (余 3/4 步)",
			"</world-state>",
			"<world-facts>",
			"- 06:10 新的一天：第 8 天",
			"</world-facts>",
		].join("\n");
		const morningContext = {
			recallContext: {
				triggers: ["day_started"],
				cues: ["农场"],
				weatherCues: ["晴天"],
				companionBusy: true,
				playerText: "",
				sceneCues: ["农场"],
				sceneFresh: true,
			},
		};
		try {
			const morningTurn = userMessage(nestedMorningFacts, 1);
			const delivered = await deliver(db, sid, projectPath, morningTurn, "entry-morning-1", morningContext);
			const lines = delivered.match(/\(ONGOING_NOTE\)/gu) ?? [];
			expect(lines.length, delivered).toBe(1);
			expect(delivered.includes(mineThought.content) || delivered.includes(beachThought.content)).toBe(true);

			const secondMidday = [
				morningTurn,
				assistantMessage("早。", 2),
				userMessage("午安", 3),
			];
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: secondMidday,
				entryIds: ["entry-morning-1", "entry-a-1", "entry-midday-1"],
				decisions: [],
				options: optionsFor(projectPath, morningContext),
			});
			expect(textOf(secondMidday[2])).not.toContain("(ONGOING_NOTE)");

			const freshDelivered = await deliver(
				db,
				freshSid,
				projectPath,
				userMessage(nestedMorningFacts, 1),
				"entry-morning-fresh-1",
				morningContext,
			);
			expect((freshDelivered.match(/\(ONGOING_NOTE\)/gu) ?? []).length).toBe(1);
		} finally {
			closeQuietly(db);
		}
	});

	it("hides player-dismissed and invalid_at_day ongoing notes on the Chat fallback without a game clock", async () => {
		const { addNote, dismissNote } = await import(
			"@magic-context/core/features/magic-context/storage-notes"
		);
		const db = createTestDb();
		const projectPath = `git:chat-fallback-${String(Date.now())}-ongoing`;
		const sid = sessionId("chat-fallback");
		const previousSaveId = process.env.GAMEBUDDY_SAVE_ID;
		const previousTotalDays = process.env.GAMEBUDDY_TOTAL_DAYS;
		delete process.env.GAMEBUDDY_SAVE_ID;
		delete process.env.GAMEBUDDY_TOTAL_DAYS;
		const dismissed = addNote(db, "ongoing", {
			projectPath,
			content: "玩家划掉的雨天热姜茶念想。",
			ongoingKind: "personal_thought",
			saveId: null,
			surfaceCondition: "雨天",
			replaceActive: false,
		} as never);
		dismissNote(db, dismissed.id, { projectPath, sessionId: "player" });
		const invalidated = addNote(db, "ongoing", {
			projectPath,
			content: "已过失效日的雨天矿洞念想。",
			ongoingKind: "personal_thought",
			saveId: null,
			surfaceCondition: "雨天",
			replaceActive: false,
		} as never);
		db.prepare("UPDATE notes SET invalid_at_day = 5 WHERE id = ?").run(invalidated.id);
		try {
			const turn = userMessage(
				"<world-state>\n世界 08:00；天气：雨天\n</world-state>",
				1,
			);
			await runAutoSearchHintForPi({
				db,
				sessionId: sid,
				messages: [turn],
				entryIds: ["u-chat-fallback-1"],
				decisions: [],
				options: optionsFor(projectPath),
			});
			expect(textOf(turn)).not.toContain(dismissed.content);
			expect(textOf(turn)).not.toContain(invalidated.content);
		} finally {
			if (previousSaveId === undefined) delete process.env.GAMEBUDDY_SAVE_ID;
			else process.env.GAMEBUDDY_SAVE_ID = previousSaveId;
			if (previousTotalDays === undefined) delete process.env.GAMEBUDDY_TOTAL_DAYS;
			else process.env.GAMEBUDDY_TOTAL_DAYS = previousTotalDays;
			closeQuietly(db);
		}
	});

	it("strips legacy unclosed location anchors and never floods ongoing recall with low-relevance PAST_CHAT pings", async () => {
		snapshotSpy.mockReturnValue(null);
		const projectIdentity = `git:test-legacy-anchor-noise-${Date.now()}`;
		const db = createTestDb();
		try {
			const now = Date.now();
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-old", projectIdentity, now - 10_000);
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-new", projectIdentity, now);
			indexMessagesAfterOrdinal(
				db,
				"ses-old",
				[96615, 102027, 91209].map((tick, idx) => ({
					id: `m-${tick}`,
					ordinal: idx + 1,
					role: "user" as const,
					createdAt: now - 9_000 + idx * 100,
					parts: [
						{
							type: "text" as const,
							text: `你那边进展怎么样了？ [发话位置(tick ${tick})] 在 Farm (54,13) 面朝南 (54,14)（与你不同图）`,
						},
					],
				})),
				0,
			);
			const turn = userMessage(
				"你那边今天地里的苗看着怎么样了，是不是得再浇点水？",
				1,
			);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-new",
				messages: [turn],
				entryIds: ["u-noise-1"],
				decisions: [],
				options: { ...baseOptions, projectPath: projectIdentity, memoryDomain: "ongoing-interaction" as const },
			});
			const delivered = textOf(turn);
			expect(delivered).not.toContain("发话位置");
			expect(delivered).not.toContain("面朝南");
			expect((delivered.match(/你那边进展怎么样了/gu) ?? []).length).toBeLessThanOrEqual(1);
		} finally {
			closeQuietly(db);
		}
	});

	it("in semantic ongoing-interaction mode, uses RRF unifiedSearch + abstention to recall semantic memory and drop raw PAST_CHAT noise", async () => {
		const { saveEmbedding } = await import(
			"@magic-context/core/features/magic-context/memory/storage-memory-embeddings"
		);
		const embeddingModule = await import(
			"@magic-context/core/features/magic-context/memory/embedding"
		);
		const projectIdentity = `git:test-ongoing-rrf-${Date.now()}`;
		const db = createTestDb();
		snapshotSpy.mockReturnValue({
			provider: "local",
			model: "test-zh",
			modelId: "test-zh",
			chunkModelId: "test-zh:chunk",
			generation: 1,
			semanticQueryReady: true,
			historyEnabled: true,
			features: { memoryEnabled: true },
			gitCommitEnabled: false,
		} as never);
		const embedSpy = spyOn(embeddingModule, "embedTextForProject").mockImplementation(
			async (_project, text) => {
				if (/咖啡|黑汤|调料|酸浆果/u.test(text)) {
					return { vector: new Float32Array([1, 0, 0]), modelId: "test-zh" };
				}
				if (/篝火|晚会|烤鱼/u.test(text)) {
					return { vector: new Float32Array([0, 1, 0]), modelId: "test-zh" };
				}
				return { vector: new Float32Array([0, 0, 1]), modelId: "test-zh" };
			},
		);
		try {
			const now = Date.now();
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-old", projectIdentity, now - 10_000);
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-new", projectIdentity, now);
			const mem = insertMemory(db, {
				projectPath: projectIdentity,
				category: "SEMANTIC_MEMORY",
				content: "你喝咖啡最怕发酸，绝不加酸浆果，只爱烤得焦一点、带点苦味的。",
				sourceSessionId: "ses-old",
				sourceType: "dreamer",
			});
			saveEmbedding(db, mem.id, new Float32Array([0.99, 0, 0.05]), "test-zh");
			indexMessagesAfterOrdinal(
				db,
				"ses-old",
				[
					{
						id: "m-noise",
						ordinal: 1,
						role: "user",
						createdAt: now - 5_000,
						parts: [
							{
								type: "text",
								text: "你那边进展怎么样了？ [发话位置(tick 96615)] 在 Farm (54,13) 面朝南 (54,14)（与你不同图）",
							},
						],
					},
				],
				0,
			);
			const options = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			// 1. Semantic hit with paraphrased cue (no "咖啡" keyword in prompt) succeeds without PAST_CHAT noise.
			const hitTurn = userMessage("清早那杯提神的黑汤，我总爱讲究哪味调料？", 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-new",
				messages: [hitTurn],
				entryIds: ["u-rrf-hit-1"],
				decisions: [],
				options,
			});
			const hitText = textOf(hitTurn);
			expect(hitText).toContain("酸浆果");
			expect(hitText).not.toContain("PAST_CHAT");
			expect(hitText).not.toContain("你那边进展怎么样了");

			// 2. Irrelevant trap query abstains cleanly — neither memory nor raw PAST_CHAT ping is injected.
			const noiseTurn = userMessage("上个月咱们不是办过一场篝火晚会吗？我烤的那串鱼味道怎么样？", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-new",
				messages: [noiseTurn],
				entryIds: ["u-rrf-noise-1"],
				decisions: [],
				options,
			});
			const noiseText = textOf(noiseTurn);
			expect(noiseText).not.toContain("PAST_CHAT");
			expect(noiseText).not.toContain("你那边进展怎么样了");
			expect(noiseText).not.toContain("酸浆果");
		} finally {
			embedSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("recalls a matching conversational_follow_up note semantically on a paraphrased question without requiring hasRecallIntent keywords, picks the best match, and abstains below threshold", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const registry = await import("@magic-context/core/features/magic-context/project-embedding-registry");
		const db = createTestDb();
		const projectIdentity = `git:followup-semantic-${String(Date.now())}`;
		const now = Date.now();
		const snapshotSpy = spyOn(registry, "getProjectEmbeddingSnapshot").mockReturnValue({
			enabled: true,
			modelId: "test-zh",
			chunkModelId: "test-zh:chunk",
			generation: 1,
			semanticQueryReady: true,
			historyEnabled: true,
			features: { memoryEnabled: true },
			gitCommitEnabled: false,
		} as never);
		const embedSpy = spyOn(embeddingModule, "embedTextForProject").mockImplementation(
			async (_project, text) => {
				if (text.includes("做菜书") || text.includes("蓝皮食谱")) {
					return { vector: new Float32Array([0.9, 0.43, 0]), modelId: "test-zh" } as never;
				}
				if (text.includes("阿澈") || text.includes("旧小说")) {
					return { vector: new Float32Array([0.05, 0.99, 0]), modelId: "test-zh" } as never;
				}
				// Noise / farm chore query stays well below 0.55 cosine to both notes.
				return { vector: new Float32Array([0, 0, 1]), modelId: "test-zh" } as never;
			},
		);
		try {
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-fu-sem", projectIdentity, now);
			// Seed unrelated follow_up FIRST so ordering alone would pick the wrong row.
			const weddingNote = addNote(db, "ongoing", {
				projectPath: projectIdentity,
				content: "阿澈的婚礼挑一本旧小说当贺礼，好让他在火车上翻着看",
				ongoingKind: "personal_thought",
				triggerKind: "conversational_follow_up",
				replaceActive: false,
			});
			const recipeNote = addNote(db, "ongoing", {
				projectPath: projectIdentity,
				content: "邻居借走的蓝皮食谱，说好秋收后顺路去他家取回来",
				ongoingKind: "personal_thought",
				triggerKind: "conversational_follow_up",
				replaceActive: false,
			});
			const options = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			// 1. Paraphrased question with NO "来着/记得/说过" recall keyword must still recall #recipeNote.
			const hitTurn = userMessage("街坊那本做菜书，咱们是不是说好过些日子去取？", 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-fu-sem",
				messages: [hitTurn],
				entryIds: ["u-fu-sem-hit"],
				decisions: [],
				options,
			});
			expect(textOf(hitTurn)).toContain(recipeNote.content);
			expect(textOf(hitTurn)).not.toContain(weddingNote.content);

			// 2. Unrelated farm question stays silent (no false-positive follow_up injection).
			const noiseTurn = userMessage("傍晚收工了，先把锄头洗净放回箱子里。", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-fu-sem",
				messages: [noiseTurn],
				entryIds: ["u-fu-sem-noise"],
				decisions: [],
				options,
			});
			expect(textOf(noiseTurn)).not.toContain(recipeNote.content);
			expect(textOf(noiseTurn)).not.toContain(weddingNote.content);
		} finally {
			embedSpy.mockRestore();
			snapshotSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("does not let game-day ordinal 第14天 block a follow_up note containing book chapter 第三章, while same-unit ordinals still conflict", async () => {
		const { addNote } = await import("@magic-context/core/features/magic-context/storage-notes");
		const registry = await import("@magic-context/core/features/magic-context/project-embedding-registry");
		const db = createTestDb();
		const projectIdentity = `git:ordinal-units-${String(Date.now())}`;
		const now = Date.now();
		const snapshotSpy = spyOn(registry, "getProjectEmbeddingSnapshot").mockReturnValue({
			enabled: true,
			modelId: "test-zh",
			chunkModelId: "test-zh:chunk",
			generation: 1,
			semanticQueryReady: true,
			historyEnabled: true,
			features: { memoryEnabled: true },
			gitCommitEnabled: false,
		} as never);
		const embedSpy = spyOn(embeddingModule, "embedTextForProject").mockImplementation(
			async (_project, text) => {
				if (text.includes("修补旧卷子") || text.includes("第三章") || text.includes("第五章")) {
					return { vector: new Float32Array([0.95, 0.3, 0]), modelId: "test-zh" } as never;
				}
				return { vector: new Float32Array([0, 0, 1]), modelId: "test-zh" } as never;
			},
		);
		try {
			db.prepare(
				"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
			).run("ses-ord-unit", projectIdentity, now);
			const chapterNote = addNote(db, "ongoing", {
				projectPath: projectIdentity,
				content: "表妹月底的古籍修复资格考，复习到第三章总犯困。",
				ongoingKind: "personal_thought",
				triggerKind: "conversational_follow_up",
				replaceActive: false,
			});
			const dayNote = addNote(db, "ongoing", {
				projectPath: projectIdentity,
				content: "第9天修补旧卷子的草稿记得收好。",
				ongoingKind: "personal_thought",
				triggerKind: "conversational_follow_up",
				replaceActive: false,
			});
			const options = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			// 1. 第14天 vs 第三章 (different units: 天 vs 章) must NOT conflict.
			const crossUnitTurn = userMessage(
				"[春季 第14天 · 闲聊] 我那位亲戚要参加的那个修补旧卷子的考核，最近我还跟瞌睡较劲吗？",
				1,
			);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-ord-unit",
				messages: [crossUnitTurn],
				entryIds: ["u-ord-cross"],
				decisions: [],
				options,
			});
			expect(textOf(crossUnitTurn)).toContain(chapterNote.content);
			expect(textOf(crossUnitTurn)).not.toContain(dayNote.content);

			// 2. 第五章 vs 第三章 (same unit: 章) MUST still conflict.
			const sameUnitTurn = userMessage("第五章修补旧卷子的考核，最近怎么样？", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-ord-unit",
				messages: [sameUnitTurn],
				entryIds: ["u-ord-same"],
				decisions: [],
				options,
			});
			expect(textOf(sameUnitTurn)).not.toContain(chapterNote.content);
		} finally {
			embedSpy.mockRestore();
			snapshotSpy.mockRestore();
			closeQuietly(db);
		}
	});

	it("preserves unresolved aftermath across an intermediate Chat small-talk session and softens only on apology in Day 2 Game", async () => {
		const { addNote, getOngoingNotes } = await import(
			"@magic-context/core/features/magic-context/storage-notes"
		);
		const db = createTestDb();
		const projectIdentity = `git:d2-cross-surface-${String(Date.now())}`;
		const prevSaveId = process.env.GAMEBUDDY_SAVE_ID;
		const prevTotalDays = process.env.GAMEBUDDY_TOTAL_DAYS;
		process.env.GAMEBUDDY_SAVE_ID = "447088730";
		process.env.GAMEBUDDY_TOTAL_DAYS = "2";
		try {
			const now = Date.now();
			for (const sid of ["ses-game-d1", "ses-chat-cross", "ses-game-d2"]) {
				db.prepare(
					"INSERT OR REPLACE INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'pi', ?, ?)",
				).run(sid, projectIdentity, now);
			}
			const aftermath = addNote(db, "ongoing", {
				projectPath: projectIdentity,
				content: "今晚这一通把我赶得心里还堵着，话没说开。",
				ongoingKind: "aftermath",
				saveId: "447088730",
				writtenAtTotalDays: 1,
			});
			const options = {
				...baseOptions,
				projectPath: projectIdentity,
				memoryDomain: "ongoing-interaction" as const,
			};
			// 1. Intermediate Chat session with casual greeting must NOT dismiss or soften the aftermath.
			const chatTurn = userMessage("早啊，昨晚睡得还行吗？", 1);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-chat-cross",
				messages: [chatTurn],
				entryIds: ["u-d2-chat-1"],
				decisions: [],
				options,
			});
			const afterChat = getOngoingNotes(db, projectIdentity, { saveId: "447088730" }).find(
				(n) => n.id === aftermath.id,
			);
			expect(afterChat?.status).toBe("active");
			expect(afterChat?.stanceState).toBe("unresolved");

			// 2. Next-morning Game session MUST still receive <emotional-aftermath>.
			const gameMorningTurn = userMessage("早。昨晚那事……今儿地里的活咱怎么着？", 2);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-game-d2",
				messages: [gameMorningTurn],
				entryIds: ["u-d2-game-1"],
				decisions: [],
				options,
			});
			expect(textOf(gameMorningTurn)).toContain("<emotional-aftermath>");
			expect(textOf(gameMorningTurn)).toContain(aftermath.content);

			// 3. Explicit apology in Game transitions unresolved -> softened.
			const apologyTurn = userMessage("昨晚是我说话太冲了，对不起，别生气了。", 3);
			await runAutoSearchHintForPi({
				db,
				sessionId: "ses-game-d2",
				messages: [gameMorningTurn, apologyTurn],
				entryIds: ["u-d2-game-1", "u-d2-game-2"],
				decisions: [],
				options,
			});
			const afterApology = getOngoingNotes(db, projectIdentity, { saveId: "447088730" }).find(
				(n) => n.id === aftermath.id,
			);
			expect(afterApology?.stanceState).toBe("softened");
		} finally {
			if (prevSaveId === undefined) delete process.env.GAMEBUDDY_SAVE_ID;
			else process.env.GAMEBUDDY_SAVE_ID = prevSaveId;
			if (prevTotalDays === undefined) delete process.env.GAMEBUDDY_TOTAL_DAYS;
			else process.env.GAMEBUDDY_TOTAL_DAYS = prevTotalDays;
			closeQuietly(db);
		}
	});
});
