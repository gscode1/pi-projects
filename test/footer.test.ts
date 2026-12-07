import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { footerLines, threadRow, threadUsage } from "../src/footer.ts";
import { paths, writeJson } from "../src/home.ts";
import { agentLabel, ago } from "../src/state.ts";
import { tempDir } from "./helpers.ts";

test("agentLabel: agent, short model and effort; unset parts omitted", { timeout: 5000 }, () => {
  assert.equal(agentLabel({ agent: "claude", model: "opus", thinking: "high" }), "claude opus/high");
  assert.equal(agentLabel({ agent: "pi", model: "anthropic/claude-sonnet-4-5-20250929", thinking: "low" }), "pi claude-sonnet-4-5/low");
  assert.equal(agentLabel({ agent: "pi", model: "gpt-5" }), "pi gpt-5");
  assert.equal(agentLabel({ agent: "pi", thinking: "medium" }, ["--model", "a/x", "--model", "anthropic/claude-sonnet-5-5"]), "pi claude-sonnet-5-5/medium");
  assert.equal(agentLabel({ agent: "agy", thinking: "medium" }), "agy medium");
  assert.equal(agentLabel({ agent: "agy" }), "agy");
});

test("footerLines line 2: right-aligned model, effort and usage; parens only for reasoning models", { timeout: 5000 }, () => {
  // Real escapes, so the width maths ignores colours as it does in pi.
  const codes = { dim: 2, warning: 33, error: 31 };
  const sgr = (col: keyof typeof codes, t: string) => `\x1b[${codes[col]}m${t}\x1b[0m`;
  const line2 = (model: object | undefined, thinkingLevel: string, percent: number | null) => {
    const c = { cwd: "/x", model, thinkingLevel, getContextUsage: () => ({ percent, contextWindow: 1e6 }) } as unknown as ExtensionContext;
    return footerLines(c, null, new Map(), sgr, 80)[1]!;
  };
  const row = (head: string, col: keyof typeof codes, usage: string) => " ".repeat(80 - head.length - usage.length) + sgr("dim", head) + sgr(col, usage);
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "medium", 6.5), row("claude-opus-5-5 (medium) ", "dim", "6.5%/1M"));
  assert.equal(line2({ id: "claude-opus-5-5", reasoning: true }, "off", 95), row("claude-opus-5-5 (off) ", "error", "95.0%/1M"));
  assert.equal(line2({ id: "gpt-x", reasoning: false }, "off", 80), row("gpt-x ", "warning", "80.0%/1M"));
  assert.equal(line2(undefined, "off", null), row("no-model ", "dim", "?/1M"));
});

test("footerLines line 1: path and branch right-aligned, dim", { timeout: 5000 }, () => {
  const c = { cwd: "/x", getContextUsage: () => undefined } as unknown as ExtensionContext;
  const l = footerLines(c, "main", new Map(), (_col, t) => `\x1b[2m${t}\x1b[0m`, 20)[0]!;
  assert.equal(l, " ".repeat(11) + "\x1b[2m/x (main)\x1b[0m");
});

test("ago: words in prompt text, short in rows; same rounding", { timeout: 5000 }, () => {
  const min = 60_000;
  assert.deepEqual([0, 3, 120, 60 * 48].map((m) => ago(m * min)), ["<1 min", "3 min", "2 h", "2 days"]);
  assert.deepEqual([0, 3, 120, 60 * 48].map((m) => ago(m * min, true)), ["<1m", "3m", "2h", "2d"]);
});

test("threadRow: the PR number carries the CI colour, no dot; running is blue, the age binds to it", { timeout: 5000 }, () => {
  const th = { fg: (c: string, t: string) => `<${c}>${t}</>`, bold: (t: string) => `<b>${t}</b>` };
  const sep = "<dim> · </>";
  const pr = (n: number, mark: "red" | "yellow" | "green" | "merged" | "closed" | "") => ({ text: `#${n}`, mark });
  assert.equal(threadRow(th, "Fix hunt 4", "claude opus/medium", "running", "1m", [pr(271, "green")]), `<b>Fix hunt 4</b>${sep}<dim>claude opus/medium</>${sep}<mdLink>running</> <dim>1m</>${sep}<success>#271</>`);
  const prs = [pr(1, "closed"), pr(2, "merged"), pr(3, "red"), pr(4, "yellow"), pr(5, "")];
  assert.equal(threadRow(th, "t", "pi", "idle", "", prs), `<b>t</b>${sep}<dim>pi</>${sep}<muted>idle</>${sep}<dim>+2 </><error>#3</> <warning>#4</> <muted>#5</>`);
  assert.equal(threadRow(th, "t", "pi", "unreported", "", [pr(1, "closed"), pr(2, "merged")]), `<b>t</b>${sep}<dim>pi</>${sep}<error>unreported</>${sep}<dim>#1</> <accent>#2</>`);
  assert.equal(threadRow(th, "t", "pi", "waiting", "", []), `<b>t</b>${sep}<dim>pi</>${sep}<muted>waiting</>`);
  assert.equal(threadRow(th, "t", "pi", "waiting", "", [], "2k tok"), `<b>t</b>${sep}<dim>pi</>${sep}<muted>waiting</>${sep}<dim>2k tok</>`);
});

test("threadRow: a phone's 60 columns drop usage instead of wrapping, a wide terminal shows it", { timeout: 5000 }, () => {
  // Real escapes: colours must not count towards the width.
  const th = { fg: (_c: string, t: string) => `\x1b[2m${t}\x1b[0m`, bold: (t: string) => `\x1b[1m${t}\x1b[0m` };
  const row = (width: number) => threadRow(th, "Footer thread usage", "claude opus/medium", "running", "3m", [], "812k tok", width).replace(/\x1b\[\d+m/g, "");
  const bare = "Footer thread usage · claude opus/medium · running 3m";
  assert.deepEqual([row(60), row(120)], [bare, `${bare} · 812k tok`]);
  // The edge: pi pads a widget row by 1 on each side.
  assert.deepEqual([row(bare.length + 12), row(bare.length + 13)], [bare, `${bare} · 812k tok`]);
});

test("threadUsage: tokens summed over turns (codex: the latest total); a parsed result is not read again", { timeout: 5000 }, () => {
  const dir = tempDir();
  const result = (n: number) => (mkdirSync(paths.turn(dir, n), { recursive: true }), paths.result(paths.turn(dir, n)));
  assert.equal(threadUsage(dir, "pi"), "");
  writeJson(result(1), { usage: { input: 40_000, output: 5000 } });
  writeFileSync(result(2), "{"); // torn: skipped, and read again next time
  assert.equal(threadUsage(dir, "agy"), "45k tok");
  writeJson(result(2), { usage: { input: 50_000, output: 5000 } });
  writeJson(result(1), { usage: { input: 9, output: 9 } }); // cached, so this rewrite is not seen
  assert.deepEqual([threadUsage(dir, "agy"), threadUsage(dir, "codex")], ["100k tok", "55k tok"]);
  writeJson(result(3), { usage: { input: 1500, output: 500, cost: 0.42 } });
  assert.equal(threadUsage(dir, "claude"), "102k tok", "a reported cost is not shown");
});
