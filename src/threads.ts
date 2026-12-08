// Threads and their turns (design §3.2, §3.3, §4 items 1, 2 and 4). Only git is async;
// the cap check and `mkdir turns/<n>` (startTurn) and the id claim stay
// synchronous, so parallel tool calls cannot interleave there.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { agentEnv, isProvenProcess, isSameProcess, killTree } from "@gscode1/agent-adapters/proc";
import { agents, newSessionId, takesMessages, turnCommand } from "./agents.ts";
import {
  ensureDir, idNumber, listThreads, listTurns, mark, paths, readJson, THINKING, writeJson,
  type AgentName, type Config, type PidFile, type Result, type RunSpec, type Thinking, type ThreadMeta, type ThreadRef,
} from "./home.ts";
import { finish, GRACE_MS, setupDone, spawnWrapper } from "./pp-run.ts";
import { closeRemote, launch, stopRemote } from "./rex.ts";

export type TurnState = "running" | "done" | "lost";

// A just-spawned wrapper has not written its pid file yet.
const START_GRACE_MS = 30_000;

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"]; // from pi-tick worktree.mjs

// Async so a slow remote never freezes pi (design: the coordinator never waits).
async function git(cwd: string, args: string[]): Promise<string> {
  return (await promisify(execFile)("git", [...NO_HOOKS, ...args], { cwd, env: agentEnv(), encoding: "utf8", timeout: 60_000 })).stdout;
}

// Parallel `worktree add` calls can collide on .git/config's lock; one retry is enough.
// A failed add can leave its branch behind; it is deleted only if this call created it.
// --no-track: a branch tracking origin/main makes `git push` fail and hints at pushing to main.
export async function addWorktree(repo: string, branch: string, worktree: string, base: string): Promise<void> {
  const remote = /^([^/]+)\//.exec(base)?.[1];
  if (remote) await git(repo, ["fetch", "-q", remote]).catch(() => {}); // offline: a stale base is better than no thread
  const args = ["worktree", "add", "-q", "--no-track", "-b", branch, worktree, base];
  const existed = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  const dropBranch = () => (existed ? Promise.resolve() : git(repo, ["branch", "-D", branch]).then(() => {}, () => {}));
  try {
    try {
      await git(repo, args);
    } catch (err) {
      if (existed || !/could not lock|\.lock/.test((err as { stderr?: string }).stderr ?? "")) throw err;
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
      await dropBranch();
      await git(repo, args);
    }
  } catch (err) {
    await dropBranch();
    throw err;
  }
}

export function turnState(turnDir: string, now = Date.now()): TurnState {
  if (existsSync(paths.result(turnDir))) return "done";
  // A remote turn's processes are on its host; the remote poll pulls its result (rex.ts).
  if (readJson<ThreadMeta>(paths.meta(dirname(dirname(turnDir))))?.host) return "running";
  const pid = readJson<PidFile>(paths.pid(turnDir));
  if (!pid) return now - statSync(turnDir).mtimeMs < START_GRACE_MS ? "running" : "lost";
  if (isSameProcess(pid.wrapper, pid.wrapperStart)) return "running";
  // The wrapper died but the agent still works; the sweep enforces its deadline.
  if (pid.agent && isSameProcess(pid.agent, pid.agentStart)) return "running";
  return "lost";
}

export interface ThreadStatus {
  turn: number; // 0 before the first turn
  state: TurnState | "none";
  result: Result | null;
}

export function threadStatus(ref: ThreadRef): ThreadStatus {
  const turn = listTurns(ref.dir).at(-1) ?? 0;
  if (!turn) return { turn, state: "none", result: null };
  const dir = paths.turn(ref.dir, turn);
  return { turn, state: turnState(dir), result: readJson<Result>(paths.result(dir)) };
}

export function runningCount(home: string): number {
  return listThreads(home).filter((t) => threadStatus(t).state === "running").length;
}

// The first prompt carries the full report rule (briefPrompt); follow-ups get this reminder.
const REPORT_REMINDER = "End with a short report: at most 15 lines, outcome first; put long detail in a file and give its path.";

function checkThinking(thinking: string | undefined): void {
  if (thinking !== undefined && !(THINKING as readonly string[]).includes(thinking)) throw new Error(`thinking ${JSON.stringify(thinking)} is not valid; use ${THINKING.join(", ")}`);
}

