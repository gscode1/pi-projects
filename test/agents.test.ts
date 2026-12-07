import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agents, claudeSessionExists, newSessionId } from "../src/agents.ts";
import { fixture, tempDir } from "./helpers.ts";

const parse = (agent: "pi" | "claude" | "agy" | "opencode" | "codex", name: string) => agents[agent].parse(readFileSync(fixture(name), "utf8"));

test("pi: final text, usage and a model error despite exit 0", () => {
  const ok = parse("pi", "pi-ok");
  assert.equal(ok.final, "PELICAN-7");
  assert.equal(ok.error, null);
  assert.equal(ok.completed, true);
  assert.ok(ok.usage && ok.usage.input > 0 && (ok.usage.cost ?? 0) > 0);
  const bad = parse("pi", "pi-model-error");
  assert.match(bad.error ?? "", /not supported/);
  assert.equal(parse("pi", "pi-killed").completed, false);
  const end = (stopReason: string) => agents.pi.parse(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason } }));
  assert.equal(end("aborted").error, "request aborted");
  assert.match(end("length").error ?? "", /truncated/);
  const warning = "Warning: No project session found with id 's1'; creating a new session with that id.";
  assert.equal(agents.pi.parse(`\x1b[33m${warning}\x1b[39m\n{"type":"agent_end"}`).newSession, true);
  assert.equal(agents.pi.parse(JSON.stringify({ type: "tool_execution_end", result: warning })).newSession, false); // quoted by a tool
});

