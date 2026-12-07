// pp-run: one detached thread turn (design §3.3). Started as
// `node pp-run.js <turnDir>`; runs the agent from run.json in its own process
// group, enforces the deadline and writes exactly one result.json.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agents, type Parsed } from "./agents.ts";
import { paths, readJson, writeJson, writeOnce, type Result, type RunSpec, type ThreadMeta } from "./home.ts";
import { killTree, processStart, agentEnv } from "./proc.ts";

// Per thread, not per turn: a later turn reruns setup until it has worked once.
export const setupDone = (turnDir: string): string => join(dirname(dirname(turnDir)), "setup-done");

const CAFFEINATE = "/usr/bin/caffeinate";
const WRAPPER = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./pp-run.ts" : "./pp-run.js", import.meta.url));

// Starts the wrapper detached so it outlives the coordinator, its pane and pi. `prefix`: Rex mode's systemd scope.
export function spawnWrapper(turnDir: string, prefix: string[] = []): number {
  const [cmd, ...args] = [...prefix, process.execPath, WRAPPER, turnDir];
  // The wrapper's own crashes go to wrapper.log, not nowhere.
  const log = openSync(join(turnDir, "wrapper.log"), "a");
  const child = spawn(cmd!, args, { detached: true, stdio: ["ignore", log, log], cwd: turnDir, env: agentEnv() });
  closeSync(log);
  child.on("error", () => {}); // a spawn failure leaves the turn without a pid; the sweep reports it lost
  child.unref();
  return child.pid ?? 0;
}

// Agents print login, flag and setup failures as plain text, which the parsers skip; the last few lines say why.
function plainTail(out: string): string {
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("{"));
  return lines.length ? `: ${lines.slice(-5).join(" | ").slice(-600)}` : "";
}

// Also used by the poller for a lost turn; whoever writes first wins.
export function finish(turnDir: string, spec: RunSpec, startedAt: string, partial: Partial<Result>): void {
  let out = "";
  try {
    out = readFileSync(paths.out(turnDir), "utf8");
  } catch {
    // no output at all
  }
  // A throw here would leave the turn without a result for good: the sweep would throw again.
  const parse = agents[spec.agent].parse; // an unknown agent is a bad turn dir, not an agent's output
  let parsed: Parsed;
  try {
    parsed = parse(out);
  } catch (err) {
    parsed = { final: "", error: `could not parse ${spec.agent} output: ${(err as Error).message}`, usage: null, completed: false };
  }
  const timedOut = partial.timedOut ?? false;
  // A kill is the cause, not the error agy (ERROR result) or codex prints on SIGTERM; a clean finish still stands.
  let error = partial.error ?? null;
  if (!error && existsSync(paths.stopped(turnDir)) && !(parsed.completed && !parsed.error)) error = "stopped by the coordinator";
  if (!error && spec.setup && !existsSync(setupDone(turnDir))) error = `setup failed or timed out; the agent never started (see out.jsonl)${plainTail(out)}`;
  if (!error && timedOut) error = "deadline reached; the turn was killed";
  if (!error && spec.resume && parsed.newSession) error = "lost context: pi found no session to resume and started an empty one; send the brief and context again";
  error ??= parsed.error;
  if (!error && partial.lost && !parsed.completed) error = "lost: the wrapper died before the turn ended";
  if (!error && !parsed.completed) error = `${spec.agent} ended without a final event (exit ${partial.exit ?? "?"}${partial.signal ? `, ${partial.signal}` : ""})${plainTail(out)}`;
  // agy and codex assign their session id; keep it in meta.json even when this turn was killed.
  const sessionId = spec.sessionId || parsed.sessionId || "";
  const metaFile = paths.meta(dirname(dirname(turnDir)));
  const meta = readJson<ThreadMeta>(metaFile);
  if (meta && !meta.sessionId && sessionId) writeJson(metaFile, { ...meta, sessionId });
  writeOnce(paths.result(turnDir), {
    exit: partial.exit ?? null,
    signal: partial.signal ?? null,
    timedOut,
    lost: partial.lost ?? false,
    final: parsed.final,
    error,
    sessionId,
    usage: parsed.usage,
    startedAt,
    endedAt: new Date().toISOString(),
  } satisfies Result);
}

export async function runTurn(turnDir: string): Promise<void> {
  const spec = readJson<RunSpec>(paths.run(turnDir));
  if (!spec) throw new Error(`${paths.run(turnDir)} missing`);
  // A wrapper that started after the start grace was already reported lost; a late agent would fork the session.
  if (existsSync(paths.result(turnDir))) return;
  const startedAt = new Date().toISOString();
  // Else spawn reports it as the first argv entry missing (caffeinate or the agent).
  if (!existsSync(spec.cwd)) return finish(turnDir, spec, startedAt, { error: `worktree ${spec.cwd} is gone` });
  const out = openSync(paths.out(turnDir), "a");
  // The setup command runs in the same process, which then becomes the agent,
  // so the deadline and the tree kill cover it too. A subshell, so a `cd` or export in setup can't move the agent
  // away from the cwd later turns (and the agent's session lookup) use.
  const cmd = spec.setup ? ["/bin/sh", "-c", `set -e\n(\n${spec.setup}\n)\n: > "$0"\nexec "$@"`, setupDone(turnDir), ...spec.argv] : spec.argv;
  // caffeinate -i keeps the spawned pid for the agent and keeps the laptop awake.
  const argv = process.platform === "darwin" && existsSync(CAFFEINATE) ? [CAFFEINATE, "-i", ...cmd] : cmd;
  const env = agentEnv();
  // Drops the operator's opencode plugins and MCP servers. Made here, not in argv: argv is built on the
  // coordinator, but this runs on the host, and /var/empty exists only on macOS.
  if (spec.agent === "opencode") mkdirSync((env.OPENCODE_CONFIG_DIR = join(dirname(dirname(turnDir)), "opencode-config")), { recursive: true });
  let child;
  try {
    child = spawn(argv[0]!, argv.slice(1), { cwd: spec.cwd, detached: true, stdio: ["ignore", out, out], env });
  } catch (err) { // e.g. E2BIG for a huge prompt; uncaught, the turn would show as lost on every retry
    return finish(turnDir, spec, startedAt, { error: `could not start ${spec.argv[0]}: ${(err as Error).message}` });
  }
  const agentPid = child.pid;
  writeJson(paths.pid(turnDir), { wrapper: process.pid, wrapperStart: processStart(process.pid), agent: agentPid, agentStart: agentPid ? processStart(agentPid) : null });

  await new Promise<void>((resolve) => {
    let timedOut = false;
    // Checked against the wall clock, so laptop sleep can't stretch the deadline.
    const timer = setInterval(() => {
      if (timedOut || Date.now() < spec.deadline || !agentPid) return;
      timedOut = true;
      void killTree(agentPid, spec.graceMs);
    }, 250);
    child.on("error", (err) => {
      clearInterval(timer);
      finish(turnDir, spec, startedAt, { error: `could not start ${argv[0]}: ${err.message}` });
      resolve();
    });
    child.on("exit", (code, signal) => {
      clearInterval(timer);
      finish(turnDir, spec, startedAt, { exit: code, signal, timedOut });
      resolve();
    });
  });
}

if (import.meta.main) {
  await runTurn(process.argv[2] ?? "");
}