// A leading "-" would be read as an option by the agent's CLI; a control character breaks argv or the thread row.
function checkModel(model: string | undefined): void {
  if (model !== undefined && (!model.trim() || model.startsWith("-") || /[\x00-\x1f\x7f-\x9f]/.test(model))) throw new Error(`model ${JSON.stringify(model)} is not a model name`);
}

export interface TurnOptions {
  timeout?: number;
  model?: string; // model and thinking switch the thread: this turn and the later ones
  thinking?: string;
}

// Only what can be told without asking a CLI: an unknown model fails the turn at its start, and its report says so.
function checkSwitch(meta: ThreadMeta, { model, thinking }: TurnOptions): Partial<ThreadMeta> {
  if (model === undefined && thinking === undefined) return {};
  if (meta.agent === "codex") throw new Error("pp_send cannot change model or thinking of a codex thread yet; send without them, or start a new thread");
  checkThinking(thinking);
  checkModel(model);
  if (meta.agent === "opencode" && thinking && !(model ?? meta.model)) throw new Error("opencode's thinking is a model variant, and this thread has no model; send model too");
  return { ...(model ? { model } : {}), ...(thinking ? { thinking: thinking as Thinking } : {}) };
}

export function startTurn(home: string, cfg: Config, ref: ThreadRef, message: string, opts: TurnOptions = {}): number {
  let { meta } = ref;
  if (meta.state === "closed") throw new Error(`${meta.id} is closed`);
  const status = threadStatus(ref);
  if (status.state === "running") throw new Error(`${meta.id} already has a running turn (${status.turn}); wait for its report or pp_stop it`);
  if (runningCount(home) >= cfg.cap) throw new Error(`the cap of ${cfg.cap} running turns is reached; wait for a report`);
  // spawn rejects a NUL in argv, which would kill the wrapper and show as "lost" 30 s later.
  if (message.includes("\0")) throw new Error("the message contains a NUL byte; remove it");
  const change = checkSwitch(meta, opts);
  meta = { ...meta, ...change };
  const n = status.turn + 1;
  // Started only once the model saw the brief: an agent prints JSON before that (pi's session header, agy's ACP
  // answers, setup output), and a turn that died there (login, a bad model) leaves no session to resume (#313).
  const outs = listTurns(ref.dir).map((t) => paths.out(paths.turn(ref.dir, t)));
  // ACP: the model's own updates (its parse has no toolSeen); a session/load replay has them only after a started turn.
  const reached = (out: string, p = agents[meta.agent].parse(out)) => !!(p.answer || p.toolSeen || (p.usage && p.usage.input + p.usage.output)) || /"sessionUpdate":"(agent_|tool_call)/.test(out);
  const started = outs.some((f) => existsSync(f) && reached(readFileSync(f, "utf8")));
  if (n > 1) message = started ? `${message}\n\n${REPORT_REMINDER}` : `${briefPrompt(meta, readFileSync(paths.brief(ref.dir), "utf8"))}\n\nThe coordinator adds:\n${message}`;
  // A host's pp-run may be older, and Rex has no inbox route yet, so host turns stay in print mode.
  const live = !meta.host && takesMessages(meta.agent);
  // Linux refuses a single argument over 128 KiB (E2BIG); the prompt goes over stdin except in live opencode's argv.
  if (live && meta.agent === "opencode" && Buffer.byteLength(message) > 120_000) throw new Error(`the message is ${Buffer.byteLength(message)} bytes with the brief and reminder, over the limit of 120000; put long text in a file and give its path`);
  const dir = paths.turn(ref.dir, n);
  ensureDir(paths.turns(ref.dir));
  mkdirSync(dir); // atomic: the one-turn lock
  try { // a turn dir without run.json would count as running for the start grace
    writeFileSync(paths.prompt(dir), message);
    const c = turnCommand(meta.agent, { sessionId: meta.sessionId, prompt: message, model: meta.model, thinking: meta.thinking, extra: cfg.agentArgs[meta.agent] ?? [], noContext: !meta.worktree, live, turnDir: dir });
    const spec: RunSpec = {
      agent: meta.agent,
      argv: [c.bin, ...c.args],
      ...(Object.keys(c.env).length ? { env: c.env } : {}),
      ...(c.stdin !== null ? { stdin: c.stdin } : {}),
      cwd: meta.worktree ?? ref.dir,
      sessionId: meta.sessionId,
      // What this turn runs with, for its report; opencode drops thinking without a model.
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.thinking && (meta.agent !== "opencode" || meta.model) ? { thinking: meta.thinking } : {}),
      deadline: Date.now() + (opts.timeout ?? cfg.timeout) * 60_000,
      ...(started ? { resume: true } : {}),
      ...(meta.worktree && cfg.setup && !existsSync(setupDone(dir)) ? { setup: cfg.setup } : {}),
      ...(meta.worktree ? { base: meta.base ?? cfg.base, ...(cfg.check ? { check: cfg.check } : {}) } : {}),
      ...(live ? { live } : {}),
      ...(c.config ? { config: c.config } : {}),
    };
    if (live) mkdirSync(paths.inbox(dir));
    writeJson(paths.run(dir), spec);
    if (!meta.host) spawnWrapper(dir); // a remote turn is launched by the caller (rex.ts launch), which is async
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  // Only now: a refused send must not switch the thread. ref too, as a host launch copies ref.meta.
  if (Object.keys(change).length) writeJson(paths.meta(ref.dir), (ref.meta = meta));
  return n;
}

