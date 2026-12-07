// Readable lines for the viewer (design §3.2): a turn's out.jsonl for `/pp thread` (text, tool calls, errors), a file for `/pp view`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { agents } from "./agents.ts";
import { MIDTURN, type AgentName, type ThreadMeta } from "./home.ts";

type Json = Record<string, unknown>;

// Model and tool text: escape bytes would reach the terminal.
const clean = (s: unknown) => String(s ?? "").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
const short = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// The first string argument is the useful one for most tools (command, path, pattern).
const tool = (name: unknown, args: unknown) => {
  const first = Object.values((args ?? {}) as Json).find((v) => typeof v === "string") as string | undefined;
  return `→ ${clean(name)} ${short(clean(first ?? JSON.stringify(args ?? {})).replace(/\n/g, " ").replace(/^cd \S+\s*(&&|;)\s*/, ""))}`;
};
const failed = (s: unknown) => `✗ ${short(clean(s).replace(/\n/g, " "))}`;
const texts = (content: unknown, key = "text") => ((Array.isArray(content) ? content : []) as Json[]).filter((c) => c.type === "text").map((c) => String(c[key]));

export function viewLines(agent: AgentName, out: string): string[] {
  const items: string[] = [];
  const agySteps = new Map<unknown, number>(); // agy step index → its entry in items
  let acpOpen = false; // agy ACP: what comes before the session's open answer replays earlier turns
  let chunkAt: number | undefined; // the agy ACP message being streamed
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    let e: Json;
    try {
      e = JSON.parse(line) as Json;
    } catch {
      if (!line.startsWith("{")) items.push(line); // stderr; a cut "{..." line is still being written
      continue;
    }
    if (!e || typeof e !== "object") continue; // a `null` line would crash every read below
    const live = agents[agent].live;
    const said = live?.kind === "stdin" ? live.read(e) : null;
    if (said?.startsWith(MIDTURN)) items.push(`› coordinator: ${said.slice(MIDTURN.length)}`);
    if (agent === "pi") {
      const m = (e.message ?? {}) as Json;
      if (e.type === "message_end" && m.role === "assistant") {
        items.push(...texts(m.content).filter(Boolean));
        if (m.stopReason === "error") items.push(failed(m.errorMessage ?? "model error"));
      }
      if (e.type === "tool_execution_start") items.push(tool(e.toolName, e.args));
      if (e.type === "tool_execution_end" && e.isError) items.push(failed(texts((e.result as Json | undefined)?.content).join(" ")));
    } else if (agent === "claude") {
      for (const c of ((e.message as Json | undefined)?.content ?? []) as Json[]) {
        if (e.type === "assistant" && c.type === "text") items.push(String(c.text));
        if (e.type === "assistant" && c.type === "tool_use") items.push(tool(c.name, c.input));
        if (c.type === "tool_result" && c.is_error) items.push(failed(Array.isArray(c.content) ? texts(c.content).join(" ") : c.content));
      }
      if (e.type === "result" && e.is_error) items.push(failed(`${e.subtype}: ${e.result ?? ""}`));
    } else if (agent === "codex") {
      const it = (e.item ?? {}) as Json;
      if (e.type === "item.completed" && it.type === "agent_message") items.push(String(it.text));
      if (e.type === "item.started" && it.type === "command_execution") items.push(tool("shell", { c: String(it.command).replace(/^\S+ -lc /, "") }));
      if (e.type === "item.completed" && it.type === "file_change") items.push(tool("edit", { p: ((it.changes ?? []) as Json[]).map((c) => c.path).join(" ") }));
      if (e.type === "item.completed" && it.type === "command_execution" && it.exit_code !== 0) items.push(failed(`exit ${it.exit_code}: ${it.aggregated_output}`));
      if (e.type === "error" || e.type === "turn.failed") items.push(failed(e.message ?? (e.error as Json | undefined)?.message));
    } else if (agent === "opencode") {
      const p = (e.part ?? {}) as Json;
      const s = (p.state ?? {}) as Json;
      if (e.type === "text") items.push(String(p.text));
      if (e.type === "tool_use") items.push(tool(p.tool, s.input), ...(s.status === "error" ? [failed(s.error)] : []));
      if (e.type === "error") items.push(failed((e.error as Json | undefined)?.message ?? "opencode error"));
    } else if (e.jsonrpc) { // agy over ACP (the package's parser: agents.agy.parse)
      const r = (e.result ?? {}) as Json;
      const u = ((e.params as Json | undefined)?.update ?? {}) as Json;
      if (typeof r.sessionId === "string") acpOpen = true;
      if (e.error) items.push(failed((e.error as Json).message ?? "agy error"));
      if (typeof r.stopReason === "string" && r.stopReason !== "end_turn") items.push(failed(`agy stopped: ${r.stopReason}`));
      if (!acpOpen) continue;
      if (u.sessionUpdate === "agent_message_chunk") items[(chunkAt ??= items.push("") - 1)] = (items[chunkAt] + String((u.content as Json | undefined)?.text ?? "")).trimStart();
      if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") chunkAt = undefined;
      if (u.sessionUpdate === "tool_call") items.push(tool(u.name ?? u.title, u.args ?? u.rawInput));
      if (u.sessionUpdate === "tool_call_update" && u.status === "failed") items.push(failed(`${clean(u.title ?? u.name)} failed`));
    } else {
      const s = e.step_update as Json | undefined;
      // agy streams a response in deltas and repeats a tool step per state change.
      const at = agySteps.get(s?.step_index);
      if (s?.step_type === "agent_response" && s.text_delta) {
        if (at === undefined) agySteps.set(s.step_index, items.push(String(s.text_delta)) - 1);
        else items[at] += String(s.text_delta);
      }
      if (s?.step_type === "tool" && at === undefined) agySteps.set(s.step_index, items.push(tool(s.tool_name, (s.tool_info as Json | undefined)?.parameters)) - 1);
      const r = e.result as Json | undefined;
      if (r?.status === "ERROR") items.push(failed(r.error ?? "agy error"));
    }
  }
  return items.flatMap((t) => clean(t).split("\n"));
}

