import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { footerLines } from "../src/footer.ts";
import { agentLabel } from "../src/state.ts";

test("agentLabel: agent, short model and effort; unset parts omitted", { timeout: 5000 }, () => {
  assert.equal(agentLabel({ agent: "claude", model: "opus", thinking: "high" }), "claude opus/high");
  assert.equal(agentLabel({ agent: "pi", model: "anthropic/claude-sonnet-4-5-20250929", thinking: "low" }), "pi claude-sonnet-4-5/low");
  assert.equal(agentLabel({ agent: "pi", model: "gpt-5" }), "pi gpt-5");
  assert.equal(agentLabel({ agent: "pi", thinking: "medium" }, ["--model", "a/x", "--model", "anthropic/claude-sonnet-5-5"]), "pi claude-sonnet-5-5/medium");
  assert.equal(agentLabel({ agent: "agy", thinking: "medium" }), "agy medium");
  assert.equal(agentLabel({ agent: "agy" }), "agy");
});

test("footerLines line 2: right-aligned model, effort and usage; parens only for reasoning models", { timeout: 5000 }, () => {
  // Real escapes, so the width maths ignores colours as it does in pi.
  const codes = { dim: 2, warning: 33, error: 31 };
  const sgr = (col: keyof typeof codes, t: string) => `\x1b[${codes[col]}m${t}\x1b[0m`;
  const line2 = (model: object | undefined, thinkingLevel: string, percent: number | null) => {
    const c = { cwd: "/x", model, thinkingLevel, getContextUsage: () => ({ percent, contextWindow: 1e6 }) } as unknown as ExtensionContext;
    return footerLines(c, null, new Map(), sgr, 80)[1]!;
  };
  const row = (head: string, col: keyof typeof codes, usage: string) => " ".repeat(80 - head.length - usage.length) + sgr("dim", head) + sgr(col, usage);
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "medium", 6.5), row("claude-opus-5-5 (medium) ", "dim", "6.5%/1M"));
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "off", 95), row("claude-opus-5-5 (off) ", "error", "95.0%/1M"));
  assert.equal(line2({ id: "gpt-x", reasoning: false }, "off", 80), row("gpt-x ", "warning", "80.0%/1M"));
  assert.equal(line2(undefined, "off", null), row("no-model ", "dim", "?/1M"));
});

test("footerLines line 1: path and branch right-aligned, dim", { timeout: 5000 }, () => {
  const c = { cwd: "/x", getContextUsage: () => undefined } as unknown as ExtensionContext;
  const l = footerLines(c, "main", new Map(), (_col, t) => `\x1b[2m${t}\x1b[0m`, 20)[0]!;
  assert.equal(l, " ".repeat(11) + "\x1b[2m/x (main)\x1b[0m");
});
