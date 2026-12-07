// The agent adapter table: one plain entry per agent (design §3.3, issue #1).
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// No pi-projects imports: print-mode argv and parse are meant to be shared (docs/midturn-pp-send.md §8).
export type AgentName = "pi" | "claude" | "agy" | "opencode" | "codex";
export type Thinking = "low" | "medium" | "high";

export interface Usage {
  input: number;
  output: number;
  cost?: number;
}

export interface Parsed {
  final: string;
  error: string | null;
  usage: Usage | null;
  completed: boolean; // the agent's own end event was seen
  sessionId?: string; // only agy and codex: they assign the id themselves, in their first event
  newSession?: boolean; // only pi: it found no session for the id and started an empty one
}

export interface ArgvOptions {
  sessionId: string; // empty on agy's first turn
  prompt: string;
  model?: string;
  thinking?: Thinking;
  extra: string[];
  noContext?: boolean; // research threads: keep the project home's AGENTS.md and CLAUDE.md out of the agent
  live?: boolean; // the agent takes messages during the run (`live` below)
  turnDir?: string; // opencode's live script keeps its server's files there
}

type Json = Record<string, unknown>;

// Live-only (docs/midturn-pp-send.md §3): how an agent takes messages during a run, over its stdin or
// over its own HTTP server. The caller keeps the running state.
interface StdinLive {
  send?: never; config?: never;
  line(text: string): string; // one JSON line for stdin, without the newline
  read(e: Json): string | null; // the text of a user message the agent echoes as taken
  settled(e: Json): boolean; // the agent is idle until the next line
}
type Server = { url: string; password: string; session: string };
interface HttpLive {
  line?: never; read?: never; settled?: never; config?: never; // the prompt stays in argv, the output never shows a message
  send(s: Server, text: string): Promise<string>; // the new item in the server's inbox
  pending(s: Server): Promise<string[]>; // the items no model step has taken yet
  drop(s: Server, item: string): Promise<unknown>;
}
// ACP: JSON-RPC over stdin, answered in the output; pp-run is the client (docs/midturn-pp-send.md §3.4).
interface AcpLive {
  line?: never; read?: never; settled?: never; send?: never;
  config(o: ArgvOptions): Record<string, string>; // session config options, set in this order before the prompt
}

interface Adapter {
  argv(o: ArgvOptions): string[];
  parse(out: string): Parsed;
  live?: StdinLive | HttpLive | AcpLive;
}

// from pi-tick agents/pi.mjs and claude.mjs: a leading `-`, `@` or `/` makes
// the CLI read the prompt as an option, a file or a command; a space doesn't.
function protect(prompt: string): string {
  return /^[-@/]/.test(prompt) ? ` ${prompt}` : prompt;
}

function events(out: string): Json[] {
  const list: Json[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      list.push(JSON.parse(line) as Json);
    } catch {
      // a line cut off by a kill
    }
  }
  return list;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const CLAUDE_TOOLS_DENIED = "Task,Agent,Monitor,CronCreate,CronDelete,ScheduleWakeup,RemoteTrigger";

// claude's --session-id fails on an existing session and --resume on a missing
// one, so look for the session file under any project folder (in CLAUDE_CONFIG_DIR when set, as claude does).
export function claudeSessionExists(sessionId: string, home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR): boolean {
  const root = join(configDir || join(home, ".claude"), "projects");
  if (!existsSync(root)) return false;
  return readdirSync(root).some((dir) => existsSync(join(root, dir, `${sessionId}.jsonl`)));
}

// `--flag v` and `--flag=v`: the args without these flags, and the last value of one.
const has = (flags: string[], x: string) => flags.some((f) => x === f || x.startsWith(`${f}=`));
const without = (a: string[], flags: string[]): string[] => a.filter((x, i) => !has(flags, x) && !flags.includes(a[i - 1] ?? ""));
const flagValue = (a: string[], flag: string): string | undefined =>
  a.reduce<string | undefined>((v, x, i) => (x === flag ? (a[i + 1] ?? v) : x.startsWith(`${flag}=`) ? x.slice(flag.length + 1) : v), undefined);

