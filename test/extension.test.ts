import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, symlinkSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { initTheme, loadSkillsFromDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { changelogNews, compactionWarnings, latestCheck, parseAt, restartNotice, updateCommand, updateNotice } from "../src/extension.ts";
import { paths, readJson, writeJson } from "../src/home.ts";
import { holdBack } from "../src/view.ts";
import { hostErrors } from "../src/rex.ts";
import { GUIDE } from "../src/state.ts";
import { tempDir, trust, waitFor } from "./helpers.ts";
import { trustLine } from "../src/cli.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

// Just enough of pi's ExtensionAPI to drive the handlers.
function fakePi(ext = extension) {
  const handlers = new Map<string, Handler>();
  const tools: string[] = [];
  const run = new Map<string, (id: string, p: unknown) => Promise<{ content: { text: string }[] }>>();
  const sent: { customType: string; content: string; display: boolean; details: { ids: string[]; label: string } }[] = [];
  const shortcuts = new Map<string, (ctx: unknown) => Promise<void>>();
  let command = { getArgumentCompletions: (_prefix: string): { value: string; label: string; description: string }[] | null => null, handler: async (_args: string, _ctx: unknown) => {} };
  const api = {
    on: (name: string, h: Handler) => void handlers.set(name, h),
    registerToolRenderer: () => {},
    registerMessageRenderer: () => {},
    registerCommand: (_name: string, c: typeof command) => void (command = c),
    registerShortcut: (key: string, s: { handler: (ctx: unknown) => Promise<void> }) => void shortcuts.set(key, s.handler),
    registerTool: (t: { name: string; parameters: { additionalProperties?: boolean }; execute: (id: string, p: unknown) => Promise<{ content: { text: string }[] }> }) => {
      tools.push(t.name);
      assert.equal(t.parameters.additionalProperties, false, "a stale or typo'd argument fails loudly");
      run.set(t.name, t.execute);
    },
    sendMessage: (m: (typeof sent)[number]) => void sent.push(m),
    getSettings: () => ({ compaction: { enabled: false } }),
  };
  ext(api as unknown as ExtensionAPI);
  const status: (string | undefined)[] = [];
  let widget: string[] = [];
  const labels: string[] = [];
  const notes: string[] = [];
  const branch: unknown[] = []; // the session's entries, as ctx.sessionManager.getBranch() gives them
  let idle = true;
  const ctx = (cwd: string) => ({ cwd, hasUI: true, modelRegistry: {}, isIdle: () => idle, sessionManager: { getBranch: () => branch }, ui: { theme: { bg: (_c: string, t: string) => t, fg: (_c: string, t: string) => t, bold: (t: string) => t }, setWidget: (_k: string, l?: string[]) => void (widget = l ?? []), setStatus: (_k: string, t?: string) => void status.push(t), notify: (t: string, level: string) => void notes.push(`${level} ${t}`), setFooter: () => {}, setHiddenThinkingLabel: (l: string) => void labels.push(l) } });
  const emit = (name: string, event: unknown, cwd: string) => handlers.get(name)!(event, ctx(cwd));
  return { emit, tools, sent, branch, setIdle: (v: boolean) => void (idle = v), shortcuts, command: () => command, status, rows: () => widget, labels, notes, call: async (name: string, p: unknown) => (await run.get(name)!("id", p)).content[0]!.text };
}

test("inert without pp.json", async () => {
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, tempDir());
  assert.deepEqual(pi.tools, []);
  const call = { type: "tool_call", toolCallId: "c", toolName: "bash", input: { command: "gh pr checks 5 --watch" } };
  assert.equal(await pi.emit("tool_call", call, ""), undefined);
  assert.deepEqual(call.input, { command: "gh pr checks 5 --watch" }, "no cap outside a home");
  await pi.emit("session_shutdown", {}, "");
});

test("inert without the init trust marker", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.deepEqual(pi.tools, []);
});

test("a home whose pp.json changed shows a notice instead of going silent, until it is trusted again", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  writeJson(paths.config(home), { repo: home, setup: "changed" });
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.deepEqual(pi.tools, []);
  assert.match(pi.status[0] ?? "", /not active.*pi-projects trust/);
  trust(home);
  await pi.emit("session_start", { reason: "startup" }, home);
  writeJson(paths.config(home), { repo: home, setup: "changed again" }); // a pull while the coordinator runs
  await assert.rejects(pi.call("pp_status", {}), /pi-projects trust/);
  await pi.emit("session_shutdown", {}, home);
});

