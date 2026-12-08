// pi-projects' side of the agents (design §3.3): the policy args per agent, live opencode and the session ids.
// The mechanics argv, the stream parsers and the stdin and ACP live codecs are @gscode1/agent-adapters'.
import { randomUUID } from "node:crypto";
import { agents, protect, type AgentName, type CallOptions, type Command, type Thinking } from "@gscode1/agent-adapters";
import { claudeSessionExists } from "@gscode1/agent-adapters/proc";

export { agents };
export type { AgentName, Thinking };

export interface TurnOptions {
  sessionId: string; // empty on the first turn of agy and codex
  prompt: string;
  model?: string;
  thinking?: Thinking;
  extra: string[]; // pp.json agentArgs
  noContext?: boolean; // research threads: keep the project home's AGENTS.md and CLAUDE.md out of the agent
  live?: boolean; // the agent takes messages during the run (docs/midturn-pp-send.md)
  turnDir?: string; // live opencode's script keeps its server's files there
}

type Json = Record<string, unknown>;

export const CLAUDE_TOOLS_DENIED = "Task,Agent,Monitor,CronCreate,CronDelete,ScheduleWakeup,RemoteTrigger";

// `--flag v`, `--flag=v` and a one-letter `-fv`, left to right so a stripped flag's value is never read as a flag
// (agent-adapters 0.3.4 has the same, unexported).
const without = (a: string[], flags: string[]): string[] => {
  const out: string[] = [];
  let value = false;
  for (const x of a) {
    if (value) value = false;
    else if (flags.includes(x)) value = true;
    else if (!flags.some((f) => x.startsWith(/^-\w$/.test(f) ? f : `${f}=`))) out.push(x);
  }
  return out;
};

// Policy: unattended threads run no repo hooks, settings, MCP or context files of their own. Before agentArgs, so
// those can override; the package puts the thread's model and thinking after both.
function policy(agent: AgentName, o: TurnOptions): string[] {
  if (agent === "pi") {
    // built-in MCP is an extension too; a trusted repo's .pi/settings.json can run shell (npmCommand, shellCommandPrefix)
    return ["--no-extensions", ...(o.noContext ? ["--no-context-files"] : []), "--no-approve", ...o.extra];
  }
  if (agent === "claude") {
    return ["--strict-mcp-config", "--setting-sources", "project,local", "--permission-mode", "dontAsk",
      "--allowedTools", "Bash,Read,Grep,Glob,Edit(./**),Write(./**)", "--disallowedTools", CLAUDE_TOOLS_DENIED,
      "--settings", '{"disableAllHooks":true}', ...o.extra]; // else the worktree's .claude/settings.json runs hook commands
  }
  // agy has no per-run MCP switch; deny rules hold under skip-permissions, and a later --settings in extra replaces
  // this one. `agy acp` exits with its usage on --settings and ignores the MCP deny anyway (agy #1966; accepted,
  // docs/midturn-pp-send.md §7.2), so a live turn passes none. No context-file switch exists: research threads are
  // refused at creation.
  if (agent === "agy") {
    return o.live ? ["--dangerously-skip-permissions", ...without(o.extra, ["--settings"])]
      : ["--dangerously-skip-permissions", "--settings", '{"permissions":{"deny":["mcp(*)"]}}', ...o.extra];
  }
  if (agent === "opencode") return ["--auto", ...o.extra]; // approves what is not denied; OPENCODE_CONFIG_DIR is set by pp-run
  // No sandbox: the worktree's .git and the network (push, gh) are outside workspace-write. --ignore-user-config
  // drops the operator's config.toml (MCP servers included); logins stay.
  return ["--ignore-user-config", "--dangerously-bypass-approvals-and-sandbox", ...o.extra];
}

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

// What a turn runs: the package's command with pi-projects' policy, plus the ACP config options. Live opencode keeps
// its own argv (the serve script, agent-adapters design §8 item 8), with the prompt in argv; like the package's
// command() (its decision 17) it drops agentArgs' model flags when the thread sets a model.
export function turnCommand(agent: AgentName, o: TurnOptions): Command & { config?: Record<string, string> } {
  if (agent === "opencode" && o.live) {
    const args = ["-c", SERVE, o.turnDir!, ...(o.model ? without(o.extra, ["-m", "--model"]) : o.extra), ...(o.model ? ["--model", o.thinking ? `${o.model}#${o.thinking}` : o.model] : []), "--session", o.sessionId, "--", protect(o.prompt)];
    return { bin: "/bin/sh", args, env: { OPENCODE_DISABLE_FILEWATCHER: "1" }, stdin: null }; // the walk of / and $HOME takes 40 s
  }
  // claude's --session-id fails on an existing session and --resume on a missing one; agy and codex know their id
  // only once a turn printed it; opencode keeps the ses_ id pi-projects chose (callerSession).
  const resume = agent === "claude" ? claudeSessionExists(o.sessionId) : !!o.sessionId;
  // claude has no flag for this, and agentEnv strips CLAUDE_CODE_*; the command's env goes on top of it.
  const env = agent === "claude" && o.noContext ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } : undefined;
  const call: CallOptions = { sessionId: o.sessionId, resume, model: o.model, thinking: o.thinking, prompt: o.prompt, args: policy(agent, o), env, live: o.live, callerSession: agent === "opencode" };
  const live = o.live ? agents[agent].live : undefined;
  return { ...agents[agent].command(call), ...(live?.kind === "acp" ? { config: live.config(call) } : {}) };
}

// Over stdin or ACP (the package's live), or over opencode's own server (below).
export const takesMessages = (agent: AgentName): boolean => agent === "opencode" || !!agents[agent].live;

type Server = { url: string; password: string; session: string };
async function openCodeApi<T>(s: Server, path: string, method = "GET", body?: Json): Promise<T> {
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}`, "content-type": "application/json" };
  const r = await fetch(`${s.url}/api/session/${s.session}${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`opencode server: HTTP ${r.status}`);
  return ((await r.json().catch(() => ({}))) as { data: T }).data;
}

// Live opencode: a message is taken before the next model call. resume:false: else a message that misses the run
// starts another one after `run` exits, unseen in out.jsonl.
export const opencodeLive = {
  send: async (s: Server, text: string) => (await openCodeApi<{ id: string }>(s, "/prompt", "POST", { text, delivery: "steer", resume: false })).id,
  pending: async (s: Server) => (await openCodeApi<{ id: string }[]>(s, "/inbox")).map((i) => i.id), // not yet taken by a model step
  drop: (s: Server, item: string) => openCodeApi(s, `/inbox/${item}`, "DELETE"),
};

// agy and codex assign the id themselves; opencode requires a "ses" prefix.
export function newSessionId(agent: AgentName): string {
  return agent === "agy" || agent === "codex" ? "" : agent === "opencode" ? `ses_${randomUUID().replace(/-/g, "")}` : randomUUID();
}
