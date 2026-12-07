import { Container, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { MessageRenderer, ToolRenderers } from "@earendil-works/pi-coding-agent";

// Tool calls and results leave no row in the coordinator chat. renderShell "self" is what makes it
// total: pi's ToolExecutionComponent then returns no lines at all (no padding, no blank line) when
// the renderers draw nothing, and it ignores clicks and ctrl+o on a zero-height row.
export function hiddenRenderers(): ToolRenderers {
  return {
    renderShell: "self",
    renderCall: () => new Container(),
    renderResult: () => new Container(),
  };
}

// A report, wake or retry starts a coordinator run: one dim line marks it, e.g. "── message from thread: codex support · 08:45".
// Only the TUI sees it; the model gets the message content as before.
export const runMarker: MessageRenderer<{ label?: string }> = (m, { outputPad }, theme): Component => {
  const d = new Date(m.timestamp);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day = d.toDateString() === new Date().toDateString() ? "" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} `;
  const line = theme.fg("dim", `── ${m.details?.label ?? m.customType} · ${day}${hm}`);
  return { render: (w) => [truncateToWidth(" ".repeat(outputPad) + line, w)], invalidate() {} };
};
