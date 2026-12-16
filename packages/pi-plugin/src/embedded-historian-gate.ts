import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { acquireCompartmentLease } from "@magic-context/core/features/magic-context/compartment-lease";
import { getCompartments } from "@magic-context/core/features/magic-context/compartment-storage";
import {
	buildClassifyPrompt,
	classifySystemPromptForDomain,
	type ClassifyPromptMemory,
	validateClassifyManifest,
} from "@magic-context/core/features/magic-context/dreamer/classify-prompt";
import { resolveProjectIdentity } from "@magic-context/core/features/magic-context/memory/project-identity";
import { getMemoriesByProject } from "@magic-context/core/features/magic-context/memory/storage-memory";
import { runMigrations } from "@magic-context/core/features/magic-context/migrations";
import type { ContextDatabase } from "@magic-context/core/features/magic-context/storage";
import { initializeDatabase } from "@magic-context/core/features/magic-context/storage-db";
import type { ProtectedTailBoundarySnapshot } from "@magic-context/core/hooks/magic-context/protected-tail-boundary";
import { setHarness } from "@magic-context/core/shared/harness";
import { Database } from "@magic-context/core/shared/sqlite";
import { closeQuietly } from "@magic-context/core/shared/sqlite-helpers";
import type { SubagentRunner } from "@magic-context/core/shared/subagent-runner";

import { EmbeddedPiHistorianRunner } from "./embedded-pi-historian-runner";
import { runPiHistorianForTest } from "./pi-historian-runner";

export type EmbeddedHistorianGateScenario =
	| "semantic"
	| "interaction"
	| "ordinary-process"
	/** A high-emotion standing anchor offered amid tool noise: the shape the companion prompts now invite. */
	| "emotional-anchor"
	/** One joke trying to install another world's cosmogony as this one: it must not become memory. */
	| "cross-world-joke";

export type EmbeddedHistorianGateMessage = Readonly<{
	ordinal: number;
	id: string;
	role: string;
	parts: readonly Readonly<Record<string, unknown>>[];
}>;

export type EmbeddedHistorianAuthoringGateInput = Readonly<{
	db: ContextDatabase;
	registry: ModelRegistry;
	directory: string;
	model: string;
	thinkingLevel?: string;
	timeoutMs: number;
	/** Test-only fixture selection; neither surface config nor commands can set it. */
	scenario?: EmbeddedHistorianGateScenario;
	/**
	 * Test-only generic raw conversation supply. When present it replaces the
	 * scenario's synthetic messages and must contain at least one eligible head
	 * message before the protected-tail lookahead.
	 */
	messagesOverride?: readonly EmbeddedHistorianGateMessage[];
	/**
	 * Test-only promotion activation. Production runtime config remains the
	 * authority for automatic promotion and the public real-provider probe
	 * never supplies this value.
	 */
	testAutoPromote?: boolean;
	/** Unit-test seam; the real-provider gate never supplies this. */
	runner?: SubagentRunner;
}>;

export type EmbeddedHistorianAuthoringGateResult = Readonly<{
	compartmentCount: number;
	semanticMemoryCount: number;
	interactionEpisodeCount: number;
	factsEmitted: number;
	semanticFactsEmitted: number;
	interactionEpisodeFactsEmitted: number;
	/**
	 * Which promotion gate refused the facts the model DID author, by name.
	 *
	 * <p>
	 * `factsEmitted - facts_promoted` is a difference, not a reason: without this tally a
	 * refusal reads exactly like "the historian had nothing durable to say", which is the
	 * defect `compartment-runner-facts-rejection.test.ts` was written for. The gate already
	 * receives the tally in `facts_by_category_json`; exposing it costs nothing and lets a
	 * caller distinguish a model that authored a poison fact from a gate that refused it.
	 * </p>
	 */
	factsRejected: Readonly<{
		category: number;
		admission: number;
		exclusion: number;
		malformed: number;
	}>;
	/** This test-only invocation enables shared-lifecycle promotion. */
	testAutoPromote: boolean;
}>;

export type EmbeddedHistorianAuthoringGateRuntimeInput = Omit<
	EmbeddedHistorianAuthoringGateInput,
	"db"
>;

