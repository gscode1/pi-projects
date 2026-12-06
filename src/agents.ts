// The agent adapter table: one plain entry per agent (design §3.3, issue #1).
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { THINKING, type AgentName, type Thinking, type Usage } from "./home.ts";

export interface Parsed {
  final: string;
  error: string | null;
  usage: Usage | null;
  completed: boolean; // the agent's own end event was seen
  sessionId?: string; // only agy and codex: they assign the id themselves, in their first event
}

export interface ArgvOptions {
  sessionId: string; // empty on agy's first turn
  prompt: string;
  model?: string;
  thinking?: Thinking;
  extra: string[];
  noContext?: boolean; // research threads: keep the project home's AGENTS.md and CLAUDE.md out of the agent
}

interface Adapter {
  argv(o: ArgvOptions): string[];
  parse(out: string): Parsed;
}

// from pi-tick agents/pi.mjs and claude.mjs: a leading `-`, `@` or `/` makes
// the CLI read the prompt as an option, a file or a command; a space doesn't.
function protect(prompt: string): string {
  return /^[-@/]/.test(prompt) ? ` ${prompt}` : prompt;
}

type Json = Record<string, unknown>;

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

export const agents: Record<AgentName, Adapter> = {
  pi: {
    // pi creates the session with this id if it is missing, per cwd.
    argv: (o) => [
      "pi", "-p", "--mode", "json", "--no-extensions", // built-in MCP is an extension too
      ...(o.noContext ? ["--no-context-files"] : []),
      "--session-id", o.sessionId,
      ...o.extra,
      // After extra: both CLIs take the last --model/--thinking, so the thread wins over agentArgs.
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--thinking", o.thinking] : []),
      protect(o.prompt),
    ],
    // The last assistant message is the answer; pi exits 0 on a model error.
    parse: (out) => {
      let final = "";
      let error: string | null = null;
      let completed = false;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      for (const e of events(out)) {
        if (e.type === "agent_end") completed = true;
        const m = e.message as Json | undefined;
        if (e.type !== "message_end" || m?.role !== "assistant") continue;
        const u = (m.usage ?? {}) as Json;
        usage.input += num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
        usage.output += num(u.output);
        usage.cost = (usage.cost ?? 0) + num((u.cost as Json | undefined)?.total);
        const text = ((m.content ?? []) as Json[]).filter((c) => c.type === "text").map((c) => String(c.text)).join("");
        if (text) final = text;
        error = m.stopReason === "error" ? String(m.errorMessage ?? "model error") : null;
      }
      return { final, error, usage, completed };
    },
  },
  claude: {
    // claude has no flag for this; the env var is set by `env` because agentEnv strips CLAUDE_CODE_*.
    argv: (o) => [
      ...(o.noContext ? ["env", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"] : []),
      "claude", "-p", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--permission-mode", "dontAsk",
      "--allowedTools", "Bash,Edit(./**),Write(./**)",
      "--disallowedTools", CLAUDE_TOOLS_DENIED,
      ...o.extra,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--effort", o.thinking] : []),
      ...(claudeSessionExists(o.sessionId) ? ["--resume", o.sessionId] : ["--session-id", o.sessionId]),
      "--", protect(o.prompt),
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
        if (r.is_error || (r.subtype && r.subtype !== "success")) errors.push(`${r.subtype}: ${String(r.result ?? "")}`.trim());
        for (const d of (r.permission_denials ?? []) as Json[]) denied.push(String(d.tool_name));
      }
      // Refused tools are worth surfacing but are not a failure of the turn.
      const texts = results.map((r) => String(r.result ?? "")).filter(Boolean);
      if (denied.length) texts.push(`(permission denied: ${[...new Set(denied)].join(", ")})`);
      const final = texts.join("\n\n");
      return { final, error: errors.length ? errors.join("; ") : null, usage: results.length ? usage : null, completed: results.length > 0 };
    },
  },
  agy: {
    // No context-file switch exists, so research threads (noContext) are refused at creation.
    // `-p` takes the next argument as the prompt, so it goes last.
    argv: (o) => [
      "agy", "--output-format", "stream-json", "--dangerously-skip-permissions",
      // agy has no per-run MCP switch; deny rules hold under skip-permissions, and a later --settings in extra replaces this one.
      "--settings", '{"permissions":{"deny":["mcp(*)"]}}',
      ...o.extra,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.thinking ? ["--effort", o.thinking] : []),
      ...(o.sessionId ? ["--conversation", o.sessionId] : []),
      "-p", protect(o.prompt),
    ],
    // The id comes from the first line, so a killed first turn still has it. Events nest
    // their payload under their own name. result.usage is cumulative over the conversation,
    // so usage is the sum of this run's finished steps.
    parse: (out) => {
      const list = events(out);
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
    },
  },
  codex: {
    // No sandbox: the worktree's .git and the network (push, gh) are outside workspace-write.
    // --ignore-user-config drops the operator's config.toml (MCP servers included); logins stay.
    // `-m` may not repeat, so the thread's model is a `-c` override, placed after extra.
    argv: (o) => [
      "codex", "exec", ...(o.sessionId ? ["resume"] : []),
      "--json", "--ignore-user-config", "--dangerously-bypass-approvals-and-sandbox",
      ...o.extra,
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

export function newSessionId(): string {
  return randomUUID();
}