test("only an active coordinator gets the pp skills, each with a name and description pi accepts", async () => {
  const pi = fakePi();
  const [inert, home] = [tempDir(), tempDir()];
  await pi.emit("session_start", { reason: "startup" }, inert);
  assert.deepEqual(await pi.emit("resources_discover", { reason: "startup" }, inert), {});
  writeJson(paths.config(home), { repo: home });
  trust(home);
  await pi.emit("session_start", { reason: "startup" }, home);
  const dir = ((await pi.emit("resources_discover", { reason: "startup" }, home)) as { skillPaths: string[] }).skillPaths[0]!;
  // pi's own loader: a malformed frontmatter (a bare ": " in the description) is dropped without an error at runtime.
  const { skills, diagnostics } = loadSkillsFromDir({ dir, source: "test" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map((s) => s.name).sort(), readdirSync(dir).sort());
  assert.ok(skills.some((s) => s.name === "pp-host-setup") && skills.every((s) => s.name.startsWith("pp-") && s.description)); // pp-: the operator's own skills load first and win a name clash
  await pi.emit("session_shutdown", {}, "");
});

test("pp_status lists every open thread, not cut like the state block", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  for (let n = 1; n <= 80; n++) {
    mkdirSync(`${paths.threads(home)}/t${n}-a`, { recursive: true });
    writeJson(paths.meta(`${paths.threads(home)}/t${n}-a`), { id: `t${n}`, title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  }
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.doesNotMatch(await pi.call("pp_status", {}), /more; see pp_status/);
  await pi.emit("session_shutdown", {}, home);
});

test("re-reports unhandled results at start, marks them handled, nudges once", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  const turn = paths.turn(dir, 1);
  mkdirSync(turn, { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  writeJson(paths.run(turn), { agent: "pi", argv: [], cwd: dir, sessionId: "s", deadline: 0 });
  writeJson(paths.result(turn), { exit: 0, signal: null, timedOut: false, lost: false, final: "done", error: null, sessionId: "s", usage: null, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z" });
  writeFileSync(`${turn}/reported`, "");
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.equal(pi.tools.length, 7);
  assert.equal(pi.sent.length, 1);
  assert.match(pi.sent[0]!.content, /^t1 turn 1 finished[\s\S]*done[\s\S]*t1 "a" \(pi\): idle/);
  assert.equal(pi.sent[0]!.display, true);
  assert.equal(pi.sent[0]!.details.label, "message from thread: a");
  const sections: Record<string, string> = {};
  const contextFiles = [`${dirname(home)}/AGENTS.md`, `${home}/AGENTS.md`, "/elsewhere/.pi/agent/AGENTS.md"].map((path) => ({ path, content: "" }));
  const options = { sections, contextFiles };
  const bash = (command: string, timeout?: number) => ({ type: "tool_call", toolCallId: "c", toolName: "bash", input: { command, timeout } });
  for (const c of ["gh pr checks 5 --watch", "gh run watch 12"]) assert.match(((await pi.emit("tool_call", bash(c), home)) as { block: true; reason: string }).reason, /pp_wake/);
  for (const [b, t] of [[bash("sleep 1"), 60], [bash("sleep 1", 5), 5], [bash("grep -- --watch x"), 60]] as const) {
    assert.equal(await pi.emit("tool_call", b, home), undefined, "not blocked");
    assert.equal(b.input.timeout, t, "capped at 60 s, a shorter timeout kept");
  }
  await pi.emit("before_agent_start", { systemPromptOptions: options }, home);
  assert.deepEqual(Object.keys(sections), ["pp_guide", "pp_now", "pp_threads"], "no MEMORY.md: no pp_memory");
  assert.equal(sections.pp_guide, GUIDE, "no SYSTEM.md: the built-in guide");
  writeFileSync(paths.memory(home), "# Memory\n- the operator merges green PRs\n");
  await pi.emit("before_agent_start", { systemPromptOptions: options }, home);
  assert.equal(sections.pp_memory, "MEMORY.md:\n# Memory\n- the operator merges green PRs");
  rmSync(paths.memory(home));
  writeFileSync(paths.system(home), "my guide");
  await pi.emit("before_agent_start", { systemPromptOptions: options }, home);
  assert.equal(sections.pp_guide, "my guide", "SYSTEM.md replaces it, read at each prompt build");
  rmSync(paths.system(home));
  assert.deepEqual(options.contextFiles.map((f) => f.path), [`${home}/AGENTS.md`, "/elsewhere/.pi/agent/AGENTS.md"], "the repo's AGENTS.md above the home is dropped");
  const msg = { role: "custom", customType: "pp-report", details: pi.sent[0]!.details };
  const settle = (outcome: string) => pi.emit("agent_before_settle", { outcome, entries: [], context: { contextMessages: [msg], pendingMessages: [] } }, home);
  assert.equal(await settle("error"), undefined);
  const r = (await settle("completed")) as { continue: boolean; entries: { content: string }[] };
  assert.equal(r.continue, true);
  assert.match(r.entries[0]!.content, /^t1 has no next step[\s\S]*t1 "a" \(pi\)/);
  assert.equal(await settle("completed"), undefined);
  await pi.emit("session_shutdown", {}, home);
});

test("a report that compaction summarised out of the context still counts as handled at settle", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  const turn = paths.turn(dir, 1);
  mkdirSync(turn, { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  writeJson(paths.run(turn), { agent: "pi", argv: [], cwd: dir, sessionId: "s", deadline: 0 });
  writeJson(paths.result(turn), { exit: 0, signal: null, timedOut: false, lost: false, final: "done", error: null, sessionId: "s", usage: null, startedAt: "", endedAt: "" });
  writeFileSync(`${turn}/reported`, ""); // reported again at start
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  pi.branch.push({ type: "custom_message", customType: "pp-report", details: pi.sent[0]!.details });
  const summary = { role: "compactionSummary", summary: "…" };
  const r = (await pi.emit("agent_before_settle", { outcome: "completed", entries: [], context: { contextMessages: [summary], pendingMessages: [] } }, home)) as { entries: { content: string }[] };
  assert.equal(existsSync(`${turn}/handled`), true);
  assert.match(r.entries[0]!.content, /^t1 has no next step/, "the nudge still comes");
  await pi.emit("session_shutdown", {}, home);
});

test("a report dropped from pi's queue (Esc) is resent at the next idle tick, once it is in the session no more", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const home = tempDir();
    writeJson(paths.config(home), { repo: home });
    trust(home);
    mkdirSync(paths.wakes(home), { recursive: true });
    writeJson(`${paths.wakes(home)}/1-a.json`, { at: "2020-01-01T00:00:00Z", note: "n" });
    const pi = fakePi();
    await pi.emit("session_start", { reason: "startup" }, home);
    const poll = async () => { mock.timers.tick(4000); await new Promise((r) => setTimeout(r, 100)); };
    await poll();
    pi.setIdle(false);
    await poll();
    assert.equal(pi.sent.length, 1, "not resent while a run is busy");
    pi.setIdle(true);
    await poll();
    assert.equal(pi.sent.length, 2, "claimed, then resent: it never reached the session");
    pi.branch.push({ type: "custom_message", customType: "pp-report", details: pi.sent[1]!.details });
    await poll();
    assert.equal(pi.sent.length, 2);
    writeJson(paths.config(home), { repo: home, setup: "pulled" }); // untrusted now: the tick pauses, no wake fires
    writeJson(`${paths.wakes(home)}/2-b.json`, { at: "2020-01-01T00:00:00Z", note: "n" });
    await poll();
    assert.equal(pi.sent.length, 2);
    assert.match(pi.status.at(-1) ?? "", /paused/);
    await pi.emit("session_shutdown", {}, home);
  } finally {
    mock.timers.reset();
  }
});

test("a failed run arms a retry five minutes later; a queued report is not handled; a pending wake is a next step", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  try {
    const home = tempDir();
    writeJson(paths.config(home), { repo: home });
    trust(home);
    const dir = `${paths.threads(home)}/t1-a`;
    const turn = paths.turn(dir, 1);
    mkdirSync(turn, { recursive: true });
    writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
    writeJson(paths.result(turn), { exit: 0, signal: null, timedOut: false, lost: false, final: "done", error: null, sessionId: "s", usage: null, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z" });
    writeFileSync(`${turn}/reported`, "");
    mkdirSync(paths.wakes(home), { recursive: true });
    writeJson(`${paths.wakes(home)}/1-a.json`, { at: "2999-01-01T00:00:00Z", note: "n", thread: "t1" });
    const pi = fakePi();
    await pi.emit("session_start", { reason: "startup" }, home);
    pi.branch.push({ type: "custom_message", customType: "pp-report", details: pi.sent[0]!.details });
    const msg = { role: "custom", customType: "pp-report", details: pi.sent[0]!.details };
    const settle = (outcome: string, pendingMessages: unknown[] = []) => pi.emit("agent_before_settle", { outcome, entries: [], context: { contextMessages: [msg], pendingMessages } }, home);
    await settle("completed", [msg]);
    assert.equal(existsSync(`${turn}/handled`), false, "still queued: not seen");
    await settle("error");
    const poll = async (ms: number) => { mock.timers.tick(ms); await new Promise((r) => setTimeout(r, 100)); };
    await poll(4000);
    assert.equal(pi.sent.length, 1, "no retry before five minutes");
    await poll(5 * 60_000);
    assert.deepEqual(pi.sent.map((m) => m.customType), ["pp-report", "pp-retry"]);
    assert.equal(await settle("completed"), undefined, "no nudge: t1's pending wake is its next step");
    assert.equal(existsSync(`${turn}/handled`), true);
    await pi.emit("session_shutdown", {}, home);
  } finally {
    mock.timers.reset();
  }
});

test("a fired wake is not a next step", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  mkdirSync(dir, { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  mkdirSync(paths.wakes(home), { recursive: true });
  writeJson(`${paths.wakes(home)}/1-a.json`, { at: "2020-01-01T00:00:00Z", note: "n", thread: "t1" });
  writeFileSync(`${paths.wakes(home)}/1-a.json.reported`, "");
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  const [first] = pi.sent;
  assert.ok(first, "wake reported");
  assert.equal(first.details.label, "wake · a");
  const msg = { role: "custom", customType: "pp-report", details: first.details };
  const r = (await pi.emit("agent_before_settle", { outcome: "completed", entries: [], context: { contextMessages: [msg], pendingMessages: [] } }, home)) as { entries: { content: string }[] };
  assert.match(r.entries[0]!.content, /^t1 has no next step/);
  await pi.emit("session_shutdown", {}, home);
});

test("pp_wake rejects a closed thread and a command at over 24 days; pp_read a missing turn and a lost one", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  mkdirSync(paths.turn(dir, 1), { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "closed", created: "" });
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  await assert.rejects(pi.call("pp_wake", { at: "1h", note: "n", thread: "t1" }), /closed/);
  await assert.rejects(pi.call("pp_wake", { at: "30d", note: "n", command: "true" }), /24 days/);
  assert.match(await pi.call("pp_read", { thread: "t1", turn: 9 }), /no turn 9/);
  utimesSync(paths.turn(dir, 1), 1, 1); // no pid file past the start grace: lost, not running
  assert.match(await pi.call("pp_read", { thread: "t1" }), /turn 1 is lost/);
  await pi.emit("session_shutdown", {}, home);
});

test("pp_send to a running live turn queues into its inbox, refuses a timeout, and answers 'ending' once it closed", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = paths.turn(`${paths.threads(home)}/t1-a`, 1);
  mkdirSync(paths.inbox(dir), { recursive: true }); // no pid file yet: running for the start grace
  writeJson(paths.meta(`${paths.threads(home)}/t1-a`), { id: "t1", title: "a", agent: "claude", sessionId: "s", state: "open", created: "" });
  writeJson(paths.run(dir), { agent: "claude", argv: [], cwd: dir, sessionId: "s", deadline: Date.now() + 60_000, live: true });
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.equal(await pi.call("pp_send", { thread: "t1", message: "also X" }), "t1 turn 1 is running; message queued, read before its next step. Its report says if it was not read.");
  assert.match(readdirSync(paths.inbox(dir))[0]!, /^\d{13}-\d+-\d{4}\.txt$/);
  await assert.rejects(pi.call("pp_send", { thread: "t1", message: "x", timeout: 5 }), /keeps its deadline/);
  for (const flag of [{ model: "opus" }, { thinking: "high" }]) await assert.rejects(pi.call("pp_send", { thread: "t1", message: "x", ...flag }), /only apply to a new turn; .*nothing was sent/);
  assert.deepEqual([readdirSync(paths.inbox(dir)).length, readJson<{ model?: string }>(paths.meta(`${paths.threads(home)}/t1-a`))?.model], [1, undefined]);
  rmSync(paths.inbox(dir), { recursive: true });
  assert.match(await pi.call("pp_send", { thread: "t1", message: "x" }), /^t1 turn 1 is ending; not delivered\. .*background task/);
  await pi.emit("session_shutdown", {}, home);
});

test("parseAt takes relative times and ISO dates only", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(parseAt("30m", now).getTime(), now + 30 * 60_000);
  assert.equal(parseAt("2026-12-06T10:00:00Z", now).toISOString(), "2026-12-06T10:00:00.000Z");
  for (const bad of ["2026-02-31", "2025-12-04", "0001-01-01", "99999999999999d"]) assert.throws(() => parseAt(bad, now), /cannot read time/, bad);
  for (const bad of ["5", "12", "10:00", "1.5h", "tomorrow"]) assert.throws(() => parseAt(bad, now), /cannot read time/, bad);
});

test("empty thinking label, per-thread row, no routine status line", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home, base: "main", cap: 3, timeout: 60, agentArgs: {}, coordinatorExtensions: [] });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  mkdirSync(paths.turn(dir, 1), { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  // prompt.md is written once when a turn starts; age it to a known 3 minutes.
  const prompt = paths.prompt(paths.turn(dir, 1));
  writeFileSync(prompt, "x");
  const t = new Date(Date.now() - 3 * 60_000);
  utimesSync(prompt, t, t);
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.deepEqual(pi.labels, [""]);
  assert.deepEqual(pi.rows(), ["a · pi · running 3m"]);
  writeJson(paths.meta(dir), { id: "t1", title: "x\ny\x1b[31mz", agent: "pi", sessionId: "s", state: "open", created: "" });
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.deepEqual(pi.rows(), ["x y [31mz · pi · running 3m"]);
  assert.equal(pi.status.at(-1), undefined);
  writeJson(paths.result(paths.turn(dir, 1)), { usage: { input: 1200, output: 34, cost: 0 } });
  await pi.emit("session_start", { reason: "startup" }, home);
  assert.deepEqual(pi.rows(), ["x y [31mz · pi · idle · 1.2k tok"]);
  await pi.emit("session_shutdown", {}, home);
});

test("ctrl+q and /pp open the thread viewer on the picked thread, Tab moves to the next open one, Esc closes", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  for (const id of ["t1", "t2", "t3"]) {
    const dir = `${paths.threads(home)}/${id}-a`;
    mkdirSync(dir, { recursive: true });
    writeJson(paths.meta(dir), { id, title: `title ${id}`, agent: "pi", sessionId: "s", state: id === "t2" ? "closed" : "open", created: "" });
  }
  const turn = paths.turn(`${paths.threads(home)}/t1-a`, 1);
  mkdirSync(turn, { recursive: true });
  const said = (n: number) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `line ${n}` }] } }) + "\n";
  writeFileSync(paths.out(turn), Array.from({ length: 30 }, (_, n) => said(n)).join(""));
  writeJson(paths.result(turn), { error: "deadline reached" });
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  const heads: string[] = [];
  let [closed, lastRender] = [0, 0];
  type View = { render(w: number): string[]; handleInput(d: string): void; dispose?(): void };
  const custom = async (make: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => View) => {
    const view: View = make({ requestRender() {}, terminal: { rows: 20 } }, { bg: (_c: string, t: string) => t, fg: (_c: string, t: string) => t, bold: (t: string) => t }, { matches: (d: string, k: string) => d === k }, () => void (closed++, view.dispose?.()));
    assert.deepEqual(pi.rows(), []); // the thread rows would push the header off the screen
    lastRender = view.render(80).length;
    for (const key of ["x", "tui.input.tab", "tui.select.up", "tui.select.pageDown", "tui.select.cancel"]) {
      heads.push(view.render(100).map((l) => l.trim()).filter(Boolean).filter((_l, i, a) => i < 2 || i > a.length - 3).join("|"));
      view.handleInput(key);
    }
  };
  await pi.shortcuts.get("ctrl+q")!({ mode: "tui", ui: { select: async (_title: string, rows: string[]) => rows[1], custom } });
  const hint = "↑↓ scroll · [ ] turns · b brief · f files · Tab next thread · Esc closes";
  const t3 = `t3 turn 0 none · pi · title t3|${hint}`;
  assert.equal(lastRender, 20); // the overlay fills the screen
  assert.deepEqual(heads, [t3, t3, `t1 turn 1 failed: deadline reached · pi · title t1|line 12|line 29|${hint}`, `t1 turn 1 failed: deadline reached · pi · title t1|line 11|line 28|↓ 1 more · ${hint}`, `t1 turn 1 failed: deadline reached · pi · title t1|line 12|line 29|${hint}`]);
  assert.deepEqual([closed, pi.rows().length], [1, 2]);
  const pp = pi.command();
  // The form the operator types; the last closed threads come after the open ones.
  assert.deepEqual(pp.getArgumentCompletions("thread t"), [{ value: "t1", label: "t1", description: "title t1" }, { value: "t3", label: "t3", description: "title t3" }, { value: "t2", label: "t2", description: "closed · title t2" }]);
  assert.deepEqual(pp.getArgumentCompletions("t3"), [{ value: "t3", label: "t3", description: "title t3" }]);
  for (const args of ["", "threads", "thread t1", "t1", "t2"]) await pp.handler(args, { mode: "tui", ui: { select: async (_title: string, rows: string[]) => rows[0], custom: async () => void heads.push(args) } });
  assert.deepEqual(heads.slice(5), ["", "threads", "thread t1", "t1", "t2"]); // a closed thread opens too
  for (const id of ["t1", "t3"]) writeJson(paths.meta(`${paths.threads(home)}/${id}-a`), { id, title: "", agent: "pi", sessionId: "s", state: "closed", created: "" });
  const notes: string[] = [];
  await pi.shortcuts.get("ctrl+q")!({ mode: "tui", ui: { notify: (m: string) => void notes.push(m) } });
  assert.deepEqual(notes, ["pp: no open threads; ask the coordinator to start one (/pp view <path> still reads a file)"]);
  await pi.emit("session_shutdown", {}, home);
});

