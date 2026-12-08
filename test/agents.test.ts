import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StdinLive } from "@gscode1/agent-adapters";
import { claudeSessionExists } from "@gscode1/agent-adapters/proc";
import { agents, newSessionId, turnCommand, type AgentName, type TurnOptions } from "../src/agents.ts";
import { fixture, tempDir } from "./helpers.ts";

const parse = (agent: AgentName, name: string) => agents[agent].parse(readFileSync(fixture(name), "utf8"));
const argv = (agent: AgentName, o: TurnOptions) => (({ bin, args }) => [bin, ...args])(turnCommand(agent, o));
const stdinOf = (agent: AgentName, o: TurnOptions) => turnCommand(agent, o).stdin;
const live = (agent: "pi" | "claude") => agents[agent].live as StdinLive;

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
  assert.match(parse("claude", "claude-is-error").error ?? "", /^There's an issue/);
  const maxTurns = { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (3)"] };
  assert.equal(agents.claude.parse(JSON.stringify(maxTurns)).error, "error_max_turns: Reached maximum number of turns (3)");
  const denied = parse("claude", "claude-denied");
  assert.equal(denied.error, null);
  assert.deepEqual(denied.denied, ["Bash"]); // pp-run adds them to the report
  const killed = parse("claude", "claude-killed");
  assert.equal(killed.completed, false);
  assert.equal(killed.usage, null);
});

test("argv: unattended flags, protected prompt on stdin, claude resumes only an existing session", () => {
  const o: TurnOptions = { sessionId: "s1", prompt: "@file -x", model: "m", thinking: "high", extra: ["--model", "x", "--thinking", "low"] };
  // The thread's model and thinking replace agentArgs' own: the package drops them from the caller's args.
  assert.deepEqual([argv("pi", o), stdinOf("pi", o)], [["pi", "-p", "--mode", "json", "--no-extensions", "--no-approve", "--model", "m", "--thinking", "high", "--session-id", "s1"], " @file -x"]);
  const cx = argv("claude", { sessionId: "s2", prompt: "p", model: "m", thinking: "high", extra: ["--effort", "low"] }).join(" ");
  assert.match(cx, /--model m --effort high --session-id s2/);
  assert.doesNotMatch(cx, /--effort low/);
  const c = { sessionId: "00000000-0000-4000-8000-000000000000", prompt: "/x", extra: [] };
  assert.deepEqual([argv("claude", c).slice(-2), stdinOf("claude", c)], [["--session-id", "00000000-0000-4000-8000-000000000000"], " /x"]);
  const cl = argv("claude", c);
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
  const cl = argv("claude", o);
  const at = cl.indexOf("--settings");
  assert.equal(cl[at + 1], '{"disableAllHooks":true}');
  assert.ok(at < cl.indexOf("EXTRA"));
  const pi = argv("pi", o);
  assert.ok(pi.includes("--no-approve") && pi.indexOf("--no-approve") < pi.indexOf("EXTRA"));
});

