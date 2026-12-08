// Reports to the coordinator and the no-silent-stop check (design §3.2, §4 item 3).
// A report id is the turn dir or wake file relative to the home. `reported`
// claims it (one pi instance reports it); `handled` confirms a completed run saw it.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { listThreads, listTurns, listWakes, mark, paths, readJson, type Result, type RunSpec, type Wake } from "./home.ts";
import { agentLabel, ago } from "./state.ts";

export interface Report {
  id: string;
  thread?: string;
  failed?: boolean;
  text: string;
}

const FINAL_CHARS = 4000; // the limit the thread prompt gives agents

const marker = (home: string, id: string, kind: "reported" | "handled"): string =>
  id.endsWith(".json") ? join(home, `${id}.${kind}`) : join(home, id, kind);

function resultReport(home: string, threadId: string, id: string): Report {
  const r = readJson<Result>(join(home, id, "result.json"));
  const turn = id.split("/").at(-1);
  try {
    if (r) {
      const took = ago(Date.parse(r.endedAt) - Date.parse(r.startedAt));
      const cost = r.usage?.cost ? `, $${r.usage.cost.toFixed(2)}` : "";
      const how = r.error ? `failed: ${r.error}` : "finished";
      // From run.json, not meta.json, which a later pp_send may have changed; its argv has an agentArgs --model.
      const spec = readJson<RunSpec>(paths.run(join(home, id)));
      const label = spec ? agentLabel(spec, spec.argv) : "";
      const ran = label === spec?.agent ? "" : label && `${label}, `; // a bare agent name says nothing new
      // Agents put the outcome first, so a cut keeps the beginning.
      const final = r.final.length > FINAL_CHARS ? `${r.final.slice(0, FINAL_CHARS)}…` : r.final;
      // Not a failure: the agent may have acted on it anyway, the coordinator decides.
      const n = r.unread?.length ?? 0;
      const unread = n ? `\n${n} mid-turn message${n > 1 ? "s were" : " was"} not confirmed read: "${String(r.unread![0]).slice(0, 100)}"; pp_send ${n > 1 ? "them" : "it"} again if still needed.` : "";
      // Seen by the wrapper, not claimed by the agent: the coordinator judges "done" against these.
      const check = r.check && (r.check.exit === 0 ? "check passed" : `check FAILED (${r.check.exit === null ? "killed at the deadline" : `exit ${r.check.exit}`}):\n${r.check.tail.replace(/^/gm, "  | ")}`); // indented: its output cannot pass for a line of ours
      const seen = r.git || check ? `\nSeen by pi-projects: ${[r.git, check].filter(Boolean).join("; ")}` : "";
      return { id, thread: threadId, ...(r.error ? { failed: true } : {}), text: `${threadId} turn ${turn} ${how} (${ran}${!r.error && r.stoppedAfterAnswer ? "background task stopped" : r.signal ?? `exit ${r.exit ?? "?"}`}, ${took}${cost}).${seen}\n${final || "(no final message)"}${unread}` };
    }
  } catch {}
  // A torn or foreign result.json still ends the turn, so it is still reported (§4 item 3).
  return { id, thread: threadId, failed: true, text: `${threadId} turn ${turn} failed: its result.json is empty, unparsable or malformed.` };
}

function wakeReport(home: string, id: string): Report | null {
  const w = readJson<Wake>(join(home, id));
  if (!w) return null;
  const note = w.command ? `${w.note}\n\`${w.command}\` has not reported; check it yourself` : w.note;
  return { id, ...(w.thread ? { thread: w.thread } : {}), text: `Wake${w.thread ? ` for ${w.thread}` : ""} (set for ${w.at}): ${note}` };
}

function candidates(home: string, now: number): { id: string; thread?: string; due: boolean }[] {
  const out: { id: string; thread?: string; due: boolean }[] = [];
  for (const t of listThreads(home)) {
    const rel = t.dir.slice(home.length + 1);
    for (const n of listTurns(t.dir)) {
      const id = `${rel}/turns/${n}`;
      out.push({ id, thread: t.meta.id, due: existsSync(paths.result(join(home, id))) });
    }
  }
  for (const w of listWakes(home, true)) out.push({ id: w.id, due: !(Date.parse(w.wake.at) > now) }); // an unparsable time is due, not never
  return out;
}

function build(home: string, c: { id: string; thread?: string }): Report | null {
  return c.id.endsWith(".json") ? wakeReport(home, c.id) : resultReport(home, c.thread ?? "", c.id);
}

// New finished turns and due wakes, each claimed by exactly one caller.
export function claimNew(home: string, now = Date.now(), onError: (id: string, err: Error) => void = () => {}): Report[] {
  const out: Report[] = [];
  for (const c of candidates(home, now)) {
    if (!c.due || existsSync(marker(home, c.id, "reported"))) continue;
    // A failing mark must not lose the reports already claimed; this one is retried next tick.
    try {
      const r = build(home, c);
      if (r && mark(marker(home, c.id, "reported"))) out.push(r);
    } catch (err) {
      onError(c.id, err as Error);
    }
  }
  return out;
}

// Claimed but never confirmed: re-reported at session start.
export function unhandled(home: string): Report[] {
  return candidates(home, Infinity)
    .filter((c) => existsSync(marker(home, c.id, "reported")) && !existsSync(marker(home, c.id, "handled")))
    .map((c) => build(home, c))
    .filter((r): r is Report => r !== null);
}

export function markHandled(home: string, ids: string[]): void {
  for (const id of ids) {
    if (!id.endsWith(".json")) {
      if (existsSync(join(home, id))) mark(marker(home, id, "handled")); // a deleted thread has nothing left to mark
      continue;
    }
    // A handled wake is done; deleting it keeps wakes/ the list of pending ones.
    for (const f of [join(home, id), marker(home, id, "reported")]) rmSync(f, { force: true });
  }
}

export function formatBatch(reports: Report[], threadLines: string): string {
  const body = reports.map((r) => r.text).join("\n\n---\n\n");
  return `${body}\n\n${threadLines}\n\nDecide each thread's next step: pp_send, pp_wake, pp_thread_close, or tell the operator what you need.`;
}

export interface SettleInput {
  outcome: "completed" | "aborted" | "error";
  seen: string[]; // report ids in the run's context, not still queued
  open: Map<string, Report>; // claimed, not yet handled
  nudged: Set<string>; // report ids already nudged, kept in memory
  hasNextStep: (thread: string) => boolean;
}

// Pure: which reports count as handled, and the one nudge for threads left without a next step.
export function decideSettle(i: SettleInput): { handled: string[]; nudge: string | null } {
  if (i.outcome !== "completed") return { handled: [], nudge: null };
  const handled = i.seen.filter((id) => i.open.has(id));
  const stuck = new Set<string>();
  for (const id of handled) {
    const thread = i.open.get(id)?.thread;
    if (!thread || i.nudged.has(id)) continue;
    i.nudged.add(id);
    if (!i.hasNextStep(thread)) stuck.add(thread);
  }
  const list = [...stuck];
  const nudge = list.length
    ? `${list.join(", ")} ${list.length > 1 ? "have" : "has"} no next step: pp_send, pp_wake, pp_thread_close, or tell the operator what you need.`
    : null;
  return { handled, nudge };
}

// The ids a run saw: report messages in its context.
export function reportIds(details: unknown): string[] {
  const ids = (details as { ids?: unknown } | undefined)?.ids;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
}
