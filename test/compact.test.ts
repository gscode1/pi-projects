import { test } from "node:test";
import assert from "node:assert/strict";
import { hiddenRenderers } from "../src/compact.ts";

test("call and result render nothing, collapsed or expanded", () => {
  const r = hiddenRenderers();
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as never;
  const res = { content: [{ type: "text" as const, text: "out" }], details: undefined };
  assert.equal(r.renderShell, "self");
  assert.deepEqual(r.renderCall!({ command: "ls" }, theme, {} as never).render(80), []);
  for (const expanded of [false, true]) {
    assert.deepEqual(r.renderResult!(res, { expanded, isPartial: false }, theme, {} as never).render(80), []);
  }
});