test("/pp view: files open local threads changed since base, from a picker, f in the thread viewer or a path; markdown rendered, opens at the top", async () => {
  initTheme("dark"); // pi's Markdown theme reads the global theme, as in the running app
  const [home, wt] = [tempDir(), tempDir()];
  execFileSync("sh", ["-c", "git init -q -b main && echo a > a.txt && COMMIT && git switch -qc work && printf '# Title\\n\\nSome *text*.\\n' > new.md && COMMIT && (echo '# plain'; seq 0 19) > a.txt && echo c > c.txt".replaceAll("COMMIT", "git add . && git -c user.name=t -c user.email=t@t commit -qm x")], { cwd: wt });
  writeJson(paths.config(home), { repo: home, base: "nope" }); // the thread's own base wins
  trust(home);
  writeFileSync(`${home}/locked.md`, "x", { mode: 0 }); // unreadable: an error header, not a throw from the timer
  mkdirSync(`${home}/memory`);
  writeFileSync(`${home}/memory/m.md`, "x");
  for (const [id, host] of [["t1", undefined], ["t2", "studio"]]) { // t2 runs on a Rex host: its files are not here
    mkdirSync(`${paths.threads(home)}/${id}-a`, { recursive: true });
    writeJson(paths.meta(`${paths.threads(home)}/${id}-a`), { id, title: "x", agent: "pi", sessionId: "s", state: "open", created: "", worktree: wt, base: "main", host });
  }
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  const seen: string[] = [];
  const custom = async (make: (tui: unknown, theme: unknown, keys: unknown, done: (r?: unknown) => void) => { render(w: number): string[]; handleInput(d: string): void; dispose?(): void }) => {
    let [closed, out] = [false, undefined as unknown];
    const view = make({ requestRender() {}, terminal: { rows: 6 } }, { bg: (_c: string, t: string) => t, fg: (_c: string, t: string) => t, bold: (t: string) => t }, { matches: (d: string, k: string) => d === k }, (r) => void ([closed, out] = [true, r], view.dispose?.()));
    seen.push(view.render(200).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean).join("|"));
    const tree = seen.at(-1)!.includes(" changed|"); // the tree picker: down to new.md, then open it
    for (const key of tree ? ["tui.select.down", "tui.select.down", "tui.select.confirm"] : ["f", "tui.select.cancel"]) if (!closed) view.handleInput(key); // f picks files in the thread viewer only
    return out;
  };
  const ui = { custom, select: async (_t: string, rows: string[]) => rows[0], notify: (m: string) => void seen.push(m) };
  await pi.shortcuts.get("ctrl+q")!({ mode: "tui", ui });
  for (const args of ["view", `view ${wt}/a.txt`, "view nope.md", "view locked.md", "view memory", "view t1", "view t2"]) await pi.command().handler(args, { mode: "tui", ui });
  const [hint, files] = ["↑↓ scroll · Esc closes", "t1 · 3 changed|a.txt  t1*|c.txt  t1*|new.md  t1|↑↓ move · Enter open or fold · ←→ fold · * uncommitted · Esc closes"];
  const all = files.replace("t1 ·", "changed files ·");
  assert.deepEqual(seen, [`t1 turn 0 none · pi · x|↑↓ scroll · [ ] turns · b brief · f files · Tab next thread · Esc closes`, files, `t1 · new.md|Title|Some text.|${hint}`, all, `t1 · new.md|Title|Some text.|${hint}`, `${wt}/a.txt|# plain|0|1|2|↓ 18 more · ${hint}`, `nope.md: not found (looked in ${home})|${hint}`, `locked.md: unreadable|${hint}`, `memory: is a folder|${hint}`, files, `t1 · new.md|Title|Some text.|${hint}`, "pp: no changed files; 1 of 1 threads run on a Rex host, their files are there"]);
  assert.deepEqual(["view memory/", "view t2"].map(pi.command().getArgumentCompletions), [[{ value: "view memory/m.md", label: "memory/m.md" }], [{ value: "view t2", label: "t2", description: "x" }]]);
  assert.deepEqual(["view new", "v"].map(pi.command().getArgumentCompletions), [[{ value: `view ${wt}/new.md`, label: "t1 · new.md" }], [{ value: "view", label: "view", description: "a file an open thread changed, or a path" }]]);
  await pi.emit("session_shutdown", {}, home);
});

