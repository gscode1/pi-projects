// Coordinator footer: pi's built-in one minus token and cost stats (pi has no setting for that).
import { homedir } from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Fg = (color: "dim" | "warning" | "error", text: string) => string;
const k = (n: number) => (n < 1000 ? `${n}` : n < 1e4 ? `${+(n / 1e3).toFixed(1)}k` : n < 1e6 ? `${Math.round(n / 1e3)}k` : `${+(n / 1e6).toFixed(1)}M`);

// "claude opus/high": provider prefix ("anthropic/") and a trailing date stamp dropped; unset parts omitted.
// Without its own model the thread runs the last --model of pp.json agentArgs (extra), as the CLI does.
export function agentLabel(m: { agent: string; model?: string; thinking?: string; host?: string }, extra: string[] = []): string {
  const i = extra.lastIndexOf("--model");
  const model = (m.model ?? (i >= 0 ? extra[i + 1] : undefined))?.split("/").pop()?.replace(/-\d{8}$/, "");
  return m.agent + (model ? " " + model : "") + (m.thinking ? (model ? "/" : " ") + m.thinking : "") + (m.host ? ` @${m.host}` : "");
}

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
