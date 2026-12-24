/**
 * Pi transform-time auto-search hint runner.
 *
 * This is the Pi-shaped counterpart to OpenCode's
 * `auto-search-runner.ts`: when a context event carries a new meaningful
 * user message, run the shared `unifiedSearch()` over the stripped user
 * prompt, build the shared vague-recall hint, and append that hint to the
 * latest user message. The hint is deliberately not inline retrieved data;
 * it nudges the agent to call `ctx_search` for full context if relevant.
 *
 * ## Per-turn decisions
 *
 * Pi can re-fire `pi.on("context", ...)` for the same user turn. Decisions
 * are persisted by session and entry ID, and concurrent callers share one
 * reader-worker search. Replaying a persisted hint restores the same bytes;
 * a timed-out or cold/unregistered turn stays skipped on later passes.
 * Session cleanup cancels pending work without deleting persisted decisions.
 *
 * ## Timeout
 *
 * The LLM-bound context path must not hang on embedding providers. We use
 * a 1-second search deadline and wait at most 200ms for an embedding before
 * using keyword results. Cancellation aborts the underlying embedding fetch.
 *
 * ## Mutation strategy
 *
 * The function returns an `AgentMessage[]`, but mutates only the targeted
 * latest user message in place. That keeps the standalone API easy for the
 * future integrator: callers can pass Pi's mutable event array and return
 * the same reference. We preserve Pi's existing user-content shape instead
 * of normalizing everything to arrays: string content gets a direct string
 * append; array content appends to the first text block or pushes a new
 * `TextContent` block if the user message is image-only. This avoids
 * changing legacy string messages into array messages solely because a hint
 * was added.
 *
 * ## Idempotency and augmentation stacking
 *
 * Before appending, we check whether the target message already contains
 * the exact hint or any `<ctx-search-hint>` block. Before searching, we
 * skip if raw user text already contains `<ctx-search-hint>` or
 * `<ctx-search-auto>`, matching OpenCode's stacked
 * augmentation guard (lines 106-115, 189-198). Prompt extraction strips
 * Magic Context markers and prior plugin blocks before embedding, matching
 * OpenCode lines 118-143.
 */

import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { getLastCompartmentEndMessage } from "@magic-context/core/features/magic-context/compartment-storage";
import {
	embedTextForProject,
	getProjectEmbeddingSnapshot,
} from "@magic-context/core/features/magic-context/memory/embedding";
import type { MemoryDomain } from "@magic-context/core/features/magic-context/memory/domain";
import { searchMemoriesFTS, recallMemoriesForSceneCues, recallReunionMemory, recallHighImportanceMemoryForCues, type MemoryCueRecall } from "@magic-context/core/features/magic-context/memory/storage-memory-fts";
import { getOngoingNotes, voiceNote, type Note } from "@magic-context/core/features/magic-context/storage-notes";
import { searchMessageCjkFts } from "@magic-context/core/features/magic-context/message-cjk-fts";
import { isUsableProjectIdentity } from "@magic-context/core/features/magic-context/memory/project-identity";
import type {
	UnifiedSearchOptions,
	UnifiedSearchResult,
} from "@magic-context/core/features/magic-context/search";
import {
	type AutoSearchHintDecision,
	type AutoSearchHintNoHintReason,
	getAutoSearchHintDecisions,
} from "@magic-context/core/features/magic-context/storage-meta-persisted";
import {
	clearAutoSearchTimeoutForSession,
	persistAutoSearchSkip,
	wasAutoSearchSkipped,
	withAutoSearchDeadline,
} from "@magic-context/core/hooks/magic-context/auto-search-deadline";
import {
	buildAutoSearchHint,
	selectAutoSearchResults,
} from "@magic-context/core/hooks/magic-context/auto-search-hint";
import {
	logDisabledAutoSearch,
	observeAutoSearch,
} from "@magic-context/core/hooks/magic-context/auto-search-observation";
import {
	AutoSearchBusyError,
	coalesceAutoSearchTurn,
	persistAutoSearchDecision,
	queueAutoSearchBackfill,
	queueAutoSearchRegistration,
	retryUnpublishedAutoSearchNoHint,
	searchAutoHint,
} from "@magic-context/core/hooks/magic-context/auto-search-worker-client";
import type { CavemanWordRules } from "@magic-context/core/hooks/magic-context/caveman";
import { hasMeaningfulUserText } from "@magic-context/core/hooks/magic-context/read-session-formatting";
import { getUnpublishedAutoSearchNoHint } from "@magic-context/core/shared/auto-search-lifecycle";
import { sessionLog } from "@magic-context/core/shared/logger";
import type { Database } from "@magic-context/core/shared/sqlite";
import {
	emitMemoryRecallObservation,
	getTurnRecallContext,
	type TurnRecallContext,
} from "./tavern-narrative-gate-marker";

/**
 * Pi's full AgentMessage union, sourced from the live SDK ContextEvent
 * payload. Using the SDK's type (instead of a re-declared structural alias)
 * keeps this module type-compatible with the rest of the Pi plugin without
 * a per-version maintenance burden — when pi-coding-agent's types shift,
 * we get build errors here at the import site instead of silent runtime
 * mismatches.
 */
export type AgentMessage = ContextEvent["messages"][number];

/**
 * Extract just the `user` variant of AgentMessage so internal helpers
 * can mutate `content` without re-narrowing on every call. Pi's user
 * message carries `string | (TextContent|ImageContent)[]` for content.
 */
type UserMessage = Extract<AgentMessage, { role: "user" }>;

export interface PiAutoSearchOptions {
	enabled: boolean;
	scoreThreshold: number;
	minPromptChars: number;
	projectPath: string;
	visibleMemoryIds?: Set<number> | null;
	memoryDomain?: MemoryDomain;
	/** Caveman word rules for hint fragments, from the user-level `language` setting. */
	wordRules?: CavemanWordRules;
	/** Structured turn metadata pushed by Host, avoiding regex parsing of localized prose. */
	recallContext?: TurnRecallContext;
}

const ONGOING_INLINE_MAX_MEMORIES = 3;
const ONGOING_INLINE_MAX_CHARS = 2400; // <= 600 estimated tokens at ~4 chars/token
const ONGOING_INLINE_MIN_CJK_CHARS = 4;
const ONGOING_INLINE_TRIVIAL_GREETING = /^(?:早|早安|早上好|晚安|好的?|嗯+|哦+|谢谢|去睡了|睡觉|hi|hello|ok)[！!。.~～\s]*$/iu;

