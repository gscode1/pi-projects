// The project home: plain files, no database (design §3.4).
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isSameProcess, processStart } from "@gscode1/agent-adapters/proc";
import type { AgentName, Thinking, Usage } from "@gscode1/agent-adapters";

export type { AgentName, Thinking, Usage };

export interface Config {
  repo: string;
  base: string;
  setup?: string;
  check?: string; // run in the worktree after each turn; its verdict goes in the report
  cap: number;
  timeout: number; // minutes per turn
  agentArgs: Partial<Record<AgentName, string[]>>;
  coordinatorExtensions: string[]; // each passed to the coordinator's pi as -e; everything else is off
  hosts?: Record<string, { repo: string; home?: string }>; // Rex mode: rex host label → repo and mirror home there
}

export const THINKING: readonly Thinking[] = ["low", "medium", "high"]; // valid for pi --thinking, claude --effort, agy --effort, codex model_reasoning_effort and as an opencode model variant

export interface ThreadMeta {
  id: string;
  title: string;
  agent: AgentName;
  model?: string;
  thinking?: Thinking;
  repo?: string;
  worktree?: string;
  branch?: string;
  base?: string; // older threads lack it and use pp.json base
  host?: string; // Rex mode: repo and worktree are paths on this host
  sessionId: string;
  state: "open" | "closed";
  created: string;
}

// What pp-run needs to start one turn; written by the extension before spawning it.
export interface RunSpec {
  agent: AgentName;
  argv: string[];
  env?: Record<string, string>; // on top of agentEnv()
  stdin?: string; // the command's stdin: written, then closed unless live (print turns: the prompt)
  cwd: string;
  sessionId: string;
  model?: string; // model and thinking: what the turn runs with, for its report
  thinking?: Thinking;
  deadline: number; // epoch ms
  graceMs?: number; // SIGTERM to SIGKILL; tests shorten it
  setup?: string; // the project setup command, run before the agent until it has succeeded once (thread dir `setup-done`)
  base?: string; // worktree turns: the git facts in the report count commits on top of it
  check?: string; // pp.json check
  resume?: boolean; // an earlier turn started the agent, so its session should exist
  live?: boolean; // inbox/ messages reach the running agent, over its stdin (as the prompt does) or its server (docs/midturn-pp-send.md)
  config?: Record<string, string>; // ACP session config options (agy: model, thought_level), set before the prompt
  idleMs?: number; // from closing stdin after the agent settled to the kill; tests shorten it
}

// Written next to out.jsonl once the agent is running.
export interface PidFile {
  wrapper: number;
  wrapperStart: string | null;
  agent?: number;
  agentStart?: string | null;
}

export interface Result {
  exit: number | null;
  signal: string | null;
  timedOut: boolean;
  lost: boolean;
  final: string;
  error: string | null;
  sessionId: string;
  usage: Usage | null;
  startedAt: string;
  endedAt: string;
  unread?: string[]; // messages queued during the turn that the agent was not seen to read (first 200 chars each)
  git?: string; // what the worktree held after the turn, e.g. "2 commits on origin/main, 1 uncommitted file, not pushed"
  check?: { exit: number | null; tail: string }; // exit null: killed at the deadline or not started
  stoppedAfterAnswer?: true; // the idle kill: the agent stayed after its answer (a claude background task), so exit says nothing
}

export interface Wake {
  at: string; // ISO time
  note: string;
  thread?: string;
  command?: string; // set while a pp_wake command has not reported
}

// A larger value overflows the deadline to Infinity, which run.json stores as null.
export const MAX_TIMEOUT = 7 * 24 * 60;

export const CONFIG_DEFAULTS = { base: "origin/main", cap: 3, timeout: 60, coordinatorExtensions: ["builtin:codemode"] };

