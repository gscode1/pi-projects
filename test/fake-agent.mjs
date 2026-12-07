#!/usr/bin/env node
// Stands in for `pi`, `claude`, `agy` and `opencode` (tests put it on PATH under each name).
// FAKE_FIXTURE: a jsonl file to print; FAKE_SLEEP_MS: stay alive that long;
// FAKE_ESCAPE: write the pid of a child in its own process group that ignores
// SIGTERM (like an agent's Bash tool command); FAKE_EXIT: exit code;
// FAKE_STDERR: text to print on stderr; FAKE_ARGV: append argv as a JSON line.
// FAKE_STDIN=pi|claude: the live stdin protocol. Each line is a step: echo it as read (not with
// FAKE_STDIN_IGNORE), wait until the file FAKE_GATE holds a number above the step's index, answer
// "got <text>", settle; exit after EOF.
// FAKE_OC: opencode's `serve` (basic auth, an inbox whose items are taken after 100 ms, not with
// FAKE_STDIN_IGNORE; requests go to FAKE_ARGV) and `run`, which makes the session and ends once FAKE_GATE exists.
// FAKE_OC=left: the session exists, and a killed turn left msg_0 in its inbox.
// FAKE_STDIN=agy: ACP (JSON-RPC; requests go to FAKE_ARGV). session/load replays a turn; a prompt answers a running one
// end_turn at once (supersede), runs a tool, waits for FAKE_GATE as above, says "got <text>" and answers end_turn.
// FAKE_OC_FAIL=<n>: the first n GETs answer 500.
// FAKE_REFUSE: pi refuses the prompt, agy refuses set_config_option; FAKE_CLOSE_STDIN: close stdin after the first line; FAKE_IGNORE_EOF.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const env = process.env;
if (env.FAKE_ARGV) appendFileSync(env.FAKE_ARGV, JSON.stringify(process.argv.slice(2)) + "\n");
if (env.FAKE_ESCAPE) {
  // The child writes its pid only once it ignores SIGTERM.
  const js = "process.on('SIGTERM',()=>{}); require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)";
  spawn(process.execPath, ["-e", js, env.FAKE_ESCAPE], { detached: true, stdio: "ignore" });
}
if (env.FAKE_FIXTURE) process.stdout.write(readFileSync(env.FAKE_FIXTURE, "utf8"));
if (env.FAKE_STDERR) process.stderr.write(env.FAKE_STDERR + "\n");
const done = () => process.exit(Number(env.FAKE_EXIT ?? 0));
const say = (...lines) => process.stdout.write(lines.map((o) => JSON.stringify(o) + "\n").join(""));
const pi = env.FAKE_STDIN === "pi";
let steps = Promise.resolve();
let step = 0;
function serve() {
  const auth = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
  let session = env.FAKE_OC === "left";
  const inbox = new Set(session ? ["msg_0"] : []);
  let n = 0;
  let fail = Number(env.FAKE_OC_FAIL ?? 0);
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => res.writeHead(status).end(JSON.stringify({ data }));
    if (req.headers.authorization !== auth) return reply(401);
    if (env.FAKE_ARGV) appendFileSync(env.FAKE_ARGV, JSON.stringify([req.method, req.url, body]) + "\n");
    if (req.url === "/run") return reply(200, (session = true));
    if (!session) return reply(404);
    if (req.method === "GET" && fail-- > 0) return reply(500);
    if (req.method === "GET") return reply(200, [...inbox].map((id) => ({ id })));
    if (req.method === "DELETE") return reply(200, inbox.delete(req.url.split("/").at(-1)));
    const id = `msg_${++n}`;
    inbox.add(id);
    if (!env.FAKE_STDIN_IGNORE) setTimeout(() => inbox.delete(id), 100);
    reply(200, { id });
  });
  server.listen(0, "127.0.0.1", () => console.log(`server listening on http://127.0.0.1:${server.address().port}`));
}
async function run() {
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}` };
  await fetch(`${process.argv[process.argv.indexOf("--server") + 1]}/run`, { headers });
  say({ type: "step_start", part: {} });
  while (env.FAKE_GATE && !existsSync(env.FAKE_GATE)) await new Promise((r) => setTimeout(r, 20));
  say({ type: "text", part: { messageID: "m", text: "done" } }, { type: "step_finish", part: { reason: "stop" } });
}
let running; // agy: the prompt being worked on
function acp({ id, method, params }) {
  if (env.FAKE_ARGV) appendFileSync(env.FAKE_ARGV, JSON.stringify([method, params]) + "\n");
  const answer = (result, error) => say({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) });
  const update = (u) => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: u } });
  const chunk = (kind, text) => update({ sessionUpdate: kind, content: { type: "text", text } });
  if (method === "session/load") chunk("user_message_chunk", "old"), chunk("agent_message_chunk", "old answer");
  if (method === "session/set_config_option" && env.FAKE_REFUSE) return answer(null, { code: -32602, message: `Unknown model ID: ${params.value}` });
  if (method !== "session/prompt") return answer(method.startsWith("session/") ? { sessionId: params.sessionId ?? "acp-1" } : {});
  if (running) say({ jsonrpc: "2.0", id: running, result: { stopReason: "end_turn" } });
  const [i, text] = [step++, params.prompt[0].text];
  running = id;
  update({ sessionUpdate: "tool_call", name: "run_command", args: { CommandLine: "sleep 1" }, status: "in_progress" });
  return (steps = (async () => {
    while (env.FAKE_GATE && !(existsSync(env.FAKE_GATE) && Number(readFileSync(env.FAKE_GATE, "utf8")) > i)) await new Promise((r) => setTimeout(r, 20));
    if (running !== id) return; // superseded: the newer prompt answers
    update({ sessionUpdate: "tool_call_update", status: "completed" }), chunk("agent_message_chunk", `got ${text}`);
    answer({ stopReason: "end_turn", usage: { inputTokens: 10, cachedReadTokens: 5, outputTokens: 2, thoughtTokens: 1 } }), (running = undefined);
  })());
}
if (env.FAKE_OC) await (process.argv[2] === "serve" ? serve() : run());
else if (env.FAKE_STDIN) createInterface({ input: process.stdin }).on("line", function (line) {
  if (env.FAKE_STDIN === "agy") return acp(JSON.parse(line));
  const text = pi ? JSON.parse(line).message : JSON.parse(line).message.content;
  const i = step++;
  steps = steps.then(async () => {
    if (env.FAKE_REFUSE) return say({ type: "response", command: "prompt", success: false, error: "no model" });
    if (!env.FAKE_STDIN_IGNORE) say(pi ? { type: "message_end", message: { role: "user", content: [{ type: "text", text }] } } : { type: "user", message: { role: "user", content: text } });
    while (env.FAKE_GATE && !(existsSync(env.FAKE_GATE) && Number(readFileSync(env.FAKE_GATE, "utf8")) > i)) await new Promise((r) => setTimeout(r, 20));
    const got = `got ${text}`;
    say(...(pi ? [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: got }] } }, { type: "agent_end" }, { type: "agent_settled" }] : [{ type: "result", subtype: "success", is_error: false, result: got }]));
  });
  if (env.FAKE_CLOSE_STDIN) this.close(), process.stdin.destroy(); // after the step is chained, so exit waits for it
}).on("close", () => steps.then(() => (env.FAKE_IGNORE_EOF ? setInterval(() => {}, 1000) : done())));
else if (env.FAKE_SLEEP_MS) setTimeout(done, Number(env.FAKE_SLEEP_MS));
else done();