test("claude: all result texts, is_error over subtype, per-run cost, denials", () => {
  const ok = parse("claude", "claude-ok");
  assert.equal(ok.final, "HERON-4");
  assert.equal(ok.error, null);
  assert.ok(Math.abs((ok.usage?.cost ?? 0) - 0.083706) < 1e-6, "cost is this run's, not the session total");
  const two = parse("claude", "claude-two-results");
  assert.equal(two.final, "started\n\nThe `sleep 287` background command finished with exit code 0.");
  assert.match(parse("claude", "claude-is-error").error ?? "", /^success: There's an issue/);
  const maxTurns = { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (3)"] };
  assert.equal(agents.claude.parse(JSON.stringify(maxTurns)).error, "error_max_turns: Reached maximum number of turns (3)");
  const denied = parse("claude", "claude-denied");
  assert.equal(denied.error, null);
  assert.match(denied.final, /\(permission denied: Bash\)$/);
  const killed = parse("claude", "claude-killed");
  assert.equal(killed.completed, false);
  assert.equal(killed.usage, null);
});

test("argv: unattended flags, protected prompt, claude resumes only an existing session", () => {
  const pi = agents.pi.argv({ sessionId: "s1", prompt: "@file -x", model: "m", thinking: "high", extra: ["--model", "x", "--thinking", "low"] });
  // The thread's model and thinking come after agentArgs: the CLIs take the last one.
  assert.deepEqual(pi, ["pi", "-p", "--mode", "json", "--no-extensions", "--no-approve", "--session-id", "s1", "--model", "x", "--thinking", "low", "--model", "m", "--thinking", "high", " @file -x"]);
  const cx = agents.claude.argv({ sessionId: "s2", prompt: "p", model: "m", thinking: "high", extra: ["--effort", "low"] }).join(" ");
  assert.match(cx, /--effort low --model m --effort high --session-id s2/);
  const cl = agents.claude.argv({ sessionId: "00000000-0000-4000-8000-000000000000", prompt: "/x", extra: [] });
  assert.deepEqual(cl.slice(-4), ["--session-id", "00000000-0000-4000-8000-000000000000", "--", " /x"]);
  assert.ok(cl.includes("dontAsk") && cl.includes("project,local") && cl.includes("--strict-mcp-config"));
  const home = tempDir();
  assert.equal(claudeSessionExists("abc", home, ""), false);
  mkdirSync(join(home, ".claude", "projects", "-some-worktree"), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", "-some-worktree", "abc.jsonl"), "");
  assert.equal(claudeSessionExists("abc", home, ""), true);
  const config = tempDir(); // CLAUDE_CONFIG_DIR replaces ~/.claude
  assert.equal(claudeSessionExists("abc", home, config), false);
  mkdirSync(join(config, "projects", "-w"), { recursive: true });
  writeFileSync(join(config, "projects", "-w", "abc.jsonl"), "");
  assert.equal(claudeSessionExists("abc", home, config), true);
});

test("threads run no repo hooks or settings; agentArgs come later and can override", () => {
  const o = { sessionId: "s", prompt: "p", extra: ["EXTRA"] };
  const cl = agents.claude.argv(o);
  const at = cl.indexOf("--settings");
  assert.equal(cl[at + 1], '{"disableAllHooks":true}');
  assert.ok(at < cl.indexOf("EXTRA"));
  const pi = agents.pi.argv(o);
  assert.ok(pi.includes("--no-approve") && pi.indexOf("--no-approve") < pi.indexOf("EXTRA"));
});

test("research threads switch off the AGENTS.md and CLAUDE.md of the home and its parents", () => {
  const o = { sessionId: "s", prompt: "p", extra: [], noContext: true };
  assert.ok(agents.pi.argv(o).includes("--no-context-files"));
  assert.deepEqual(agents.claude.argv(o).slice(0, 3), ["env", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "claude"]);
  assert.ok(!agents.pi.argv({ ...o, noContext: false }).includes("--no-context-files"));
});

test("live pi and claude: the prompt leaves argv for stdin, research switches stay; a refused pi prompt ends the turn", () => {
  const o = { sessionId: "s", prompt: "PROMPT", extra: ["-e", "builtin:mcp"], noContext: true, live: true };
  assert.deepEqual(agents.pi.argv(o), ["pi", "--mode", "rpc", "--no-extensions", "--no-context-files", "--no-approve", "--session-id", "s", "-e", "builtin:mcp"]);
  const cl = agents.claude.argv(o);
  assert.deepEqual([cl.slice(0, 4), cl.slice(-5), cl.includes("PROMPT")], [["env", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "claude", "-p"], ["--session-id", "s", "--input-format", "stream-json", "--replay-user-messages"], false]);
  assert.deepEqual(JSON.parse(agents.pi.live!.line!("x")), { type: "prompt", message: "x", streamingBehavior: "steer" });
  const refused = { type: "response", command: "prompt", success: false, error: "No API key" };
  assert.deepEqual([agents.pi.parse(JSON.stringify(refused)).error, agents.pi.parse(JSON.stringify(refused)).completed, agents.pi.live!.settled!(refused)], ["No API key", true, true]);
  assert.equal(agents.claude.live!.read!({ type: "user", message: { content: [{ type: "tool_result" }] } }), null); // a tool result is no receipt
});

test("agy: -p last, thread model and effort after agentArgs, --conversation only once the id is known", () => {
  const first = agents.agy.argv({ sessionId: "", prompt: "-x", model: "m", thinking: "high", extra: ["--effort", "low"] });
  assert.deepEqual(first.slice(-10), ["--settings", '{"permissions":{"deny":["mcp(*)"]}}', "--effort", "low", "--model", "m", "--effort", "high", "-p", " -x"]);
  assert.ok(!first.includes("--conversation") && first.includes("--dangerously-skip-permissions"));
  assert.deepEqual(agents.agy.argv({ sessionId: "c1", prompt: "p", extra: [] }).slice(-4), ["--conversation", "c1", "-p", "p"]);
});

test("agy: answer, error and the id of a killed run", () => {
  const ok = parse("agy", "agy-ok");
  assert.deepEqual([ok.final, ok.error, ok.completed, ok.sessionId, ok.usage], ["MANGO-3", null, true, "c0ffee-1", { input: 150, output: 15 }]);
  assert.match(parse("agy", "agy-error").error ?? "", /not found/);
  const killed = parse("agy", "agy-killed");
  assert.deepEqual([killed.completed, killed.sessionId], [false, "c0ffee-2"]);
});

test("agy live: agy acp without --settings, --model or --effort; the model and effort become config options, the thread's first", () => {
  const extra = ["--settings", '{"permissions":{}}', "--model=x-low", "--effort", "low", "--add-dir", "/d"];
  assert.deepEqual(agents.agy.argv({ sessionId: "c1", prompt: "p", extra, live: true }), ["agy", "acp", "--dangerously-skip-permissions", "--add-dir", "/d"]);
  const config = agents.agy.live!.config!;
  assert.deepEqual(Object.entries(config({ sessionId: "", prompt: "", extra })), [["model", "x-low"], ["thought_level", "low"]]); // model first: a variant sets the level too
  assert.deepEqual(config({ sessionId: "", prompt: "", extra, model: "m", thinking: "high" }), { model: "m", thought_level: "high" });
  assert.deepEqual(config({ sessionId: "", prompt: "", extra: [] }), {});
});

// Real agy 1.5.25 output (t199, trimmed): a steer superseding the running prompt, and a session/load replay.
test("agy ACP: the text after the last tool call is the answer, usage sums every prompt, the last prompt answer decides", () => {
  const steer = parse("agy", "agy-acp-steer");
  assert.deepEqual([steer.final, steer.error, steer.completed, steer.sessionId], ["The command printed `SLEPT`.\n\nBANANA", null, true, "e369921c-f23e-4901-953a-d2d613b7f9f5"]);
  assert.deepEqual(steer.usage, { input: 11132 + 4908 + 18623, output: 166 + 106 + 126 + 107 });
  const load = parse("agy", "agy-acp-load");
  assert.deepEqual([load.final, load.sessionId], ["BANANA", "e369921c-f23e-4901-953a-d2d613b7f9f5"]); // not the replayed turn
  const refused = '{"jsonrpc":"2.0","result":{"sessionId":"s"},"id":2}\n{"jsonrpc":"2.0","error":{"code":-32602,"message":"Unknown model ID: x"},"id":3}';
  assert.deepEqual([agents.agy.parse(refused).error, agents.agy.parse(refused).completed], ["Unknown model ID: x", true]);
  const cut = agents.agy.parse('{"jsonrpc":"2.0","result":{"stopReason":"max_tokens"},"id":4}');
  assert.deepEqual([cut.error, agents.agy.parse(readFileSync(fixture("agy-acp-steer"), "utf8").split("\n").slice(0, -2).join("\n")).completed], ["agy stopped: max_tokens", false]);
});

test("opencode: env first, thinking as the model variant, a ses_ id, the prompt after --", () => {
  const a = agents.opencode.argv({ sessionId: "ses_1", prompt: "-x", model: "p/m", thinking: "high", extra: ["--agent", "build"] });
  assert.deepEqual(a.slice(0, 3), ["env", "OPENCODE_DISABLE_FILEWATCHER=1", "opencode"]); // /var/empty is macOS only
  assert.deepEqual(a.slice(-8), ["--agent", "build", "--model", "p/m#high", "--session", "ses_1", "--", " -x"]);
  assert.match(newSessionId("opencode"), /^ses_[0-9a-f]{32}$/);
  assert.equal(newSessionId("agy"), "");
});

// Real output of an anthropic/claude-haiku-5-5 turn (two tool calls, then the answer) and of the free-limit error.
test("opencode: last step's text, summed usage, an error event, and a run killed mid-step", () => {
  const ok = parse("opencode", "opencode-ok");
  assert.deepEqual([ok.final, ok.error, ok.completed, ok.usage?.input, ok.usage?.output], ["done-1", null, true, 29211, 141]);
  assert.ok((ok.usage?.cost ?? 0) > 0.0014);
  const bad = parse("opencode", "opencode-error");
  assert.deepEqual([bad.completed, bad.error], [true, "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models."]);
  const killed = agents.opencode.parse(readFileSync(fixture("opencode-ok"), "utf8").split("\n").slice(0, 6).join("\n"));
  assert.deepEqual([killed.completed, killed.final], [false, "done-1"]);
});

// codex-ok is a real run of codex 0.174.0; codex-error is built from its event types.
test("codex: no id until its first event, resume once known, thread model and effort as -c after agentArgs; parsing", () => {
  const first = agents.codex.argv({ sessionId: "", prompt: "-x", model: "m", thinking: "high", extra: ["-c", 'model="other"'] });
  assert.deepEqual(first, ["codex", "exec", "--json", "--ignore-user-config", "--dangerously-bypass-approvals-and-sandbox", "-c", 'model="other"', "-c", 'model="m"', "-c", 'model_reasoning_effort="high"', " -x"]);
  const extra = ["-m", "a", "--model", "b", "--model=c", "-c", "x=1"];
  assert.deepEqual(agents.codex.argv({ sessionId: "", prompt: "p", model: "m", extra }).slice(5, -1), ["-c", "x=1", "-c", 'model="m"']); // -m would win
  assert.deepEqual(agents.codex.argv({ sessionId: "", prompt: "p", extra }).slice(5, -1), extra);
  const next = agents.codex.argv({ sessionId: "c1", prompt: "p", extra: [] });
  assert.deepEqual([newSessionId("codex"), ...next.slice(0, 3), ...next.slice(-2)], ["", "codex", "exec", "resume", "c1", "p"]);
  const ok = parse("codex", "codex-ok");
  assert.deepEqual([ok.final, ok.error, ok.completed, ok.sessionId, ok.usage], ["done-1", null, true, "01a24a88-addc-7073-b58a-4f53fa6efe97", { input: 28783, output: 56 }]);
  const bad = parse("codex", "codex-error");
  assert.deepEqual([bad.completed, bad.error], [true, "usage limit reached"]);
  const killed = agents.codex.parse(readFileSync(fixture("codex-ok"), "utf8").split("\n").slice(0, 3).join("\n"));
  assert.deepEqual([killed.completed, killed.sessionId, killed.usage], [false, "01a24a88-addc-7073-b58a-4f53fa6efe97", null]);
});