test("/pp view <path> tries the project home, then the repo, and names both on a miss", async () => {
  initTheme("dark");
  const repo = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(`${repo}/README.md`, "repo readme");
  const home = `${repo}/.pp`;
  mkdirSync(home);
  writeJson(paths.config(home), { repo });
  writeFileSync(`${repo}/.git/pp-homes`, `${trustLine(home)}\n`);
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  const seen: string[] = [];
  const custom = async (make: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => { render(w: number): string[]; dispose?(): void }) => {
    const v = make({ requestRender() {}, terminal: { rows: 4 } }, { bg: (_c: string, t: string) => t, fg: (_c: string, t: string) => t, bold: (t: string) => t }, { matches: () => false }, () => {});
    seen.push(v.render(200).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean).slice(0, 2).join("|"));
    v.dispose?.();
  };
  for (const args of ["view README.md", "view nope.md"]) await pi.command().handler(args, { mode: "tui", ui: { custom } });
  assert.deepEqual(seen, ["README.md|repo readme", `nope.md: not found (looked in ${home} and ${repo})|↑↓ scroll · Esc closes`]);
  await pi.emit("session_shutdown", {}, home);
});

test("/pp help, unknown words, /pp status and the not-active reasons", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home, cap: 3 });
  trust(home);
  mkdirSync(`${paths.threads(home)}/t1-a`, { recursive: true });
  writeJson(paths.meta(`${paths.threads(home)}/t1-a`), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  mkdirSync(paths.wakes(home));
  writeJson(`${paths.wakes(home)}/1-x.json`, { at: "2099-01-01T00:00:00.000Z", note: "check CI" });
  const notes: string[] = [];
  const c = { mode: "tui", ui: { notify: (m: string) => void notes.push(m) } };
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  for (const args of ["help", "?", "veiw", "t9", "status"]) await pi.command().handler(args, c);
  await pi.command().handler("", { mode: "print", ui: c.ui });
  assert.equal(notes[0], notes[1]);
  assert.match(notes[0]!, /^\/pp, Ctrl\+Q · watch.*\n\/pp status · .*\nViewer: .*\[ \] turns · b brief/s);
  assert.match(notes[0]!, /\n\/pp changelog · /);
  assert.deepEqual(pi.command().getArgumentCompletions("ch"), [{ value: "changelog", label: "changelog", description: "changes newer than the running version" }]);
  assert.equal(notes[2], `pp: unknown "veiw"\n${notes[0]}`);
  assert.equal(notes[3], "pp: no thread t9; /pp status lists them");
  assert.match(notes[4]!, /^Open threads \(as of .*\):\n- t1 "a" \(pi\): idle no turn yet: needs a next step\n- wake at 2099-01-01T00:00:00.000Z: "check CI"\nRunning: 0 of 3\.\npi-projects \S+ running, \S+ installed\.$/);
  assert.equal(notes[5], "pp: not active: needs the interactive TUI");
  await pi.emit("session_shutdown", {}, home);
  const elsewhere = fakePi();
  await elsewhere.emit("session_start", { reason: "startup" }, tempDir());
  for (const args of ["", "status", "view x"]) await elsewhere.command().handler(args, c);
  assert.deepEqual(notes.slice(6), Array(3).fill("pp: not active: no pp.json here; start with pi-projects chat"));
  writeJson(paths.config(home), { repo: home, cap: 4 }); // changed: untrusted
  const untrusted = fakePi();
  await untrusted.emit("session_start", { reason: "startup" }, home);
  await untrusted.command().handler("", c);
  assert.equal(notes.at(-1), "pp: not active: pp.json is not trusted or changed; run pi-projects trust");
});

