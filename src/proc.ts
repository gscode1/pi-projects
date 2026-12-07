// Process helpers for detached thread turns (design §3.3).
import { execFileSync, spawn, spawnSync } from "node:child_process";

// from pi-tick run-registry.mjs: EPERM proves the pid exists; only ESRCH means gone.
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// from pi-tick run-registry.mjs: start time as `ps` prints it, to detect pid reuse. In UTC: local time changes with the zone.
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.trim().replace(/\s+/g, " ") || null;
}

// Alive and still the same process; an unverifiable start time trusts the pid alone. Not for kills.
export function isSameProcess(pid: number, start: string | null | undefined): boolean {
  if (!isPidAlive(pid)) return false;
  if (!start) return true;
  const now = processStart(pid);
  return now === null || now === start;
}

// For kill paths: a reused pid belongs to a stranger, so an unrecorded or unreadable start time proves nothing.
export function isProvenProcess(pid: number, start: string | null | undefined): boolean {
  return !!start && isPidAlive(pid) && processStart(pid) === start;
}

// Process groups of `root` and all its descendants. pi and claude run each Bash
// tool command in its own group, so killing only the agent's group orphans them.
export function treeGroups(root: number): Set<number> {
  const out = new Set<number>();
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" });
  } catch {
    return out;
  }
  const children = new Map<number, number[]>();
  const pgid = new Map<number, number>();
  for (const line of table.trim().split("\n")) {
    const [pid, ppid, group] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || group === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    pgid.set(pid, group);
  }
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    const g = pgid.get(p);
    if (g !== undefined && g > 1) out.add(g);
    stack.push(...(children.get(p) ?? []));
  }
  return out;
}

function signalGroups(groups: Iterable<number>, sig: NodeJS.Signals): void {
  for (const g of groups) {
    try {
      process.kill(-g, sig);
    } catch {
      // already gone
    }
  }
}

function anyGroupAlive(groups: Iterable<number>): boolean {
  for (const g of groups) {
    try {
      process.kill(-g, 0);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
    }
  }
  return false;
}

// SIGTERM, then SIGKILL after `graceMs`, to every group in the tree. The groups
// are listed before SIGTERM: once the agent dies its children belong to pid 1
// and can no longer be found from it.
export async function killTree(root: number, graceMs = 5000): Promise<void> {
  const groups = treeGroups(root);
  groups.add(root);
  signalGroups(groups, "SIGTERM");
  const until = Date.now() + graceMs;
  while (Date.now() < until && anyGroupAlive(groups)) await new Promise((r) => setTimeout(r, 100));
  for (const g of treeGroups(root)) groups.add(g);
  signalGroups(groups, "SIGKILL");
}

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

// Thread agents must not believe they are nested in the coordinator's agent, and git
// must not follow an inherited repository location (from pi-tick claude.mjs, worktree.mjs).
// Logins and config locations stay, so threads use the operator's own (*_FILE_DESCRIPTOR variants do not).
const NESTED = /^(CLAUDECODE|AI_AGENT|AGENT|OPENCODE|OPENCODE_SESSION_ID|PI_CODING_AGENT|PI_SESSION_ID|PI_SESSION_FILE|CLAUDE_CODE_\w+|PI_CODING_AGENT_\w+)$/;
const LOGIN = /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?!\w*_FILE_DESCRIPTOR$)\w+|PI_CODING_AGENT_DIR|PI_CODING_AGENT_SESSION_DIR)$/;
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0" };
  for (const k of Object.keys(env)) if (NESTED.test(k) && !LOGIN.test(k)) delete env[k];
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]) delete env[k];
  return env;
}