function extractOngoingInteractionIntentText(rawPartsText: string): string {
	return stripNestedSystemReminders(rawPartsText)
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<world-state>[\s\S]*?<\/world-state>/gi, "")
		.replace(/<world-facts>[\s\S]*?<\/world-facts>/gi, "")
		.replace(/<execution-result>[\s\S]*?<\/execution-result>/gi, "")
		.replace(/<memory-recall>[\s\S]*?<\/memory-recall>/gi, "")
		.replace(/<ctx-search-hint>[\s\S]*?<\/ctx-search-hint>/gi, "")
		.replace(/<ctx-search-auto>[\s\S]*?<\/ctx-search-auto>/gi, "")
		.replace(/<instruction[^>]*>[\s\S]*?<\/instruction>/gi, "")
		.replace(/<\/?[a-zA-Z][^<>]*>/g, "")
		.replace(/§\d+§\s*/g, "")
		.replace(/(?:^|\s)玩家「[^」\n]{1,40}」(?:在游戏聊天里)?对你说[:：]\s*/gu, " ")
		.replace(/（你的话只有写在游戏聊天里，对方才听得到）/gu, "")
		.replace(/\s*\[(?:发话位置(?:\(tick \d+\))?\]\s*)?在 [^\]\n]+\]/gu, "")
		.replace(/\s*（(?:发话)?位置未测）/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

function searchPriorOngoingChatHistory(
	db: Database,
	projectPath: string,
	currentSessionId: string,
	intentText: string,
	limit: number,
): Array<{ id: number; category: string; content: string }> {
	if (limit <= 0) return [];
	let sessionRows: Array<{ session_id?: string }> = [];
	try {
		sessionRows = db
			.prepare(
				`SELECT DISTINCT sp.session_id
				   FROM session_projects sp
				  WHERE sp.project_path = ?
				    AND sp.session_id != ?
				    AND EXISTS (
				        SELECT 1
				          FROM message_history_cjk_fts cjk
				         WHERE cjk.session_id = sp.session_id
				    )
				  ORDER BY sp.updated_at DESC
				  LIMIT 6`,
			)
			.all(projectPath, currentSessionId) as Array<{ session_id?: string }>;
	} catch {
		return [];
	}
	const results: Array<{ id: number; category: string; content: string }> = [];
	const seen = new Set<string>();
	for (const row of sessionRows) {
		const priorSid = typeof row.session_id === "string" ? row.session_id : "";
		if (!priorSid) continue;
		const matches = searchMessageCjkFts({
			db,
			sessionId: priorSid,
			query: intentText,
			maxOrdinal: null,
			limit: limit * 2,
			dateRange: null,
			sessionFirst: false,
		});
		for (const hit of matches) {
			if (hit.role !== "user" && hit.role !== "assistant") continue;
			const cleaned = extractOngoingInteractionIntentText(hit.content);
			if (cleaned.length < 6 || cleaned === intentText || seen.has(cleaned)) {
				continue;
			}
			seen.add(cleaned);
			results.push({
				id: 100000 + Number(hit.messageOrdinal ?? 0),
				category: "PAST_CHAT",
				content: cleaned,
			});
			if (results.length >= limit) return results;
		}
	}
	return results;
}

function hasOngoingInteractionRecallIntent(intentText: string, minPromptChars: number): boolean {
	// A REUNION GREETING ASKS NOTHING ABOUT THE WORLD, however long it is. `早啊，昨晚睡得还行吗？` is eleven
	// characters and therefore cleared the length floor, so it used to be answered as a recall request and the
	// reunion lane below it was never reached (measured `multiplayer-loop-67c8dbb2`, 2026-12-07). Ownership of a
	// meeting passes to the scene, and then to the reunion.
	if (
		intentText.length === 0 ||
		ONGOING_INLINE_TRIVIAL_GREETING.test(intentText) ||
		isReunionGreeting(intentText) ||
		isGreetingSmallTalkStatement(intentText)
	) {
		return false;
	}
	const cjkCount = (intentText.match(/\p{Script=Han}/gu) ?? []).length;
	if (cjkCount >= ONGOING_INLINE_MIN_CJK_CHARS) return true;
	return intentText.length >= minPromptChars;
}

const SENSORY_NEGATION_CLAUSE_PATTERN = /(?:没(?:有)?|别|不要|不去|别去|算了|取消|不是|并非|勿)/u;
const ONGOING_NOTE_MAX_SURFACES_PER_SESSION = 4;

function stripNegatedClauses(text: string): string {
	const kept: string[] = [];
	for (const rawClause of text.split(/[,，。！？!?；;\n]+/u)) {
		const clause = rawClause.trim();
		if (clause.length === 0 || SENSORY_NEGATION_CLAUSE_PATTERN.test(clause)) continue;
		kept.push(clause);
	}
	return kept.join(" ");
}

function expandCueTermSynonyms(term: string, out: Set<string>): void {
	const trimmed = term.trim();
	if (trimmed.length === 0) return;
	out.add(trimmed);
	for (const [key, synonyms] of Object.entries(WEATHER_CUE_SYNONYMS)) {
		if (trimmed === key || (key.length >= 2 && trimmed.includes(key))) {
			out.add(key);
			for (const synonym of synonyms) out.add(synonym);
		}
	}
}

function sensoryRecallTermsFromDeliveredText(rawPartsText: string): readonly string[] {
	const terms = new Set<string>();
	for (const match of rawPartsText.matchAll(
		/<(?:world-state|world-facts)>([\s\S]*?)<\/(?:world-state|world-facts)>/giu,
	)) {
		const body = match[1] ?? "";
		const weather = /天气[：:]\s*([^\s；;，,。<>/\\"]{1,12})/u.exec(body);
		if (weather) {
			const value = weather[1].trim();
			if (value.length >= 2) expandCueTermSynonyms(value, terms);
		}
		const scene = /场景名词[：:]\s*([^\n<]+)/u.exec(body);
		if (scene) {
			for (const cue of scene[1].split("；")) {
				const trimmed = cue.trim();
				if (trimmed.length >= 2 && trimmed.length <= 24) terms.add(trimmed);
			}
		}
	}
	return [...terms];
}

const NOTE_MENTION_STOP_BIGRAMS = new Set([
	"我也",
	"也想",
	"下回",
	"上一",
	"一杯",
	"陪你",
	"一会",
	"会儿",
	"那张",
	"坐到",
]);

function noteMentionTokens(content: string): readonly string[] {
	const tokens = new Set<string>();
	for (const segment of content.split(/[^\p{Script=Han}]+/u)) {
		for (let index = 0; index + 1 < segment.length; index += 1) {
			const bigram = segment.slice(index, index + 2);
			if (!NOTE_MENTION_STOP_BIGRAMS.has(bigram)) tokens.add(bigram);
		}
	}
	return [...tokens];
}

function assistantSpokenTextAfterIndex(
	messages: readonly AgentMessage[],
	afterIndex: number,
): string {
	const parts: string[] = [];
	const start = Math.max(0, afterIndex + 1);
	for (let index = start; index < messages.length; index += 1) {
		const candidate = messages[index] as { role?: unknown; content?: unknown } | undefined;
		if (candidate?.role !== "assistant" || !Array.isArray(candidate.content)) continue;
		for (const part of candidate.content as Array<{
			type?: unknown;
			text?: unknown;
			name?: unknown;
			arguments?: unknown;
		}>) {
			if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
			else if (
				part?.type === "toolCall" &&
				part.name === "stardew_say" &&
				part.arguments !== undefined &&
				part.arguments !== null
			) {
				const rawArgs =
					typeof part.arguments === "string"
						? part.arguments
						: (part.arguments as { text?: unknown }).text;
				if (typeof rawArgs === "string" && rawArgs.length > 0) parts.push(rawArgs);
			}
		}
	}
	return parts.join("\n");
}

function userSensoryText(message: AgentMessage): string {
	const candidate = message as { role?: unknown; content?: unknown };
	if (candidate?.role !== "user") return "";
	if (typeof candidate.content === "string") return candidate.content;
	if (!Array.isArray(candidate.content)) return "";
	return (candidate.content as Array<{ type?: unknown; text?: unknown }>)
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

function sensoryRecallSourceText(messages: readonly AgentMessage[], currentRawText: string): string {
	if (sensoryRecallTermsFromDeliveredText(currentRawText).length > 0) return currentRawText;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const text = userSensoryText(messages[index]);
		if (sensoryRecallTermsFromDeliveredText(text).length > 0) return text;
	}
	return currentRawText;
}

function noteWasSpokenToPlayer(
	note: Note,
	messages: readonly AgentMessage[],
	wasSurfacedInSession: boolean,
	firstSurfacedIndex: number | undefined,
): boolean {
	if (!wasSurfacedInSession) return false;
	const spoken = assistantSpokenTextAfterIndex(
		messages,
		firstSurfacedIndex ?? -1,
	).toLowerCase();
	if (spoken.length === 0) return false;
	const tokens = noteMentionTokens(note.content);
	if (tokens.length === 0) return false;
	const threshold =
		tokens.length <= 2 ? tokens.length : note.ongoingKind === "aftermath" ? 3 : 2;
	let hits = 0;
	for (const token of tokens) {
		if (spoken.includes(token.toLowerCase())) {
			hits += 1;
			if (hits >= threshold) return true;
		}
	}
	return false;
}

interface SessionOngoingSurfaceState {
	surfacedIds: Set<number>;
	firstSurfacedIndexByNoteId: Map<number, number>;
	cappedIds: Set<number>;
}

function buildMessageIndexById(
	messages: readonly AgentMessage[],
	effectiveEntryIds?: readonly (string | undefined)[] | null,
	entryIdByRef?: ReadonlyMap<object, string> | null,
): Map<string, number> {
	const indexById = new Map<string, number>();
	for (let index = 0; index < messages.length; index += 1) {
		const msg = messages[index];
		const id =
			entryIdByRef?.get(msg as object) ??
			effectiveEntryIds?.[index] ??
			((msg as { id?: unknown }).id as string | undefined);
		if (typeof id === "string" && id.length > 0 && !indexById.has(id)) {
			indexById.set(id, index);
		}
	}
	return indexById;
}

function collectSessionOngoingSurfaceState(
	db: Database,
	sessionId: string,
	messages: readonly AgentMessage[],
	effectiveEntryIds?: readonly (string | undefined)[] | null,
	entryIdByRef?: ReadonlyMap<object, string> | null,
): SessionOngoingSurfaceState {
	const surfacedIds = new Set<number>();
	const firstSurfacedIndexByNoteId = new Map<number, number>();
	const surfaceCountByNoteId = new Map<number, number>();
	const messageIndexById = buildMessageIndexById(messages, effectiveEntryIds, entryIdByRef);
	const decisions = getAutoSearchHintDecisions(db, sessionId);

	for (const decision of decisions) {
		if (decision.decision !== "hint" || typeof decision.text !== "string") continue;
		const msgIdx = messageIndexById.get(decision.messageId);
		const seenInDecision = new Set<number>();
		for (const match of decision.text.matchAll(/#(\d+)\s+\(ONGOING_NOTE\)/gu)) {
			const id = Number.parseInt(match[1] ?? "", 10);
			if (!Number.isSafeInteger(id) || seenInDecision.has(id)) continue;
			seenInDecision.add(id);
			surfacedIds.add(id);
			surfaceCountByNoteId.set(id, (surfaceCountByNoteId.get(id) ?? 0) + 1);
			if (msgIdx !== undefined && !firstSurfacedIndexByNoteId.has(id)) {
				firstSurfacedIndexByNoteId.set(id, msgIdx);
			}
		}
	}

	for (let index = 0; index < messages.length; index += 1) {
		const text = userSensoryText(messages[index]!);
		if (!text.includes("(ONGOING_NOTE)")) continue;
		for (const match of text.matchAll(/#(\d+)\s+\(ONGOING_NOTE\)/gu)) {
			const id = Number.parseInt(match[1] ?? "", 10);
			if (!Number.isSafeInteger(id)) continue;
			surfacedIds.add(id);
			if (!firstSurfacedIndexByNoteId.has(id)) {
				firstSurfacedIndexByNoteId.set(id, index);
			}
		}
	}

	const cappedIds = new Set<number>();
	for (const [id, count] of surfaceCountByNoteId) {
		if (count >= ONGOING_NOTE_MAX_SURFACES_PER_SESSION) {
			cappedIds.add(id);
		}
	}
	return { surfacedIds, firstSurfacedIndexByNoteId, cappedIds };
}

function collectUnvoicedOngoingNotesForSave(args: {
	db: Database;
	sessionId: string;
	projectPath: string;
	messages: readonly AgentMessage[];
	surfaceState?: SessionOngoingSurfaceState;
}): Note[] {
	const activeSaveId = process.env.GAMEBUDDY_SAVE_ID?.trim() || null;
	const active = getOngoingNotes(args.db, args.projectPath, {}).filter(
		(note) => note.voicedSessionId !== args.sessionId,
	);
	const surfaceState =
		args.surfaceState ?? collectSessionOngoingSurfaceState(args.db, args.sessionId, args.messages);
	const mentioned = new Set<number>();
	for (const note of active) {
		if (
			noteWasSpokenToPlayer(
				note,
				args.messages,
				surfaceState.surfacedIds.has(note.id),
				surfaceState.firstSurfacedIndexByNoteId.get(note.id),
			)
		) {
			mentioned.add(note.id);
			voiceNote(args.db, note.id, { projectPath: args.projectPath, sessionId: args.sessionId });
		}
	}
	let unvoiced: Note[];
	if (activeSaveId !== null) {
		unvoiced = active.filter((note) => note.saveId === null || note.saveId === activeSaveId);
	} else {
		const saves = new Set(active.map((note) => note.saveId).filter((save): save is string => save !== null));
		if (saves.size > 1) return [];
		const onlySave = [...saves][0] ?? null;
		unvoiced = active.filter((note) => note.saveId === null || note.saveId === onlySave);
	}
	return unvoiced.filter((note) => !mentioned.has(note.id) && !surfaceState.cappedIds.has(note.id));
}

function pickFallbackUnvoicedOngoingNote(notes: readonly Note[], excludeIds: ReadonlySet<number>): Note | undefined {
	const candidates = notes.filter(
		(note) =>
			!excludeIds.has(note.id) &&
			note.surfaceCondition === null &&
			(note.ongoingKind === "aftermath" || note.ongoingKind === "personal_thought"),
	);
	return (
		candidates.find((note) => note.ongoingKind === "aftermath") ??
		candidates.find((note) => note.ongoingKind === "personal_thought")
	);
}

function cjkNgrams(text: string, size: number): Set<string> {
	const chars = [...text].filter((ch) => /\p{Script=Han}/u.test(ch));
	const ngrams = new Set<string>();
	for (let i = 0; i + size <= chars.length; i += 1) {
		ngrams.add(chars.slice(i, i + size).join(""));
	}
	return ngrams;
}

function cjkOverlapDice(a: string, b: string): number {
	const bigramsA = cjkNgrams(a, 2);
	const bigramsB = cjkNgrams(b, 2);
	if (bigramsA.size === 0 || bigramsB.size === 0) return 0;
	let biOverlap = 0;
	for (const gram of bigramsA) {
		if (bigramsB.has(gram)) biOverlap += 1;
	}
	const biDice = (2 * biOverlap) / (bigramsA.size + bigramsB.size);
	const triA = cjkNgrams(a, 3);
	const triB = cjkNgrams(b, 3);
	if (triA.size === 0 || triB.size === 0) return biDice;
	let triOverlap = 0;
	for (const gram of triA) {
		if (triB.has(gram)) triOverlap += 1;
	}
	const triDice = (2 * triOverlap) / (triA.size + triB.size);
	return Math.max(biDice, triDice);
}

function cosineSimilarityVectors(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i += 1) {
		dot += a[i]! * b[i]!;
		normA += a[i]! * a[i]!;
		normB += b[i]! * b[i]!;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom > 0 ? dot / denom : 0;
}

function extractPlayerCueTerms(playerText: string): readonly string[] {
	const clean = stripNegatedClauses(playerText).trim();
	if (clean.length === 0) return [];
	const terms = new Set<string>();
	for (const token of clean.split(/[\s,，。！？!?；;：:]+/u)) {
		const trimmed = token.trim();
		if (trimmed.length >= 2) expandCueTermSynonyms(trimmed, terms);
	}
	return [...terms];
}

function cueListFromNote(note: Note): string[] {
	if (typeof note.surfaceCondition !== "string" || note.surfaceCondition.trim().length === 0) return [];
	return note.surfaceCondition
		.split(/[,，;；\s]+/u)
		.map((token) => token.trim().toLowerCase())
		.filter((token) => token.length >= 2);
}

function scoreSensoryNoteLexicalMatch(
	note: Note,
	envTerms: readonly string[],
	playerTerms: readonly string[],
): number {
	const cues = cueListFromNote(note);
	if (cues.length > 0) {
		let bestScore = 0;
		for (const rawTerm of envTerms) {
			const term = rawTerm.trim().toLowerCase();
			if (term.length < 2) continue;
			for (const cue of cues) {
				if (cue === term) bestScore = Math.max(bestScore, 1.0);
				else if (cue.includes(term) || term.includes(cue)) bestScore = Math.max(bestScore, 0.9);
				else {
					const dice = cjkOverlapDice(cue, term);
					if (dice >= 0.5) bestScore = Math.max(bestScore, dice);
				}
			}
		}
		for (const rawTerm of playerTerms) {
			const term = rawTerm.trim().toLowerCase();
			if (term.length < 2) continue;
			for (const cue of cues) {
				if (cue === term) bestScore = Math.max(bestScore, 0.72);
				else if (cue.includes(term) || (term.length >= 4 && term.includes(cue))) {
					bestScore = Math.max(bestScore, 0.65);
				} else {
					const dice = cjkOverlapDice(cue, term);
					if (dice >= 0.65) bestScore = Math.max(bestScore, dice * 0.75);
				}
			}
		}
		return bestScore;
	}
	const content = note.content.toLowerCase();
	for (const term of envTerms) {
		const normalized = term.trim().toLowerCase();
		if (normalized.length >= 2 && content.includes(normalized)) return 0.75;
	}
	return 0;
}

function ongoingNoteMatchesSensoryTerms(note: Note, terms: readonly string[]): boolean {
	return scoreSensoryNoteLexicalMatch(note, terms, []) > 0;
}

const SENSORY_EMBED_COSINE_ENV_MIN = 0.62;
const SENSORY_EMBED_COSINE_PLAYER_MIN = 0.78;
const SENSORY_EMBED_TIMEOUT_MS = 180;

async function recallUnvoicedOngoingNotesForSensoryText(args: {
	db: Database;
	sessionId: string;
	projectPath: string;
	rawText: string;
	messages: readonly AgentMessage[];
	envTerms?: readonly string[];
	playerTerms?: readonly string[];
	cleanPlayerText?: string;
	unvoicedPool?: readonly Note[];
	signal?: AbortSignal;
}): Promise<Note[]> {
	const unvoiced = args.unvoicedPool ?? collectUnvoicedOngoingNotesForSave(args);
	if (unvoiced.length === 0) return [];
	const fallbackTerms = sensoryRecallTermsFromDeliveredText(
		sensoryRecallSourceText(args.messages, args.rawText),
	);
	const rawEnvTerms = args.envTerms !== undefined ? args.envTerms : fallbackTerms;
	const expandedEnv = new Set<string>();
	for (const term of rawEnvTerms) {
		if (term.trim().length >= 2) expandCueTermSynonyms(term, expandedEnv);
	}
	const envTerms = [...expandedEnv];
	const playerTerms = args.playerTerms ?? [];
	const cleanPlayerText = (args.cleanPlayerText ?? "").trim();

	if (envTerms.length === 0 && playerTerms.length === 0) return [];

	const lexicalScored = unvoiced
		.map((note) => ({ note, score: scoreSensoryNoteLexicalMatch(note, envTerms, playerTerms) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score);
	if (lexicalScored.length > 0) return [lexicalScored[0]!.note];

	const conditioned = unvoiced.filter(
		(note) => typeof note.surfaceCondition === "string" && note.surfaceCondition.trim().length > 0,
	);
	if (conditioned.length === 0) return [];

	const withTimeout = <T>(promise: Promise<T>): Promise<T | null> =>
		Promise.race([
			promise.catch(() => null),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), SENSORY_EMBED_TIMEOUT_MS)),
		]);

	const envQuery = envTerms.join(" ").trim();
	const envEmbed =
		envQuery.length >= 2
			? await withTimeout(embedTextForProject(args.projectPath, envQuery, args.signal, "query"))
			: null;
	const playerEmbed =
		cleanPlayerText.length >= 2
			? await withTimeout(embedTextForProject(args.projectPath, cleanPlayerText, args.signal, "query"))
			: null;
	if (
		(!envEmbed || envEmbed.vector.length === 0) &&
		(!playerEmbed || playerEmbed.vector.length === 0)
	) {
		return [];
	}

	let best: { note: Note; score: number } | undefined;
	for (const note of conditioned.slice(-6)) {
		let cueVector: Float32Array | null =
			Array.isArray(note.surfaceConditionEmbedding) && note.surfaceConditionEmbedding.length > 0
				? new Float32Array(note.surfaceConditionEmbedding)
				: null;
		if (cueVector === null) {
			const cueText = note.surfaceCondition!.replace(/[,，;；]+/gu, " ").trim();
			const cueEmbed = await withTimeout(
				embedTextForProject(args.projectPath, cueText, args.signal, "query"),
			);
			if (cueEmbed && cueEmbed.vector.length > 0) cueVector = cueEmbed.vector;
		}
		if (cueVector === null || cueVector.length === 0) continue;

		let noteScore = 0;
		if (envEmbed && envEmbed.vector.length === cueVector.length) {
			const cosEnv = cosineSimilarityVectors(envEmbed.vector, cueVector);
			if (cosEnv >= SENSORY_EMBED_COSINE_ENV_MIN) noteScore = Math.max(noteScore, cosEnv);
		}
		if (playerEmbed && playerEmbed.vector.length === cueVector.length) {
			const cosPlayer = cosineSimilarityVectors(playerEmbed.vector, cueVector);
			if (cosPlayer >= SENSORY_EMBED_COSINE_PLAYER_MIN) {
				noteScore = Math.max(noteScore, cosPlayer * 0.85);
			}
		}
		if (noteScore > 0 && (best === undefined || noteScore > best.score)) {
			best = { note, score: noteScore };
		}
	}
	return best ? [best.note] : [];
}

function ongoingSensoryNoteHits(notes: readonly Note[]): readonly { id: number; category: string; content: string }[] {
	return notes.map((note) => ({
		id: note.id,
		category: "ONGOING_NOTE",
		content: `${note.content}（心里正惦记着这件小事，眼前景致正对上：这回合只要开口说话，就先自然带出这半句，再聊别的，别只报任务进度；不用照念原句。若不发言，留到下次）`,
	}));
}

function buildOngoingInlineRecallBlock(
	memories: readonly { id: number; category: string; content: string }[],
): string {
	const lines: string[] = [];
	let chars = 0;
	for (const memory of memories) {
		if (lines.length >= ONGOING_INLINE_MAX_MEMORIES) break;
		const line = `- #${memory.id} (${memory.category}): ${memory.content.replace(/\s+/g, " ").trim()}`;
		if (lines.length > 0 && chars + line.length > ONGOING_INLINE_MAX_CHARS) break;
		lines.push(line);
		chars += line.length + 1;
	}
	if (lines.length === 0) return "";
	return `<memory-recall>\n${lines.join("\n")}\n</memory-recall>`;
}

const WEATHER_CUE_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
	雨天: ["下雨", "下小雨", "小雨", "大雨", "落雨", "淋雨"],
	下雨: ["雨天", "下小雨", "小雨", "大雨", "落雨"],
	下小雨: ["下雨", "雨天", "小雨", "落雨"],
	小雨: ["下雨", "雨天", "下小雨", "落雨"],
	大雨: ["下雨", "雨天", "暴雨", "落雨"],
	暴雨: ["下雨", "雨天", "大雨"],
	雷雨: ["打雷", "下雨", "雨天"],
	绿雨: ["下雨", "雨天"],
	雪天: ["下雪"],
	下雪: ["雪天"],
	晴天: ["放晴"],
};

function isCompanionBusyInDeliveredText(rawText: string): boolean {
	return /(?:^|[；\n])\s*身体:\s*(?:推进程序|执行中|忙)|(?:^|[;\n])\s*body:\s*(?:advancing|running|busy)\b/u.test(
		rawText,
	);
}

function isNonLaborCompanionHold(rawText: string): boolean {
	return (
		/(?:^|[；;\n])\s*身体[:：]\s*忙\s*·\s*持有[:：]\s*(?:modal|event)(?:\/[^\s·；;]*)?/u.test(
			rawText,
		) ||
		/(?:^|[;\n])\s*body:\s*busy\s*·\s*held by:\s*(?:modal|event)(?:\/[^\s·;]*)?/u.test(
			rawText,
		)
	);
}

const SALIENT_RECALL_CUE_PATTERN =
	/(?:体力|力竭|exhausted|low stamina|作物|crops|乌鸦|crow|帽|衣|裤|裙|鞋|靴|穿戴|装扮|换装|服装|outfit|hat|shirt|pants|skirt|boots)/iu;

function hasSalientRecallEdge(
	turnContext: TurnRecallContext | undefined,
	rawText: string,
): boolean {
	if (turnContext !== undefined) {
		if (
			turnContext.triggers.some(
				(trigger) =>
					trigger === "partner_presence_edge" ||
					trigger === "companion_arrival" ||
					trigger === "day_started",
			)
		) {
			return true;
		}
		if (turnContext.cues.some((cue) => SALIENT_RECALL_CUE_PATTERN.test(cue))) {
			return true;
		}
	}
	if (/(?:昨天地里少了|crop_field_ledger|作物减损)/u.test(rawText)) {
		return true;
	}
	if (detectWorldDriveTurnKind(rawText) === "partner_presence_edge") {
		return true;
	}
	if (detectWorldArrivalOrDayCueTurn(rawText) !== null) {
		return true;
	}
	for (const line of rawText.split("\n")) {
		if (/同伴动态/u.test(line) && SALIENT_RECALL_CUE_PATTERN.test(line)) {
			return true;
		}
	}
	return false;
}

function expandWeatherRawText(rawText: string): string {
	const extras: string[] = [];
	for (const match of rawText.matchAll(/天气[:：]\s*([^\s；;\n<]+)/gu)) {
		const token = match[1]?.trim() ?? "";
		for (const synonym of WEATHER_CUE_SYNONYMS[token] ?? []) {
			if (!rawText.includes(synonym)) extras.push(synonym);
		}
	}
	if (extras.length === 0) return rawText;
	return `${rawText}\n${extras.join(" ")}`;
}

function extractWeatherCues(rawText: string): string[] {
	const cues: string[] = [];
	const seen = new Set<string>();
	const add = (token: string): void => {
		const clean = token.trim();
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			cues.push(clean);
		}
	};
	for (const match of rawText.matchAll(/天气[:：]\s*([^\s；;\n<()（）]+)/gu)) {
		const token = match[1]?.trim() ?? "";
		if (!token || token === "未知") continue;
		add(token);
		for (const synonym of WEATHER_CUE_SYNONYMS[token] ?? []) add(synonym);
	}
	return cues;
}

function extractWeatherAndLocationCues(rawText: string): string[] {
	const cues = extractWeatherCues(rawText);
	const seen = new Set<string>(cues);
	for (const match of rawText.matchAll(/位置[:：]\s*([^\s；;\n<()（）]+)/gu)) {
		const place = match[1]?.trim() ?? "";
		if (place && place !== "未知" && !seen.has(place)) {
			seen.add(place);
			cues.push(place);
		}
	}
	return cues;
}

function detectWorldArrivalOrDayCueTurn(rawText: string): string | null {
	const worldFactsMatch = rawText.match(/<world-facts>([\s\S]*?)<\/world-facts>/u);
	const scope = worldFactsMatch?.[1] ?? "";
	if (!scope) return null;
	if (/新的一天/u.test(scope)) return "day_started";
	if (REUNION_ARRIVAL_FACT.test(scope) || /刚来到/u.test(scope)) return "companion_arrival";
	return null;
}

function mergeUniqueRecallCues(...groups: readonly (readonly string[])[]): string[] {
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const group of groups) {
		for (const cue of group) {
			const clean = cue.trim();
			if (clean && !seen.has(clean)) {
				seen.add(clean);
				merged.push(clean);
			}
		}
	}
	return merged;
}

// --- scene cues -------------------------------------------------------------------------------------------------

/**
 * THE HOST'S MACHINE LINE INSIDE `<world-state>`, AND THE ONE THING THIS FILE READS OUT OF IT.
 *
 * <p>
 * The producer is `host/src/fact-brief.ts` (`SCENE_CUE_HEAD`), which renders the scene's nouns as the block's LAST line:
 * `场景名词：草莓；空小桶`. This file never reads the prose above that line - a scene's nouns are a list a machine may index,
 * and the paragraph beside it is a report written for the model.
 * </p>
 *
 * <p>
 * THE SPELLING IS COPIED BECAUSE THE BOUNDARY IS A PROCESS BOUNDARY. The vendored plugin cannot import the Host's constant,
 * so the two spellings are pinned by a suite on each side: the Host's `scene_cues` test asserts this file's declaration
 * still matches `SCENE_CUE_HEAD`, and `auto-search-pi.test.ts` asserts that this section contains no game noun at all.
 * </p>
 */
const SCENE_CUE_HEAD = "场景名词：";
const SCENE_CUE_SEPARATOR = "；";
/** `worldStateHeader`'s own word for `ageTurns === 0`. A re-stated reading says `本轮无新观察` and recalls nothing. */
const SCENE_CUE_FRESH_HEADER = "刚刚更新";
const SCENE_CUE_MAX_MEMORIES = 2;
/** The whole rendered block, tags included. */
const SCENE_CUE_MAX_CHARS = 400;
const SCENE_CUE_RECALL_OPEN = "<memory-recall>\n";
const SCENE_CUE_RECALL_CLOSE = "\n</memory-recall>";
/**
 * A cue the pool answers this often names no scene: half the pool already says it, so it cannot tell one scene from another.
 *
 * <p>
 * THE THRESHOLD IS A SHARE AND NOT A WORD. `design/architecture/tacit-cooperation-and-scene-memory-recall.md` §2.2 refuses a
 * per-game noun list here, so what makes `工作台` and `地面` background is the pool's own answer to "how much of what I
 * remember says this", measured by `recallMemoriesForSceneCues`.
 * </p>
 *
 * <p>
 * WHAT A TINY POOL DOES, SAID OUT LOUD. One or two memories have no background to measure: a noun they hold is in all of
 * them, so its ratio is `1` and this gate refuses it, and the lane stays silent until the pool is large enough for the
 * question to mean anything. That is the honest reading of statistics over two rows, and it is where a refusal is the right
 * answer - a wrong recall is the failure this lane exists to prevent.
 * </p>
 */
const SCENE_CUE_GENERIC_DOCUMENT_RATIO = 0.5;
/**
 * And a surviving cue's memory must actually be ABOUT it: `rank / termCount >= idf * saturation` is FTS5's own term weight.
 *
 * <p>
 * BM25 sums over the query's terms and multiplies each one's IDF by a saturation factor in `(0, k1 + 1]` that falls as the
 * field grows, so dividing by the cue's term count and by IDF leaves that factor alone - `1` for a document of average
 * length that says the noun once. The bar makes the score comparable between stores instead of to a constant that a corpus
 * size decides, and it is what refuses the memory that mentions the noun once inside a wall of other text: a scene is
 * something a memory is about, not a word it contains.
 * </p>
 */
const SCENE_CUE_MIN_BM25_SATURATION = 0.5;
/** One recalled memory's category, as this lane reads it: the declared population is the only thing it may be. */
type SceneCueMemoryCategory = MemoryCueRecall["memory"]["category"];
/**
 * THE ONE MEMORY CATEGORY A SCENE MAY ROUSE: an execution habit, and nothing else.
 *
 * <p>
 * A DECLARED POPULATION RATHER THAN AN INLINE COMPARISON, so a category the pool grows later does not silently join the
 * scene-recall population - it has to be named here, with the reading it is rendered as.
 * </p>
 *
 * <p>
 * WHY ONLY THIS ONE. §2.3 splits memories by what wakes them, and the scene is only ever the trigger for category A. A
 * measured run's pool (`multiplayer-loop-b0df17fa`, three rows) holds two `INTERACTION_EPISODE` one-time agreements - "the
 * mossy tree stays where it is until we look at it together", "ask at the smithy on your way past". Walking past that tree
 * would rouse the anecdote every time, which is the over-speaking §2.3 forbids: an open thread belongs to `notes` with its
 * `voiced_in_session` state, and a background fact is only recalled by the player's own words.
 * </p>
 */
const SCENE_CUE_RECALL_CATEGORIES: ReadonlySet<SceneCueMemoryCategory> =
	new Set<SceneCueMemoryCategory>(["SEMANTIC_MEMORY"]);
/**
 * WHAT AN EXECUTION-HABIT MEMORY IS READ AS.
 *
 * <p>
 * A preference the player stated once - "草莓留着进小桶，别直接卖" - is a standing arrangement, not a task: the whole point
 * of §2.1 is that she does not spend the next morning asking whether it still holds. The `SEMANTIC_MEMORY` population above
 * is the only thing this breed renders, so the direction is not conditional on the category - one gate decides both.
 * </p>
 */
const SCENE_CUE_BEHAVIOUR_DIRECTION =
	"（默契喜好：现场正好允许时安静照做，不必每次把这条规矩说出来，也不必先问要不要做）";

/**
 * EVERY REASON THE SCENE-CUE LANE CAN DECIDE NOT TO INJECT: the union a trace reads instead of silence.
 *
 * <p>
 * A branch that only reports its successes makes "the habit does not exist" and "the gate stopped it" the same reading. A
 * measured run's trace had no recall span at all and nothing said why, so the names below are the gates, in the order they
 * run: the frame, then the delta, then the pool.
 * </p>
 */
type SceneCueSkipReason =
	| "no_cues"
	| "reading_stale"
	| "receipt_turn"
	| "cues_unchanged"
	| "no_hit"
	| "not_a_habit"
	| "generic_cue"
	| "below_threshold"
	| "already_visible";

/**
 * Which refusal a trace should hear about when several apply: the strongest statement about the pool first.
 *
 * "The scene's word is background" outranks "the memory is not about the noun", which outranks "the memory has something
 * and it is not a habit", which outranks "she already has it in front of her". One reason is named per turn rather than a
 * set, so a reader can group by it. A generic word is what §2.2 asks to be refused first, and it is refused for every row
 * the cue matched, habit or not.
 */
const SCENE_CUE_REFUSAL_PRIORITY: readonly SceneCueSkipReason[] = Object.freeze([
	"generic_cue",
	"below_threshold",
	"not_a_habit",
	"already_visible",
]);

/**
 * The no-hint reason the persisted decision records for each skip.
 *
 * A NARROWER UNION WE DO NOT OWN (`AutoSearchHintNoHintReason`), so each skip is filed under the member that says the same
 * thing about the TURN: a reading that is stale or a receipt turn had no recall text to search, and every other skip
 * searched and found nothing to inject. Declared as an exhaustive record so a reason added above is a compile error here.
 */
const SCENE_CUE_NO_HINT_REASONS: Readonly<Record<SceneCueSkipReason, AutoSearchHintNoHintReason>> = Object.freeze({
	no_cues: "empty",
	reading_stale: "too-short",
	receipt_turn: "too-short",
	cues_unchanged: "empty",
	no_hit: "empty",
	not_a_habit: "empty",
	generic_cue: "empty",
	below_threshold: "empty",
	already_visible: "empty",
});

/** The last scene line each session was served or refused, so a frame that changed nothing recalls nothing. */
const sceneCueFrames = new Map<string, string>();

/** One delivered frame's scene cues: the parsed nouns, and the set identity the per-session delta is keyed on. */
type SceneCueFrame = Readonly<{ cues: readonly string[]; key: string }>;

/** What one delivered turn's `<world-state>` said about the scene, or which gate refused it. */
type SceneCueReading =
	| Readonly<{ kind: "frame"; frame: SceneCueFrame }>
	| Readonly<{ kind: "skipped"; reason: SceneCueSkipReason }>;

/** What the scene-cue lane decided: the payload to append, or the named reason it has none. */
type SceneCueOutcome =
	| Readonly<{ kind: "skipped"; reason: SceneCueSkipReason }>
	| Readonly<{ kind: "recall"; payload: string; memories: number }>;

/**
 * The cues one delivered user message carries, or the gate that refused this turn as a scene-cue frame.
 *
 * <p>
 * FOUR STRUCTURAL REFUSALS, IN THE ORDER THEY ARE ASKED, AND NO TIMER (§2.2's "帧间增量与轮次门控"):
 * </p>
 *
 * <ul>
 *   <li>a mechanical receipt turn - an `<execution-result>` whose reading is not this turn's - which is a call's settlement
 *       and nothing else; the WP-C rule keeps every inline recall out of that turn;</li>
 *   <li>no `<world-state>` at all - a steer states no reading, so there is no scene;</li>
 *   <li>a reading that is not this turn's - `刚刚更新` is the producer's own word for `ageTurns === 0`, and a re-stated
 *       reading is the frame the model has already seen;</li>
 *   <li>a fresh reading that names no cue - the gap has drained, which is the state the design wants to end in.</li>
 * </ul>
 *
 * <p>
 * WHY `<world-facts>` IS NOT ONE OF THEM. It is how the host states world progression - `新的一天：第 2 天`, `又过了一个时辰` -
 * and the day-two wake this whole design exists for arrives there. Refusing every turn that carried one refused the wake
 * itself: measured 2026-12-06, `day_started` plus a fresh `场景名词：草莓；小桶` was filed as `receipt_turn` and the habit was
 * never roused. A world fact is the world moving, not the answer to a call, and the two blocks say which is which without
 * anybody reading their prose.
 * </p>
 */
function readSceneCueFrame(rawText: string, turnContext?: TurnRecallContext): SceneCueReading {
	if (turnContext?.sceneFresh !== undefined && turnContext?.sceneCues !== undefined) {
		if (rawText.includes("<execution-result>") && !turnContext.sceneFresh) {
			return { kind: "skipped", reason: "receipt_turn" };
		}
		if (!turnContext.sceneFresh) return { kind: "skipped", reason: "reading_stale" };
		const cues = mergeUniqueRecallCues(turnContext.sceneCues, turnContext.weatherCues ?? []);
		return {
			kind: "frame",
			frame: Object.freeze({
				cues,
				key: cues.join(SCENE_CUE_SEPARATOR),
			}),
		};
	}
	const block = /<world-state>([\s\S]*?)<\/world-state>/iu.exec(rawText);
	const lines = block === null ? [] : (block[1] ?? "").trim().split("\n").map((line) => line.trim());
	// `刚刚更新` is the producer's own word for `ageTurns === 0`: the reading beside this turn was taken for it.
	const fresh = block !== null && (lines[0] ?? "").includes(SCENE_CUE_FRESH_HEADER);
	// THE RECEIPT GATE ASKS ABOUT THE ANSWER TO A CALL, NOT ABOUT THE WORLD.
	//
	// `<execution-result>` is the host's block for the settlement of one of HER calls, and a settlement whose reading is not
	// this turn's is that settlement and nothing else - the mechanical turn WP-C keeps every inline recall out of. A settlement
	// that DOES come with a fresh reading is the frame in which the world moved under her, and on that turn the scene is the
	// point: harvesting is how the cue exists (the machine publishes a load slot only once she holds something to load), so
	// refusing the turn after the harvest refused the habit at exactly the moment it became actionable.
	if (rawText.includes("<execution-result>") && !fresh) return { kind: "skipped", reason: "receipt_turn" };
	if (block === null) return { kind: "skipped", reason: "no_cues" };
	if (!fresh) return { kind: "skipped", reason: "reading_stale" };
	const line = lines.find((entry) => entry.startsWith(SCENE_CUE_HEAD));
	const cues =
		line === undefined
			? []
			: mergeUniqueRecallCues(
					line
						.slice(SCENE_CUE_HEAD.length)
						.split(SCENE_CUE_SEPARATOR)
						.map((cue) => cue.trim())
						.filter((cue) => cue.length > 0),
					extractWeatherCues(lines.join("\n")),
				);
	return { kind: "frame", frame: Object.freeze({ cues, key: cues.join(SCENE_CUE_SEPARATOR) }) };
}

function sceneMemoryPoolWatermark(db: Database, projectPath: string): string {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(updated_at), 0) AS max_updated
			   FROM memories
			  WHERE project_path = ?
			    AND status IN ('active', 'permanent')
			    AND category IN ('SEMANTIC_MEMORY', 'INTERACTION_EPISODE')`,
		)
		.get(projectPath) as { cnt?: number; max_id?: number; max_updated?: number } | undefined;
	return `${String(row?.cnt ?? 0)}:${String(row?.max_id ?? 0)}:${String(row?.max_updated ?? 0)}`;
}

/** The scene-cue lane's whole decision: one frame in, the payload or the named gate out. */
function composeSceneCueRecall(
	args: Readonly<{
		db: Database;
		sessionId: string;
		projectPath: string;
		rawText: string;
		turnContext?: TurnRecallContext;
	}>,
): SceneCueOutcome {
	const reading = readSceneCueFrame(args.rawText, args.turnContext);
	if (reading.kind === "skipped") return reading;
	const { frame } = reading;
	const frameKey = `${frame.key}\u0000${sceneMemoryPoolWatermark(args.db, args.projectPath)}`;
	const changed = sceneCueFrames.get(args.sessionId) !== frameKey;
	// The frame is recorded BEFORE the search: a scene that found nothing this turn is still the scene the next frame is
	// compared against, which is what makes the delta a delta rather than a cache of hits.
	sceneCueFrames.set(args.sessionId, frameKey);
	if (frame.cues.length === 0) return { kind: "skipped", reason: "no_cues" };
	if (!changed) return { kind: "skipped", reason: "cues_unchanged" };
	const kept: MemoryCueRecall[] = [];
	const keptIds = new Set<number>();
	const keptCues = new Set<string>();
	const refusals = new Set<SceneCueSkipReason>();
	let matched = 0;
	const targetCategories = [...SCENE_CUE_RECALL_CATEGORIES];
	for (const hit of recallMemoriesForSceneCues(
		args.db,
		args.projectPath,
		frame.cues,
		SCENE_CUE_MAX_MEMORIES,
		{ targetCategories },
	)) {
		if (kept.length >= SCENE_CUE_MAX_MEMORIES) break;
		matched += 1;
		// EVERY GATE IS ASKED, AND EVERY REFUSAL IS RECORDED, so the reason a turn reports is the strongest true one
		// rather than the first one the loop happened to test. The category is asked first as a MATTER OF MEANING (a
		// scene rouses an execution habit and nothing else), not as a way of skipping the statistics.
		const isHabit = SCENE_CUE_RECALL_CATEGORIES.has(hit.memory.category);
		const scopedCount = isHabit ? hit.targetDocumentCount : hit.documentCount;
		const scopedFrequency = isHabit ? hit.targetDocumentFrequency : hit.documentFrequency;
		const scopedRatio = isHabit ? hit.targetDocumentRatio : hit.documentRatio;
		const isGeneric =
			scopedCount >= 4
				? scopedRatio >= SCENE_CUE_GENERIC_DOCUMENT_RATIO
				: scopedFrequency >= 2 && scopedRatio >= 1;
		const saturation = hit.idf > 0 ? hit.rank / hit.termCount / hit.idf : 0;
		const minSaturation =
			isHabit && scopedCount <= 12 && hit.memory.content.length <= 100
				? 0.35
				: SCENE_CUE_MIN_BM25_SATURATION;
		const isWeak = saturation < minSaturation;
		if (!isHabit) refusals.add("not_a_habit");
		if (isGeneric) refusals.add("generic_cue");
		if (isWeak) refusals.add("below_threshold");
		if (!isHabit || isGeneric || isWeak) continue;
		if (keptIds.has(hit.memory.id)) continue;
		if (keptCues.has(hit.cue)) continue;
		keptCues.add(hit.cue);
		keptIds.add(hit.memory.id);
		kept.push(hit);
	}
	if (matched === 0) return { kind: "skipped", reason: "no_hit" };
	const block = buildSceneCueRecallBlock(kept);
	if (block === "")
		return {
			kind: "skipped",
			reason: SCENE_CUE_REFUSAL_PRIORITY.find((reason) => refusals.has(reason)) ?? "no_hit",
		};
	return { kind: "recall", payload: `\n\n${block}`, memories: kept.length };
}

/**
 * The transient block: at most `SCENE_CUE_MAX_MEMORIES` lines inside `SCENE_CUE_MAX_CHARS`, tags included.
 *
 * <p>
 * A LINE IS `- #<id> (<category>): <content>`, the same shape `buildOngoingInlineRecallBlock` renders, so the Host's
 * observation parser reads both, and the behaviour direction is appended INSIDE the line. It is not conditional on the
 * category: `SCENE_CUE_RECALL_CATEGORIES` is the only population a caller may hand this function, and it renders one
 * reading. A memory whose text would spend the rest of the budget is cut with an ellipsis rather than dropped: the id and
 * the category are what an audit greps, and a memory that is named is one the model can go and read with `ctx_search`.
 * </p>
 */
function buildSceneCueRecallBlock(hits: readonly MemoryCueRecall[]): string {
	const budget = SCENE_CUE_MAX_CHARS - SCENE_CUE_RECALL_OPEN.length - SCENE_CUE_RECALL_CLOSE.length;
	const lines: string[] = [];
	let chars = 0;
	for (const hit of hits) {
		if (lines.length >= SCENE_CUE_MAX_MEMORIES) break;
		const head = `- #${hit.memory.id} (${hit.memory.category}): `;
		const room = budget - chars - head.length - SCENE_CUE_BEHAVIOUR_DIRECTION.length;
		if (room <= 0) break;
		const content = hit.memory.content.replace(/\s+/gu, " ").trim();
		const text = content.length <= room ? content : `${content.slice(0, room - 1)}…`;
		lines.push(`${head}${text}${SCENE_CUE_BEHAVIOUR_DIRECTION}`);
		chars += head.length + text.length + SCENE_CUE_BEHAVIOUR_DIRECTION.length + 1;
	}
	if (lines.length === 0) return "";
	return `${SCENE_CUE_RECALL_OPEN}${lines.join("\n")}${SCENE_CUE_RECALL_CLOSE}`;
}

// --- end scene cues ---------------------------------------------------------------------------------------------

// --- reunion greeting ---------------------------------------------------------------------------------------------

/**
 * A greeting or reunion opener, and nothing else.
 *
 * <p>
 * THIS IS LANGUAGE, NOT GAME VOCABULARY. The scene-cue lane's contract forbids a per-game noun list
 * (`design/architecture/tacit-cooperation-and-scene-memory-recall.md` §2.2); a list of the ways a person
 * says hello is not that list. Anything with a topic in it already went through the player's own words
 * lane above, and never reaches this one.
 * </p>
 */
const REUNION_GREETING =
	/^(?:早安|早上好|上午好|中午好|下午好|晚上好|晚安|你好|哈喽|嗨|我回来了|我回来啦|我又回来了|久等了|好久不见|good\s+(?:morning|afternoon|evening)|hello|hi|hey|早)[啊呀呐吖哈哦嗯]*[！!。.~～，,\s]*/iu;
/**
 * What may follow the greeting, and it is a QUESTION about the person rather than a task about the world.
 *
 * <p>
 * MEASURED `multiplayer-loop-67c8dbb2` (2026-12-07): the Day-2 line this product actually sends is
 * `早啊，昨晚睡得还行吗？` - a greeting with a small question about the night. The lane required the message to
 * be a bare greeting, so `not_a_greeting` skipped the one turn the whole reunion path exists for, and no
 * `reunion_greeting` decision was ever recorded on a real two-day run. A player greeting his companion
 * does not stop at `早`.
 * </p>
 *
 * <p>
 * THE TAIL IS NOT A FREE PASS FOR ANY MESSAGE. It must be short and it must ask something: a greeting
 * followed by an errand (`早啊，把草莓收了吧`) carries a topic and belongs to the player's own words lane,
 * and a long paragraph is a conversation rather than a reunion. Both are refused by the two bounds below,
 * which is why the bare-greeting spelling is still the only zero-tail case.
 * </p>
 */
const REUNION_GREETING_TAIL_LIMIT = 24;
const REUNION_GREETING_TAIL_IS_A_QUESTION = /[?？]\s*$|(?:吗|呢|么)[!！。.~～\s]*$/u;
/**
 * The floor a standing fact must clear to be spoken at a reunion: the same protect band the companion
 * classify scale gives an agreed nickname, a taught song, a kept ritual, or a stated boundary.
 */
const REUNION_MIN_IMPORTANCE = 75;
/** The whole rendered block, tags included. */
const REUNION_MAX_CHARS = 360;
const REUNION_RECALL_DIRECTION =
	"（轻声提起：用你自己的日常口吻自然带一句，别照念记忆原文或拆成正反条件；只在这次碰面开头提这一次，不必反复说，也不必问对方还记不记得）";

/**
 * How the reunion lane reads: the payload it may append, or the named reason it has none.
 *
 * <p>
 * THE REASONS ARE THE GATES, IN THE ORDER THEY RUN: the turn, then the session, then the pool.
 * They are named for the same reason the scene-cue gates are: a trace that only records a silence
 * cannot tell "there is no anchor" from "this lane already spoke this session".
 * </p>
 */
type ReunionSkipReason =
	| "not_a_greeting"
	| "not_first_turn"
	| "already_voiced"
	| "no_anchor"
	| "already_visible";

type ReunionOutcome =
	| Readonly<{ kind: "skipped"; reason: ReunionSkipReason }>
	| Readonly<{ kind: "recall"; payload: string; memories: number; voicedOngoingNoteId?: number }>;

/**
 * Whether this session already spoke its one reunion line, read from the durable decision log.
 *
 * <p>
 * THE SAME STATE THE DESIGN GIVES `notes` (`voiced_in_session`): "shown to her once" is a fact, not a
 * timer. Reading it from the persisted per-message decisions rather than a process map is what makes
 * "once" survive a restart - the decision text is already the durable record of every payload served
 * in this session, and the direction sentence is what identifies this lane inside it.
 * </p>
 */
/**
 * Whether this message is a reunion greeting: a greeting opener, then nothing, or one short question.
 *
 * <p>
 * THE OPENER AND THE TAIL ARE JUDGED separately because they answer different questions. The opener says
 * the player is addressing her as a person again; the tail decides whether anything else is being asked
 * of her. A tail that asks about the two of them (`昨晚睡得还行吗？`) is still a reunion; a tail that hands
 * her work (`把草莓收了吧`) is a task and must go through the player's own words lane. See
 * `REUNION_GREETING_TAIL_LIMIT` for the measurement that forced the split.
 * </p>
 */
export function isReunionGreeting(text: string): boolean {
	const trimmed = text.trim();
	const opener = REUNION_GREETING.exec(trimmed);
	if (opener === null) return false;
	const tail = trimmed.slice(opener[0].length).trim();
	if (tail.length === 0) return true;
	return (
		tail.length <= REUNION_GREETING_TAIL_LIMIT && REUNION_GREETING_TAIL_IS_A_QUESTION.test(tail)
	);
}

const REUNION_ARRIVAL_FACT =
	/(?:^|\n)-\s*(?:\d{1,2}:\d{2}\s+)?(?:她到了|久别重逢|离开多日)(?:[·\s（(]|$)/u;

function isArrivalOpener(intentText: string, rawText?: string): boolean {
	if (intentText.trim().length > 0 || typeof rawText !== "string") return false;
	if (rawText.includes("<execution-result>")) return false;
	const facts = /<world-facts>([\s\S]*?)<\/world-facts>/iu.exec(rawText);
	return facts !== null && REUNION_ARRIVAL_FACT.test(facts[1] ?? "");
}

/**
 * Small talk that opens with a greeting but asks for no recall: a statement about the weather,
 * the morning, or the night. It still owns a fresh scene, so the scene-cue lane must not be
 * swallowed by the ongoing-interaction full-text branch.
 */
const GREETING_SMALL_TALK_TAIL_LIMIT = 24;
const GREETING_SMALL_TALK_TOPIC =
	/[?？]|(?:吗|呢|么|哪|什么|啥|谁|几|多少|怎么|为什么)|(?:记得|记不记得|说过|约定|答应|帮|请|把|收|种|买|做|拿|放|打|挖|砍|钓|睡|走|去|来|给|送|看|查|找)/u;

export function isGreetingSmallTalkStatement(text: string): boolean {
	const trimmed = text.trim();
	const opener = REUNION_GREETING.exec(trimmed);
	if (opener === null) return false;
	const tail = trimmed.slice(opener[0].length).trim();
	if (tail.length === 0) return true;
	const firstSentence = tail.split(/[。！？!?\n]/u, 1)[0]?.trim() ?? "";
	if (firstSentence.length > GREETING_SMALL_TALK_TAIL_LIMIT) return false;
	return !GREETING_SMALL_TALK_TOPIC.test(tail) && !REUNION_GREETING_TAIL_IS_A_QUESTION.test(tail);
}

function reunionAlreadyVoiced(db: Database, sessionId: string): boolean {
	return getAutoSearchHintDecisions(db, sessionId).some(
		(decision) =>
			decision.decision === "hint" && decision.text.includes(REUNION_RECALL_DIRECTION),
	);
}

/**
 * The reunion lane's whole decision: one greeting in, the payload or the named gate out.
 *
 * <p>
 * WHY IT IS NOT THE SCENE LANE. §2.3 of the tacit-cooperation design forbids a scene from rousing a
 * background fact (a walk past the tree must not re-tell the anecdote). A reunion is the one moment
 * the player has addressed her with nothing but presence: the pool may answer with ONE line about the
 * two of them, once per continuous session, and it stops being mentionable after that.
 * </p>
 */
function composeReunionGreetingRecall(
	args: Readonly<{
		db: Database;
		sessionId: string;
		projectPath: string;
		intentText: string;
		rawText?: string;
		structuredArrival?: boolean;
		hasPriorDecision: boolean;
		visibleMemoryIds?: Set<number> | null;
	}>,
): ReunionOutcome {
	if (
		!args.structuredArrival &&
		!isReunionGreeting(args.intentText) &&
		!isArrivalOpener(args.intentText, args.rawText)
	)
		return { kind: "skipped", reason: "not_a_greeting" };
	if (args.hasPriorDecision) return { kind: "skipped", reason: "not_first_turn" };
	if (reunionAlreadyVoiced(args.db, args.sessionId))
		return { kind: "skipped", reason: "already_voiced" };
	const reunionPick = recallReunionMemory(
		args.db,
		args.projectPath,
		REUNION_MIN_IMPORTANCE,
		args.visibleMemoryIds,
	);
	if (reunionPick.allVisible) return { kind: "skipped", reason: "already_visible" };
	if (reunionPick.anchor !== null) {
		return {
			kind: "recall",
			payload: `\n\n${buildReunionRecallBlock(reunionPick.anchor)}`,
			memories: 1,
		};
	}
	const activeSaveId = process.env.GAMEBUDDY_SAVE_ID?.trim() || null;
	const unvoiced = getOngoingNotes(args.db, args.projectPath, { saveId: activeSaveId }).filter(
		(note) => note.voicedSessionId !== args.sessionId && note.surfaceCondition === null,
	);
	const pickedNote = unvoiced.length > 0 ? unvoiced[unvoiced.length - 1] : undefined;
	if (pickedNote !== undefined) {
		return {
			kind: "recall",
			payload: `\n\n${buildReunionRecallBlock({
				id: pickedNote.id,
				category: "ONGOING_NOTE",
				content: pickedNote.content,
			})}`,
			memories: 1,
			voicedOngoingNoteId: pickedNote.id,
		};
	}
	const episodePick = recallReunionMemory(
		args.db,
		args.projectPath,
		REUNION_MIN_IMPORTANCE,
		args.visibleMemoryIds,
		{ fallbackMinImportance: WORLD_DRIVE_MIN_IMPORTANCE },
	);
	if (episodePick.allVisible) return { kind: "skipped", reason: "already_visible" };
	if (episodePick.anchor === null) return { kind: "skipped", reason: "no_anchor" };
	return {
		kind: "recall",
		payload: `\n\n${buildReunionRecallBlock(episodePick.anchor)}`,
		memories: 1,
	};
}

/**
 * The transient block: ONE line inside `REUNION_MAX_CHARS`, tags included.
 *
 * <p>
 * The line keeps the shape every other recall lane renders - `- #<id> (<category>): <content>` - so
 * the Host's observation parser reads it, and the direction rides INSIDE the line. A memory that would
 * spend the budget is cut with an ellipsis rather than dropped: the id and the category are what an
 * audit greps, and a named memory is one she can go and read in full.
 * </p>
 */
function buildReunionRecallBlock(memory: { id: number; category: string; content: string }): string {
	const head = `- #${memory.id} (${memory.category}): `;
	const budget =
		REUNION_MAX_CHARS -
		SCENE_CUE_RECALL_OPEN.length -
		SCENE_CUE_RECALL_CLOSE.length -
		REUNION_RECALL_DIRECTION.length;
	const room = Math.max(0, budget - head.length);
	const content = memory.content.replace(/\s+/gu, " ").trim();
	const text = content.length <= room ? content : `${content.slice(0, Math.max(0, room - 1))}…`;
	return `${SCENE_CUE_RECALL_OPEN}${head}${text}${REUNION_RECALL_DIRECTION}${SCENE_CUE_RECALL_CLOSE}`;
}

// --- end reunion greeting -----------------------------------------------------------------------------------------

const ONGOING_INLINE_MAX_TOTAL_RECALL_ITEMS = 4;

function combineRecallPayloads(payloads: readonly string[]): string {
	if (payloads.length === 0) return "";
	const entries: { key: string; line: string; priority: number }[] = [];
	const seen = new Set<string>();
	for (const payload of payloads) {
		const trimmed = payload.trim();
		const inner =
			trimmed.startsWith(SCENE_CUE_RECALL_OPEN) && trimmed.endsWith(SCENE_CUE_RECALL_CLOSE)
				? trimmed.slice(SCENE_CUE_RECALL_OPEN.length, -SCENE_CUE_RECALL_CLOSE.length).trim()
				: trimmed;
		for (const line of inner.split("\n")) {
			if (line.length === 0) continue;
			const match = /^-\s*#(\d+)\s+\(([^)]+)\)/u.exec(line);
			const key = match === null ? line : `id:${match[1]}:${match[2]}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const category = match?.[2] ?? "";
			const priority =
				category === "ONGOING_NOTE"
					? 4
					: line.includes("此刻没在忙") || line.includes("默契喜好") || line.includes("刚照面")
						? 3
						: category === "SEMANTIC_MEMORY" || category === "INTERACTION_EPISODE"
							? 2
							: 1;
			entries.push({ key, line, priority });
		}
	}
	if (entries.length === 0) return "";
	const ranked =
		entries.length <= ONGOING_INLINE_MAX_TOTAL_RECALL_ITEMS
			? entries
			: [...entries]
					.sort((a, b) => b.priority - a.priority)
					.slice(0, ONGOING_INLINE_MAX_TOTAL_RECALL_ITEMS);
	return `\n\n${SCENE_CUE_RECALL_OPEN}${ranked.map((entry) => entry.line).join("\n")}${SCENE_CUE_RECALL_CLOSE}`;
}

function recalledIdsFromPayloads(payloads: readonly string[]): Set<number> {
	const ids = new Set<number>();
	for (const payload of payloads) {
		for (const match of payload.matchAll(/^-\s*#(\d+)\s+\(([^)]+)\)/gmu)) {
			if (match[2] === "ONGOING_NOTE") continue;
			const id = Number.parseInt(match[1] ?? "", 10);
			if (Number.isSafeInteger(id)) ids.add(id);
		}
	}
	return ids;
}

function sessionVoicedMemoryIds(
	db: Database,
	sessionId: string,
	visibleMemoryIds?: ReadonlySet<number> | null,
): Set<number> {
	const ids = new Set<number>(visibleMemoryIds ?? []);
	for (const decision of getAutoSearchHintDecisions(db, sessionId)) {
		if (decision.decision !== "hint" || typeof decision.text !== "string") continue;
		for (const match of decision.text.matchAll(/#(\d+)\s+\(([^)]+)\)/gu)) {
			if (match[2] === "ONGOING_NOTE") continue;
			const id = Number.parseInt(match[1] ?? "", 10);
			if (Number.isSafeInteger(id)) ids.add(id);
		}
	}
	return ids;
}

const WORLD_DRIVE_TURN_PATTERNS: readonly Readonly<{
	kind: "idle_intention" | "partner_presence_edge";
	pattern: RegExp;
}>[] = Object.freeze([
	{ kind: "idle_intention", pattern: /\bidle_intention\b|空闲时段|眼下没人等你回话/u },
	{ kind: "partner_presence_edge", pattern: /\bpartner_presence_edge\b|同伴动态变化|你刚顺眼留意到同伴过来了/u },
]);

function detectWorldDriveTurnKind(rawText: string): "idle_intention" | "partner_presence_edge" | null {
	for (const entry of WORLD_DRIVE_TURN_PATTERNS) {
		if (entry.pattern.test(rawText)) return entry.kind;
	}
	return null;
}

function extractWorldDriveRecallCues(rawText: string): string[] {
	const cues = new Set<string>();
	const state = /<world-state>([\s\S]*?)<\/world-state>/iu.exec(rawText)?.[1] ?? "";
	const stateLines = state
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	for (const line of stateLines) {
		if (line.startsWith(SCENE_CUE_HEAD)) cues.add(line.slice(SCENE_CUE_HEAD.length));
		else if (/世界（|天气[：:]|同伴动态:|位置[:：]|脚下[:：]/u.test(line)) cues.add(line);
	}
	const facts = /<world-facts>([\s\S]*?)<\/world-facts>/iu.exec(rawText)?.[1] ?? "";
	for (const rawLine of facts.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		if (/空闲时段|同伴动态变化|眼下没人等你回话|你刚顺眼留意到同伴过来了/u.test(line)) {
			for (const cue of line.matchAll(/（([^）]*)）/gu)) {
				if ((cue[1] ?? "").trim().length > 0) cues.add(cue[1].trim());
			}
			continue;
		}
		if (
			/新的一天|又过了一个时辰|时间|时辰|清晨|上午|中午|下午|傍晚|深夜|夜里|天气|雨|晴|雪|风|季节/u.test(
				line,
			) ||
			/同伴|玩家|她到了|过来|坐下|歇脚|疲态|装扮|走近|靠近|同伴动态|出现/u.test(line) ||
			/gift|礼物|收礼|送礼|收下|收到|递给|offer_gift/iu.test(line)
		) {
			cues.add(line);
		}
	}
	for (const match of rawText.matchAll(/[^\n]*(?:gift_accepted|gift_given|offer_gift|礼物|收礼|送礼|收下|递给)[^\n]*/giu)) {
		const line = match[0]?.trim() ?? "";
		if (line.length > 0) cues.add(line);
	}
	return [...cues];
}

const WORLD_DRIVE_MIN_IMPORTANCE = 50;
const WORLD_DRIVE_MAX_CHARS = 360;
const WORLD_DRIVE_RECALL_DIRECTION =
	"（此刻没在忙，若觉得合景就顺口自然带一句，别宣称‘我记得你说过’，也别硬提或照念原文）";

function buildWorldDriveRecallBlock(memory: { id: number; category: string; content: string }): string {
	const head = `- #${memory.id} (${memory.category}): `;
	const budget =
		WORLD_DRIVE_MAX_CHARS -
		SCENE_CUE_RECALL_OPEN.length -
		SCENE_CUE_RECALL_CLOSE.length -
		WORLD_DRIVE_RECALL_DIRECTION.length;
	const room = Math.max(0, budget - head.length);
	const content = memory.content.replace(/\s+/gu, " ").trim();
	const text = content.length <= room ? content : `${content.slice(0, Math.max(0, room - 1))}…`;
	return `${SCENE_CUE_RECALL_OPEN}${head}${text}${WORLD_DRIVE_RECALL_DIRECTION}${SCENE_CUE_RECALL_CLOSE}`;
}

function appendPayloadAtUserMessageTail(message: UserMessage, payload: string): boolean {
	if (payload.length === 0) return false;
	const rawText = collectUserPromptParts(message);
	if (rawText.includes(payload) || rawText.includes("<memory-recall>")) {
		return false;
	}
	if (typeof message.content === "string") {
		message.content += payload;
		return true;
	}
	for (let i = message.content.length - 1; i >= 0; i -= 1) {
		const part = message.content[i];
		if (part?.type === "text") {
			message.content[i] = { ...part, text: part.text + payload };
			return true;
		}
	}
	message.content.push({ type: "text", text: payload.trimStart() });
	return true;
}

const DEFAULT_SCORE_THRESHOLD = 0.55;
const DEFAULT_MIN_PROMPT_CHARS = 20;

function collectUserPromptParts(message: UserMessage): string {
	const { content } = message;
	if (typeof content === "string") return content;

	let collected = "";
	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			collected += (collected.length > 0 ? "\n" : "") + part.text;
		}
	}
	return collected;
}

function hasStackedAugmentation(rawText: string): boolean {
	return (
		rawText.includes("<ctx-search-hint>") ||
		rawText.includes("<ctx-search-auto>")
	);
}

function stripNestedSystemReminders(text: string): string {
	const OPEN = "<system-reminder>";
	const CLOSE = "</system-reminder>";
	let result = "";
	let depth = 0;
	let i = 0;
	while (i < text.length) {
		if (text.startsWith(OPEN, i)) {
			depth += 1;
			i += OPEN.length;
		} else if (text.startsWith(CLOSE, i)) {
			// Orphan close tag (depth already 0) is dropped silently — we
			// don't want a leaked closing tag from a malformed/cut input
			// to bleed into the embedded text.
			if (depth > 0) depth -= 1;
			i += CLOSE.length;
		} else if (depth === 0) {
			result += text[i];
			i += 1;
		} else {
			// Inside a system-reminder — skip the character.
			i += 1;
		}
	}
	return result;
}

function extractUserPromptText(message: UserMessage): string {
	return (
		stripNestedSystemReminders(collectUserPromptParts(message))
			// HTML comments — covers temporal markers, OMO/ALFONSO internal
			// initiators, and any other commented-out extension markup.
			.replace(/<!--[\s\S]*?-->/g, "")
			// Plugin-owned injected blocks should be removed with their content.
			.replace(/<ctx-search-hint>[\s\S]*?<\/ctx-search-hint>/g, "")
			.replace(/<ctx-search-auto>[\s\S]*?<\/ctx-search-auto>/g, "")
			.replace(/<instruction[^>]*>[\s\S]*?<\/instruction>/g, "")
			// Generic XML/HTML tags — opening, closing, and self-closing.
			// Preserve text between paired tags so pasted content still embeds.
			.replace(/<\/?[a-zA-Z][^<>]*>/g, "")
			// Magic Context tag prefix: "§123§ " at any position.
			.replace(/§\d+§\s*/g, "")
			// Collapse whitespace runs that the strippings may leave behind.
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim()
	);
}

function findLatestMeaningfulUserMessage(
	messages: AgentMessage[],
	entryIds: readonly (string | undefined)[],
	entryIdByRef?: ReadonlyMap<object, string> | null,
): { message: UserMessage; messageId: string; index: number } | null {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.role !== "user") continue;
		const promptText = extractUserPromptText(msg);
		if (
			promptText.length === 0 ||
			!hasMeaningfulUserText([{ type: "text", text: promptText }])
		) {
			continue;
		}

		// Reference-identity resolution takes precedence: `entryIds` is positional
		// against the pre-splice array, but `messages` may have been spliced since
		// (compartment trim / placeholder strip), so index i can be stale. The
		// ref-map resolves the actual current message correctly.
		if (entryIdByRef) {
			const byRef =
				msg && typeof msg === "object"
					? entryIdByRef.get(msg as object)
					: undefined;
			if (typeof byRef === "string") {
				return { message: msg, messageId: byRef, index: i };
			}
			// Ref-map MISS with a ref-map present: do NOT fall back to the stale
			// positional `entryIds[i]` — after a splice it points at the wrong
			// message and would anchor the auto-search hint to the wrong user turn.
			// Treat as unresolved (degraded: no fresh hint this pass).
			return null;
		}

		// No ref-map (pre-mutation caller): positional entryIds is authoritative.
		const messageId = entryIds[i];
		if (typeof messageId === "string") {
			return { message: msg, messageId, index: i };
		}
		return null;
	}

	return null;
}