test("thread viewer: [ and ] step through turns, G or ] past the last follows the live end, g the top, b the brief and back", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const dir = `${paths.threads(home)}/t1-a`;
  for (const n of [1, 2]) {
    mkdirSync(paths.turn(dir, n), { recursive: true });
    const said = (i: number) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `turn ${n} line ${i}` }] } }) + "\n";
    writeFileSync(paths.out(paths.turn(dir, n)), Array.from({ length: 5 }, (_, i) => said(i)).join(""));
    writeJson(paths.result(paths.turn(dir, n)), { final: "" });
  }
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  writeFileSync(paths.brief(dir), "the brief");
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  const seen: string[] = [];
  const custom = async (make: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => { render(w: number): string[]; handleInput(d: string): void; dispose?(): void }) => {
    const v = make({ requestRender() {}, terminal: { rows: 4 } }, { bg: (_c: string, t: string) => t, fg: (_c: string, t: string) => t, bold: (t: string) => t }, { matches: (d: string, k: string) => d === k }, () => {});
    for (const key of ["", "[", "\x1b[91u", "g", "]", "[", "\x1b[103:71;2u", "b", "b"]) { // CSI-u: [ and G as the Kitty protocol may send them
      v.handleInput(key);
      seen.push(v.render(200).map((l) => l.trim()).filter(Boolean).slice(0, 3).join("|"));
    }
    v.dispose?.();
  };
  await pi.command().handler("t1", { mode: "tui", ui: { custom } });
  const [one, two] = ["t1 turn 1 of 2 done · pi · a", "t1 turn 2 done · pi · a"];
  assert.deepEqual(seen, [`${two}|turn 2 line 3|turn 2 line 4`, `${one}|turn 1 line 3|turn 1 line 4`, `${one}|turn 1 line 3|turn 1 line 4`, `${one}|turn 1 line 0|turn 1 line 1`, `${two}|turn 2 line 3|turn 2 line 4`, `${one}|turn 1 line 3|turn 1 line 4`, `${two}|turn 2 line 3|turn 2 line 4`, "t1 brief|the brief|↑↓ scroll · b back · Esc closes", `${two}|turn 2 line 3|turn 2 line 4`]);
  await pi.emit("session_shutdown", {}, home);
});

