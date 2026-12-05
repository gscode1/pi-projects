import { test } from "node:test";
import assert from "node:assert/strict";
import { compactRenderers, summarizeArgs } from "../src/compact.ts";

test("summarizeArgs: first string, one line, trimmed", () => {
  assert.equal(summarizeArgs({ n: 1, command: "ls\n  -la" }), "ls -la");
  assert.equal(summarizeArgs({ n: 1 }), '{"n":1}');
  assert.equal(summarizeArgs({ a: "x".repeat(100) }, 10), "xxxxxxxxx…");
  assert.equal(summarizeArgs(undefined), "");
});

test("result is empty collapsed, text when expanded", () => {
  const r = compactRenderers("t", () => undefined);
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as never;
  const res = { content: [{ type: "text" as const, text: "out" }], details: undefined };
  const rr = r.renderResult!;
  assert.deepEqual(rr(res, { expanded: false, isPartial: false }, theme, {} as never).render(80), []);
  assert.deepEqual(rr(res, { expanded: true, isPartial: false }, theme, {} as never).render(80).map((l) => l.trim()), ["out"]);
  assert.deepEqual(r.renderCall!({ command: "ls" }, theme, {} as never).render(80), ["t ls"]);
});
