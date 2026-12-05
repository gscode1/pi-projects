import { Container } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "@earendil-works/pi-coding-agent";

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
