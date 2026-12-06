import { test } from "node:test";
import assert from "node:assert/strict";
import { viewLines } from "../src/view.ts";

const jsonl = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

test("pi: assistant text, tool calls with their first argument, failed tools and model errors", { timeout: 5000 }, () => {
  const out = jsonl(
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "the brief" }] } },
    { type: "tool_execution_start", toolName: "bash", args: { command: "cd /w/t1 && npm test\n--watch", timeout: 30 } },
    { type: "tool_execution_end", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "exit 1" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done.\nPR open." }] } },
    { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" } },
  );
  assert.deepEqual(viewLines("pi", out + "{\"type\":\"mess"), ["→ bash npm test --watch", "✗ exit 1", "Done.", "PR open.", "✗ overloaded"]);
});

test("claude: text and tool_use blocks, tool errors and an error result", { timeout: 5000 }, () => {
  const out = jsonl(
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "text", text: "Checking." }, { type: "tool_use", name: "Read", input: { file_path: "/a.ts" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "denied" }] } },
    { type: "result", subtype: "success", is_error: true, result: "API error" },
  );
  assert.deepEqual(viewLines("claude", out), ["Checking.", "→ Read /a.ts", "✗ denied", "✗ success: API error"]);
});

test("agy: deltas joined per step, a tool step shown once, stderr and an error result; escapes removed", { timeout: 5000 }, () => {
  const step = (step_index: number, s: object) => ({ event: "step_update", step_update: { step_index, ...s } });
  const tool = { step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "ls" } } };
  const out = "npm warn x\n" + jsonl(
    step(2, { step_type: "agent_response", text_delta: "hel" }),
    step(2, { step_type: "agent_response", text_delta: "lo\x1b[2J" }),
    step(3, { ...tool, state: "ACTIVE" }),
    step(3, { ...tool, state: "DONE" }),
    { event: "result", result: { status: "ERROR", error: "quota" } },
  );
  assert.deepEqual(viewLines("agy", out), ["npm warn x", "hello [2J", "→ run_command ls", "✗ quota"]);
});

test("opencode: text parts, tool calls, a failed tool and an error event", { timeout: 5000 }, () => {
  const out = jsonl(
    { type: "text", part: { text: "Checking." } },
    { type: "tool_use", part: { tool: "bash", state: { status: "error", input: { command: "ls" }, error: "denied" } } },
    { type: "error", error: { message: "quota" } },
  );
  assert.deepEqual(viewLines("opencode", out), ["Checking.", "→ bash ls", "✗ denied", "✗ quota"]);
});

test("codex: messages, shell commands without the shell, edits, a failed command and a failed turn", { timeout: 5000 }, () => {
  const out = jsonl(
    { type: "item.started", item: { type: "command_execution", command: "/bin/zsh -lc \"npm test\"" } },
    { type: "item.completed", item: { type: "command_execution", exit_code: 1, aggregated_output: "1 failing" } },
    { type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts" }, { path: "b.ts" }] } },
    { type: "item.completed", item: { type: "agent_message", text: "Fixed." } }, { type: "turn.failed", error: { message: "quota" } },
  );
  assert.deepEqual(viewLines("codex", out), ['→ shell "npm test"', "✗ exit 1: 1 failing", "→ edit a.ts b.ts", "Fixed.", "✗ quota"]);
});