// A live opencode turn's private server (docs/midturn-pp-send.md §3.3). $0 is the turn dir, "$@" run's arguments.
// An empty password would leave the server open. pp-run empties the server's inbox before run (server-ready) and
// after it (server-done); the caps keep a dead pp-run from holding the turn.
const SERVE = `: "\${OPENCODE_SERVER_PASSWORD:?is empty, so the server would be open}"
opencode serve --hostname 127.0.0.1 --port 0 >"$0/server.txt" 2>&1 & s=$!
trap 'kill $s 2>/dev/null' EXIT; trap 'exit 143' HUP INT TERM
n=0; until url=$(sed -n 's/^server listening on //p' "$0/server.txt"); [ "$url" ]; do
  [ $((n+=1)) -le 300 ] && kill -0 $s || { cat "$0/server.txt"; exit 1; }; sleep 0.1
done
w() { n=0; until [ -e "$0/$1" ] || [ $((n+=1)) -gt $2 ]; do sleep 0.1; done; }
w server-ready 30; opencode run --server "$url" --auto --format json "$@"; c=$?
: >"$0/run-exit"; w server-done 100; exit $c`;

async function openCodeApi<T>(s: Server, path: string, method = "GET", body?: Json): Promise<T> {
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}`, "content-type": "application/json" };
  const r = await fetch(`${s.url}/api/session/${s.session}${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`opencode server: HTTP ${r.status}`);
  return ((await r.json().catch(() => ({}))) as { data: T }).data;
}

// agy print mode (stream-json; host turns and turns from before ACP). The id comes from the first line, so a
// killed first turn still has it. Events nest their payload under their own name. result.usage is cumulative
// over the conversation, so usage is the sum of this run's finished steps.
function parseAgyStream(list: Json[]): Parsed {
  const result = list.find((e) => e.event === "result")?.result as Json | undefined;
  const sessionId = list.map((e) => e.conversation_id).find((id) => typeof id === "string") as string | undefined;
  const usage: Usage = { input: 0, output: 0 };
  let streamed = "";
  for (const s of list.map((e) => e.step_update as Json | undefined)) {
    if (s?.step_type !== "agent_response") continue;
    streamed += String(s.text_delta ?? "");
    const u = (s.usage ?? {}) as Json;
    usage.input += num(u.input_tokens) + num(u.cache_read_tokens);
    usage.output += num(u.output_tokens) + num(u.thinking_tokens);
  }
  if (!result) return { final: streamed, error: null, usage: null, completed: false, sessionId };
  const error = result.status === "ERROR" ? String(result.error ?? "agy error") : null;
  return { final: String(result.response ?? ""), error, usage, completed: true, sessionId };
}

// agy over ACP (docs/midturn-pp-send.md §3.4). The requests are on stdin, so only answers are here. Observed on
// agy 1.5.25, not a documented contract: session/load replays the conversation before its response (which, like
// session/new's, has the sessionId), a superseded session/prompt answers end_turn at once, and each prompt's usage
// covers only its own model calls. The last prompt answer (stopReason) or error response decides, unless the agent
// worked on after it (that answer was superseded); the answer is the text after the last tool call, as pi's last message.
export function parseAcp(list: Json[]): Parsed {
  let [open, final, error, completed, sessionId] = [false, "", null as string | null, false, undefined as string | undefined];
  const usage: Usage = { input: 0, output: 0 };
  for (const e of list) {
    const r = (e.result ?? {}) as Json;
    const u = ((e.params as Json | undefined)?.update ?? {}) as Json;
    if (typeof r.sessionId === "string") [open, sessionId] = [true, sessionId ?? r.sessionId];
    if (e.error) [completed, error] = [true, String((e.error as Json).message ?? "agy error")];
    if (typeof r.stopReason === "string") [completed, error] = [true, r.stopReason === "end_turn" ? null : `agy stopped: ${r.stopReason}`];
    const t = (r.usage ?? {}) as Json;
    usage.input += num(t.inputTokens) + num(t.cachedReadTokens) + num(t.cachedWriteTokens);
    usage.output += num(t.outputTokens) + num(t.thoughtTokens);
    if (!open) continue; // a replay of earlier turns
    if (/^(tool_call|tool_call_update|agent_message_chunk|agent_thought_chunk)$/.test(String(u.sessionUpdate))) [completed, error] = [false, null];
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") final = "";
    if (u.sessionUpdate === "agent_message_chunk") final += String((u.content as Json | undefined)?.text ?? "");
  }
  return { final: final.trim(), error, usage: completed ? usage : null, completed, sessionId };
}

