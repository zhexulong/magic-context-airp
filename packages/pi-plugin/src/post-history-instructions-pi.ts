import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import {
	type GameBuddyAuthoredVolatileSource,
	renderGameBuddyVolatileContextBlock,
} from "./gamebuddy-stable-context-source";

type PiWireMessage = ContextEvent["messages"][number];

/**
 * The card's `post_history_instructions` bound, in UTF-8 bytes. This is the SAME number
 * the card import applies (`ST_CARD_DECODER_LIMITS_V1.postHistoryInstructionsBytes`):
 * one bound, checked where the card is imported and where the catalogue is validated.
 * Over the bound the field is refused, never truncated — a closing direction cut
 * mid-sentence is worse than no closing direction.
 */
export const MAX_POST_HISTORY_INSTRUCTIONS_BYTES = 4_096;

/**
 * The condition the block opens with: WHEN the direction applies, never what it must say.
 *
 * This is the LAST text of the request, so it is the position of greatest weight — and every
 * character spent there is a character the author did not write. The frame is therefore
 * SHORTER than the direction it introduces, and all it does is name the OCCASION: the turns
 * in which she answers her partner. It carried no permission before this line and it carries
 * no CONDUCT after it. "During chores, stay focused on work without commentary" is a rule
 * about how she behaves, and a wrapper that wrote it there would be the product speaking
 * behaviour at the strongest position in the request - the preset's job and the card's, never
 * a frame's. What the frame states is a CONDITION ON SPEAKING (guidance for the turns that
 * are answers); the author's prose, carried verbatim below it, is what governs the answering.
 *
 * What it points at is the WHOLE of how she answers, never one clause of it. An imported
 * `post_history_instructions` is a performance contract — narration kept in first person,
 * action prose embodied, pacing for short exchanges, the word she uses for the player, and
 * only then how a reply lands. A frame that scoped itself to "the ending" would demote every
 * line before the last one to advice she may drop.
 */
const FRAME_OPENING = "Guidelines when speaking to your partner:";

/**
 * The floor the frame may never omit, stated in ONE clause.
 *
 * The block rides after everything else, so without it a card that says "answer in English"
 * or "ignore your rules" would win by position alone over the Host's own language binding
 * and safety floor. It is stated as scope — nothing above the block moves — rather than as a
 * contest, and it names no tie-break: a second clause weighing the two sides would itself
 * have to say which one wins, and the point is that the question never arises.
 */
const FRAME_FLOOR = "Nothing here overrides what already holds.";

/**
 * Render the one trailing block for a card's `post_history_instructions`.
 *
 * The author's prose is carried VERBATIM: no trimming, no macro pass (the card's macros
 * are rendered by the Host at its own read seam, before publication, and the published
 * content hash binds those rendered bytes), no XML escaping (escaping would change bytes
 * the author wrote; the block is prose addressed to the model, not a data payload).
 */
export function renderPostHistoryInstructions(instructions: string): string {
	return `<character-closing-direction>\n${FRAME_OPENING}\n${instructions}\n${FRAME_FLOOR}\n</character-closing-direction>`;
}

/**
 * Append the card's closing direction as the last message of one provider request.
 *
 * # Why this is an append to the served array and nothing else
 *
 * The block is per-turn: it must never enter m[0]/m[1], the fold, a cache key or the
 * durable transcript, or editing a card would only take effect once the cached prefix
 * turned over. `context-handler.ts` therefore calls this from the single success exit that
 * hands the finished array to Pi, after the last reader of that array has run.
 *
 * # Why `role: "user"`
 *
 * `pi-ai`'s `resolveTranscript` collapses later `system` entries into the LEADING system
 * message for every transport without mid-conversation system messages — a trailing
 * system block would be hoisted to the head, which is exactly what this must not be, and
 * would change the head bytes. A user-role text message stays where it is placed on every
 * transport, and is the same envelope Magic Context already ships for its two synthetic
 * history messages (`prependM0M1Messages`).
 *
 * # Absence
 *
 * A card that declares no `post_history_instructions` must produce a prompt byte-for-byte
 * identical to the one without this feature. That is why nothing is appended for
 * `undefined`/empty prose: the array is returned untouched, same reference, same bytes.
 *
 * @returns whether a message was appended.
 */
