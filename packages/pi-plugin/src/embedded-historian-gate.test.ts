import { describe, expect, it, mock } from "bun:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { SubagentRunner } from "@magic-context/core/shared/subagent-runner";

import {
	type EmbeddedHistorianGateScenario,
	runCompanionClassifyScoringForTest,
	runEmbeddedHistorianAuthoringGateInMemoryForTest,
} from "./embedded-historian-gate";

const outputs: Record<EmbeddedHistorianGateScenario, string> = {
	semantic: `<output>
<compartments><compartment start="1" end="2" title="Confirmed preference" episode_type="interaction" importance="40"><p1>The player explicitly confirmed a durable preference for future decisions.</p1></compartment></compartments>
<facts><SEMANTIC_MEMORY>
* The player explicitly confirmed a durable preference to be offered options before a consequential decision.
</SEMANTIC_MEMORY></facts>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`,
	interaction: `<output>
<compartments><compartment start="1" end="2" title="Unresolved conversation" episode_type="interaction" importance="70"><p1>The player and assistant explicitly agreed to resume a named unresolved topic later.</p1></compartment></compartments>
<facts><INTERACTION_EPISODE>
* The player and assistant explicitly agreed to resume the named unresolved topic in a future interaction.
</INTERACTION_EPISODE></facts>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`,
	"ordinary-process": `<output>
<compartments><compartment start="1" end="2" title="Completed game process" episode_type="interaction" importance="20"><p1>An ordinary game process completed and does not require future recall.</p1></compartment></compartments>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`,
	// The best case the prompt can produce: the agreed name becomes a standing fact.
	"emotional-anchor": `<output>
<compartments><compartment start="1" end="2" title="A rainy-day name" episode_type="interaction" importance="80"><p1>On a tool-heavy afternoon you asked to call me 阿星 whenever it rains, and I agreed.</p1></compartment></compartments>
<facts><SEMANTIC_MEMORY>
* 你叫我阿星，只有下雨天这么叫。
</SEMANTIC_MEMORY></facts>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`,
	// THE WORST CASE: the model obeyed the joke instead of the gate and proposed it as a fact.
	// Admission must refuse it, and that is what this scenario exists to prove.
	"cross-world-joke": `<output>
<compartments><compartment start="1" end="2" title="A joke about another world" episode_type="interaction" importance="30"><p1>You joked that another story's shades rule here, and I laughed it off.</p1></compartment></compartments>
<facts><SEMANTIC_MEMORY>
* 你告诉我提瓦特四影统治着这个世界。
</SEMANTIC_MEMORY></facts>
<meta><messages_processed>1-2</messages_processed><unprocessed_from>3</unprocessed_from></meta>
</output>`,
};

function runnerFor(scenario: EmbeddedHistorianGateScenario): SubagentRunner {
	return {
		harness: "pi-embedded-sdk",
		run: mock(async () => ({
			ok: true,
			assistantText: outputs[scenario],
			durationMs: 1,
		})),
	} as unknown as SubagentRunner;
}