export type Change = { thread: string; rel: string; file: string; dirty: boolean };
export type Row = { depth: number; name: string; dir?: string; changes?: Change[] }; // a folder has `dir`, a file its `changes` (one per thread)

// Files a thread changed since base. dirty: not committed yet (staged, modified or new). Local worktrees only: a Rex thread's files are on its host.
export function changedFiles(meta: ThreadMeta, base: string): Change[] {
  const wt = meta.worktree;
  if (!wt || meta.host || !existsSync(wt)) return [];
  const git = (...args: string[]) => spawnSync("git", ["-C", wt, "-c", "core.quotePath=false", ...args], { encoding: "utf8" }).stdout?.split("\n").filter(Boolean) ?? [];
  const from = git("merge-base", base, "HEAD")[0] ?? "HEAD";
  const dirty = new Set([...git("diff", "--name-only", "HEAD"), ...git("ls-files", "-o", "--exclude-standard")]);
  return [...new Set([...git("diff", "--name-only", from), ...dirty])].map((rel) => ({ thread: meta.id, rel, file: join(wt, rel), dirty: dirty.has(rel) })).filter((c) => existsSync(c.file));
}

// Folder tree of the changes, folders first; a file changed by several threads is one row. Folders in `collapsed` hide their content.
export function changeTree(changes: Change[], collapsed: ReadonlySet<string>): Row[] {
  const byPath = new Map<string, Change[]>();
  for (const c of changes) byPath.set(c.rel, [...(byPath.get(c.rel) ?? []), c]);
  const rows: Row[] = [];
  const walk = (paths: string[], dir: string, depth: number) => {
    const names = [...new Set(paths.map((p) => p.slice(dir.length).split("/")[0]!))];
    const isDir = (n: string) => paths.some((p) => p.startsWith(`${dir}${n}/`));
    for (const n of names.sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || a.localeCompare(b))) {
      if (!isDir(n)) rows.push({ depth, name: n, changes: byPath.get(dir + n) });
      else {
        rows.push({ depth, name: n, dir: `${dir}${n}/` });
        if (!collapsed.has(`${dir}${n}/`)) walk(paths.filter((p) => p.startsWith(`${dir}${n}/`)), `${dir}${n}/`, depth + 1);
      }
    }
  };
  walk([...byPath.keys()], "", 0);
  return rows;
}

// Markdown renders as in the chat; anything else is plain text.
export const fileLines = (path: string, text: string, width: number): string[] =>
  /\.(md|markdown)$/i.test(path) ? [...new Markdown(clean(text), 0, 0, getMarkdownTheme()).render(width)] : clean(text).split("\n");

// `back` counts rows from the end; while scrolled up, rows added since the last render raise it so the view holds still.
export function holdBack(back: number, prevTotal: number | undefined, total: number, rows: number): number {
  const held = back > 0 && prevTotal !== undefined ? back + Math.max(0, total - prevTotal) : back;
  return Math.max(0, Math.min(held, total - rows));
}
