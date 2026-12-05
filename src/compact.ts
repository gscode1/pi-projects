import { Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "@earendil-works/pi-coding-agent";

// One-line summary of tool args: first string value, else compact JSON.
export function summarizeArgs(args: unknown, max = 60): string {
  if (args === null || typeof args !== "object") return "";
  const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
  const s = (first ?? JSON.stringify(args)).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Every tool call is one line; output shows only when the operator expands tool output (ctrl+o).
export function compactRenderers(toolName: string, next: () => ToolRenderers | undefined): ToolRenderers {
  const inner = next();
  return {
    renderShell: inner?.renderShell,
    renderCall: (args, theme) => {
      const line = `${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("muted", summarizeArgs(args))}`;
      return { render: (w) => [truncateToWidth(line, w)], invalidate: () => {} };
    },
    renderResult: (result, options, theme, context) => {
      if (!options.expanded) return new Container();
      if (inner?.renderResult) return inner.renderResult(result, options, theme, context);
      const text = result.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
      return new Text(theme.fg("toolOutput", text), 0, 0);
    },
  };
}
