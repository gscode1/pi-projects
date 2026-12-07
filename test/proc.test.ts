import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentEnv, isPidAlive, isSameProcess, killTree, processStart } from "@gscode1/agent-adapters/proc";
import { runWatch } from "../src/proc.ts";
import { tempDir, waitFor } from "./helpers.ts";

// A parent that starts a child in its own process group which ignores SIGTERM,
// like an agent's Bash tool command.
const PARENT = `
const { spawn } = require("node:child_process");
const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
require("node:fs").writeFileSync(process.argv[1], String(c.pid));
setInterval(() => {}, 1000);`;

test("killTree kills escaped child groups, also when they ignore SIGTERM", async () => {
  const pidFile = join(tempDir(), "child.pid");
  const parent = spawn(process.execPath, ["-e", PARENT, pidFile], { detached: true, stdio: "ignore" });
  const parentPid = parent.pid!;
  await waitFor(() => { try { return readFileSync(pidFile, "utf8").length > 0; } catch { return false; } });
  const childPid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(isPidAlive(childPid));
  await killTree(parentPid, 300);
  await waitFor(() => !isPidAlive(parentPid) && !isPidAlive(childPid));
});

test("runWatch settles on exit when a background child keeps stdout open, and keeps late output", { timeout: 10_000 }, async () => {
  const watch = (cmd: string) => new Promise<[string, string]>((r) => runWatch(cmd, tempDir(), Date.now() + 60_000, (how, out) => r([how, out])));
  const [how, out] = await watch("sleep 30 & echo $$");
  process.kill(-Number(out), "SIGKILL");
  assert.equal(how, "exit 0");
  assert.deepEqual(await watch("(sleep 0.2; echo late) & echo early"), ["exit 0", "early\nlate\n"]);
});

test("isSameProcess detects a different start time", () => {
  const start = processStart(process.pid);
  assert.ok(start);
  assert.equal(isSameProcess(process.pid, start), true);
  const tz = process.env.TZ; // a time zone change (travel) must not make a live process look new
  process.env.TZ = "Asia/Tokyo";
  try { assert.equal(isSameProcess(process.pid, start), true); } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
  assert.equal(isSameProcess(process.pid, "Thu Jan  1 00:00:00 1970"), false);
  assert.equal(isPidAlive(2 ** 22 + 12345), false);
});

test("agentEnv drops agent nesting and git location variables, keeps logins and config locations", () => {
  const kept = { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", PI_CODING_AGENT_DIR: "d", PI_CODING_AGENT_SESSION_DIR: "s" };
  const dropped = ["CLAUDECODE", "AI_AGENT", "AGENT", "OPENCODE", "OPENCODE_SESSION_ID", "PI_CODING_AGENT", "PI_SESSION_ID", "PI_SESSION_FILE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_USE_X_FILE_DESCRIPTOR", "PI_CODING_AGENT_OTHER", "GIT_DIR"];
  const env = agentEnv({ ...kept, ...Object.fromEntries(dropped.map((k) => [k, "x"])) });
  assert.deepEqual(env, { ...kept, GIT_TERMINAL_PROMPT: "0" });
});
