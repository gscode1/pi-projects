import { test } from "node:test";
import assert from "node:assert/strict";
import { agentLabel } from "../src/footer.ts";

test("agentLabel: agent, short model and effort; unset parts omitted", { timeout: 5000 }, () => {
  assert.equal(agentLabel({ agent: "claude", model: "opus", thinking: "high" }), "claude opus/high");
  assert.equal(agentLabel({ agent: "pi", model: "anthropic/claude-sonnet-4-5-20250929", thinking: "low" }), "pi claude-sonnet-4-5/low");
  assert.equal(agentLabel({ agent: "pi", model: "gpt-5" }), "pi gpt-5");
  assert.equal(agentLabel({ agent: "agy", thinking: "medium" }), "agy medium");
  assert.equal(agentLabel({ agent: "agy" }), "agy");
});
