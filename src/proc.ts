// Process helpers for detached thread turns (design §3.3). The agent env, kill and pid helpers are
// @gscode1/agent-adapters/proc.
import { spawn } from "node:child_process";
import { killTree } from "@gscode1/agent-adapters/proc";

// Runs `command` in its own process group and calls `done` once, when it ends: `how` is
// "exit 0", "killed" (SIGTERM shortly before `latest`) or the spawn error, `out` its last
// 2,000 output characters. A pi restart loses the result (design §3.2).
export function runWatch(command: string, cwd: string, latest: number, done: (how: string, out: string) => void): void {
  let out = "";
  let killed = false;
  const keep = (b: Buffer) => void (out = `${out}${b}`.slice(-2000));
  const child = spawn("/bin/sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  // The margin lets the poller deliver the wake by `latest`.
  const timer = setTimeout(() => {
    killed = true;
    void killTree(child.pid!, 1000);
  }, Math.max(0, latest - Date.now() - 2000));
  let settled = false;
  const settle = (how: string) => void (settled || ((settled = true), clearTimeout(timer), done(how, out)));
  child.once("error", (err) => settle(`failed to start: ${err.message}`));
  // A background child can hold stdout open, so "close" may never come. Settle on "exit",
  // waiting at most 1 s for "close" so output still in the pipe is kept.
  child.once("exit", (code, signal) => {
    const how = killed ? "killed at the latest time" : signal ? `signal ${signal}` : `exit ${code}`;
    clearTimeout(timer);
    const grace = setTimeout(() => settle(how), 1000);
    child.once("close", () => (clearTimeout(grace), settle(how)));
  });
}