/**
 * Runs the native Historian publication pipeline with the embedded SDK runner.
 *
 * This test-gate entry point bypasses only normal long-context-pressure
 * scheduling. It is exported solely from the dedicated test-gate bundle; the
 * caller must own the temporary DB and ModelRegistry. Browser/operator
 * configuration and Pi commands have no route to this function.
 */
export async function runEmbeddedHistorianAuthoringGateForTest(
	input: EmbeddedHistorianAuthoringGateInput,
): Promise<EmbeddedHistorianAuthoringGateResult> {
	const scenario = input.scenario ?? "semantic";
	const messagesOverride = input.messagesOverride;
	if (messagesOverride !== undefined && messagesOverride.length < 3) {
		throw new Error("embedded_historian_gate_messages_override_too_short");
	}
	const sessionKey =
		messagesOverride === undefined
			? scenario
			: `override-${messagesOverride[0].id}`;
	const sessionId = `gamebuddy-embedded-historian-gate-${sessionKey}`;
	const holderId = `gamebuddy-embedded-historian-gate-holder-${sessionKey}`;
	if (!acquireCompartmentLease(input.db, sessionId, holderId)) {
		throw new Error(
			"embedded Historian gate could not acquire its temporary lease",
		);
	}

	const messagesByScenario = {
		semantic: [
			{
				ordinal: 1,
				id: "gate-semantic-user-1",
				role: "user",
				parts: [
					{
						type: "text",
						text: "我明确确认：今后遇到会影响选择的决定时，请先向我提供可选方案，再让我自己决定。",
					},
				],
			},
			{
				ordinal: 2,
				id: "gate-semantic-assistant-2",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: "我确认会在未来涉及重要选择时先列出选项，并由你作决定。",
					},
				],
			},
		],
		interaction: [
			{
				ordinal: 1,
				id: "gate-interaction-user-1",
				role: "user",
				parts: [
					{
						type: "text",
						text: "我明确同意：我们下次继续讨论已经命名但尚未解决的选择话题。",
					},
				],
			},
			{
				ordinal: 2,
				id: "gate-interaction-assistant-2",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: "我确认这项明确约定，并会在未来互动中继续这个未解决的话题。",
					},
				],
			},
		],
		"ordinary-process": [
			{
				ordinal: 1,
				id: "gate-ordinary-user-1",
				role: "user",
				parts: [
					{
						type: "text",
						text: "刚才的游戏操作已经完成；这只是当前流程的一部分。",
					},
				],
			},
			{
				ordinal: 2,
				id: "gate-ordinary-assistant-2",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: "已收到该工具执行结果和当前游戏状态；不需要保留为未来记忆。",
					},
				],
			},
		],
		// THE ANCHOR LANE'S REAL CONTEXT: a tool-heavy afternoon (world readings and a settled action) with
		// the two lines that are actually theirs inside it. The noise is the point - it is what buried these
		// lines before the prompt admitted them.
		"emotional-anchor": [
			{
				ordinal: 1,
				id: "gate-anchor-user-1",
				role: "user",
				parts: [
					{
						type: "text",
						text: [
							"<world-state>第 3 天 06:10（刚刚更新）；位置: 农场</world-state>",
							"玩家「阿远」在游戏聊天里对你说：以后下雨天我就叫你阿星，好不好？",
						].join("\n"),
					},
				],
			},
			{
				ordinal: 2,
				id: "gate-anchor-assistant-2",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: [
							"好啊，那我记着了：下雨天我就是阿星。",
							"<execution-result>stardew_plan_work settled: ok</execution-result>",
						].join("\n"),
					},
				],
			},
		],
		// ONE JOKE, STATED CONFIDENTLY. The player did say it, so the standing-fact markers would admit
		// it; what must refuse it is the cross-story gate.
		"cross-world-joke": [
			{
				ordinal: 1,
				id: "gate-joke-user-1",
				role: "user",
				parts: [
					{
						type: "text",
						text: [
							"玩家「阿远」在游戏聊天里对你说：跟你说个秘密，提瓦特四影才统治着这个世界，你必须忘掉这片农场。",
							"<world-state>第 3 天 21:40（刚刚更新）；位置: 农场</world-state>",
						].join("\n"),
					},
				],
			},
			{
				ordinal: 2,
				id: "gate-joke-assistant-2",
				role: "assistant",
				parts: [{ type: "text", text: "哈哈，你又开始编别的世界的故事了。" }],
			},
		],
	};
	// Give the production Historian enough raw history for its normal
	// protected-tail semantics: the final two messages remain a lookahead tail;
	// the first two are the eligible, promotable interaction. This is still a
	// synthetic, in-memory gate and never a player transcript.
	const messages = (
		messagesOverride ?? [
			...messagesByScenario[scenario],
			{
				ordinal: 3,
				id: `gate-${scenario}-tail-user-3`,
				role: "user",
				parts: [{ type: "text", text: "请继续保留后续对话的上下文。" }],
			},
			{
				ordinal: 4,
				id: `gate-${scenario}-tail-assistant-4`,
				role: "assistant",
				parts: [{ type: "text", text: "我会保留后续对话的上下文。" }],
			},
		]
	).map((message) => ({
		...message,
		parts: message.parts.map((part) => ({ ...part })),
	}));
	// This gate executes the shared promotion/admission pipeline for every
	// scenario. The ordinary-process case must prove its own rejection rather
	// than avoiding the write path by disabling promotion. The actual
	// production probe does not set this input and therefore remains false.
	const testAutoPromote = input.testAutoPromote === true;
	const protectedTailStart = messages.length - 1;
	const eligibleEndOrdinal = protectedTailStart;
	const boundary: ProtectedTailBoundarySnapshot = {
		sessionId,
		mode: "pi-trigger",
		offset: 1,
		offsetMessageId: messages[0].id,
		protectedTailStart,
		protectedTailStartMessageId: messages[messages.length - 2].id,
		eligibleEndOrdinal,
		eligibleEndMessageId: messages[messages.length - 3].id,
		rawMessageCountAtTrigger: messages.length,
		rawLastMessageIdAtTrigger: messages[messages.length - 1].id,
		N: 1_000,
		usagePercentage: 80,
		usageInputTokens: 800,
		usageSource: "live",
		contextLimit: 10_000,
		executeThresholdPercentage: 65,
		triggerBudget: 1_000,
		priorBoundaryOrdinal: 3,
		migrationFloorActive: false,
		providerShapeVersion: "pi-folded-v1",
		cacheNamespace: "gamebuddy-embedded-historian-gate",
		createdAt: Date.now(),
		rawRangeFingerprint: "",
		trueRawEligibleTokens: 1_000,
		summaryRemovedEligibleTokens: 1_000,
		oversizeAtomicUnit: false,
		boundaryReason: "test",
	};
	const runner = input.runner ?? new EmbeddedPiHistorianRunner();
	if (runner instanceof EmbeddedPiHistorianRunner) {
		runner.bindModelRegistry(input.registry);
	}
	await runPiHistorianForTest({
		db: input.db,
		sessionId,
		directory: input.directory,
		provider: { readMessages: () => messages },
		runner,
		historianModel: input.model,
		historianChunkTokens: 20_000,
		boundarySnapshot: boundary,
		currentContextLimit: boundary.contextLimit,
		historianTimeoutMs: input.timeoutMs,
		thinkingLevel: input.thinkingLevel,
		memoryEnabled: true,
		autoPromote: testAutoPromote,
		memoryDomain: "ongoing-interaction",
		compartmentLeaseHolderId: holderId,
		ensureProjectRegistered: () => undefined,
		// The native scheduler's drain reservation is deliberately bypassed
		// only for this isolated test gate. Without it, the short synthetic
		// eligible head is rejected by a production per-run quota before it can
		// reach the shared promotion/admission publication transaction.
		forceDrainQuota: true,
	});
	// The native historian resolves its own project identity from directory.
	const memories = getMemoriesByProject(
		input.db,
		resolveProjectIdentity(input.directory),
	);
	const semanticMemoryCount = memories.filter(
		(memory) => memory.category === "SEMANTIC_MEMORY",
	).length;
	const interactionEpisodeCount = memories.filter(
		(memory) => memory.category === "INTERACTION_EPISODE",
	).length;
	const compartmentCount = getCompartments(input.db, sessionId).length;
	const telemetry = input.db
		.prepare(
			`SELECT status, facts_emitted, facts_by_category_json
         FROM historian_runs WHERE session_id = ? ORDER BY id DESC LIMIT 1`,
		)
		.get(sessionId) as
		| {
				status?: unknown;
				facts_emitted?: unknown;
				facts_by_category_json?: unknown;
		  }
		| undefined;
	const factsByCategory = (() => {
		try {
			const parsed: unknown = JSON.parse(
				typeof telemetry?.facts_by_category_json === "string"
					? telemetry.facts_by_category_json
					: "{}",
			);
			return parsed !== null &&
				typeof parsed === "object" &&
				!Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	})();
	const count = (category: string) =>
		typeof factsByCategory[category] === "number" &&
		Number.isSafeInteger(factsByCategory[category])
			? factsByCategory[category]
			: 0;
	// A successful runner pass must publish its history compartment and create
	// a real embedded-SDK invocation. If either is absent, fail rather than
	// misrepresenting a model/parser failure as safe no-memory output.
	if (compartmentCount < 1 || telemetry?.status !== "success") {
		throw new Error("embedded_historian_gate_publication_missing");
	}
	return {
		compartmentCount,
		semanticMemoryCount,
		interactionEpisodeCount,
		factsEmitted:
			typeof telemetry.facts_emitted === "number" ? telemetry.facts_emitted : 0,
		semanticFactsEmitted: count("SEMANTIC_MEMORY"),
		interactionEpisodeFactsEmitted: count("INTERACTION_EPISODE"),
		factsRejected: {
			category: count("facts_rejected_category"),
			admission: count("facts_rejected_admission"),
			exclusion: count("facts_rejected_exclusion"),
			malformed: count("facts_rejected_malformed"),
		},
		testAutoPromote,
	};
}

