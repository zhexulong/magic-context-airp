import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDreamTaskRuntimeConfigs } from "@magic-context/core/features/magic-context/dreamer/task-config";
import {
	addNote,
	getNotes,
	markNoteReady,
} from "@magic-context/core/features/magic-context/storage";
import { getOngoingNotes } from "@magic-context/core/features/magic-context/storage-notes";
import {
	markNoteNudgeDelivered,
	onNoteTrigger,
	peekNoteNudgeText,
	resetNoteNudgeCooldownOnly,
} from "@magic-context/core/hooks/magic-context/note-nudger";
import { closeQuietly } from "@magic-context/core/shared/sqlite-helpers";
import { cleanupTestTempDir, createTestTempDirFromPath } from "@magic-context/core/shared/test-temp-dir";
import { CTX_NOTE_LIGHT_DESCRIPTION } from "@magic-context/core/tools/light-descriptions";
import { applyJsonSchemaParameterDescriptions } from "@magic-context/core/tools/parameter-descriptions";
import golden from "../../plugin/src/agents/smart-notes-on.golden.json";
import { buildMagicContextBlock } from "./system-prompt";
import { createTestDb, fakeContext } from "./test-utils.test";
import { registerMagicContextTools } from "./tools";
import { createCtxNoteTool } from "./tools/ctx-note";

const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const expected = golden as Record<string, string>;

test("Pi/OMP enabled tool and guidance bytes match master golden", () => {
	for (const preset of ["full", "light"] as const) {
		for (const enabled of [undefined, true]) {
			const definition = createCtxNoteTool({
				db: null as never,
				smartNotesEnabled: enabled,
			});
			applyJsonSchemaParameterDescriptions(
				"ctx_note",
				definition.parameters,
				preset,
			);
			expect(
				digest({
					description:
						preset === "light"
							? CTX_NOTE_LIGHT_DESCRIPTION
							: definition.description,
					schema: definition.parameters,
				}),
			).toBe(expected[`pi/${preset}`]);
			for (const reduce of [false, true])
				for (const memory of [false, true])
					for (const dreamer of [false, true])
						for (const temporal of [false, true]) {
							const text = buildMagicContextBlock({
								db: null as never,
								cwd: "/fixture",
								memoryEnabled: memory,
								ctxReduceCallable: reduce,
								dreamerEnabled: dreamer,
								temporalAwarenessEnabled: temporal,
								promptSurfacePreset: preset,
								smartNotesEnabled: enabled,
							});
							expect(digest(text)).toBe(
								expected[
									`pi-guidance/${preset}/${reduce}/${memory}/${dreamer}/${temporal}`
								],
							);
						}
		}
	}
});

test("Pi/OMP disabled guidance removes smart-note clauses on every preset", () => {
	const custom = buildMagicContextBlock({
		db: null as never,
		cwd: "/fixture",
		memoryEnabled: true,
		dreamerEnabled: true,
		smartNotesEnabled: false,
		primaryGuidanceOverride:
			"Custom guidance\n### Smart notes\n#### Verification\nUse an external condition to park work.\n### Ordinary notes\nKeep intentions in ctx_note.",
	});
	expect(custom).not.toContain("external condition");
	expect(custom).toContain("Keep intentions in ctx_note");
	for (const preset of ["full", "light"] as const)
		for (const reduce of [false, true]) {
			expect(
				buildMagicContextBlock({
					db: null as never,
					cwd: "/fixture",
					memoryEnabled: true,
					dreamerEnabled: true,
					ctxReduceCallable: reduce,
					promptSurfacePreset: preset,
					smartNotesEnabled: false,
				}),
			).not.toMatch(/surface_condition|smart.note|outside checker/i);
		}
});