test("research threads switch off the AGENTS.md and CLAUDE.md of the home and its parents", () => {
  const o = { sessionId: "s", prompt: "p", extra: [], noContext: true };
  assert.ok(argv("pi", o).includes("--no-context-files"));
  assert.deepEqual(turnCommand("claude", o).env, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
  assert.ok(!argv("pi", { ...o, noContext: false }).includes("--no-context-files"));
});

test("live pi and claude: the prompt leaves argv for stdin, research switches stay; a refused pi prompt ends the turn", () => {
  const o = { sessionId: "s", prompt: "PROMPT", extra: ["-e", "builtin:mcp"], noContext: true, live: true };
  assert.deepEqual(argv("pi", o), ["pi", "--mode", "rpc", "--no-extensions", "--no-context-files", "--no-approve", "-e", "builtin:mcp", "--session-id", "s"]);
  const cl = argv("claude", o);
  assert.deepEqual([cl[0], turnCommand("claude", o).env, cl.slice(-5), cl.includes("PROMPT")], ["claude", { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, ["--session-id", "s", "--input-format", "stream-json", "--replay-user-messages"], false]);
  assert.equal(stdinOf("pi", o), `${live("pi").line("PROMPT")}\n`); // the first line; stdin stays open
  assert.deepEqual(JSON.parse(live("pi").line("x")), { type: "prompt", message: "x", streamingBehavior: "steer" });
  const refused = { type: "response", command: "prompt", success: false, error: "No API key" };
  assert.deepEqual([agents.pi.parse(JSON.stringify(refused)).error, agents.pi.parse(JSON.stringify(refused)).completed, live("pi").settled(refused)], ["No API key", true, true]);
  assert.equal(live("claude").read({ type: "user", message: { content: [{ type: "tool_result" }] } }), null); // a tool result is no receipt
});

test("agy: -p= last, the prompt on stdin, thread model and effort replace agentArgs' own, --conversation only once the id is known", () => {
  const o: TurnOptions = { sessionId: "", prompt: "-x", model: "m", thinking: "high", extra: ["--effort", "low"] };
  const first = argv("agy", o);
  assert.deepEqual(first.slice(-7), ["--settings", '{"permissions":{"deny":["mcp(*)"]}}', "--model", "m", "--effort", "high", "-p="]);
  assert.deepEqual(JSON.parse(stdinOf("agy", o)!), { event: "user", message: { role: "user", content: "-x" } });
  assert.ok(!first.includes("--conversation") && first.includes("--dangerously-skip-permissions"));
  assert.deepEqual(argv("agy", { sessionId: "c1", prompt: "p", extra: [] }).slice(-3), ["--conversation", "c1", "-p="]);
});

test("agy: answer, error and the id of a killed run", () => {
  const ok = parse("agy", "agy-ok");
  assert.deepEqual([ok.final, ok.error, ok.completed, ok.sessionId, ok.usage], ["MANGO-3", null, true, "c0ffee-1", { input: 150, output: 10, cost: null }]); // output includes thinking
  assert.match(parse("agy", "agy-error").error ?? "", /not found/);
  const killed = parse("agy", "agy-killed");
  assert.deepEqual([killed.completed, killed.sessionId], [false, "c0ffee-2"]);
});

test("agy live: agy acp without --settings, --model or --effort; the model and effort become config options, the thread's first", () => {
  const extra = ["--settings", '{"permissions":{}}', "--model=x-low", "--effort", "low", "--add-dir", "/d"];
  assert.deepEqual([argv("agy", { sessionId: "c1", prompt: "p", extra, live: true }), stdinOf("agy", { sessionId: "c1", prompt: "p", extra, live: true })], [["agy", "acp", "--dangerously-skip-permissions", "--add-dir", "/d"], ""]);
  const config = (o: Partial<TurnOptions>) => turnCommand("agy", { sessionId: "", prompt: "", extra, live: true, ...o }).config;
  assert.deepEqual(Object.entries(config({})!), [["model", "x-low"], ["thought_level", "low"]]); // model first: a variant sets the level too
  assert.deepEqual(config({ model: "m", thinking: "high" }), { model: "m", thought_level: "high" });
  assert.deepEqual(config({ extra: [] }), {});
});

// Real agy 1.5.25 output (t199, trimmed): a steer superseding the running prompt, and a session/load replay.
test("agy ACP: the text after the last tool call is the answer, usage sums every prompt, the last prompt answer decides", () => {
  const steer = parse("agy", "agy-acp-steer");
  assert.deepEqual([steer.final, steer.error, steer.completed, steer.sessionId], ["The command printed `SLEPT`.\n\nBANANA", null, true, "e369921c-f23e-4901-953a-d2d613b7f9f5"]);
  assert.deepEqual(steer.usage, { input: 11132 + 4908 + 18623, output: 166 + 126, cost: null }); // outputTokens include thoughtTokens
  const load = parse("agy", "agy-acp-load");
  assert.deepEqual([load.final, load.sessionId], ["BANANA", "e369921c-f23e-4901-953a-d2d613b7f9f5"]); // not the replayed turn
  const refused = '{"jsonrpc":"2.0","result":{"sessionId":"s"},"id":2}\n{"jsonrpc":"2.0","error":{"code":-32602,"message":"Unknown model ID: x"},"id":3}';
  assert.deepEqual([agents.agy.parse(refused).error, agents.agy.parse(refused).completed], ["Unknown model ID: x", true]);
  const cut = agents.agy.parse('{"jsonrpc":"2.0","result":{"stopReason":"max_tokens"},"id":4}');
  assert.deepEqual([cut.error, agents.agy.parse(readFileSync(fixture("agy-acp-steer"), "utf8").split("\n").slice(0, -2).join("\n")).completed], ["response truncated: output token limit reached", false]);
});

test("opencode: no file watcher, thinking as the model variant, its own ses_ id on every turn, the prompt on stdin (live: after --)", () => {
  const o: TurnOptions = { sessionId: "ses_1", prompt: "-x", model: "p/m", thinking: "high", extra: ["--agent", "build"] };
  const c = turnCommand("opencode", o);
  assert.deepEqual([c.bin, c.env, c.stdin], ["opencode", { OPENCODE_DISABLE_FILEWATCHER: "1" }, " -x"]); // /var/empty is macOS only
  assert.deepEqual(c.args.slice(-7), ["--auto", "--agent", "build", "-m", "p/m#high", "--session", "ses_1"]);
  const l = turnCommand("opencode", { ...o, live: true, turnDir: "/t" });
  assert.deepEqual([l.bin, l.env, l.stdin, l.args.slice(-8)], ["/bin/sh", c.env, null, ["--agent", "build", "--model", "p/m#high", "--session", "ses_1", "--", " -x"]]);
  const extra = ["-m", "a/b", "--agent", "build", "--model=c/d"]; // the thread's model wins, as in print mode
  assert.deepEqual(turnCommand("opencode", { ...o, extra, live: true, turnDir: "/t" }).args.slice(3, -4), ["--agent", "build", "--model", "p/m#high"]);
  assert.deepEqual(turnCommand("opencode", { ...o, model: undefined, extra, live: true, turnDir: "/t" }).args.slice(3, -4), extra);
  const odd = ["-ma/b", "--model", "--agent", "--agent", "build"]; // attached -m; a stripped flag's value that looks like a flag
  assert.deepEqual(turnCommand("opencode", { ...o, extra: odd, live: true, turnDir: "/t" }).args.slice(3, -4), ["--agent", "build", "--model", "p/m#high"]);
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
test("codex: no id until its first event, resume once known, thread model as -m and effort as -c after agentArgs; parsing", () => {
  const o: TurnOptions = { sessionId: "", prompt: "-x", model: "m", thinking: "high", extra: ["-c", 'model="other"'] };
  assert.deepEqual(argv("codex", o), ["codex", "exec", "--json", "--ignore-user-config", "--dangerously-bypass-approvals-and-sandbox", "-c", 'model="other"', "-m", "m", "-c", 'model_reasoning_effort="high"', "-"]);
  assert.equal(stdinOf("codex", o), "-x");
  const extra = ["-m", "a", "--model", "b", "--model=c", "-c", "x=1"];
  assert.deepEqual(argv("codex", { sessionId: "", prompt: "p", model: "m", extra }).slice(5, -1), ["-c", "x=1", "-m", "m"]); // -m may not repeat
  assert.deepEqual(argv("codex", { sessionId: "", prompt: "p", extra }).slice(5, -1), extra);
  const next = argv("codex", { sessionId: "c1", prompt: "p", extra: [] });
  assert.deepEqual([newSessionId("codex"), ...next.slice(0, 3), ...next.slice(-2)], ["", "codex", "exec", "resume", "c1", "-"]);
  const ok = parse("codex", "codex-ok");
  assert.deepEqual([ok.final, ok.error, ok.completed, ok.sessionId, ok.usage], ["done-1", null, true, "01a24a88-addc-7073-b58a-4f53fa6efe97", { input: 28783, output: 56, cost: null }]);
  const bad = parse("codex", "codex-error");
  assert.deepEqual([bad.completed, bad.error], [true, "usage limit reached"]);
  const killed = agents.codex.parse(readFileSync(fixture("codex-ok"), "utf8").split("\n").slice(0, 3).join("\n"));
  assert.deepEqual([killed.completed, killed.sessionId, killed.usage], [false, "01a24a88-addc-7073-b58a-4f53fa6efe97", null]);
});
