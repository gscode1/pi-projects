// Rex mode (design §3.6): threads on remote hosts, reached only through the `rex` CLI and
// only for a thread with `meta.host`. The host keeps a mirror of the project home, where
// the thread is an ordinary local thread: `pi-projects remote <op>` reuses addWorktree,
// spawnWrapper, sweepLost, stopThread and closeThread. Locally the poller is the only
// writer of a remote turn's result: an atomic pull, or the lost verdict after the grace.
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { claudeSessionExists } from "@gscode1/agent-adapters/proc";
import { ensureDir, listThreads, listTurns, loadConfig, paths, readJson, writeJson, type Result, type RunSpec, type ThreadMeta, type ThreadRef } from "./home.ts";
import { finish, setupDone, spawnWrapper } from "./pp-run.ts";
import { addWorktree, closeThread, stopThread, sweepLost } from "./threads.ts";

const exec = promisify(execFile);
const RUN_MS = 60_000, CP_MS = 120_000; // a Tailscale peer that is down can hang until a TCP timeout
const LAUNCH_MS = 150_000; // the host's git fetch and worktree add have 60 s each
const PROBE_PULLS = 20; // failed pulls in a row, about 10 min of polls: a launch's Rex calls end well before
const POLL_MS = 30_000, SKEW_MS = 60_000;
const GRACE_MS = 15 * 60_000; // after the deadline: poll lag, a sleeping laptop, a host reboot

// unreachable: Rex or the transport failed, so the host may or may not have run the command.
type RexError = Error & { unreachable?: boolean };
// Exported for a test: a launch must outlast the host's fetch and worktree add without a 150 s wait.
export const rexTimeout = (args: string[]): number => (args[0] === "cp" ? CP_MS : args.includes("launch2") ? LAUNCH_MS : RUN_MS);
const fail = (message: string, unreachable = false): RexError => Object.assign(new Error(message), { unreachable });

// One chain per host for every call: a sweep, a pull and a launch never overlap on one turn dir.
const chains = new Map<string, Promise<unknown>>();
function serial<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const p = (chains.get(host) ?? Promise.resolve()).then(fn);
  chains.set(host, p.catch(() => {}));
  return p;
}

// With --wait, a `block:` line on stdout means the host ran the command and the exit code is its own;
// Rex's own errors (1, 3, 4) come with an empty stdout. --keep-open: a block that fails after its first
// moments closes itself and loses its screen (Rex 0.1.0-preview.27, observed), so every block is kept,
// read on failure (its screen is the error message) and then closed.
async function rex(host: string, args: string[]): Promise<void> {
  const on = ["-S", host, "--autostart=false"];
  const cp = args[0] === "cp";
  type Exit = { stdout?: string; stderr?: string; code?: unknown; killed?: boolean; message?: string };
  const r: Exit = await exec("rex", [...on, ...args], { encoding: "utf8", timeout: rexTimeout(args) }).then((ok) => ({ ...ok, code: 0 }), (e: Exit) => e);
  if (r.code === "ENOENT") throw fail("rex is not installed or not on PATH; Rex mode needs it");
  const said = r.stderr?.trim() || r.message || "";
  if (cp) {
    if (r.code !== 0) throw fail(`rex cp on host ${host} failed: ${said}`); // a cp changes nothing unless it completes
    return;
  }
  const block = /^block:\S+/m.exec(r.stdout ?? "")?.[0];
  if (!block || r.killed) throw fail(`host ${host} unreachable: ${said}${/session/.test(said) ? `; create the session once: rex -S ${host} new pp --keep-open -- true` : ""}`, true);
  const screen = r.code === 0 ? "" : await exec("rex", [...on, "capture", "-s", "pp", "-b", block, "--trim", "--unwrap"], { encoding: "utf8", timeout: RUN_MS }).then((c) => c.stdout.trim(), () => "");
  await exec("rex", [...on, "block", "close", "-s", "pp", block], { timeout: RUN_MS }).catch(() => {});
  if (r.code !== 0) throw fail(`host ${host}: ${screen.slice(-1000) || said}`);
}

