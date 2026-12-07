#!/usr/bin/env node
// Stands in for `pi`, `claude` and `agy` (tests put it on PATH under both names).
// FAKE_FIXTURE: a jsonl file to print; FAKE_SLEEP_MS: stay alive that long;
// FAKE_ESCAPE: write the pid of a child in its own process group that ignores
// SIGTERM (like an agent's Bash tool command); FAKE_EXIT: exit code;
// FAKE_STDERR: text to print on stderr; FAKE_ARGV: append argv as a JSON line.
// FAKE_STDIN=pi|claude: the live stdin protocol. Each line is a step: echo it as read (not with
// FAKE_STDIN_IGNORE), wait until the file FAKE_GATE holds a number above the step's index, answer
// "got <text>", settle; exit after EOF.
// FAKE_REFUSE: pi refuses the prompt; FAKE_CLOSE_STDIN: close stdin after the first line; FAKE_IGNORE_EOF.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
if (env.FAKE_STDIN) createInterface({ input: process.stdin }).on("line", function (line) {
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
