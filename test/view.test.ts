import { test } from "node:test";
import assert from "node:assert/strict";
import { changeTree, viewLines } from "../src/view.ts";
import { MIDTURN } from "../src/home.ts";
import { readFileSync } from "node:fs";
import { fixture } from "./helpers.ts";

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

test("agy ACP: chunks joined per message, tool calls, errors; a session/load replay is not shown", { timeout: 5000 }, () => {
  const read = (name: string) => readFileSync(fixture(name), "utf8"); // real agy 1.5.25 output
  assert.deepEqual(viewLines("agy", read("agy-acp-steer")), ["→ run_command sleep 25; echo SLEPT", "Waiting for the command to finish.", "The command printed `SLEPT`.", "", "BANANA"]);
  assert.deepEqual(viewLines("agy", read("agy-acp-load")), ["BANANA"]);
  const update = (u: object) => ({ jsonrpc: "2.0", method: "session/update", params: { update: u } });
  const out = jsonl({ jsonrpc: "2.0", id: 2, result: { sessionId: "s" } }, update({ sessionUpdate: "tool_call", title: "rm x", status: "pending" }), update({ sessionUpdate: "tool_call_update", title: "rm x", status: "failed" }),
    { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Unknown model ID: x" } }, { jsonrpc: "2.0", id: 4, result: { stopReason: "refusal" } });
  assert.deepEqual(viewLines("agy", out), ["→ rm x {}", "✗ rm x failed", "✗ Unknown model ID: x", "✗ agy stopped: refusal"]);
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

test("changeTree: folders first and sorted, one row per path with every thread's tag, collapsed folders hide their files", { timeout: 5000 }, () => {
  const c = (thread: string, rel: string, dirty = false) => ({ thread, rel, file: `/w/${thread}/${rel}`, dirty });
  const changes = [c("t1", "src/a.ts"), c("t2", "src/a.ts", true), c("t1", "README.md"), c("t2", "src/lib/b.ts")];
  const rows = changeTree(changes, new Set());
  assert.deepEqual(rows.map((r) => `${r.depth}${r.dir ? "d" : "f"} ${r.name}`), ["0d src", "1d lib", "2f b.ts", "1f a.ts", "0f README.md"]);
  assert.deepEqual(rows[3]!.changes!.map((x) => [x.thread, x.dirty]), [["t1", false], ["t2", true]]);
  assert.deepEqual(changeTree(changes, new Set(["src/"])).map((r) => r.name), ["src", "README.md"]);
  assert.deepEqual(changeTree(changes, new Set(["src/lib/"])).map((r) => r.name), ["src", "lib", "a.ts", "README.md"]);
});

test("a line that is just null, a number or a string is skipped, not a crash", { timeout: 5000 }, () => {
  const out = "null\n42\n\"x\"\n" + jsonl({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  assert.deepEqual(viewLines("pi", out), ["ok"]);
});

test("a message handed to a running claude turn shows as the coordinator's; its own prompt and tool results do not", () => {
  const user = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } });
  assert.deepEqual(viewLines("claude", [user("brief"), user(`${MIDTURN}use X`), user([{ type: "tool_result", content: "ok" }])].join("\n")), ["› coordinator: use X"]);
});
