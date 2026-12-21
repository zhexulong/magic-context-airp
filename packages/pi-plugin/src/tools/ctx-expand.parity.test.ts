import { describe, expect, it } from "bun:test";
import { createCtxExpandTools } from "@magic-context/core/tools/ctx-expand/tools";
import { createTestDb } from "../test-utils.test";
import { createCtxExpandTool } from "./ctx-expand";

describe("ctx_expand cross-harness parameter parity", () => {
	it("advertises the same parameter names in OpenCode core and Pi", () => {
		const db = createTestDb();
		try {
			const core = createCtxExpandTools({ db }).ctx_expand as unknown as {
				args: Record<string, unknown>;
			};
			const pi = createCtxExpandTool({ db });
			const piParameters = pi.parameters as unknown as {
				properties: Record<string, unknown>;
			};
			expect(Object.keys(piParameters.properties).sort()).toEqual(
				Object.keys(core.args).sort(),
			);
			expect(Object.keys(piParameters.properties)).toContain("session");
		} finally {
			db.close();
		}
	});
});
