// pp-run: one detached thread turn (design §3.3). Started as
// `node pp-run.js <turnDir>`; runs the agent from run.json in its own process
// group, enforces the deadline and writes exactly one result.json.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agents, type Parsed } from "./agents.ts";
import { MIDTURN, paths, readJson, writeJson, writeOnce, type Result, type RunSpec, type ThreadMeta } from "./home.ts";
import { killTree, processStart, agentEnv } from "./proc.ts";

type Json = Record<string, unknown>;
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

// Closed first, so a later pp_send is told the turn is ending instead of queueing a message nobody reads.
// Everything not seen read is unread, a message written to stdin (.sent) included.
function unreadMessages(turnDir: string): string[] {
  try {
    renameSync(paths.inbox(turnDir), paths.inboxClosed(turnDir));
  } catch {
    // ENOENT: already closed, or a turn without an inbox
  }
  const dir = [paths.inboxClosed(turnDir), paths.inbox(turnDir)].find((d) => existsSync(d));
  try {
    return dir ? readdirSync(dir).filter((f) => !f.endsWith(".read")).sort().map((f) => readFileSync(join(dir, f), "utf8").slice(0, 200)) : [];
  } catch (err) {
    return [`(${dir} could not be read: ${(err as Error).message})`]; // named, not dropped
  }
}

