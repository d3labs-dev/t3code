import { assert, describe, it } from "@effect/vitest";
import { t3CodeOrchestrationSections } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import { loadMcpBridge } from "./mcpBridge.testkit.ts";

describe("Pi orchestration prompt section", () => {
  it.each([
    { name: "a Bot's thread", botInstructions: "You are Scout.\n\nRoster: scout, builder." },
    { name: "a plain thread", botInstructions: undefined },
  ])("appends the Bot profile only to a Bot's thread: $name", async ({ botInstructions }) => {
    const bridge = await loadMcpBridge(botInstructions === undefined ? {} : { botInstructions });
    const sections: Record<string, string> = {};
    const hook = bridge.handlers.get("before_agent_start")!;
    const appended = await hook({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
    await hook(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    const plain = [...t3CodeOrchestrationSections(false), PULL_REQUEST_LINKING_INSTRUCTIONS].join(
      "\n\n",
    );
    const expected = botInstructions === undefined ? plain : `${plain}\n\n${botInstructions}`;
    assert.equal(appended?.systemPrompt, `base\n\n${expected}`);
    assert.equal(sections.t3_code_orchestration, expected);
  });
});