let queued = 0;

// pp_send to a running turn (docs/midturn-pp-send.md §4): the message goes to the turn's inbox, and its
// pp-run hands it to the agent. Refusals throw; "ending" is an answer, as the next turn can take it.
export function queueMessage(ref: ThreadRef, turn: number, message: string, { timeout, model, thinking }: TurnOptions = {}): string {
  const { meta } = ref;
  const dir = paths.turn(ref.dir, turn);
  const refuse = (why: string) => new Error(`${meta.id} already has a running turn (${turn}); ${why}. Wait for its report, or pp_stop it and pp_send after.`);
  if (meta.host) throw refuse(`it runs on Rex host ${meta.host}`);
  if (meta.agent === "codex") throw refuse("codex exec has no input channel");
  if (!readJson<RunSpec>(paths.run(dir))?.live) throw refuse("this turn started without a message channel");
  if (timeout !== undefined) throw new Error("timeout only applies to a new turn; the running turn keeps its deadline");
  // Refused, not dropped: the coordinator would think the rest of this turn runs on them.
  if (model !== undefined || thinking !== undefined) throw new Error(`model and thinking only apply to a new turn; ${meta.id} turn ${turn} keeps its own, so nothing was sent. Send without them, or after its report.`);
  if (message.includes("\0")) throw new Error("the message contains a NUL byte; remove it");
  // Names sort in queue order; only pp-run renames a file once it is in the inbox.
  const name = `${String(Date.now()).padStart(13, "0")}-${process.pid}-${String(++queued % 10_000).padStart(4, "0")}.txt`;
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, message);
  try {
    renameSync(tmp, join(paths.inbox(dir), name));
  } catch (err) {
    rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // The inbox is inbox.closed: the agent settled and its stdin is closed.
    return `${meta.id} turn ${turn} is ending; not delivered. pp_send it again after its report.${meta.agent === "claude" ? " A background task may still be running." : ""}`;
  }
  return `${meta.id} turn ${turn} is running; message queued, read before its next step. Its report says if it was not read.`;
}

export interface NewThread {
  title: string;
  agent: AgentName;
  brief: string;
  model?: string;
  thinking?: string;
  repo?: string;
  base?: string;
  worktree?: boolean;
  host?: string;
}

const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "thread";

export function briefPrompt(meta: ThreadMeta, brief: string): string {
  const push = meta.host
    ? "Commit your work on this branch and push it at the end of every turn with `git push -u origin HEAD`: the coordinator sees only pushed work. Open a PR only if the brief says so."
    : "Commit your work on this branch; push or open a PR only if the brief says so; push with `git push -u origin HEAD`.";
  const where = meta.worktree
    ? `You work ${meta.host ? `on host ${meta.host} ` : ""}in a git worktree of ${meta.repo} on branch ${meta.branch}. Stay in it. ${push} A \`.pp\` folder in it is a stale copy of the coordinator's project home: do not edit or commit it.`
    : "You work in a scratch folder, not a code repository. Git commands here would act on the operator's main checkout: never run commit -a, stash, reset --hard, checkout or clean.";
  return [
    `You are the agent on thread ${meta.id} ("${meta.title}"), started by a coordinator agent. You run headless: nobody can answer a question during a turn, so decide sensibly or stop and ask in your summary.`,
    where,
    "Do not leave background tasks running when you finish.",
    "End every turn with a short report, at most 15 lines and well under 4000 characters (longer is cut off): the outcome first (with evidence: the PR URL, the check command and its result), then what is not done or not verified, then any question for the coordinator. Put long detail in a file in the worktree and give its path.",
    "",
    "Brief:",
    brief,
  ].join("\n");
}

