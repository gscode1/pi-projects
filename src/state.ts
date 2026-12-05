// The project state every coordinator run starts from (design §3.2, §4 item 6),
// rebuilt from files so the session can be fresh at any time.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { listThreads, listTurns, listWakes, paths, readJson, type Config, type ThreadRef, type WakeRef } from "./home.ts";
import { agentLabel } from "./footer.ts";
import { threadStatus } from "./threads.ts";

const MAX_CHARS = 2000;
const NOW_CHARS = 1300, NOW_SOFT = 600; // 1300 shown + notice stays within 1,500
const COMPACT_ABOVE = 15;

export function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "<1 min";
  if (min < 90) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h` : `${Math.round(h / 24)} days`;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function doneMeans(ref: ThreadRef): string {
  if (!existsSync(paths.brief(ref.dir))) return "";
  const brief = readFileSync(paths.brief(ref.dir), "utf8");
  const line = brief.split("\n").find((l) => /done means/i.test(l)) ?? brief.split("\n").find((l) => l.trim()) ?? "";
  return clip(line.trim(), 120);
}

// A result claimed for a report but not confirmed handled by a completed run.
function unreported(ref: ThreadRef): boolean {
  return listTurns(ref.dir).some((n) => {
    const dir = paths.turn(ref.dir, n);
    return existsSync(join(dir, "reported")) && !existsSync(join(dir, "handled"));
  });
}

export function threadLine(ref: ThreadRef, wakes: WakeRef[], now: number, compact = false, extra: string[] = []): string {
  const { turn, state, result } = threadStatus(ref);
  const wake = wakes.find((w) => w.wake.thread === ref.meta.id);
  let step: string;
  if (state === "running") {
    const started = statSync(paths.run(paths.turn(ref.dir, turn)), { throwIfNoEntry: false })?.mtimeMs ?? now;
    step = `running turn ${turn} for ${ago(now - started)}`;
  } else if (wake) {
    step = `waiting: wake at ${wake.wake.at} "${clip(wake.wake.note, 80)}"`;
  } else {
    const last = turn ? `after turn ${turn} (${result?.error ? "error" : result ? "ok" : "lost"})` : "no turn yet";
    step = `idle ${last}: needs a next step`;
  }
  if (unreported(ref)) step += "; report not handled yet";
  if (compact) return `- ${ref.meta.id}: ${step}`;
  const done = doneMeans(ref);
  return `- ${ref.meta.id} "${clip(ref.meta.title, 60)}" (${agentLabel(ref.meta, extra)}): ${step}${done ? `\n  ${done}` : ""}`;
}

// The thread lines and the wakes that belong to no thread.
export function threadLines(home: string, now = Date.now(), budget = MAX_CHARS): string {
  const wakes = listWakes(home);
  const args = readJson<Partial<Config>>(paths.config(home))?.agentArgs ?? {};
  const open = listThreads(home).filter((t) => t.meta.state === "open");
  const lines = open.map((t) => threadLine(t, wakes, now, open.length > COMPACT_ABOVE, args[t.meta.agent]));
  for (const w of wakes.filter((w) => !w.wake.thread)) {
    lines.push(`- wake ${Date.parse(w.wake.at) <= now ? "due" : `at ${w.wake.at}`}: "${clip(w.wake.note, 80)}"`);
  }
  if (!lines.length) return "No open threads.";
  let text = "";
  for (const [i, line] of lines.entries()) {
    if (text.length + line.length > budget - 80) {
      text += `… ${lines.length - i} more; see pp_status\n`;
      break;
    }
    text += `${line}\n`;
  }
  return `Open threads (as of ${new Date(now).toISOString()}):\n${text.trimEnd()}`;
}

export function nowSection(home: string, now = Date.now()): string {
  const file = paths.now(home);
  if (!existsSync(file)) return "NOW.md does not exist yet. Create it when the operator gives a goal.";
  const text = readFileSync(file, "utf8").trim();
  const cut = text.length > NOW_SOFT ? `\n… NOW.md is ${text.length} chars (limit ${NOW_SOFT})${text.length > NOW_CHARS ? `, ${NOW_CHARS} shown` : ""}: rewrite it now, actionable lines only; delete done, status and history.` : "";
  return `NOW.md, updated ${ago(now - statSync(file).mtimeMs)} ago:\n${text.slice(0, NOW_CHARS)}${cut}`;
}

// The two prompt sections; together at most MAX_CHARS.
export function renderState(home: string, now = Date.now()): { pp_now: string; pp_threads: string } {
  const pp_now = nowSection(home, now);
  return { pp_now, pp_threads: threadLines(home, now, Math.max(400, MAX_CHARS - pp_now.length)) };
}