test("holdBack: pinned at the end, held while scrolled up, clamped", () => {
  assert.equal(holdBack(0, 50, 60, 10), 0);
  assert.equal(holdBack(3, 50, 60, 10), 13);
  assert.equal(holdBack(3, undefined, 60, 10), 3);
  assert.equal(holdBack(99, 50, 60, 10), 50);
  assert.equal(holdBack(2, 50, 5, 10), 0);
});

test("one coordinator per home: second is blocked, stale lock taken over, shutdown releases", async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const start = { reason: "startup" };
  const a = fakePi();
  await a.emit("session_start", start, home);
  await a.emit("session_shutdown", { reason: "reload" }, home); // pi shuts the old instance down first
  assert.equal(readJson<{ pid: number }>(paths.lock(home))?.pid, process.pid, "/reload keeps the lock");
  await a.emit("session_start", { reason: "reload" }, home);
  assert.ok(a.tools.length > 0);
  const parent = { pid: process.ppid, start: null }; // another live process
  writeJson(paths.lock(home), parent);
  const b = fakePi();
  await b.emit("session_start", start, home);
  assert.deepEqual(b.tools, []);
  assert.match(b.status.at(-1)!, new RegExp(`pid ${process.ppid}`));
  await b.emit("session_shutdown", {}, home);
  assert.equal(readJson<{ pid: number }>(paths.lock(home))?.pid, process.ppid); // not released by the blocked one
  writeJson(paths.lock(home), { pid: 2 ** 22 + 1, start: null }); // dead holder
  await a.emit("session_start", start, home);
  assert.equal(readJson<{ pid: number }>(paths.lock(home))?.pid, process.pid);
  await a.emit("session_shutdown", {}, home);
  assert.equal(existsSync(paths.lock(home)), false);
});

// A wake with a command is rewritten when the command ends, not when `at` comes.
async function wakeNote(home: string, until: (n: string) => boolean): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const f = readdirSync(paths.wakes(home)).find((n) => n.endsWith(".json"));
    const note = f ? readJson<{ note: string }>(`${paths.wakes(home)}/${f}`)?.note ?? "" : "";
    if (until(note)) return note;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("wake not rewritten");
}