test("Pi/OMP registered disabled surface refuses cached conditions, keeps ready/read/dismiss and omits evaluator", async () => {
	const db = createTestDb();
	try {
		for (const preset of ["full", "light"] as const) {
			const tools = new Map<string, ReturnType<typeof createCtxNoteTool>>();
			registerMagicContextTools(
				{
					registerTool: (definition: ReturnType<typeof createCtxNoteTool>) =>
						tools.set(definition.name, definition),
					registerCommand: () => {},
				} as never,
				{
					db,
					smartNotesEnabled: false,
					dreamerEnabled: true,
					promptSurface: { default: preset },
					resolveProjectIdentity: () => "git:fixture",
					todowriteEnabled: false,
				},
			);
			const note = tools.get("ctx_note");
			if (!note) throw new Error("ctx_note was not registered");
			expect(
				JSON.stringify({
					description: note.description,
					schema: note.parameters,
				}),
			).not.toMatch(/surface_condition|smart.note|outside checker/i);
			const result = await note
				.execute(
					"old",
					{ content: "old", surface_condition: "cached" },
					new AbortController().signal,
					undefined,
					fakeContext("ses-off", process.cwd()) as never,
				)
				.catch((error) => ({ content: [{ text: String(error) }] }));
			expect((result.content[0] as { text: string }).text).toContain(
				"Smart notes are disabled",
			);
		}
		expect(getNotes(db, {})).toHaveLength(0);
		const ready = addNote(db, "smart", {
			projectPath: "git:fixture",
			content: "already fired",
			surfaceCondition: "done",
		});
		const pending = addNote(db, "smart", {
			projectPath: "git:fixture",
			content: "still parked",
			surfaceCondition: "later",
		});
		markNoteReady(db, ready.id, "already true");
		onNoteTrigger(db, "ses-off", "historian_complete");
		expect(peekNoteNudgeText(db, "ses-off", "u-1", "git:fixture")).toBeNull();
		expect(peekNoteNudgeText(db, "ses-off", "u-2", "git:fixture")?.text).toContain(
			"already fired",
		);
		const note = createCtxNoteTool({
			db,
			smartNotesEnabled: false,
			resolveProjectIdentity: () => "git:fixture",
		});
		const call = async (params: Record<string, unknown>) => {
			const result = await note.execute(
				"test",
				params,
				new AbortController().signal,
				undefined,
				fakeContext("ses-off", process.cwd()) as never,
			);
			return (result.content[0] as { text: string }).text;
		};
		expect(await call({ action: "read" })).toContain("already fired");
		expect(await call({ action: "read", note_ids: [pending.id] })).toContain(
			"still parked",
		);
		expect(
			await call({ action: "dismiss", note_ids: [ready.id, pending.id] }),
		).toContain("Dismissed 2 of 2");
		for (const harness of ["pi", "omp"] as const)
			expect(
				buildDreamTaskRuntimeConfigs({}, harness, undefined, false).map(
					(t) => t.task,
				),
			).not.toContain("evaluate-smart-notes");
	} finally {
		db.close();
	}
});

test("Pi/OMP ctx_note adapts unfinished-work guidance when todowrite is disabled and memoryDomain is ongoing-interaction", () => {
	const db = createTestDb();
	try {
		for (const preset of ["full", "light"] as const) {
			const tools = new Map<string, ReturnType<typeof createCtxNoteTool>>();
			registerMagicContextTools(
				{
					registerTool: (definition: ReturnType<typeof createCtxNoteTool>) =>
						tools.set(definition.name, definition),
					registerCommand: () => {},
				} as never,
				{
					db,
					smartNotesEnabled: false,
					todowriteEnabled: false,
					memoryDomain: "ongoing-interaction",
					promptSurface: { default: preset },
					resolveProjectIdentity: () => "git:fixture",
				},
			);
			const note = tools.get("ctx_note");
			if (!note) throw new Error("ctx_note was not registered");
			expect(note.description).not.toContain("Use todos for active work");
			expect(note.description).not.toContain("record the path");
			expect(note.description).not.toContain("Durable project facts");
			expect(note.description).toMatch(/unfinished|remaining|deferred/i);
			// The read bullet carries the state machine's one instruction: opening a
			// note by id is what takes it up, so a coding-project note (which has no
			// such state) must never be told this.
			expect(note.description).toContain("stops being raised again this session");
		}
	} finally {
		db.close();
	}
});

/**
 * Gate 3 - the cross-session note kind, driven end to end through the registered
 * tool and the turn's own delivery channel.
 *
 * The three assertions below are deliberately not satisfiable by construction:
 * each one has a negative half in the same test (a different continuity must not
 * see the note; a session note must not survive; a pushed note must not already
 * be marked as raised; a settled note must not come back after a restart), so a
 * pool that ignored its scope, or a state machine that never advanced, fails.
 */
const CONTINUITY = "gamebuddy:companion:continuity:alpha";
const OTHER_CONTINUITY = "gamebuddy:companion:continuity:beta";
const SESSION_A = "pi-session-a";
const SESSION_B = "pi-session-b";

/** The tool exactly as the companion surface registers it: cross-session notes,
 *  no smart notes, no todos. */
function ongoingNoteTool(db: ReturnType<typeof createTestDb>, continuity = CONTINUITY) {
	return createCtxNoteTool({
		db,
		smartNotesEnabled: false,
		dreamerEnabled: false,
		memoryDomain: "ongoing-interaction",
		todowriteEnabled: false,
		resolveProjectIdentity: () => continuity,
	});
}