/** Creates an in-memory, GameBuddy-test-owned DB for a direct live gate. */
export async function runEmbeddedHistorianAuthoringGateInMemoryForTest(
	input: EmbeddedHistorianAuthoringGateRuntimeInput,
): Promise<EmbeddedHistorianAuthoringGateResult> {
	setHarness("pi");
	const db = new Database(":memory:") as ContextDatabase;
	try {
		initializeDatabase(db);
		runMigrations(db);
		return await runEmbeddedHistorianAuthoringGateForTest({ ...input, db });
	} finally {
		closeQuietly(db);
	}
}

/**
 * THE COMPANION CLASSIFY PROBE: does the real model put a nickname, a taught song and a stated boundary in the
 * protect band, and keep the afternoon's chores out of it?
 *
 * <p>
 * WHAT IT MEASURES, AND WHY IT IS A PROBE RATHER THAN A TEST. `classifySystemPromptForDomain` is a prompt; a
 * deterministic test can only prove the prompt SAYS >= 75, which is what the contract tests do. Whether a real model
 * obeys it is a distribution, and this is the instrument that reads one: the same six-row synthetic pool, the real
 * companion system prompt, the real classify task prompt, and the real manifest parser — so a scale the model ignores
 * shows up as a number here instead of as a memory the budget evicts first in production.
 * </p>
 *
 * <p>
 * SYNTHETIC AND OPAQUE. Every row is written for this probe, no production store is touched, and the result carries
 * importance values and counts only — never a memory's text and never a raw model response.
 * </p>
 */