test("pp_wake command: exit code and tail arrive before at; a command past at is killed; a closed thread or claimed wake is not rewritten", { timeout: 20_000 }, async () => {
  const home = tempDir();
  writeJson(paths.config(home), { repo: home });
  trust(home);
  const pi = fakePi();
  await pi.emit("session_start", { reason: "startup" }, home);
  await pi.call("pp_wake", { at: "1h", note: "ci", command: "echo green; echo oops >&2; exit 3" });
  assert.match(await wakeNote(home, (n) => / after \d+ s:/.test(n)), /exit 3 after \d+ s:\ngreen\noops/);
  rmSync(paths.wakes(home), { recursive: true });
  await pi.call("pp_wake", { at: new Date(Date.now() + 4000).toISOString(), note: "slow", command: "echo start; sleep 30" });
  assert.match(await wakeNote(home, (n) => / after \d+ s:/.test(n)), /killed at the latest time after \d+ s:\nstart/);
  rmSync(paths.wakes(home), { recursive: true });
  const dir = `${paths.threads(home)}/t1-a`;
  mkdirSync(dir, { recursive: true });
  writeJson(paths.meta(dir), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
  const go = `${home}/go`, wait = `until [ -e ${go} ]; do sleep 0.05; done`;
  await pi.call("pp_wake", { at: "1h", note: "x", thread: "t1", command: wait });
  await pi.call("pp_thread_close", { thread: "t1" });
  await pi.call("pp_wake", { at: "1h", note: "y", command: wait });
  const [y] = readdirSync(paths.wakes(home));
  writeFileSync(`${paths.wakes(home)}/${y}.reported`, ""); // claimed before its command ends
  await pi.call("pp_wake", { at: "1h", note: "z", command: `${wait}; sleep 0.5` }); // ends after the other two
  writeFileSync(go, "");
  const z = () => readdirSync(paths.wakes(home)).find((f) => f !== y && f.endsWith(".json"));
  await waitFor(() => / after \d+ s:/.test(readJson<{ note: string }>(`${paths.wakes(home)}/${z()}`)?.note ?? ""));
  assert.deepEqual(readdirSync(paths.wakes(home)).sort(), [y, `${y}.reported`, z()].sort());
  assert.equal(readJson<{ note: string }>(`${paths.wakes(home)}/${y}`)?.note, "y");
  await pi.emit("session_shutdown", {}, home);
});

test("an unreadable meta.json and a report that cannot be claimed show in the status line", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const home = tempDir();
  const turn = paths.turn(`${paths.threads(home)}/t1-a`, 1);
  try {
    writeJson(paths.config(home), { repo: home });
    trust(home);
    mkdirSync(`${paths.threads(home)}/x`, { recursive: true });
    writeFileSync(paths.meta(`${paths.threads(home)}/x`), "{");
    mkdirSync(turn, { recursive: true });
    writeJson(paths.meta(dirname(dirname(turn))), { id: "t1", title: "a", agent: "pi", sessionId: "s", state: "open", created: "" });
    writeJson(paths.result(turn), { exit: 0, signal: null, timedOut: false, lost: false, final: "", error: null, sessionId: "s", usage: null, startedAt: "", endedAt: "" });
    chmodSync(turn, 0o500); // its reported marker cannot be created
    const pi = fakePi();
    await pi.emit("session_start", { reason: "startup" }, home);
    assert.match(pi.status.at(-1) ?? "", /unreadable: threads\/x\/meta\.json/);
    mock.timers.tick(4000);
    await new Promise((r) => setTimeout(r, 100));
    assert.match(pi.status.at(-1) ?? "", /report error: threads\/t1-a\/turns\/1: EACCES/);
    await pi.emit("session_shutdown", {}, home);
  } finally {
    chmodSync(turn, 0o755);
    mock.timers.reset();
  }
});

test("a host's last poll error shows in the status line until a poll clears it", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const home = tempDir();
  try {
    writeJson(paths.config(home), { repo: home });
    trust(home);
    const pi = fakePi();
    await pi.emit("session_start", { reason: "startup" }, home);
    hostErrors.set("h1", "rex cp on host h1 failed: Error: timed out"); // as pollHost leaves it
    const tick = async () => { mock.timers.tick(4000); await new Promise((r) => setTimeout(r, 100)); };
    await tick();
    assert.equal(pi.status.at(-1), "pp: host h1: rex cp on host h1 failed: Error: timed out");
    await tick(); // that tick's poll found no failing turn on h1, so the error is gone
    assert.equal(pi.status.at(-1), undefined);
    await pi.emit("session_shutdown", {}, home);
  } finally {
    mock.timers.reset();
  }
});

test("a build older than the installed package.json says so in the status line and the prompt, from the next poll", { timeout: 10_000 }, async () => {
  const [pkg, home, from] = [tempDir(), tempDir(), (d: string) => fileURLToPath(new URL(`../${d}`, import.meta.url))]; // a copy of the build beside its own package.json, as a global install has it
  cpSync(from("src"), `${pkg}/src`, { recursive: true });
  symlinkSync(from("node_modules"), `${pkg}/node_modules`);
  writeJson(`${pkg}/package.json`, { version: "1.0.0", type: "module" });
  const pi = fakePi((await import(`${pkg}/src/extension.ts`)).default);
  writeJson(paths.config(home), { repo: home });
  trust(home);
  rmSync(`${pkg}/package.json`); // removed or changed on a mounted volume while pi runs
  await pi.emit("session_start", { reason: "startup" }, home); // unreadable: no notice, no error
  assert.ok(!pi.status.some((t) => t?.includes("restart")));
  writeJson(`${pkg}/package.json`, { version: "1.1.0", type: "module" });
  await pi.call("pp_wake", { at: "30m", note: "x" }); // updates the status as the next poll does
  assert.equal(pi.status.at(-1), "pp: pi-projects 1.1.0 installed, this session runs 1.0.0: restart pi");
  const sections: Record<string, string> = {};
  await pi.emit("before_agent_start", { systemPromptOptions: { sections } }, home);
  assert.match(sections.pp_stale ?? "", /^pi-projects 1.1.0 is installed but this session still runs 1.0.0\./);
  await pi.emit("session_shutdown", {}, "");
});

test("update check: one GET a day, none when opted out; a failure or odd answer keeps the last value and retries in an hour", { timeout: 5_000 }, async () => {
  assert.deepEqual([restartNotice("0.4.0", "0.5.0"), restartNotice("0.4.0", ""), updateNotice("0.4.0", "0.10.0"), updateNotice("0.4.0", "0.4.0"), updateNotice("0.4.0", "1.0.0-rc.1")], ["pi-projects 0.5.0 installed, this session runs 0.4.0: restart pi", "", "pi-projects 0.10.0 available, update it: npm i -g @gscode1/pi-projects", "", ""]);
  const answers: unknown[] = [new Error("offline"), { version: "0.6.0" }, { version: 5 }, { version: "0.7.0" }];
  const get = mock.fn(async () => ({ json: async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; } }) as Response);
  const c = latestCheck(get, {}), h = 3_600_000, d = 86_400_000;
  for (const [t, want] of [[0, ""], [h - 1, ""], [h, "0.6.0"], [h + d - 1, "0.6.0"], [h + d, "0.6.0"], [2 * h + d - 1, "0.6.0"], [2 * h + d, "0.7.0"]] as const) {
    c.poll(t);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(c.version(), want, `at ${t}`);
  }
  for (const env of [{ PI_OFFLINE: "1" }, { PI_SKIP_VERSION_CHECK: "1" }]) latestCheck(get, env).poll(0);
  assert.equal(get.mock.callCount(), 4);
});