// Also used by the poller for a lost turn; whoever writes first wins.
export function finish(turnDir: string, spec: RunSpec, startedAt: string, partial: Partial<Result>): void {
  const unread = unreadMessages(turnDir);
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
    ...(unread.length ? { unread } : {}),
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
  // Its stdin is /dev/null: a `read` in setup would take the live prompt (t182).
  const cmd = spec.setup ? ["/bin/sh", "-c", `set -e\n(\n${spec.setup}\n) </dev/null\n: > "$0"\nexec "$@"`, setupDone(turnDir), ...spec.argv] : spec.argv;
  // caffeinate -i keeps the spawned pid for the agent and keeps the laptop awake.
  const argv = process.platform === "darwin" && existsSync(CAFFEINATE) ? [CAFFEINATE, "-i", ...cmd] : cmd;
  const env = agentEnv();
  // Drops the operator's opencode plugins and MCP servers. Made here, not in argv: argv is built on the
  // coordinator, but this runs on the host, and /var/empty exists only on macOS.
  if (spec.agent === "opencode") mkdirSync((env.OPENCODE_CONFIG_DIR = join(dirname(dirname(turnDir)), "opencode-config")), { recursive: true });
  const live = spec.live ? agents[spec.agent].live : undefined;
  const stdin = live?.line ? live : undefined;
  const http = live?.send ? live : undefined;
  const acp = live?.config ? live : undefined;
  const password = http ? (env.OPENCODE_SERVER_PASSWORD = randomBytes(24).toString("hex")) : ""; // env only: never argv or disk
  let child;
  let first = "";
  try {
    first = stdin || acp ? readFileSync(paths.prompt(turnDir), "utf8") : "";
    child = spawn(argv[0]!, argv.slice(1), { cwd: spec.cwd, detached: true, stdio: [stdin || acp ? "pipe" : "ignore", out, out], env });
    child.stdin?.on("error", () => {}); // EPIPE once the agent closed stdin; unhandled it would end the wrapper
    if (stdin) child.stdin!.write(`${stdin.line(first)}\n`);
  } catch (err) { // e.g. E2BIG for a huge prompt; uncaught, the turn would show as lost on every retry
    return finish(turnDir, spec, startedAt, { error: `could not start ${spec.argv[0]}: ${(err as Error).message}` });
  }
  const agentPid = child.pid;
  writeJson(paths.pid(turnDir), { wrapper: process.pid, wrapperStart: processStart(process.pid), agent: agentPid, agentStart: agentPid ? processStart(agentPid) : null });

  // A live turn's pp-run is the agent's one protocol client (docs/midturn-pp-send.md §2): it hands queued inbox
  // files to the agent and watches for their receipts. stdout never passes through it.
  let offset = 0;
  let inbox = paths.inbox(turnDir);
  const deliveries: string[][] = []; // file names without extension, per stdin line
  let receipts = 0;
  let settles = 0; // since the last line written or read
  let idleSince = 0; // stdin ended after a settle
  let heard = Date.now(); // the agent's last output
  const idleMs = spec.idleMs ?? 60_000;
  // Everything queued, as one message. Renamed before it is sent: a failed send is unread, never sent twice.
  const take = () => {
    const queued = readdirSync(inbox).filter((f) => f.endsWith(".txt")).sort();
    if (!queued.length) return null;
    const text = MIDTURN + queued.map((f) => readFileSync(join(inbox, f), "utf8")).join("\n\n");
    for (const f of queued) renameSync(join(inbox, f), join(inbox, f.replace(/\.txt$/, ".sent")));
    return { text, names: queued.map((f) => f.slice(0, -4)) };
  };
  // Quietly: a throw here would also skip what follows (the settles after a receipt, server-done).
  const markRead = (names: string[]) => names.forEach((f) => { try { renameSync(join(inbox, `${f}.sent`), join(inbox, `${f}.read`)); } catch {} });
  const close = () => renameSync(inbox, (inbox = paths.inboxClosed(turnDir)));
  // opencode (§3.3): a message goes to the turn's server, and is read once it has left that server's inbox.
  const items = new Map<string, string[]>(); // the server's inbox item → the files sent in it
  const poll = async (): Promise<void> => {
    const url = /^server listening on (\S+)/m.exec(readFileSync(join(turnDir, "server.txt"), "utf8"))?.[1];
    if (!url || inbox === paths.inboxClosed(turnDir)) return;
    const server = { url, password, session: spec.sessionId };
    const ending = existsSync(join(turnDir, "run-exit")); // before the GET, so its answer is from after the run
    let missing = false; // 404 until `run` has made the session
    const left = await http!.pending(server).catch((e: Error) => ((missing = e.message.endsWith("HTTP 404")), null));
    if (!existsSync(join(turnDir, "server-ready"))) { // opencode keeps what a killed turn left, and run would take it first
      if (!left && !missing) return; // the leftovers are unknown: the next tick asks again
      for (const item of left ?? []) await http!.drop(server, item).catch(() => {});
      return writeFileSync(join(turnDir, "server-ready"), "");
    }
    for (const [item, names] of items) if (left && !left.includes(item)) markRead(names), items.delete(item);
    const next = !ending && left && take();
    if (next) items.set(await http!.send(server, next.text), next.names);
    if (!ending) return;
    close();
    // The rest stays unread (.sent); left in the server's inbox, the next turn's run would take it.
    for (const item of items.keys()) await http!.drop(server, item).catch(() => {});
    writeFileSync(join(turnDir, "server-done"), "");
  };
  let polling: Promise<void> | undefined; // one request chain at a time; never awaited by the timer
  // ACP (agy, §3.4): JSON-RPC requests on stdin; step() hands each answer it tails to the request's waiter.
  let rpcId = 0;
  let lastPrompt = 0; // the session/prompt whose answer settles the turn
  let session = ""; // set once the first prompt went out; deliveries wait for it
  const waiting = new Map<unknown, (e: Json) => void>();
  const prompts = new Map<unknown, string[]>(); // a delivery's request id → its files
  const rpc = (msg: Json) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const request = (method: string, params: Json) => new Promise<Json>((ok, fail) => {
    waiting.set(++rpcId, (e) => (e.error ? fail(new Error(JSON.stringify(e.error))) : ok((e.result ?? {}) as Json)));
    rpc({ id: rpcId, method, params });
  });
  // A later prompt supersedes a running one: that one answers end_turn at once, and agy reads the new text after
  // the running tool (observed on agy 1.5.25, not a documented contract).
  const prompt = (text: string) => (rpc({ id: ++rpcId, method: "session/prompt", params: { sessionId: session, prompt: [{ type: "text", text }] } }), rpcId);
  if (acp) void (async () => {
    await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    // mcpServers is only the client's list: agy's own servers still load. session/load also opens an agy -p conversation.
    const opened = await request(spec.sessionId ? "session/load" : "session/new", { cwd: spec.cwd, mcpServers: [], ...(spec.sessionId ? { sessionId: spec.sessionId } : {}) });
    const id = spec.sessionId || String(opened.sessionId);
    for (const [configId, value] of Object.entries(spec.config ?? {})) await request("session/set_config_option", { sessionId: id, configId, value });
    session = id;
    lastPrompt = prompt(first);
  })().catch(() => { // no fallback: agy's error answer is in out.jsonl, and the parser reports it
    try { close(); } catch {}
    idleSince = Date.now();
    child.stdin!.end();
  });
  const step = (deliver: boolean) => {
    const fd = openSync(paths.out(turnDir), "r");
    let buf: Buffer;
    try {
      buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - offset));
      readSync(fd, buf, 0, buf.length, offset);
    } finally {
      closeSync(fd);
    }
    const end = buf.lastIndexOf(10) + 1; // a partial last line waits for the next tick
    offset += end;
    if (end) heard = Date.now();
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // stderr or a cut line
      }
      if (!e || typeof e !== "object") continue;
      const answer = acp && !e.method ? e.id : undefined; // agy's own requests carry a method; none came under skip-permissions
      if (acp && e.method && e.id !== undefined) rpc({ id: e.id, error: { code: -32601, message: "not supported by pp" } });
      waiting.get(answer)?.(e);
      // Receipts come in delivery order, so the k-th confirms the k-th line. The agent works on it now, so an
      // earlier settle no longer counts: EOF would abort pi mid-step. ACP: a delivery is read once its prompt is answered.
      const names = acp ? (e.result ? prompts.get(answer) : undefined) : stdin!.read(e)?.startsWith(MIDTURN) ? (deliveries[receipts] ?? []) : undefined;
      if (names) {
        markRead(names);
        receipts++;
        settles = 0;
      }
      if (acp ? answer === lastPrompt : stdin!.settled(e)) settles++;
    }
    if (!deliver || idleSince || (acp && !session)) return;
    const next = take();
    if (next) {
      deliveries.push(next.names);
      settles = 0;
      if (acp) prompts.set((lastPrompt = prompt(next.text)), next.names);
      else child.stdin!.write(`${stdin!.line(next.text)}\n`);
      return;
    }
    // A line still unread at a settle may have crossed it: one more settle decides, or a quiet agent
    // (the settle seen was that line's own, and its echo was missed).
    if (!settles || (receipts < deliveries.length && settles < 2 && Date.now() < heard + idleMs)) return;
    close();
    idleSince = Date.now();
    child.stdin!.end(); // pi, claude and agy exit on EOF
  };

  await new Promise<void>((resolve) => {
    let killed = false;
    let timedOut = false;
    // Checked against the wall clock, so laptop sleep can't stretch the deadline.
    const timer = setInterval(() => {
      try {
        if (stdin || acp) step(true);
        if (http) polling ??= poll().catch(() => {}).finally(() => (polling = undefined));
      } catch {
        // a broken tick leaves its messages unread and the turn running; the deadline below still holds
      }
      const idle = idleSince > 0 && Date.now() >= idleSince + idleMs;
      if (killed || !agentPid || (Date.now() < spec.deadline && !idle)) return;
      killed = true;
      timedOut = !idleSince; // after a settle the parsed answer stands
      void killTree(agentPid, spec.graceMs);
    }, 250);
    child.on("error", (err) => {
      clearInterval(timer);
      finish(turnDir, spec, startedAt, { error: `could not start ${argv[0]}: ${err.message}` });
      resolve();
    });
    child.on("exit", async (code, signal) => {
      clearInterval(timer);
      await polling; // its receipts count
      try {
        if (stdin || acp) step(false); // receipts printed after the last tick
      } catch {}
      finish(turnDir, spec, startedAt, { exit: code, signal, timedOut });
      resolve();
    });
  });
}

if (import.meta.main) {
  await runTurn(process.argv[2] ?? "");
}