function appendHintToUserMessage(message: UserMessage, hint: string): boolean {
	if (hint.length === 0) return false;

	const rawText = collectUserPromptParts(message);
	if (rawText.includes(hint) || rawText.includes("<ctx-search-hint>")) {
		return false;
	}

	if (typeof message.content === "string") {
		message.content += hint;
		return true;
	}

	const firstTextIndex = message.content.findIndex(
		(part) => part.type === "text",
	);
	if (firstTextIndex >= 0) {
		const part = message.content[firstTextIndex];
		if (part?.type !== "text") return false;
		message.content[firstTextIndex] = { ...part, text: part.text + hint };
		return true;
	}

	message.content.push({ type: "text", text: hint.trimStart() });
	return true;
}

/**
 * Run Pi auto-search hinting against the latest meaningful user message.
 *
 * The returned array is the same mutable array received in `args.messages`;
 * callers should still return it to Pi so the API shape remains compatible
 * if this implementation later switches to copy-on-write.
 */
export async function runAutoSearchHintForPi(args: {
	sessionId: string;
	db: Database;
	messages: AgentMessage[];
	entryIds?: readonly (string | undefined)[] | null;
	/**
	 * Splice-safe message→entryId map keyed by AgentMessage reference. Resolved
	 * against branch entries; correct even though `messages` was spliced since
	 * the positional `entryIds` was computed. Takes precedence over `entryIds`.
	 */
	entryIdByRef?: ReadonlyMap<object, string> | null;
	options: PiAutoSearchOptions;
	ensureProjectRegistered?: () => Promise<void>;
	/** Per-context projection loaded with note anchors so sticky replay reads session_meta once. */
	decisions?: readonly AutoSearchHintDecision[];
	passGuard?: { assert(): void; wait<T>(pending: Promise<T>): Promise<T> };
}): Promise<AgentMessage[]> {
	const startedAt = performance.now();
	args.passGuard?.assert();
	const wait = args.passGuard?.wait ?? (<T>(pending: Promise<T>) => pending);
	const { sessionId, db, messages, options, entryIdByRef } = args;
	const entryIds =
		args.entryIds === undefined
			? messages.map((message, index) => {
					const timestamp = (message as { timestamp?: unknown }).timestamp;
					return `test-entry-${index}:${typeof timestamp === "number" ? timestamp : "no-ts"}`;
				})
			: args.entryIds;
	const strictResolutionFailed = entryIds === null;
	const effectiveEntryIds = strictResolutionFailed
		? messages.map((message) => {
				const id = (message as { id?: unknown }).id;
				return typeof id === "string" ? id : undefined;
			})
		: entryIds;

	const found = findLatestMeaningfulUserMessage(
		messages,
		effectiveEntryIds,
		entryIdByRef,
	);
	if (found === null) return messages;

	const { message: userMsg, messageId: userMsgId } = found;
	if (!options.enabled) {
		if (found.index === messages.length - 1)
			logDisabledAutoSearch(
				db,
				sessionId,
				userMsgId,
				options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD,
				startedAt,
			);
		return messages;
	}
	// Silent system ticks (`no-hint`) before any spoken turn must not block `reunion_greeting`
	// when the player first greets her; only prior assistant conversation or a persisted `hint`
	// counts as already having opened the session's dialogue.
	const priorDecisions = getAutoSearchHintDecisions(db, sessionId);
	const hasPriorAssistantMessage = messages
		.slice(0, found.index)
		.some((message) => message?.role === "assistant");
	const hasPriorConversationOrHint =
		hasPriorAssistantMessage ||
		priorDecisions.some((decision) => decision.decision === "hint");
	await wait(
		coalesceAutoSearchTurn(
			db,
			sessionId,
			userMsgId,
			async (lifecycleSignal): Promise<AgentMessage[]> => {
				args.passGuard?.assert();
				if (lifecycleSignal.aborted) return messages;
				if (
					retryUnpublishedAutoSearchNoHint(db, sessionId, userMsgId, startedAt)
				) {
					args.passGuard?.assert();
					return messages;
				}
				if (wasAutoSearchSkipped(db, sessionId, userMsgId)) return messages;

				const existing =
					args.decisions ?? getAutoSearchHintDecisions(db, sessionId);
				const existingForMessage =
					existing.find((decision) => decision.messageId === userMsgId) ??
					(args.decisions
						? getAutoSearchHintDecisions(db, sessionId).find(
								(decision) => decision.messageId === userMsgId,
							)
						: undefined);
				if (existingForMessage) {
					if (existingForMessage.decision === "hint") {
						if (existingForMessage.text.includes("<memory-recall>")) {
							appendPayloadAtUserMessageTail(userMsg, existingForMessage.text);
						} else {
							appendHintToUserMessage(userMsg, existingForMessage.text);
						}
					}
					return messages;
				}
				if (strictResolutionFailed) {
					sessionLog(
						sessionId,
						"Pi auto-search: strict entry-id resolution failed; replayed persisted decisions only",
					);
					return messages;
				}

				// Compute a new decision only for the live user tail. A fresh hint on a
				// previously answered user message would rewrite an already-served prefix.
				// Persisted decisions were replayed above because replay is byte restoration,
				// not a new mutation.
				if (found.index !== messages.length - 1) return messages;
				// A directory outside any project has no identity to search memories,
				// commits or history embeddings under; never search the blank key.
				if (!isUsableProjectIdentity(options.projectPath)) return messages;

				const observation = observeAutoSearch(
					sessionId,
					options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD,
					startedAt,
				);
				const snapshot = getProjectEmbeddingSnapshot(options.projectPath);
				const ongoingVectorlessInline =
					options.memoryDomain === "ongoing-interaction" &&
					snapshot?.historyEnabled !== true;
				if (!snapshot && !ongoingVectorlessInline) {
					queueAutoSearchRegistration(
						db,
						options.projectPath,
						args.ensureProjectRegistered,
					);
					void persistAutoSearchSkip(db, sessionId, userMsgId, "empty");
					observation.finish("no-candidates", "unregistered");
					return messages;
				}

				const writeNoHintAndReconcile = async (
					reason: AutoSearchHintNoHintReason,
				): Promise<void> => {
					args.passGuard?.assert();
					const outcome = persistAutoSearchDecision(
						db,
						sessionId,
						{
							messageId: userMsgId,
							decision: "no-hint",
							reason,
						},
						startedAt,
					);
					args.passGuard?.assert();
					if (outcome === null) {
						void persistAutoSearchSkip(db, sessionId, userMsgId);
						observation.finish("timeout");
						return;
					}
					if (!outcome.ok) {
						observation.finish("error", outcome.kind);
						return;
					}
					if (
						outcome.kind === "already-present" &&
						outcome.decision.decision === "hint"
					) {
						if (outcome.decision.text.includes("<memory-recall>")) {
							appendPayloadAtUserMessageTail(userMsg, outcome.decision.text);
						} else {
							appendHintToUserMessage(userMsg, outcome.decision.text);
						}
					}
					observation.finish(
						outcome.decision.decision === "hint"
							? "attached"
							: reason === "below-threshold"
								? "below-threshold"
								: reason === "error"
									? "error"
									: "no-candidates",
						reason,
					);
				};

				// Check raw text before stripping because stripping removes the
				// augmentation tags that tell us a hint was already attached.
				const rawPartsText = collectUserPromptParts(userMsg);
				if (
					hasStackedAugmentation(rawPartsText) ||
					rawPartsText.includes("<memory-recall>")
				) {
					sessionLog(
						sessionId,
						"auto-search: skipping — user message already carries augmentation/hint",
					);
					await writeNoHintAndReconcile("stacked");
					return messages;
				}

				if (ongoingVectorlessInline) {
					const memoryEnabled = snapshot?.features.memoryEnabled ?? true;
					if (!memoryEnabled) {
						await writeNoHintAndReconcile("empty");
						return messages;
					}
					const turnContext = options.recallContext ?? getTurnRecallContext(sessionId);
					const minPromptChars =
						options.minPromptChars ?? DEFAULT_MIN_PROMPT_CHARS;
					const intentText =
						turnContext !== undefined
							? turnContext.playerText.trim()
							: extractOngoingInteractionIntentText(rawPartsText);
					const hasRecallIntent = hasOngoingInteractionRecallIntent(intentText, minPromptChars);
					const payloads: string[] = [];

					const memoryHits = hasRecallIntent
						? searchMemoriesFTS(
								db,
								options.projectPath,
								intentText,
								ONGOING_INLINE_MAX_MEMORIES * 2,
							).filter(
								(memory) =>
									(memory.category === "SEMANTIC_MEMORY" ||
										memory.category === "INTERACTION_EPISODE") &&
									!options.visibleMemoryIds?.has(memory.id),
							)
						: [];
					const companionBusy =
						turnContext !== undefined
							? turnContext.companionBusy
							: isCompanionBusyInDeliveredText(rawPartsText);
					const cleanPlayerCueText = stripNegatedClauses(
						turnContext !== undefined ? turnContext.playerText : intentText,
					);
					const sensoryEnvTerms =
						turnContext !== undefined
							? mergeUniqueRecallCues(turnContext.weatherCues, turnContext.cues)
							: undefined;
					const sensoryPlayerTerms = extractPlayerCueTerms(
						turnContext !== undefined ? turnContext.playerText : intentText,
					);
					const surfaceState = collectSessionOngoingSurfaceState(
						db,
						sessionId,
						messages,
						effectiveEntryIds,
						entryIdByRef,
					);
					const rawUnvoicedPool = collectUnvoicedOngoingNotesForSave({
						db,
						sessionId,
						projectPath: options.projectPath,
						messages,
						surfaceState,
					});
					const nonLaborBusyHold = companionBusy && isNonLaborCompanionHold(rawPartsText);
					const salientBusyEdge =
						companionBusy && hasSalientRecallEdge(turnContext, rawPartsText);
					const hasUnvoicedAftermath = rawUnvoicedPool.some(
						(note) => note.ongoingKind === "aftermath",
					);
					const busyAllowsProactiveRecall =
						nonLaborBusyHold || salientBusyEdge || hasUnvoicedAftermath;
					const busySuppressionActive = companionBusy && !hasRecallIntent;
					const unvoicedPool = !busySuppressionActive
						? rawUnvoicedPool
						: nonLaborBusyHold || salientBusyEdge
							? rawUnvoicedPool
							: rawUnvoicedPool.filter((note) => note.ongoingKind === "aftermath");
					const sensoryNotes = await recallUnvoicedOngoingNotesForSensoryText({
						db,
						sessionId,
						projectPath: options.projectPath,
						rawText: hasRecallIntent ? rawPartsText : expandWeatherRawText(rawPartsText),
						messages,
						envTerms: sensoryEnvTerms,
						playerTerms: sensoryPlayerTerms,
						cleanPlayerText: cleanPlayerCueText,
						unvoicedPool,
					});
					const sensoryHits = ongoingSensoryNoteHits(sensoryNotes);
					const historyHits =
						hasRecallIntent && memoryHits.length + sensoryNotes.length < ONGOING_INLINE_MAX_MEMORIES
							? searchPriorOngoingChatHistory(
									db,
									options.projectPath,
									sessionId,
									intentText,
									ONGOING_INLINE_MAX_MEMORIES - memoryHits.length - sensoryNotes.length,
								)
							: [];

					const ftsHits = hasRecallIntent ? [...sensoryHits, ...memoryHits, ...historyHits] : [];
					const ftsBlock = ftsHits.length > 0 ? buildOngoingInlineRecallBlock(ftsHits) : "";
					if (ftsBlock) payloads.push(`\n\n${ftsBlock}`);

					const scene = composeSceneCueRecall({
						db,
						sessionId,
						projectPath: options.projectPath,
						rawText: rawPartsText,
						turnContext,
					});
					if (scene.kind === "skipped") {
						if (!hasRecallIntent) {
							emitMemoryRecallObservation(sessionId, {
								messageId: userMsgId,
								mode: "scene_cues",
								text: "",
								skipReason: scene.reason,
							});
						}
					} else {
						payloads.push(scene.payload);
					}

					const reunion = composeReunionGreetingRecall({
						db,
						sessionId,
						projectPath: options.projectPath,
						intentText,
						rawText: rawPartsText,
						structuredArrival: turnContext?.triggers.includes("companion_arrival") === true,
						hasPriorDecision: hasPriorConversationOrHint,
						visibleMemoryIds: options.visibleMemoryIds,
					});
					if (reunion.kind === "recall") {
						payloads.push(reunion.payload);
					} else if (
						!hasRecallIntent &&
						reunion.reason !== "not_a_greeting" &&
						reunion.reason !== "not_first_turn"
					) {
						emitMemoryRecallObservation(sessionId, {
							messageId: userMsgId,
							mode: "reunion_greeting",
							text: "",
							skipReason: reunion.reason,
						});
					}

					const sensoryBlock =
						!hasRecallIntent && (!companionBusy || busyAllowsProactiveRecall)
							? buildOngoingInlineRecallBlock(sensoryHits)
							: "";
					if (sensoryBlock) payloads.push(`\n\n${sensoryBlock}`);

					let worldDriveBlock = "";
					const worldTriggerFromHost = turnContext?.triggers.find(
						(trigger) =>
							trigger === "idle_intention" ||
							trigger === "partner_presence_edge" ||
							trigger === "day_started" ||
							trigger === "companion_arrival",
					);
					const isTrivialChatReply =
						intentText.length < ONGOING_INLINE_MIN_CJK_CHARS ||
						ONGOING_INLINE_TRIVIAL_GREETING.test(intentText) ||
						/^(?:嗯+|好的?|行吧?|走吧|来了|没事|知道了)[！!。.~～\s]*$/iu.test(intentText);
					const hasStructuredEnvCues =
						turnContext !== undefined &&
						(turnContext.cues.length > 0 || turnContext.weatherCues.length > 0);
					const hasChatWorldCueTurn =
						hasRecallIntent ||
						(reunion.kind !== "recall" && (!isTrivialChatReply || hasStructuredEnvCues));
					const worldDriveTurn = companionBusy
						? null
						: turnContext !== undefined
							? (worldTriggerFromHost ?? (hasChatWorldCueTurn ? "player_chat_context" : null))
							: (detectWorldDriveTurnKind(rawPartsText) ??
								detectWorldArrivalOrDayCueTurn(rawPartsText) ??
								(hasChatWorldCueTurn ? "player_chat_context" : null));
					if (worldDriveTurn !== null) {
						const cues =
							turnContext !== undefined
								? mergeUniqueRecallCues(
										turnContext.cues,
										turnContext.weatherCues,
										sensoryPlayerTerms,
									)
								: mergeUniqueRecallCues(
										extractWorldDriveRecallCues(rawPartsText),
										extractWeatherAndLocationCues(rawPartsText),
									);
						const excludeIds = sessionVoicedMemoryIds(db, sessionId, options.visibleMemoryIds);
						for (const id of recalledIdsFromPayloads(payloads)) excludeIds.add(id);
						const picked = recallHighImportanceMemoryForCues(
							db,
							options.projectPath,
							cues,
							WORLD_DRIVE_MIN_IMPORTANCE,
							excludeIds,
							1,
						);
						if (picked.length > 0) {
							worldDriveBlock = `\n\n${buildWorldDriveRecallBlock(picked[0])}`;
							payloads.push(worldDriveBlock);
						}
					}

					const allowFallbackUnvoicedOngoingNote =
						turnContext !== undefined
							? worldTriggerFromHost !== undefined ||
								(hasChatWorldCueTurn && !isTrivialChatReply && !/[?？]/u.test(intentText))
							: worldDriveTurn !== null || hasChatWorldCueTurn;
					const allowFallbackNow = companionBusy
						? !hasRecallIntent && busyAllowsProactiveRecall
						: allowFallbackUnvoicedOngoingNote;
					if (
						payloads.length === 0 &&
						reunion.kind !== "recall" &&
						allowFallbackNow
					) {
						const fallbackNote = pickFallbackUnvoicedOngoingNote(
							unvoicedPool,
							surfaceState.surfacedIds,
						);
						if (fallbackNote !== undefined) {
							payloads.push(
								`\n\n${buildWorldDriveRecallBlock({
									id: fallbackNote.id,
									category: "ONGOING_NOTE",
									content: fallbackNote.content,
								})}`,
							);
						}
					}

					if (payloads.length === 0) {
						await writeNoHintAndReconcile(
							!hasRecallIntent && scene.kind === "skipped"
								? SCENE_CUE_NO_HINT_REASONS[scene.reason]
								: "empty",
						);
						return messages;
					}

					const payload = combineRecallPayloads(payloads);
					args.passGuard?.assert();
					const outcome = persistAutoSearchDecision(
						db,
						sessionId,
						{
							messageId: userMsgId,
							decision: "hint",
							text: payload,
						},
						startedAt,
					);
					args.passGuard?.assert();
					if (outcome === null) {
						void persistAutoSearchSkip(db, sessionId, userMsgId);
						return messages;
					}
					if (!outcome.ok) return messages;
					if (outcome.decision.decision === "hint") {
						if (appendPayloadAtUserMessageTail(userMsg, outcome.decision.text)) {
							if (ftsBlock) {
								emitMemoryRecallObservation(sessionId, {
									messageId: userMsgId,
									mode: "ongoing_fts5",
									text: `\n\n${ftsBlock}`,
								});
							}
							if (scene.kind === "recall") {
								emitMemoryRecallObservation(sessionId, {
									messageId: userMsgId,
									mode: "scene_cues",
									text: scene.payload,
								});
							}
							if (reunion.kind === "recall") {
								if (reunion.voicedOngoingNoteId !== undefined) {
									voiceNote(db, reunion.voicedOngoingNoteId, {
										projectPath: options.projectPath,
										sessionId,
									});
								}
								emitMemoryRecallObservation(sessionId, {
									messageId: userMsgId,
									mode: "reunion_greeting",
									text: reunion.payload,
								});
							}
							if (sensoryBlock) {
								emitMemoryRecallObservation(sessionId, {
									messageId: userMsgId,
									mode: "ongoing_fts5",
									text: sensoryBlock,
								});
							}
							if (worldDriveBlock) {
								emitMemoryRecallObservation(sessionId, {
									messageId: userMsgId,
									mode: "ongoing_fts5",
									text: worldDriveBlock,
								});
							}
						}
					}
					sessionLog(
						sessionId,
						`auto-search: attached ongoing recall to ${userMsgId} (fts=${ftsBlock ? "hit" : "none"}, scene=${scene.kind === "recall" ? "hit" : scene.reason}, reunion=${reunion.kind === "recall" ? "hit" : reunion.reason}, sensory=${sensoryBlock ? "hit" : "none"}, world-drive=${worldDriveBlock ? worldDriveTurn ?? "hit" : "none"})`,
					);
					return messages;
				}

				const rawPrompt = extractUserPromptText(userMsg);
				const minPromptChars =
					options.minPromptChars ?? DEFAULT_MIN_PROMPT_CHARS;
				if (rawPrompt.length < minPromptChars) {
					await writeNoHintAndReconcile("too-short");
					return messages;
				}

				let results: UnifiedSearchResult[] | null;
				try {
					results = await wait(
						withAutoSearchDeadline(async (signal, checkDeadline) => {
							args.passGuard?.assert();
							if (checkDeadline()) return null;
							const memoryEnabled = snapshot?.features.memoryEnabled ?? true;
							// Use the snapshot's history setting for query embedding, independently
							// of memory.enabled. Memory and git-commit retrieval have separate gates.
							const embeddingEnabled = snapshot
								? snapshot.historyEnabled
								: true;
							const gitCommitsEnabled = snapshot?.gitCommitEnabled ?? false;
							const searchOptions: UnifiedSearchOptions = {
								autoSearchDiagnostics: observation.diagnostics,
								limit: 10,
								maxMessageOrdinal: Math.max(
									0,
									getLastCompartmentEndMessage(db, sessionId),
								),
								excludeMessageId: userMsgId,
								memoryEnabled,
								embeddingEnabled,
								gitCommitsEnabled,
								embedQuery: async (text, signal) => {
									const result = await wait(
										embedTextForProject(
											options.projectPath,
											text,
											signal,
											"query",
										),
									);
									args.passGuard?.assert();
									checkDeadline();
									return result;
								},
								isEmbeddingRuntimeEnabled: () => embeddingEnabled === true,
								visibleMemoryIds: options.visibleMemoryIds ?? null,
								// Leave primers out of automatic hints so primer updates cannot rewrite
								// cached request prefixes. Explicit ctx_search and the dashboard expose them.
								sources: ["memory", "message", "git_commit"],
								// Never wait for the history-chunk pool to be built: a
								// cold pool is warmed in the background for later turns.
								chunkPoolWarmOnly: true,
							};
							return searchAutoHint(
								db,
								sessionId,
								options.projectPath,
								rawPrompt,
								{
									...searchOptions,
									signal,
									countRetrievals: false,
								},
							);
						}, startedAt),
					);
				} catch (error) {
					args.passGuard?.assert();
					if (lifecycleSignal.aborted) return messages;
					if (error instanceof AutoSearchBusyError) {
						// An earlier search of this session is still running. Serve this
						// turn without a hint and freeze that decision, as a timeout does.
						observation.finish("timeout", "worker-busy");
						void persistAutoSearchSkip(db, sessionId, userMsgId);
						return messages;
					}
					// This pass serves the user message without a hint. Freeze that decision
					// before returning so a recovered search cannot rewrite cached bytes.
					await writeNoHintAndReconcile("error");
					return messages;
				}

				args.passGuard?.assert();
				if (lifecycleSignal.aborted) return messages;
				try {
					if (results === null) {
						// The request was served without a hint; retries of this turn must
						// keep those bytes rather than append a late search result.
						observation.finish("timeout");
						void persistAutoSearchSkip(db, sessionId, userMsgId);
						return messages;
					}

					if (results.length === 0) {
						await writeNoHintAndReconcile("empty");
						return messages;
					}

					const scoreThreshold =
						options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
					results = selectAutoSearchResults(results, scoreThreshold);
					if (results.length === 0) {
						await writeNoHintAndReconcile("below-threshold");
						return messages;
					}

					const hintText = buildAutoSearchHint(results, {
						wordRules: options.wordRules,
						query: rawPrompt,
					});
					if (!hintText) {
						await writeNoHintAndReconcile("empty");
						return messages;
					}

					// Prefix with two newlines so the hint is a separate text block.
					const payload = `\n\n${hintText}`;
					args.passGuard?.assert();
					const outcome = persistAutoSearchDecision(
						db,
						sessionId,
						{
							messageId: userMsgId,
							decision: "hint",
							text: payload,
						},
						startedAt,
					);
					args.passGuard?.assert();
					if (outcome === null) {
						void persistAutoSearchSkip(db, sessionId, userMsgId);
						observation.finish("timeout");
						return messages;
					}
					if (!outcome.ok) {
						observation.finish("error", outcome.kind);
						return messages;
					}
					if (outcome.decision.decision === "hint") {
						if (appendHintToUserMessage(userMsg, outcome.decision.text)) {
							emitMemoryRecallObservation(sessionId, {
								messageId: userMsgId,
								mode: "unified_hint",
								text: outcome.decision.text,
							});
						}
					}
					observation.finish(
						outcome.decision.decision === "hint" ? "attached" : "no-candidates",
					);

					return messages;
				} finally {
					if (!lifecycleSignal.aborted && results !== null) {
						args.passGuard?.assert();
						void queueAutoSearchBackfill(
							db,
							sessionId,
							options.projectPath,
							rawPrompt,
						);
					}
				}
			},
			() => {
				args.passGuard?.assert();
				if (getUnpublishedAutoSearchNoHint(sessionId, userMsgId) !== undefined)
					return;
				if (wasAutoSearchSkipped(db, sessionId, userMsgId)) return;
				const decision = getAutoSearchHintDecisions(db, sessionId).find(
					(entry) => entry.messageId === userMsgId,
				);
				if (decision?.decision === "hint") {
					if (decision.text.includes("<memory-recall>")) {
						if (appendPayloadAtUserMessageTail(userMsg, decision.text)) {
							emitMemoryRecallObservation(sessionId, {
								messageId: userMsgId,
								// THE PAYLOAD NAMES ITS OWN LANE: a joining pass replays a persisted decision whose
								// text is all it holds, and a scene cue is the only one of the two that carries the
								// direction sentence. Labelling every `<memory-recall>` here `ongoing_fts5` would make a
								// scene recall indistinguishable in the trace from a spoken one.
								mode: decision.text.includes(SCENE_CUE_BEHAVIOUR_DIRECTION)
									? "scene_cues"
									: decision.text.includes(REUNION_RECALL_DIRECTION)
										? "reunion_greeting"
										: "ongoing_fts5",
								text: decision.text,
							});
						}
					} else if (appendHintToUserMessage(userMsg, decision.text)) {
						emitMemoryRecallObservation(sessionId, {
							messageId: userMsgId,
							mode: "unified_hint",
							text: decision.text,
						});
					}
				}
			},
		),
	);
	return messages;
}

/**
 * Session cleanup hook. Call from Pi's session shutdown/delete lifecycle to
 * release the per-turn cache entry for that session.
 */
export function clearAutoSearchForPiSession(sessionId: string): void {
	clearAutoSearchTimeoutForSession(sessionId);
	sceneCueFrames.delete(sessionId);
	// Auto-search decisions live in session_meta and are cleared by clearSession().
}