export const paths = {
  config: (home: string) => join(home, "pp.json"),
  threads: (home: string) => join(home, "threads"),
  wakes: (home: string) => join(home, "wakes"),
  now: (home: string) => join(home, "NOW.md"),
  memory: (home: string) => join(home, "MEMORY.md"),
  system: (home: string) => join(home, "SYSTEM.md"),
  lock: (home: string) => join(home, "coordinator.lock"),
  meta: (threadDir: string) => join(threadDir, "meta.json"),
  brief: (threadDir: string) => join(threadDir, "brief.md"),
  turns: (threadDir: string) => join(threadDir, "turns"),
  turn: (threadDir: string, n: number) => join(threadDir, "turns", String(n)),
  prompt: (turnDir: string) => join(turnDir, "prompt.md"),
  run: (turnDir: string) => join(turnDir, "run.json"),
  stopped: (turnDir: string) => join(turnDir, "stopped"),
  pid: (turnDir: string) => join(turnDir, "pid"),
  out: (turnDir: string) => join(turnDir, "out.jsonl"),
  result: (turnDir: string) => join(turnDir, "result.json"),
  inbox: (turnDir: string) => join(turnDir, "inbox"), // <name>.txt queued, .sent written to stdin, .read seen read
  inboxClosed: (turnDir: string) => join(turnDir, "inbox.closed"),
};

// Starts every message handed to a running turn, so its echo can be told from the prompt's.
export const MIDTURN = "The coordinator adds, during your turn:\n";

