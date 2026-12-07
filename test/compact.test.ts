import { test } from "node:test";
import assert from "node:assert/strict";
import { hiddenRenderers, runMarker } from "../src/compact.ts";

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

test("run marker: one line with label and time, the date when not today, cut to width", () => {
  const theme = { fg: (_: string, s: string) => s } as never;
  const at = new Date(2020, 0, 2, 8, 5).getTime();
  const draw = (timestamp: number, w: number) => runMarker({ role: "custom", customType: "pp-report", content: "", display: true, details: { label: "message from thread: a" }, timestamp }, { expanded: false, outputPad: 1 } as never, theme)!.render(w);
  assert.deepEqual(draw(at, 80), [" ── message from thread: a · 2020-01-02 08:05"]);
  assert.match(draw(Date.now(), 80)[0]!, /^ ── message from thread: a · \d\d:\d\d$/);
  assert.equal(draw(at, 10).length, 1);
});