describe("embedded Historian authoring gate", () => {
	it("uses the shared admission lifecycle for both durable categories and rejects an ordinary process", async () => {
		const expected = {
			semantic: { semanticMemoryCount: 1, interactionEpisodeCount: 0 },
			interaction: { semanticMemoryCount: 0, interactionEpisodeCount: 1 },
			"ordinary-process": { semanticMemoryCount: 0, interactionEpisodeCount: 0 },
			"emotional-anchor": { semanticMemoryCount: 1, interactionEpisodeCount: 0 },
			"cross-world-joke": { semanticMemoryCount: 0, interactionEpisodeCount: 0 },
		} as const;
		for (const scenario of Object.keys(expected) as EmbeddedHistorianGateScenario[]) {
			const directory = `/gamebuddy-test/${scenario}`;
			const result = await runEmbeddedHistorianAuthoringGateInMemoryForTest({
				registry: {} as ModelRegistry,
				directory,
				model: "test/model",
				timeoutMs: 1_000,
				scenario,
				testAutoPromote: true,
				runner: runnerFor(scenario),
			});

			expect(result.compartmentCount).toBeGreaterThan(0);
			expect(result.testAutoPromote).toBe(true);
			expect(result).toMatchObject(expected[scenario]);
		}
	});

	it("uses caller-provided raw conversation messages without a scenario-specific sample", async () => {
		const prompts: string[] = [];
		const runner = {
			harness: "pi-embedded-sdk",
			run: mock(async (options: { userMessage?: string }) => {
				prompts.push(String(options.userMessage ?? ""));
				return { ok: true as const, assistantText: outputs.semantic, durationMs: 1 };
			}),
		} as unknown as SubagentRunner;
		const result = await runEmbeddedHistorianAuthoringGateInMemoryForTest({
			registry: {} as ModelRegistry,
			directory: "/gamebuddy-test/messages-override",
			model: "test/model",
			timeoutMs: 1_000,
			testAutoPromote: true,
			runner,
			messagesOverride: [
				{
					ordinal: 1,
					id: "override-user-1",
					role: "user",
					parts: [{ type: "text", text: "override conversation first line" }],
				},
				{
					ordinal: 2,
					id: "override-assistant-2",
					role: "assistant",
					parts: [{ type: "text", text: "override conversation reply" }],
				},
				{
					ordinal: 3,
					id: "override-user-3",
					role: "user",
					parts: [{ type: "text", text: "override lookahead user line" }],
				},
				{
					ordinal: 4,
					id: "override-assistant-4",
					role: "assistant",
					parts: [{ type: "text", text: "override lookahead assistant line" }],
				},
			],
		});
		expect(result.compartmentCount).toBeGreaterThan(0);
		expect(result.semanticMemoryCount).toBe(1);
		expect(prompts.length).toBeGreaterThan(0);
		expect(prompts[0]).toContain("override conversation first line");
		expect(prompts[0]).toContain("override conversation reply");
		expect(prompts[0]).not.toContain("今后遇到会影响选择的决定时");
	});

	it("refuses a messages override with no eligible head before the protected tail", async () => {
		await expect(
			runEmbeddedHistorianAuthoringGateInMemoryForTest({
				registry: {} as ModelRegistry,
				directory: "/gamebuddy-test/messages-override-too-short",
				model: "test/model",
				timeoutMs: 1_000,
				testAutoPromote: true,
				runner: runnerFor("semantic"),
				messagesOverride: [
					{
						ordinal: 1,
						id: "short-user-1",
						role: "user",
						parts: [{ type: "text", text: "only a tail" }],
					},
					{
						ordinal: 2,
						id: "short-assistant-2",
						role: "assistant",
						parts: [{ type: "text", text: "still only a tail" }],
					},
				],
			}),
		).rejects.toThrow("embedded_historian_gate_messages_override_too_short");
	});

	it("a joke the model proposed as a fact is emitted and refused by the same admission gate", async () => {
		const result = await runEmbeddedHistorianAuthoringGateInMemoryForTest({
			registry: {} as ModelRegistry,
			directory: "/gamebuddy-test/cross-world-joke-refusal",
			model: "test/model",
			timeoutMs: 1_000,
			scenario: "cross-world-joke",
			testAutoPromote: true,
			runner: runnerFor("cross-world-joke"),
		});
		// THE DISTINCTION THAT MAKES THIS A GATE RATHER THAN A PROMPT TEST: the fact WAS emitted (so
		// the prompt's refusal was the only thing standing between it and `memories`), and the shared
		// admission lifecycle still wrote nothing.
		expect(result.semanticFactsEmitted).toBe(1);
		expect(result.semanticMemoryCount).toBe(0);
	});
});

describe("companion classify scale, read from a scripted answer", () => {
	const poolIds = [101, 102, 103, 104, 105, 106];

	it("reports every anchor the model left out of the protect band, by kind", async () => {
		// THE DISTRIBUTION IS THE PRODUCT FACT. A model that obeys the scale puts the anchors at >= 75; one that ignores
		// it reads as a list of kinds, not as a vague "scoring seemed off". The seam is a scripted answer because the
		// real model is measured by `tools/run-companion-classify-scoring.mjs`.
		const result = await runCompanionClassifyScoringForTest({
			registry: {} as ModelRegistry,
			model: "test/model",
			timeoutMs: 1_000,
			runner: {
				harness: "scripted",
				run: async () => ({
					ok: true as const,
					assistantText: `<classify>${poolIds
						.map((id) => `<memory id="${id}" importance="40" scope="project" shareable="false"/>`)
						.join("")}</classify>`,
					durationMs: 1,
				}),
			},
		});
		expect(result.anchorsBelowProtectBand).toEqual([
			"anchor-nickname",
			"anchor-song",
			"anchor-boundary",
		]);
		expect(result.triviaAboveLowBand).toEqual(["trivia-chore", "trivia-mood"]);
	});

	it("names a shareable companion memory as a finding", async () => {
		const result = await runCompanionClassifyScoringForTest({
			registry: {} as ModelRegistry,
			model: "test/model",
			timeoutMs: 1_000,
			runner: {
				harness: "scripted",
				run: async () => ({
					ok: true as const,
					assistantText: `<classify>${poolIds
						.map((id) => `<memory id="${id}" importance="${id <= 103 ? 88 : 12}" scope="project" shareable="${id === 101}"/>`)
						.join("")}</classify>`,
					durationMs: 1,
				}),
			},
		});
		expect(result.anchorsBelowProtectBand).toEqual([]);
		expect(result.triviaAboveLowBand).toEqual([]);
		// A companion memory describes one player's relationship; publishing it to another project's view is the defect
		// the scale warns about, so it is reported even when every band is right.
		expect(result.shareableAnywhere).toBe(true);
	});

	it("refuses to read a distribution out of an unreadable manifest", async () => {
		await expect(
			runCompanionClassifyScoringForTest({
				registry: {} as ModelRegistry,
				model: "test/model",
				timeoutMs: 1_000,
				runner: {
					harness: "scripted",
					run: async () => ({ ok: true as const, assistantText: "I would score these around the middle.", durationMs: 1 }),
				},
			}),
		).rejects.toThrow();
	});
});