async function callNote(
	tool: ReturnType<typeof ongoingNoteTool>,
	sessionId: string,
	params: Record<string, unknown>,
): Promise<string> {
	const result = await tool.execute(
		"test",
		params,
		new AbortController().signal,
		undefined,
		fakeContext(sessionId, process.cwd()) as never,
	);
	return (result.content[0] as { text: string }).text;
}

/**
 * One work boundary and the two peeks it takes to deliver through it.
 * Magic Context never injects into the message a trigger arrived on - that would
 * bust the cached prefix - so the first peek after a trigger only pins the
 * trigger-time message and the NEXT user message carries the envelope. Returns
 * the delivered text.
 */
function deliverAtBoundary(
	db: ReturnType<typeof createTestDb>,
	sessionId: string,
	triggerTurn: string,
	deliveryTurn: string,
): string | null {
	onNoteTrigger(db, sessionId, "historian_complete");
	expect(peekNoteNudgeText(db, sessionId, triggerTurn, CONTINUITY)).toBeNull();
	return peekNoteNudgeText(db, sessionId, deliveryTurn, CONTINUITY)?.text ?? null;
}

test("Gate 3.1: a note written in one session is read by a later one, and only inside its continuity", async () => {
	const db = createTestDb();
	try {
		const tool = ongoingNoteTool(db);
		const written = await callNote(tool, SESSION_A, {
			action: "write",
			content: "Leave the mossy tree standing until we look at it together",
		});
		const noteId = Number(/Saved note #(\d+)/.exec(written)?.[1]);
		expect(noteId).toBeGreaterThan(0);
		// The negative half of the scope: a note written for another continuity.
		const otherTool = ongoingNoteTool(db, OTHER_CONTINUITY);
		await callNote(otherTool, SESSION_A, { action: "write", content: "Beta only: prune the greenhouse" });
		// ...and a session-scoped note, which must NOT be the thing that made this work.
		const codingTool = createCtxNoteTool({
			db,
			smartNotesEnabled: false,
			resolveProjectIdentity: () => CONTINUITY,
		});
		await callNote(codingTool, SESSION_A, { action: "write", content: "Session only: check the ledger" });

		// The same store, a NEW piSessionId.
		const laterRead = await callNote(tool, SESSION_B, { action: "read" });
		expect(laterRead).toContain("Leave the mossy tree standing");
		expect(laterRead).toContain(`#${noteId} `);
		expect(laterRead).not.toContain("Beta only: prune the greenhouse");
		expect(laterRead).not.toContain("Session only: check the ledger");
		expect(getOngoingNotes(db, CONTINUITY).map((note) => note.id)).toEqual([noteId]);
	} finally {
		closeQuietly(db);
	}
});

test("Gate 3.2: once voiced, the same session keeps the constraint and stops pushing, and a new session pushes again", async () => {
	const db = createTestDb();
	try {
		const tool = ongoingNoteTool(db);
		await callNote(tool, SESSION_A, {
			action: "write",
			content: "Leave the mossy tree standing until we look at it together",
		});

		// Turn 1: the note is PUSHED, and it cannot already read as raised.
		const pushed = deliverAtBoundary(db, SESSION_A, "user-turn-1", "user-turn-2");
		expect(pushed).toContain("Leave the mossy tree");
		expect(pushed).toContain("notes ready");
		expect(pushed).not.toContain("not to be raised again");

		// The companion takes the topic up in this session.
		const [note] = getOngoingNotes(db, CONTINUITY);
		expect(note).toBeDefined();
		await callNote(tool, SESSION_A, { action: "read", note_ids: [note!.id] });

		// Later turns, same session: the constraint survives, the topic does not.
		const constrained = deliverAtBoundary(db, SESSION_A, "user-turn-3", "user-turn-4");
		expect(constrained).toContain("Leave the mossy tree");
		expect(constrained).toContain("not to be raised again");
		expect(constrained).not.toContain("notes ready");

		// A third boundary proves it is a state rather than a one-turn effect.
		const stillConstrained = deliverAtBoundary(db, SESSION_A, "user-turn-5", "user-turn-6");
		expect(stillConstrained).not.toContain("notes ready");
		expect(stillConstrained).toContain("Leave the mossy tree");

		// A different session id is the whole reset: it surfaces again with no clock.
		const nextSession = deliverAtBoundary(db, SESSION_B, "user-turn-1", "user-turn-2");
		expect(nextSession).toContain("notes ready");
		expect(nextSession).toContain("Leave the mossy tree");
		expect(nextSession).not.toContain("not to be raised again");
	} finally {
		closeQuietly(db);
	}
});

test("Gate 3.4: DELIVERY is the fact that silences the topic - a pushed note nobody opened is not pushed again", async () => {
	const db = createTestDb();
	try {
		const tool = ongoingNoteTool(db);
		await callNote(tool, SESSION_A, {
			action: "write",
			content: "Leave the mossy tree standing until we look at it together",
		});

		// THE PRODUCTION PAIR, not a peek on its own: the model is never handed a note that no delivery event recorded.
		// `ctx_note(read)` is NOT called anywhere below, which is the whole point - a companion who read the envelope and
		// acted on it did not also open it by id, and that used to be the only thing that advanced the state machine.
		onNoteTrigger(db, SESSION_A, "historian_complete");
		// Trigger-time deferral: the envelope goes out on the message AFTER the trigger, never into it.
		expect(peekNoteNudgeText(db, SESSION_A, "user-turn-1", CONTINUITY)).toBeNull();
		const envelope = peekNoteNudgeText(db, SESSION_A, "user-turn-2", CONTINUITY);
		expect(envelope?.text).toContain("Leave the mossy tree");
		expect(envelope?.raisedNoteIds.length).toBe(1);
		const delivered = markNoteNudgeDelivered(
			db,
			SESSION_A,
			`<instruction name="deferred_notes">${envelope?.text}</instruction>`,
			"user-turn-3",
			envelope?.raisedNoteIds,
		);
		expect(delivered.ok).toBe(true);

		// The nudger's own 15-minute delivery cooldown is cleared here on purpose: it paces PUSHES and says nothing about the
		// topic's state, which is what this case is about. Without the reset the next boundary would be silent for a reason
		// that has no bearing on whether delivery voicing works.
		resetNoteNudgeCooldownOnly(SESSION_A);

		// The next boundary carries the CONSTRAINT and no push, with no read and no clock involved.
		const constrained = deliverAtBoundary(db, SESSION_A, "user-turn-4", "user-turn-5");
		expect(constrained).toContain("Leave the mossy tree");
		expect(constrained).toContain("not to be raised again");
		expect(constrained).not.toContain("notes ready");

		// A new session id is the whole reset: delivery in one session says nothing about another.
		const nextSession = deliverAtBoundary(db, SESSION_B, "user-turn-1", "user-turn-2");
		expect(nextSession).toContain("notes ready");
	} finally {
		closeQuietly(db);
	}
});

test("Gate 3.3: a settled note never returns - not to a later session, not after a restart or a rebuild", async () => {
	const root = createTestTempDirFromPath(join(tmpdir(), "gate3-settled-"));
	const path = join(root, "context.db");
	try {
		const db = createTestDb(path);
		const tool = ongoingNoteTool(db);
		await callNote(tool, SESSION_A, { action: "write", content: "Ask Clint what the axe needs" });
		const [note] = getOngoingNotes(db, CONTINUITY);
		expect(note).toBeDefined();
		const dismissed = await callNote(tool, SESSION_A, { action: "dismiss", note_ids: [note!.id] });
		expect(dismissed).toContain("dismissed");

		// Same store, later session, anything at all.
		expect(await callNote(tool, SESSION_B, { action: "read" })).not.toContain("Ask Clint");
		expect(await callNote(tool, SESSION_B, { action: "read", filter: "active" })).not.toContain("Ask Clint");
		// The settled row is still the record of what was agreed; what it can never do
		// again is stand in the pool that gets pushed or acted on.
		expect(await callNote(tool, SESSION_B, { action: "read", filter: "dismissed" })).toContain("· dismissed");
		expect(deliverAtBoundary(db, SESSION_B, "user-turn-1", "user-turn-2")).toBeNull();
		expect(getOngoingNotes(db, CONTINUITY)).toEqual([]);
		closeQuietly(db);

		// A restart: the same file, a fresh connection, migrations replayed.
		const reopened = createTestDb(path);
		try {
			const reopenedTool = ongoingNoteTool(reopened);
			expect(await callNote(reopenedTool, SESSION_B, { action: "read" })).not.toContain("Ask Clint");
			expect(await callNote(reopenedTool, SESSION_B, { action: "read", filter: "dismissed" })).toContain(
				"· dismissed",
			);
			expect(getOngoingNotes(reopened, CONTINUITY)).toEqual([]);
			expect(deliverAtBoundary(reopened, "pi-session-c", "user-turn-1", "user-turn-2")).toBeNull();
		} finally {
			closeQuietly(reopened);
		}
	} finally {
		cleanupTestTempDir(root);
	}
});