// Shared with init, so init refuses a base that every pp_thread_new would refuse later.
export function checkPlainRef(base: string): void {
  if (!/^[\w.][\w./-]*$/.test(base) || base.includes("..")) throw new Error(`base ${JSON.stringify(base)} is not a plain ref name`);
}

export async function newThread(home: string, cfg: Config, o: NewThread): Promise<{ ref: ThreadRef; turn: number }> {
  if (!(o.agent in agents)) throw new Error(`unknown agent ${o.agent}; use ${Object.keys(agents).join(" or ")}`);
  if ((o.agent === "agy" || o.agent === "opencode" || o.agent === "codex") && o.worktree === false) throw new Error(`${o.agent} has no switch to ignore context files, so it cannot be a research thread (worktree: false); use pi or claude`);
  checkThinking(o.thinking || undefined);
  checkModel(o.model || undefined);
  const onHost = o.host === undefined ? undefined : cfg.hosts?.[o.host];
  if (o.host !== undefined && !onHost) throw new Error(`unknown host ${JSON.stringify(o.host)}; pp.json hosts has ${Object.keys(cfg.hosts ?? {}).join(", ") || "none"}`);
  if (onHost && o.worktree === false) throw new Error("a thread on a host needs a worktree");
  if (onHost && !/^~?\//.test(o.repo ?? onHost.repo)) throw new Error(`repo ${o.repo ?? onHost.repo} on host ${o.host} must be absolute or start with ~/`);
  if (runningCount(home) >= cfg.cap) throw new Error(`the cap of ${cfg.cap} running turns is reached; wait for a report`);
  // base comes from a tool argument: a leading "-" would be read as a git option.
  const base = o.base ?? cfg.base;
  checkPlainRef(base);
  // The host fetches only a remote's branch; a local branch there stays at the clone's commit for good.
  if (onHost && !/^[^/]+\//.test(base)) throw new Error(`base ${base} is a local branch, which on host ${o.host} is never updated; use a remote branch such as origin/${base}`);
  ensureDir(paths.threads(home));
  // Claim the number atomically: another pi in this home may pick the same max + 1,
  // and differently titled dirs would not collide on their own.
  const claims = join(paths.threads(home), ".ids");
  ensureDir(claims);
  let n = Math.max(0, ...listThreads(home).map((t) => idNumber(t.meta.id))) + 1;
  while (!mark(join(claims, String(n)))) n++;
  const id = `t${n}`;
  const slug = slugify(o.title);
  const dir = join(paths.threads(home), `${id}-${slug}`);
  mkdirSync(dir);
  const meta: ThreadMeta = { id, title: o.title, agent: o.agent, ...(o.model ? { model: o.model } : {}), ...(o.thinking ? { thinking: o.thinking as Thinking } : {}), ...(o.host ? { host: o.host } : {}), sessionId: newSessionId(o.agent), state: "open", created: new Date().toISOString() };
  if (o.worktree !== false) {
    // A host path stays as written (~ included): the host creates the worktree and expands ~ itself.
    const repo = onHost ? o.repo ?? onHost.repo : resolve(home, o.repo ?? cfg.repo);
    const worktree = join(dirname(repo), "worktrees", `${basename(repo)}-${id}-${slug}`);
    const branch = `pp/${id}-${slug}`;
    try {
      if (!onHost) await addWorktree(repo, branch, worktree, base);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`git worktree add failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
    }
    Object.assign(meta, { repo, worktree, branch, base });
  }
  try {
    writeJson(paths.meta(dir), meta);
    writeFileSync(paths.brief(dir), o.brief);
    const ref = { dir, meta };
    const turn = startTurn(home, cfg, ref, briefPrompt(meta, o.brief), {});
    if (meta.host) await launch(home, ref, turn);
    return { ref, turn };
  } catch (err) {
    // No orphan thread dir or worktree for a thread that never started.
    if (meta.worktree && meta.repo && !meta.host) {
      await git(meta.repo, ["worktree", "remove", "--force", meta.worktree]).catch(() => {});
      await git(meta.repo, ["branch", "-D", meta.branch!]).catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export async function stopThread(ref: ThreadRef): Promise<string> {
  const { turn, state } = threadStatus(ref);
  if (state !== "running") return `${ref.meta.id} has no running turn`;
  if (ref.meta.host) return stopRemote(ref);
  const dir = paths.turn(ref.dir, turn);
  const pid = readJson<PidFile>(paths.pid(dir));
  if (!pid?.agent) return `${ref.meta.id} turn ${turn} is still starting; try again in a few seconds`;
  const proven = isProvenProcess(pid.agent, pid.agentStart);
  if (!proven && isSameProcess(pid.agent, pid.agentStart)) return `${ref.meta.id} turn ${turn} not stopped: pid ${pid.agent} cannot be verified as its agent; check it yourself`;
  writeFileSync(paths.stopped(dir), "");
  if (!proven) return `${ref.meta.id} turn ${turn} is ending; its report follows`;
  await killTree(pid.agent, readJson<RunSpec>(paths.run(dir))?.graceMs ?? GRACE_MS);
  return `${ref.meta.id} turn ${turn} stopped; its report follows`;
}

export async function closeThread(ref: ThreadRef): Promise<string> {
  const { meta } = ref;
  if (threadStatus(ref).state === "running") throw new Error(`${meta.id} has a running turn; pp_stop it first`);
  // Closed before the first await: startTurn then refuses a parallel pp_send, whose turn would lose its worktree.
  writeJson(paths.meta(ref.dir), { ...meta, state: "closed" });
  if (meta.host) return `${meta.id} closed; ${await closeRemote(ref)}`;
  let note = "no worktree";
  if (meta.worktree && meta.repo && existsSync(meta.worktree)) {
    try {
      // First line "## <branch>…"; a detached HEAD (also mid-rebase) may hold commits on no branch, which git would drop.
      const [head, ...changes] = (await git(meta.worktree, ["status", "--porcelain", "--branch"])).trim().split("\n");
      if (changes.length || head?.startsWith("## HEAD (no branch)")) {
        note = `worktree kept, it has ${changes.length ? "uncommitted changes" : "a detached HEAD"}: ${meta.worktree}`;
      } else {
        await git(meta.repo, ["worktree", "remove", meta.worktree]);
        note = `worktree removed, branch ${meta.branch} kept`;
      }
    } catch (err) {
      note = `worktree kept, git failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`;
    }
  }
  return `${meta.id} closed; ${note}`;
}

// Turns whose wrapper died get their result here (design §4 item 2); an agent
// that outlived its wrapper is killed at its deadline first. Returns the turn dirs written.
// One unreadable turn must not stop the others: its error goes to onError and the sweep goes on.
export async function sweepLost(home: string, now = Date.now(), onError: (turnDir: string, err: Error) => void = () => {}): Promise<string[]> {
  const written: string[] = [];
  for (const ref of listThreads(home)) {
    if (ref.meta.host) continue; // its host sweeps it (rex.ts)
    // Every turn, not only the last: a pp_send before the first sweep adds a newer turn on top of a lost one.
    for (const turn of listTurns(ref.dir)) {
      const dir = paths.turn(ref.dir, turn);
      try {
        const state = turnState(dir, now);
        if (state === "done") continue;
        // A turn dir with no run.json never started; the thread meta is enough to write its result.
        const spec = readJson<RunSpec>(paths.run(dir)) ?? { agent: ref.meta.agent, argv: [], cwd: dir, sessionId: ref.meta.sessionId, deadline: 0 };
        const pid = readJson<PidFile>(paths.pid(dir));
        const wrapperGone = pid ? !isSameProcess(pid.wrapper, pid.wrapperStart) : state === "lost";
        if (!wrapperGone) continue;
        let timedOut = false;
        let error: string | undefined;
        if (state === "running") {
          if (now < spec.deadline || !pid?.agent) continue;
          timedOut = isProvenProcess(pid.agent, pid.agentStart);
          if (timedOut) await killTree(pid.agent, spec.graceMs ?? GRACE_MS);
          else error = `lost: pid ${pid.agent} is alive past the deadline but cannot be verified as the agent, so it was not killed`;
        }
        finish(dir, spec, new Date(statSync(existsSync(paths.run(dir)) ? paths.run(dir) : dir).mtimeMs).toISOString(), { lost: true, timedOut, error });
        written.push(dir);
      } catch (err) {
        onError(dir, err as Error);
      }
    }
  }
  return written;
}
