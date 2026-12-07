#!/usr/bin/env node
// Stands in for `pi`, `claude` and `agy` (tests put it on PATH under both names).
// FAKE_FIXTURE: a jsonl file to print; FAKE_SLEEP_MS: stay alive that long;
// FAKE_ESCAPE: write the pid of a child in its own process group that ignores
// SIGTERM (like an agent's Bash tool command); FAKE_EXIT: exit code;
// FAKE_STDERR: text to print on stderr; FAKE_ARGV: append argv as a JSON line.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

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
if (env.FAKE_SLEEP_MS) setTimeout(done, Number(env.FAKE_SLEEP_MS));
else done();