test("update notice colours: version, hint and command differ", { timeout: 5_000 }, () => {
  const th = { fg: (c: string, t: string) => `<${c}>${t}</>`, bold: (t: string) => `*${t}*` };
  assert.equal(updateNotice("0.5.0", "0.5.1", th), "<accent>*pi-projects 0.5.1*</> <muted>available, update it:</> <mdCode>npm i -g @gscode1/pi-projects</>");
  assert.equal(updateNotice("0.5.0", "0.5.1", th, "pi update x"), "<accent>*pi-projects 0.5.1*</> <muted>available, update it:</> <mdCode>pi update x</>");
  // pi install keeps the package in pi's own npm folder; anything else came from npm i -g (or a checkout).
  assert.equal(updateCommand("/h/.pi/agent/npm/node_modules/@gscode1/pi-projects/dist/extension.js", "/h/.pi/agent"), "pi update npm:@gscode1/pi-projects");
  assert.equal(updateCommand("/opt/homebrew/lib/node_modules/@gscode1/pi-projects/dist/extension.js", "/h/.pi/agent"), "npm i -g @gscode1/pi-projects");
});

test("changelog: only releases newer than the running one, capped; says when notes are missing or unreadable", { timeout: 5_000 }, () => {
  const md = "# Changelog\n\n## [Unreleased]\n\n- draft\n\n## [0.10.0] - d\n\n- ten\n\n## [0.9.0] - d\n\n- nine\n";
  assert.equal(changelogNews(md, "0.9.0"), "## [0.10.0] - d\n\n- ten");
  assert.equal(changelogNews(md, "0.10.0"), "pp: the changelog has nothing newer than 0.10.0: https://github.com/gscode1/pi-projects/blob/main/CHANGELOG.md");
  assert.match(changelogNews(md, "0.10.0", "0.11.0"), /^pi-projects 0\.11\.0 is available; its notes could not be read here: https:/);
  assert.match(changelogNews(`## [1.0.0]\n${"- x\n".repeat(50)}`, "0.9.0"), /\n… 11 more lines: https:\S+$/);
  for (const bad of [undefined, "", "# Changelog\n\njunk"]) assert.match(changelogNews(bad, "0.9.0"), /^pp: no readable CHANGELOG\.md/);
});

test("/pp changelog reads the bundled file, with or without a project", { timeout: 5_000 }, async () => {
  const pi = fakePi();
  const said: string[] = [];
  await pi.command().handler("changelog", { ui: { notify: (m: string) => void said.push(m) } });
  assert.match(said[0] ?? "", /^pp: the changelog has nothing newer than \d/);
});

test("changelog online: the release's tag, else main, once per session; offline or a failure leaves the bundled file", { timeout: 5_000 }, async () => {
  const md = "## [0.6.0] - d\n\n- six\x1b\n";
  for (const [tag, env, want, calls] of [[200, {}, md, 1], [404, {}, md, 2], [500, {}, undefined, 2], [200, { PI_OFFLINE: "1" }, undefined, 0]] as const) {
    const urls: string[] = [];
    const get = async (url: string | URL | Request) => {
      if (String(url).endsWith("/latest")) return Response.json({ version: "0.6.0" });
      urls.push(String(url));
      return new Response(md, { status: String(url).includes("/v0.6.0/") ? tag : 200 });
    };
    const vars: NodeJS.ProcessEnv = {};
    const c = latestCheck(get, vars);
    c.poll(0);
    await new Promise((r) => setTimeout(r, 10));
    Object.assign(vars, env); // set after the check, so notes itself must honour it
    assert.equal(await c.notes("0.6.0"), undefined, "installed already: the bundled file has it");
    assert.equal(await c.notes("0.5.0"), want?.replace("\x1b", ""));
    await c.notes("0.5.0");
    assert.equal(urls.length, calls, `tag ${tag}`); // a success is cached, a failure is asked again next time
  }
});

test("the compaction guard judges the trigger point and every override key", { timeout: 5000 }, () => {
  const model = (provider: string, id: string, contextWindow: number, api = "x") => ({ provider, id, contextWindow, api }) as Parameters<typeof compactionWarnings>[1];
  const [terra, big, routed] = [model("openai-codex", "gpt-5.6-terra", 272_000), model("openrouter", "deepseek/v4", 1_000_000), model("pi", "auto", 0, "pi-virtual")];
  const all = [terra, big, routed];
  const registry = { find: (p: string, id: string) => all.find((m) => m.provider === p && m.id === id), getAll: () => all };
  const check = (settings: Parameters<typeof compactionWarnings>[0], m = terra) => compactionWarnings(settings, m, registry);
  assert.deepEqual(check({}), { loud: [], soft: [] }, "an unlisted 272K model keeps pi's default");
  assert.match(check({}, big).soft.join(), /only at 984k of 1000k.*reserveTokens to 900000/);
  assert.match(check({ modelOverrides: { "openai-codex/gpt-5.6-terra": { reserveTokens: 900_000 } } }).loud.join(), /every check/);
  assert.match(check({ enabled: false }).loud.join(), /auto-compaction is off/);
  assert.match(check({ modelOverrides: { "deepseek/v4": { reserveTokens: 900_000 } } }).soft.join(), /matches no model; did you mean "openrouter\/deepseek\/v4"\?/);
  assert.match(check({}, routed).soft.join(), /is virtual/);
});

test("the compaction guard notifies once, from the active coordinator only", { timeout: 5000 }, async () => {
  const [pi, home] = [fakePi(), tempDir()];
  const select = () => pi.emit("model_select", { model: { provider: "p", id: "m", contextWindow: 1000 } }, home);
  await select();
  assert.equal(pi.notes.length, 0, "inert before a project home");
  writeJson(paths.config(home), { repo: home });
  trust(home);
  await pi.emit("session_start", { reason: "startup" }, home);
  await select();
  await select();
  assert.deepEqual(pi.notes.map((n) => n.slice(0, 29)), ["error pp: auto-compaction is "]);
  assert.match(pi.status.at(-1) ?? "", /^⚠ auto-compaction is off/);
  await pi.emit("session_shutdown", {}, home);
});