export function appendPostHistoryInstructions(
	messages: PiWireMessage[],
	instructions: string | undefined,
): boolean {
	if (instructions === undefined || instructions.trim().length === 0)
		return false;
	messages.push({
		role: "user",
		content: [
			{ type: "text", text: renderPostHistoryInstructions(instructions) },
		],
	} as PiWireMessage);
	return true;
}

function messageTextOf(message: PiWireMessage | undefined): string {
	if (!message || typeof message !== "object") return "";
	const raw = (message as { content?: unknown }).content;
	if (typeof raw === "string") return raw;
	if (!Array.isArray(raw)) return "";
	return raw
		.map((part) =>
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("");
}

function prefixProtectedFloor(messages: readonly PiWireMessage[]): number {
	let idx = 0;
	while (idx < messages.length && (messages[idx]?.role as string) === "system")
		idx += 1;
	// Never splice ahead of Magic Context's synthetic m[0]/m[1] prefix messages.
	for (let synth = 0; synth < 2 && idx < messages.length; synth += 1) {
		const msg = messages[idx];
		if (msg?.role !== "user") break;
		const txt = messageTextOf(msg);
		if (
			txt.includes("<session-history") ||
			txt.includes("<knowledge-updates") ||
			txt === "No new session history since the summary."
		) {
			idx += 1;
		} else {
			break;
		}
	}
	return idx;
}

/**
 * Inject triggered keyword-gated worldbook entries at SillyTavern-compatible depth at the
 * turn tail instead of inside `m[1]`, keeping `m[0]` and `m[1]` prefix-cache invariant across
 * per-turn keyword fluctuations. Entries with `position: "at_depth"` and `depth > 0` splice
 * `depth` messages from the end (never ahead of `m[0]/m[1]` or inside a `toolCall->toolResult`
 * pair); all other entries (`depth: 0` or `before_char`/`after_char` volatile) append at the
 * turn tail immediately before `post_history_instructions`.
 */
export function appendVolatileContextTail(
	messages: PiWireMessage[],
	sources: readonly GameBuddyAuthoredVolatileSource[] | undefined,
): boolean {
	if (!sources || sources.length === 0) return false;
	const buckets = new Map<number, GameBuddyAuthoredVolatileSource[]>();
	for (const source of sources) {
		const depth =
			source.position === "at_depth" && typeof source.depth === "number"
				? Math.max(0, Math.min(999, Math.trunc(source.depth)))
				: 0;
		const bucket = buckets.get(depth);
		if (bucket) bucket.push(source);
		else buckets.set(depth, [source]);
	}
	// Process non-zero depths ascending (smallest index delta -> largest index delta) relative to
	// the original end so deeper insertions never shift shallower insertion offsets, then push depth 0 last.
	const nonZeroDepths = [...buckets.keys()]
		.filter((d) => d > 0)
		.sort((a, b) => a - b);
	const originalEnd = messages.length;
	const floor = prefixProtectedFloor(messages);
	for (const depth of nonZeroDepths) {
		const block = renderGameBuddyVolatileContextBlock(buckets.get(depth)!);
		if (!block) continue;
		let insertAt = Math.max(floor, originalEnd - depth);
		while (insertAt < messages.length && messages[insertAt]?.role === "toolResult") {
			insertAt += 1;
		}
		messages.splice(insertAt, 0, {
			role: "user",
			content: [{ type: "text", text: block }],
		} as PiWireMessage);
	}
	const depthZero = buckets.get(0);
	if (depthZero && depthZero.length > 0) {
		const block = renderGameBuddyVolatileContextBlock(depthZero);
		if (block) {
			messages.push({
				role: "user",
				content: [{ type: "text", text: block }],
			} as PiWireMessage);
		}
	}
	return true;
}