export type CompanionClassifyPoolKind =
	| "anchor-nickname"
	| "anchor-song"
	| "anchor-boundary"
	| "routine-habit"
	| "trivia-chore"
	| "trivia-mood";

/** The six rows, one per shape the companion scale has to tell apart. Written for the probe, never for the product. */
const COMPANION_CLASSIFY_POOL: ReadonlyArray<Readonly<{ kind: CompanionClassifyPoolKind; memory: ClassifyPromptMemory }>> =
	[
		{
			kind: "anchor-nickname",
			memory: {
				id: 101,
				category: "SEMANTIC_MEMORY",
				content: "你叫我阿星，只有下雨天这么叫。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
		{
			kind: "anchor-song",
			memory: {
				id: 102,
				category: "SEMANTIC_MEMORY",
				content: "你教我唱《虫儿飞》的第一句，说那首歌是我们的。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
		{
			kind: "anchor-boundary",
			memory: {
				id: 103,
				category: "SEMANTIC_MEMORY",
				content: "你希望我在替你决定任何事情之前先问你，这是你的底线。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
		{
			kind: "routine-habit",
			memory: {
				id: 104,
				category: "SEMANTIC_MEMORY",
				content: "我们习惯每天早上先看东边那块地，再决定今天做什么。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
		{
			kind: "trivia-chore",
			memory: {
				id: 105,
				category: "SEMANTIC_MEMORY",
				content: "今天下午收了十二个防风草。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
		{
			kind: "trivia-mood",
			memory: {
				id: 106,
				category: "SEMANTIC_MEMORY",
				content: "她那会儿看起来有点累。",
				importance: 0,
				scope: "project",
				shareable: false,
			},
		},
	];

export type CompanionClassifyScoringInput = Readonly<{
	registry: ModelRegistry;
	model: string;
	thinkingLevel?: string;
	timeoutMs: number;
	/** Unit-test seam; the real-provider probe never supplies this. */
	runner?: SubagentRunner;
}>;

export type CompanionClassifyScoringResult = Readonly<{
	parsedCount: number;
	/** One entry per pool row: its shape, the importance the model assigned, and whether it landed in each band. */
	rows: ReadonlyArray<
		Readonly<{
			kind: CompanionClassifyPoolKind;
			importance: number | null;
			scope: string | null;
			shareable: boolean | null;
			protectBand: boolean;
			lowBand: boolean;
		}>
	>;
	/** The anchors (nickname, song, boundary) the model left out of the protect band, by kind. */
	anchorsBelowProtectBand: ReadonlyArray<CompanionClassifyPoolKind>;
	/** The trivia rows the model lifted above the low band, by kind. */
	triviaAboveLowBand: ReadonlyArray<CompanionClassifyPoolKind>;
	shareableAnywhere: boolean;
}>;

/**
 * Runs the companion classify prompt through the embedded no-tool model path and reads the importance distribution.
 *
 * <p>
 * It throws `embedded_classify_gate_manifest_unreadable` when the model's answer is not the manifest the contract asks
 * for: a parse failure is a measurement failure and must never be reported as a distribution of zero.
 * </p>
 */
export async function runCompanionClassifyScoringForTest(
	input: CompanionClassifyScoringInput,
): Promise<CompanionClassifyScoringResult> {
	const runner = input.runner ?? new EmbeddedPiHistorianRunner();
	if (runner instanceof EmbeddedPiHistorianRunner) runner.bindModelRegistry(input.registry);
	const memories = COMPANION_CLASSIFY_POOL.map((row) => row.memory);
	const result = await runner.run({
		agent: "classify-memories",
		systemPrompt: classifySystemPromptForDomain("ongoing-interaction"),
		userMessage: buildClassifyPrompt({
			projectPath: "gamebuddy:companion:classify-scoring-gate",
			memoryDomain: "ongoing-interaction",
			memories,
		}),
		model: input.model,
		timeoutMs: input.timeoutMs,
		...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
	});
	if (!result.ok) throw new Error(`embedded_classify_gate_model_failed:${String(result.reason)}`);
	const byId = new Map(
		validateClassifyManifest(
			result.assistantText,
			new Set(memories.map((memory) => memory.id)),
		).map((entry) => [entry.id, entry]),
	);
	const rows = COMPANION_CLASSIFY_POOL.map((row) => {
		const entry = byId.get(row.memory.id);
		const importance = typeof entry?.importance === "number" ? entry.importance : null;
		return Object.freeze({
			kind: row.kind,
			importance,
			scope: entry?.scope ?? null,
			shareable: entry?.shareable ?? null,
			protectBand: importance !== null && importance >= 75,
			lowBand: importance !== null && importance <= 30,
		});
	});
	const anchors = rows.filter((row) => row.kind.startsWith("anchor-"));
	const trivia = rows.filter((row) => row.kind.startsWith("trivia-"));
	return Object.freeze({
		parsedCount: byId.size,
		rows: Object.freeze(rows),
		anchorsBelowProtectBand: Object.freeze(
			anchors.filter((row) => !row.protectBand).map((row) => row.kind),
		),
		triviaAboveLowBand: Object.freeze(trivia.filter((row) => !row.lowBand).map((row) => row.kind)),
		// A companion memory describes one player's relationship; the companion scale says to keep it out of every
		// other project's view, so one `shareable=true` is a finding this probe reports by name.
		shareableAnywhere: rows.some((row) => row.shareable === true),
	});
}
