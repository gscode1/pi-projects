// Coordinator footer: pi's built-in one minus token and cost stats (pi has no setting for that).
import { homedir } from "node:os";
import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { PrDot } from "./pr.ts";

type Fg = (color: "dim" | "warning" | "error", text: string) => string;
const k = (n: number) => (n < 1000 ? `${n}` : n < 1e4 ? `${+(n / 1e3).toFixed(1)}k` : n < 1e6 ? `${Math.round(n / 1e3)}k` : `${+(n / 1e6).toFixed(1)}M`);

export function footerLines(c: ExtensionContext, branch: string | null, statuses: ReadonlyMap<string, string>, fg: Fg, width: number): string[] {
  const home = homedir();
  let pwd = c.cwd === home || c.cwd.startsWith(home + "/") ? `~${c.cwd.slice(home.length)}` : c.cwd;
  if (branch) pwd += ` (${branch})`;
  const u = c.getContextUsage();
  const pct = u?.percent ?? null;
  const size = `${pct === null ? "?" : pct.toFixed(1) + "%"}/${k(u?.contextWindow ?? c.model?.contextWindow ?? 0)}`;
  const left = pct !== null && pct > 90 ? fg("error", size) : pct !== null && pct > 70 ? fg("warning", size) : fg("dim", size);
  // Parens only when the model can reason; "(off)" when it can but thinking is off.
  const model = (c.model?.id ?? "no-model") + (c.model?.reasoning ? ` (${c.thinkingLevel || "off"})` : "");
  const pad = " ".repeat(Math.max(0, width - model.length - 1 - visibleWidth(left)));
  const lines = [truncateToWidth(" ".repeat(Math.max(0, width - visibleWidth(pwd))) + fg("dim", pwd), width, fg("dim", "...")), truncateToWidth(pad + fg("dim", model + " ") + left, width, "")];
  const extra = [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([, t]) => t.replace(/\s+/g, " ").trim());
  if (extra.length) lines.push(truncateToWidth(extra.join(" "), width, fg("dim", "...")));
  return lines;
}

// No hue has two meanings (design §3.2): yellow is "CI running", so a running turn is blue; red is a failure,
// grey is inactive, violet is merged. The words and "#n" stay, so colour is never the only signal.
const STATE = { running: "mdLink", unreported: "error", waiting: "muted", idle: "muted" } as const;
const PR = { red: "error", yellow: "warning", green: "success", merged: "accent", closed: "dim", "": "muted" } as const;
export type RowState = keyof typeof STATE;

// "title · agent · running 3m · #12 #14": " · " between fields, the age binds to its state.
export function threadRow(th: { fg(c: ThemeColor, t: string): string; bold(t: string): string }, name: string, agent: string, state: RowState, age: string, prs: PrDot[]): string {
  const sep = th.fg("dim", " · ");
  const shown = prs.slice(-3).map((pr) => th.fg(PR[pr.mark], pr.text));
  const prText = shown.length ? sep + (prs.length > 3 ? th.fg("dim", `+${prs.length - 3} `) : "") + shown.join(" ") : "";
  return th.bold(name) + sep + th.fg("dim", agent) + sep + th.fg(STATE[state], state) + (age ? " " + th.fg("dim", age) : "") + prText;
}