export const agents: Record<AgentName, Adapter> = {
  pi: {
    // pi creates the session with this id if it is missing, per cwd.
    argv: (o) => [
      // rpc: no pp extension is loaded either, so no extension_ui_request waits for an answer.
      "pi", ...(o.live ? ["--mode", "rpc"] : ["-p", "--mode", "json"]), "--no-extensions", // built-in MCP is an extension too
      ...(o.noContext ? ["--no-context-files"] : []),
      // Unattended: a trusted repo's .pi/settings.json can run shell (npmCommand, shellCommandPrefix).
      "--no-approve",
      "--session-id", o.sessionId,
      ...o.extra,
      // After extra: both CLIs take the last --model/--thinking, so the thread wins over agentArgs.
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--thinking", o.thinking] : []),
      ...(o.live ? [] : [protect(o.prompt)]),
    ],
    // The last assistant message is the answer; pi exits 0 on a model error.
    parse: (out) => {
      let final = "";
      let error: string | null = null;
      let completed = false;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      for (const e of events(out)) {
        if (e.type === "agent_end") completed = true;
        // A refused rpc prompt (no model, no login) never reaches agent_end (rpc-mode.js:333).
        if (e.type === "response" && e.command === "prompt" && e.success === false) [completed, error] = [true, String(e.error ?? "prompt refused")];
        const m = e.message as Json | undefined;
        if (e.type !== "message_end" || m?.role !== "assistant") continue;
        const u = (m.usage ?? {}) as Json;
        usage.input += num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
        usage.output += num(u.output);
        usage.cost = (usage.cost ?? 0) + num((u.cost as Json | undefined)?.total);
        const text = ((m.content ?? []) as Json[]).filter((c) => c.type === "text").map((c) => String(c.text)).join("");
        if (text) final = text;
        // As pi's own print mode: aborted is a failure and length means the answer was cut off.
        const stop = m.stopReason;
        error = stop === "error" || stop === "aborted" ? String(m.errorMessage ?? `request ${stop}`)
          : stop === "length" ? "response truncated: output token limit reached" : null;
      }
      // Only a stderr warning (colored when forced). Expected on a first turn, so the caller decides whether it is an error.
      const newSession = /^[^{\n]*Warning: No project session found with id /m.test(out);
      return { final, error, usage, completed, newSession };
    },
    // steer: a plain prompt while pi works is refused, and steer alone is lost once it settled (t175).
    // pi reads it after the current tool batch, also after a final answer (agent-loop.js:191).
    live: {
      line: (text) => JSON.stringify({ type: "prompt", message: text, streamingBehavior: "steer" }),
      read: (e) => {
        const m = (e.message ?? {}) as Json;
        if (e.type !== "message_end" || m.role !== "user") return null;
        return typeof m.content === "string" ? m.content : ((Array.isArray(m.content) ? m.content : []) as Json[]).filter((c) => c.type === "text").map((c) => String(c.text)).join("");
      },
      settled: (e) => e.type === "agent_settled" || (e.type === "response" && e.command === "prompt" && e.success === false),
    },
  },
  claude: {
    // claude has no flag for this; the env var is set by `env` because agentEnv strips CLAUDE_CODE_*.
    argv: (o) => [
      ...(o.noContext ? ["env", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"] : []),
      "claude", "-p", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--permission-mode", "dontAsk",
      "--allowedTools", "Bash,Read,Grep,Glob,Edit(./**),Write(./**)",
      "--disallowedTools", CLAUDE_TOOLS_DENIED,
      // Unattended: the worktree's .claude/settings.json would otherwise run hook commands.
      "--settings", '{"disableAllHooks":true}',
      ...o.extra,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--effort", o.thinking] : []),
      ...(claudeSessionExists(o.sessionId) ? ["--resume", o.sessionId] : ["--session-id", o.sessionId]),
      ...(o.live ? ["--input-format", "stream-json", "--replay-user-messages"] : ["--", protect(o.prompt)]),
    ],
    // A background task adds a later `result` line; the last one can be a short
    // follow-up, so all result texts are kept. `is_error` decides, not `subtype`.
    parse: (out) => {
      const results = events(out).filter((e) => e.type === "result");
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      const errors: string[] = [];
      const denied: string[] = [];
      for (const r of results) {
        const u = (r.usage ?? {}) as Json;
        usage.input += num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
        usage.output += num(u.output_tokens);
        // total_cost_usd is cumulative over the session; this run's is per model.
        for (const m of Object.values((r.model_usage_since_last_result ?? {}) as Record<string, Json>)) usage.cost = (usage.cost ?? 0) + num(m.costUSD);
        if (r.is_error || (r.subtype && r.subtype !== "success")) errors.push(`${r.subtype}: ${[r.result, ...((r.errors ?? []) as unknown[])].filter(Boolean).join("; ")}`.trim());
        for (const d of (r.permission_denials ?? []) as Json[]) denied.push(String(d.tool_name));
      }
      // Refused tools are worth surfacing but are not a failure of the turn.
      const texts = results.map((r) => String(r.result ?? "")).filter(Boolean);
      if (denied.length) texts.push(`(permission denied: ${[...new Set(denied)].join(", ")})`);
      const final = texts.join("\n\n");
      return { final, error: errors.length ? errors.join("; ") : null, usage: results.length ? usage : null, completed: results.length > 0 };
    },
    // Read after the current tool result; a line after `result` starts another model turn (t177, t182).
    live: {
      line: (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } }),
      read: (e) => (e.type === "user" && typeof (e.message as Json | undefined)?.content === "string" ? String((e.message as Json).content) : null),
      settled: (e) => e.type === "result",
    },
  },
  agy: {
    // No context-file switch exists, so research threads (noContext) are refused at creation.
    // Live: `agy acp` exits with its usage on --settings, --model or --effort; the last two become config options.
    // Under ACP agy ignores the MCP deny (agy #1966; accepted, docs/midturn-pp-send.md §7.2), so none is passed.
    // `-p` takes the next argument as the prompt, so it goes last.
    argv: (o) => o.live ? ["agy", "acp", "--dangerously-skip-permissions", ...without(o.extra, ["--settings", "--model", "--effort"])] : [
      "agy", "--output-format", "stream-json", "--dangerously-skip-permissions",
      // agy has no per-run MCP switch; deny rules hold under skip-permissions, and a later --settings in extra replaces this one.
      "--settings", '{"permissions":{"deny":["mcp(*)"]}}',
      ...o.extra,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--effort", o.thinking] : []),
      ...(o.sessionId ? ["--conversation", o.sessionId] : []),
      "-p", protect(o.prompt),
    ],
    parse: (out) => {
      const list = events(out);
      return list.some((e) => e.jsonrpc === "2.0") ? parseAcp(list) : parseAgyStream(list);
    },
    // The model first: agy splits a variant id (gemini-4-hydrogen-low) into model and thought_level (checked, 1.5.25).
    live: {
      config: (o) => {
        const [model, effort] = [o.model ?? flagValue(o.extra, "--model"), o.thinking ?? flagValue(o.extra, "--effort")];
        return { ...(model ? { model } : {}), ...(effort ? { thought_level: effort } : {}) };
      },
    },
  },
  opencode: {
    // A private server that ends with the run (print mode: --standalone, live: SERVE above); the shared
    // background service would escape the kill. --auto approves what is not denied. --session creates a missing one.
    // The file watcher would walk / and $HOME first (40 s).
    argv: (o) => [
      "env", "OPENCODE_DISABLE_FILEWATCHER=1", // OPENCODE_CONFIG_DIR is set by pp-run
      ...(o.live ? ["/bin/sh", "-c", SERVE, o.turnDir!] : ["opencode", "run", "--standalone", "--auto", "--format", "json"]),
      ...o.extra,
      // No effort flag: thinking picks the model's variant, so it needs a model.
      ...(o.model ? ["--model", o.thinking ? `${o.model}#${o.thinking}` : o.model] : []),
      "--session", o.sessionId,
      "--", protect(o.prompt),
    ],
    // No end event: the run ends on a step that finished for another reason than a tool call,
    // or on an error. Each step is a message; the last one with text is the answer.
    parse: (out) => {
      let final = "";
      let msg: unknown;
      let error: string | null = null;
      let completed = false;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      for (const e of events(out)) {
        const p = (e.part ?? {}) as Json;
        if (e.type === "text") [final, msg] = [p.messageID === msg ? final + String(p.text) : String(p.text), p.messageID];
        if (e.type === "error") [error, completed] = [String((e.error as Json | undefined)?.message ?? "opencode error"), true];
        if (e.type !== "step_finish") continue;
        const t = (p.tokens ?? {}) as Json;
        usage.input += num(t.input) + num((t.cache as Json | undefined)?.read) + num((t.cache as Json | undefined)?.write);
        usage.output += num(t.output) + num(t.reasoning);
        usage.cost = (usage.cost ?? 0) + num(p.cost);
        completed = p.reason !== "tool-calls";
      }
      return { final, error, usage, completed };
    },
    // Taken before the next model call. resume:false: else a message that misses the run starts another
    // one after `run` exits, unseen in out.jsonl.
    live: {
      send: async (s, text) => (await openCodeApi<{ id: string }>(s, "/prompt", "POST", { text, delivery: "steer", resume: false })).id,
      pending: async (s) => (await openCodeApi<{ id: string }[]>(s, "/inbox")).map((i) => i.id),
      drop: (s, item) => openCodeApi(s, `/inbox/${item}`, "DELETE"),
    },
  },
  codex: {
    // No sandbox: the worktree's .git and the network (push, gh) are outside workspace-write.
    // --ignore-user-config drops the operator's config.toml (MCP servers included); logins stay.
    // `-m` may not repeat, so the thread's model is a `-c` override, placed after extra.
    argv: (o) => [
      "codex", "exec", ...(o.sessionId ? ["resume"] : []),
      "--json", "--ignore-user-config", "--dangerously-bypass-approvals-and-sandbox",
      ...(o.model ? without(o.extra, ["-m", "--model"]) : o.extra), // codex's -m beats any -c model=
      ...(o.model ? ["-c", `model=${JSON.stringify(o.model)}`] : []),
      ...(o.thinking ? ["-c", `model_reasoning_effort=${JSON.stringify(o.thinking)}`] : []),
      ...(o.sessionId ? [o.sessionId] : []),
      protect(o.prompt),
    ],
    // The id comes from the first event, as for agy. A failure before the turn (unknown
    // session) is only a line on stderr and exit 1.
    parse: (out) => {
      let final = "";
      let error: string | null = null;
      let completed = false;
      let usage: Usage | null = null;
      let sessionId: string | undefined;
      for (const e of events(out)) {
        const item = (e.item ?? {}) as Json;
        if (e.type === "thread.started") sessionId = String(e.thread_id);
        if (e.type === "item.completed" && item.type === "agent_message") final = String(item.text ?? "");
        if (e.type === "error") error = String(e.message ?? "codex error");
        if (e.type === "turn.failed") [error, completed] = [String((e.error as Json | undefined)?.message ?? error ?? "codex error"), true];
        if (e.type !== "turn.completed") continue;
        const u = (e.usage ?? {}) as Json;
        // input_tokens includes the cached ones, output_tokens the reasoning ones.
        usage = { input: num(u.input_tokens), output: num(u.output_tokens) };
        [error, completed] = [null, true];
      }
      return { final, error, usage, completed, sessionId };
    },
  },
};

// agy and codex assign the id themselves; opencode requires a "ses" prefix.
export function newSessionId(agent: AgentName): string {
  return agent === "agy" || agent === "codex" ? "" : agent === "opencode" ? `ses_${randomUUID().replace(/-/g, "")}` : randomUUID();
}
