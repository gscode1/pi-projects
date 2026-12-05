import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentLabel, footerLines } from "../src/footer.ts";

test("agentLabel: agent, short model and effort; unset parts omitted", { timeout: 5000 }, () => {
  assert.equal(agentLabel({ agent: "claude", model: "opus", thinking: "high" }), "claude opus/high");
  assert.equal(agentLabel({ agent: "pi", model: "anthropic/claude-sonnet-4-5-20250929", thinking: "low" }), "pi claude-sonnet-4-5/low");
  assert.equal(agentLabel({ agent: "pi", model: "gpt-5" }), "pi gpt-5");
  assert.equal(agentLabel({ agent: "agy", thinking: "medium" }), "agy medium");
  assert.equal(agentLabel({ agent: "agy" }), "agy");
});

test("footerLines line 2: model (effort) then usage on the left; parens only for reasoning models", { timeout: 5000 }, () => {
  const line2 = (model: object | undefined, thinkingLevel: string, percent: number | null) => {
    const c = { cwd: "/x", model, thinkingLevel, getContextUsage: () => ({ percent, contextWindow: 1e6 }) } as unknown as ExtensionContext;
    return footerLines(c, null, new Map(), (col, t) => `<${col}>${t}</${col}>`, 80)[1]!;
  };
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "medium", 6.5), "<dim>claude-opus-5-5 (medium) </dim><dim>6.5%/1M</dim>");
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "off", 95), "<dim>claude-opus-5-5 (off) </dim><error>95.0%/1M</error>");
  assert.equal(line2({ id: "gpt-x", reasoning: false }, "off", 80), "<dim>gpt-x </dim><warning>80.0%/1M</warning>");
  assert.equal(line2(undefined, "off", null), "<dim>no-model </dim><dim>?/1M</dim>");
});