export function isHome(dir: string): boolean {
  return existsSync(paths.config(dir));
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

// Atomic replace, for files that are rewritten (meta.json).
export function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

// First writer wins (design §4.2): link() fails if the target exists, so the
// wrapper and the poller's lost-turn writer can race safely.
export function writeOnce(file: string, value: unknown): boolean {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Creates an empty marker file; false if it already existed (claim semantics).
export function mark(file: string): boolean {
  try {
    closeSync(openSync(file, "wx"));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

export function loadConfig(home: string): Config {
  const raw = readJson<Partial<Config>>(paths.config(home));
  if (!raw || typeof raw.repo !== "string" || !raw.repo) throw new Error(`${paths.config(home)}: missing or without "repo"`);
  const cfg = { ...CONFIG_DEFAULTS, agentArgs: {}, ...raw } as Config;
  // A bad value would otherwise surface as a NaN deadline that kills every agent at once.
  const bad = (k: string, why: string) => new Error(`${paths.config(home)}: "${k}" must be ${why}`);
  if (!Number.isFinite(cfg.timeout) || cfg.timeout <= 0 || cfg.timeout > MAX_TIMEOUT) throw bad("timeout", `a number of minutes up to ${MAX_TIMEOUT}`);
  if (typeof cfg.base !== "string") throw bad("base", "a string");
  for (const k of ["setup", "check"] as const) if (!["string", "undefined"].includes(typeof cfg[k])) throw bad(k, "a string");
  if (!Number.isInteger(cfg.cap) || cfg.cap < 0) throw bad("cap", "a non-negative integer");
  if (typeof cfg.agentArgs !== "object" || cfg.agentArgs === null || Array.isArray(cfg.agentArgs)) throw bad("agentArgs", "an object");
  for (const [agent, args] of Object.entries(cfg.agentArgs)) {
    if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) throw bad(`agentArgs.${agent}`, "an array of strings");
  }
  if (!Array.isArray(cfg.coordinatorExtensions) || !cfg.coordinatorExtensions.every((e) => typeof e === "string")) throw bad("coordinatorExtensions", "an array of strings");
  for (const [h, v] of Object.entries(cfg.hosts ?? {})) {
    if (typeof v?.repo !== "string" || !["string", "undefined"].includes(typeof v.home)) throw bad(`hosts.${h}`, 'an object with a string "repo" and an optional string "home"');
    // A relative path would resolve against the Rex session's directory and put the worktree inside the checkout.
    if (!/^~?\//.test(v.repo)) throw bad(`hosts.${h}.repo`, "absolute or start with ~/");
  }
  return cfg;
}

export interface ThreadRef {
  dir: string;
  meta: ThreadMeta;
}

// A meta.json that exists but has no string id is skipped and, if `unreadable` is given,
// listed there (relative to the home); one bad file must not break every tool.
export function listThreads(home: string, unreadable: string[] = []): ThreadRef[] {
  const root = paths.threads(home);
  if (!existsSync(root)) return [];
  const out: ThreadRef[] = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const meta = readJson<ThreadMeta>(paths.meta(dir));
    if (typeof meta?.id === "string") out.push({ dir, meta: { ...meta, title: meta.title ?? meta.id } }); // old or hand-made threads may lack a title
    else if (existsSync(paths.meta(dir))) unreadable.push(`threads/${name}/meta.json`);
  }
  return out.sort((a, b) => idNumber(a.meta.id) - idNumber(b.meta.id));
}

export function findThread(home: string, id: string): ThreadRef | null {
  return listThreads(home).find((t) => t.meta.id === id) ?? null;
}

export function idNumber(id: string): number {
  return Number(id.replace(/^t/, "")) || 0;
}

export function listTurns(threadDir: string): number[] {
  const root = paths.turns(threadDir);
  if (!existsSync(root)) return [];
  return readdirSync(root).map(Number).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export interface WakeRef {
  id: string; // relative to the home, also the report id
  wake: Wake;
}

// Wakes not yet handled, earliest first; handled ones are deleted. A wake already
// reported (claimed) is not a next step any more, so it is listed only with `claimed`.
export function listWakes(home: string, claimed = false): WakeRef[] {
  const root = paths.wakes(home);
  if (!existsSync(root)) return [];
  const out: WakeRef[] = [];
  for (const name of readdirSync(root).filter((f) => f.endsWith(".json"))) {
    if (!claimed && existsSync(join(root, `${name}.reported`))) continue;
    const wake = readJson<Wake>(join(root, name));
    if (wake) out.push({ id: `wakes/${name}`, wake: { ...wake, note: wake.note ?? "" } });
  }
  return out.sort((a, b) => Date.parse(a.wake.at) - Date.parse(b.wake.at));
}

// Single coordinator per home (design §4.7): the lock holds the pi pid and its start time.
// Returns the pid of another live coordinator, or null when this process holds the lock.
// A dead or pid-reused holder is stale and taken over; our own pid (/new, /reload) is kept.
// Removing a stale lock is exclusive (a `.taking` file): otherwise two starters that both
// read it stale could each remove the other's fresh lock and both think they hold it.
export function takeLock(home: string): number | null {
  const lock = paths.lock(home);
  const taking = `${lock}.taking`;
  const mine = { pid: process.pid, start: processStart(process.pid) };
  for (let i = 0; i < 3; i++) {
    const other = holder(lock);
    if (other) return other === process.pid ? null : other;
    if (writeOnce(lock, mine)) return null;
    if (writeOnce(taking, mine)) {
      try {
        if (!holder(lock)) rmSync(lock, { force: true });
      } finally {
        rmSync(taking, { force: true });
      }
    } else {
      const taker = holder(taking);
      if (taker) return taker; // about to hold the lock
      rmSync(taking, { force: true }); // its owner died mid-takeover
    }
  }
  const last = holder(lock); // three rounds lost to racers: answer only what the lock says
  if (last === process.pid) return null;
  if (last) return last;
  throw new Error(`could not take ${lock}`);
}

// The live holder's pid, or null if there is no such file or it is stale.
const holder = (file: string): number | null => {
  const l = readJson<{ pid: number; start: string | null }>(file);
  return l && isSameProcess(l.pid, l.start) ? l.pid : null;
};

export const lockHolder = (home: string): number | null => holder(paths.lock(home));

export function releaseLock(home: string): void {
  if (lockHolder(home) === process.pid) rmSync(paths.lock(home), { force: true });
}