// Through the login shell (never --shell=none): that is where node, pi-projects and the agents are on PATH.
const run = (host: string, ...op: string[]) => rex(host, ["run", "--wait", "--keep-open", "--focus=false", "-s", "pp", "--", "pi-projects", "remote", ...op]);

// A local path under the home → the same path under the host's mirror home.
function mirror(home: string, host: string): (local: string) => string {
  const cfg = loadConfig(home);
  const h = cfg.hosts?.[host];
  if (!h) throw new Error(`host ${host} is not in pp.json hosts`);
  const root = h.home ?? `~/.pp-remote/${basename(resolve(home, cfg.repo))}`;
  return (local) => posix.join(root, relative(home, local));
}

const homeOf = (ref: ThreadRef): string => dirname(dirname(ref.dir));

// Pushes meta.json and the turn dir (prompt, run.json) in one atomic cp, then starts the wrapper on
// the host. Only a definite failure rolls the local turn back. If the connection drops during the
// start, the turn may be running, so it is kept: the host sweep or the grace settles it.
export async function launch(home: string, ref: ThreadRef, turn: number, base = ref.meta.base ?? loadConfig(home).base): Promise<void> {
  const host = ref.meta.host!;
  const dir = paths.turn(ref.dir, turn);
  const stage = mkdtempSync(join(tmpdir(), "pp-rex-"));
  let pushed = false;
  try {
    await serial(host, async () => {
      const remote = mirror(home, host);
      const t = join(stage, "threads", basename(ref.dir));
      cpSync(dir, paths.turn(t, turn), { recursive: true, preserveTimestamps: true });
      writeJson(paths.meta(t), { ...ref.meta, host: undefined }); // on the host it is a local thread
      await run(host, "mkdir", remote(home)); // cp does not create parents
      // Retried once: Rex reported a completed push as cut off (observed once on a real host); a repeat merges the same files.
      const push = () => rex(host, ["cp", "-r", join(stage, "threads"), `:${remote(home)}`]);
      await push().catch(push);
      pushed = true;
      await run(host, "launch2", remote(dir), String(Date.now()), base).catch((e: RexError) => { // "2": the prompt is on stdin, so an older host must refuse
        // A 0.7.0 host takes every op but launch for a thread dir, so it looks for meta.json in the turn dir.
        throw /no thread at \S*\/turns\/\d+\b/.test(e.message) ? fail(`host ${host} runs an older pi-projects (before 0.8.0); update it on the host: ${e.message}`) : e;
      });
    });
  } catch (err) {
    if (pushed && (err as RexError).unreachable) return void unknownLaunch.set(dir, 0);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// The last poll error per host, for the status line; cleared by a poll without one.
export const hostErrors = new Map<string, string>();
const unknownLaunch = new Map<string, number>(); // turn dir whose launch call ended unknown → failed pulls in a row

// Called from every tick, never awaited there; each host is polled at most every 30 s.
const next = new Map<string, number>(); // home + host → next poll; Infinity while one runs
export async function pollRemote(home: string, now = Date.now()): Promise<void> {
  const open = new Map<string, string[]>(); // host → local turn dirs without a result
  for (const ref of listThreads(home).filter((t) => t.meta.host)) {
    const dirs = listTurns(ref.dir).map((n) => paths.turn(ref.dir, n)).filter((d) => !existsSync(paths.result(d)));
    if (dirs.length) open.set(ref.meta.host!, [...(open.get(ref.meta.host!) ?? []), ...dirs]);
  }
  for (const h of hostErrors.keys()) if (!open.has(h)) hostErrors.delete(h);
  await Promise.all([...open].map(([host, dirs]) => {
    const key = `${home}\0${host}`;
    if (now < (next.get(key) ?? 0)) return;
    next.set(key, Infinity);
    return serial(host, () => pollHost(home, host, dirs, now)).catch((e: Error) => hostErrors.set(host, e.message)).finally(() => next.set(key, now + POLL_MS));
  }));
}

async function pollHost(home: string, host: string, dirs: string[], now: number): Promise<void> {
  // A host removed from pp.json is never called again; its turns get the lost verdict below.
  const remote = loadConfig(home).hosts?.[host] ? mirror(home, host) : undefined;
  const caught = (e: RexError) => e;
  // The host writes results for its own lost turns.
  const swept = remote && (await run(host, "sweep", remote(home)).then(() => undefined, caught));
  let error = swept?.message, skip = false;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue; // rolled back by a failed launch
    const tried: boolean = !!remote && !skip;
    const pull: RexError | undefined = remote && tried ? await rex(host, ["cp", "-r", `:${remote(dir)}`, dirname(dir)]).then(() => undefined, caught) : undefined; // out.jsonl, pid, result.json
    skip ||= !!pull && !!swept?.unreachable; // a hung host would add a timeout per turn; a finished turn may still pull
    error ??= pull?.message;
    const threadDir = dirname(dirname(dir)), metaFile = paths.meta(threadDir);
    const meta = readJson<ThreadMeta>(metaFile);
    const result = readJson<Result>(paths.result(dir));
    if (result?.sessionId && meta && !meta.sessionId) writeJson(metaFile, { ...meta, sessionId: result.sessionId }); // agy, codex
    const spec = readJson<RunSpec>(paths.run(dir));
    if (result || existsSync(paths.pid(dir)) || existsSync(paths.out(dir))) unknownLaunch.delete(dir); // it started
    else if (tried && unknownLaunch.has(dir)) unknownLaunch.set(dir, pull ? unknownLaunch.get(dir)! + 1 : 0);
    // A launch call that ended unknown, while the host failed the launch and removed its turn dir: every pull fails
    // and the turn never ran. Only the stop op's answer proves that nothing runs there, so nothing forks the session;
    // if the turn does run, that op stops it (marked here so the verdict says so) and the next probe settles it.
    // The cp error text cannot tell a missing dir from a big out.jsonl that did not copy in time.
    if (remote && !swept && pull && spec && (unknownLaunch.get(dir) ?? 0) >= PROBE_PULLS) {
      const stop = await run(host, "stop", remote(threadDir)).then(() => void writeFileSync(paths.stopped(dir), ""), caught);
      if (stop && /no thread at|has no running turn/.test(stop.message)) {
        finish(dir, spec, new Date(statSync(paths.run(dir)).mtimeMs).toISOString(), { lost: true, error: `lost: host ${host} has no running turn for it${existsSync(paths.stopped(dir)) ? " since pp stopped it there" : ""}; last error: ${pull.message}` });
        continue;
      }
    }
    if (result || !spec || now < spec.deadline + GRACE_MS) continue;
    finish(dir, spec, new Date(statSync(paths.run(dir)).mtimeMs).toISOString(), { lost: true, error: `lost: no result from host ${host} by 15 min after the deadline${swept ?? pull ? `; last error: ${(swept ?? pull)!.message}` : ""}` });
  }
  if (error) hostErrors.set(host, error);
  else hostErrors.delete(host);
}

export async function stopRemote(ref: ThreadRef): Promise<string> {
  const host = ref.meta.host!;
  if (!loadConfig(homeOf(ref)).hosts?.[host]) throw new Error(`host ${host} is not in pp.json hosts, so the turn cannot be stopped there; it is marked lost 15 min after its deadline`);
  const turn = listTurns(ref.dir).at(-1)!, dir = paths.turn(ref.dir, turn), home = homeOf(ref);
  try {
    await serial(host, () => run(host, "stop", mirror(home, host)(ref.dir)));
  } catch (err) {
    // A pi that died mid-launch leaves a turn the host never got; else it would hold a cap slot until deadline + 15 min.
    if (!/no thread at|has no running turn/.test((err as Error).message)) throw err;
    // Another pi in this home may still be pushing it; a launch's Rex calls time out well before 10 min.
    if (Date.now() - statSync(paths.run(dir)).mtimeMs < 10 * 60_000) throw new Error(`${ref.meta.id} turn ${turn} is not running on ${host} yet; it may still be launching, try again in 10 min`);
    await serial(host, () => pollHost(home, host, [dir], Date.now())); // a result the host has but the poller has not pulled yet wins
    if (!existsSync(paths.result(dir))) finish(dir, readJson<RunSpec>(paths.run(dir))!, new Date(statSync(paths.run(dir)).mtimeMs).toISOString(), { lost: true, error: `lost: host ${host} never received the turn` });
    return `${ref.meta.id} turn ${turn} is not running on ${host}; its report follows`;
  }
  return `${ref.meta.id} stopped on ${host}; its report follows within about a minute`;
}

// The thread is already closed locally: a dead host must not keep it open for good.
export async function closeRemote(ref: ThreadRef): Promise<string> {
  const host = ref.meta.host!;
  try {
    await serial(host, () => run(host, "close", mirror(homeOf(ref), host)(ref.dir)));
    return `worktree removed on ${host}, branch ${ref.meta.branch} kept`;
  } catch (err) {
    return `${(err as RexError).unreachable ? "worktree left on the host: " : ""}${(err as Error).message}`;
  }
}

// Host side. `~` arrives literally (Rex quotes argv), so the host expands it against its own home.
const expand = (p: string): string => p.replace(/^~(?=\/|$)/, homedir());

// systemd kills a service's whole cgroup when Rex restarts, and setsid does not leave it; a user scope does.
function systemdScope(): string[] {
  const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect"];
  const cgroup = existsSync("/proc/self/cgroup") ? readFileSync("/proc/self/cgroup", "utf8") : "";
  return /\.service$/m.test(cgroup) && spawnSync(scope[0]!, [...scope.slice(1), "true"]).status === 0 ? scope : [];
}

// `pi-projects remote <op> <path> [now base]`; a throw exits 1 and its message is what the coordinator reads.
export async function remote([op, path = "", now, base = ""]: string[]): Promise<void> {
  const dir = expand(path);
  if (op === "mkdir") return ensureDir(dir);
  if (op === "sweep") return void (await sweepLost(dir));
  const threadDir = op === "launch2" ? dirname(dirname(dir)) : dir;
  const meta = readJson<ThreadMeta>(paths.meta(threadDir));
  if (!meta?.worktree || !meta.repo) throw new Error(`no thread at ${threadDir}`);
  const ref = { dir: threadDir, meta: { ...meta, repo: expand(meta.repo), worktree: expand(meta.worktree) } };
  // The local side words its own reply, so only an outcome it does not expect is an error.
  if (op === "stop") return void (await stopThread(ref).then((m) => { if (!/ stopped;| is ending;/.test(m)) throw new Error(m); }));
  if (op === "close") return void (await closeThread(ref).then((m) => { if (!/worktree removed|no worktree/.test(m)) throw new Error(m); }));
  if (op !== "launch2") throw new Error(`unknown op ${op}; the host has another pi-projects version`);
  // A dropped connection can hide a started turn; a second wrapper would fork the session.
  if (existsSync(paths.pid(dir)) || existsSync(paths.out(dir))) throw new Error(`${meta.id} turn ${basename(dir)} was already started`);
  try {
    // Deadlines and the start grace are absolute times, so the clocks must agree.
    if (!(Math.abs(Number(now) - Date.now()) <= SKEW_MS)) throw new Error("the host's clock differs from the coordinator's by more than a minute; sync it (NTP)");
    if (existsSync(paths.result(dir))) throw new Error("the host swept an earlier start of this turn that had failed; send again");
    if (!existsSync(ref.meta.repo)) throw new Error(`no repo at ${ref.meta.repo} on this host; clone it there first`); // git would say "spawn git ENOENT"
    if (!existsSync(ref.meta.worktree)) await addWorktree(ref.meta.repo, meta.branch!, ref.meta.worktree, base);
    const spec = readJson<RunSpec>(paths.run(dir))!;
    // The coordinator checked for a claude session on its own machine; the session lives here.
    const i = spec.argv.findIndex((a) => a === "--session-id" || a === "--resume");
    if (spec.agent === "claude" && i >= 0) spec.argv[i] = claudeSessionExists(spec.sessionId) ? "--resume" : "--session-id";
    writeJson(paths.run(dir), { ...spec, cwd: expand(spec.cwd), ...(existsSync(setupDone(dir)) ? { setup: undefined } : {}) });
    spawnWrapper(dir, systemdScope());
  } catch (err) {
    rmSync(dir, { recursive: true, force: true }); // a later turn n must not find a stale dir
    throw err;
  }
}
