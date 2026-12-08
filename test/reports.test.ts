import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listThreads, paths, readJson, writeJson, type Result, type ThreadMeta } from "../src/home.ts";
import { claimNew, decideSettle, formatBatch, markHandled, unhandled, type Report } from "../src/reports.ts";
import { memorySection, renderState, threadLines } from "../src/state.ts";
import { tempDir } from "./helpers.ts";

// A thread with finished turns, written directly: no agent runs here.
function thread(home: string, n: number, opts: { turns?: number; state?: "open" | "closed"; final?: string; title?: string } = {}): string {
  const dir = join(paths.threads(home), `t${n}-x`);
  mkdirSync(dir, { recursive: true });
  const meta: ThreadMeta = { id: `t${n}`, title: opts.title ?? `thread ${n}`, agent: "pi", sessionId: "s", state: opts.state ?? "open", created: "" };
  writeJson(paths.meta(dir), meta);
  writeFileSync(paths.brief(dir), "Fix it.\nDone means: CI is green.\n");
  for (let t = 1; t <= (opts.turns ?? 1); t++) {
    const turn = paths.turn(dir, t);
    mkdirSync(turn, { recursive: true });
    writeJson(paths.run(turn), { agent: "pi", argv: [], cwd: dir, sessionId: "s", deadline: 0 });
    const r: Result = { exit: 0, signal: null, timedOut: false, lost: false, final: opts.final ?? `answer ${n}.${t}`, error: null, sessionId: "s", usage: { input: 1, output: 1, cost: 0.5 }, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:04:00Z" };
    writeJson(paths.result(turn), r);
  }
  return dir;
}

const wake = (home: string, name: string, at: string, note: string, thread?: string) => {
  mkdirSync(paths.wakes(home), { recursive: true });
  writeJson(join(paths.wakes(home), name), { at, note, ...(thread ? { thread } : {}) });
};

test("a report within the prompt's 4000 characters arrives whole, a longer one keeps its start", () => {
  const home = tempDir();
  thread(home, 1, { final: `OUTCOME ${"y".repeat(3892)}` });
  thread(home, 2, { final: `OUTCOME ${"y".repeat(4992)}` });
  const [a, b] = claimNew(home);
  assert.ok(a!.text.endsWith(`OUTCOME ${"y".repeat(3892)}`));
  assert.match(b!.text, /\nOUTCOME y+…$/);
  const turn = paths.turn(thread(home, 3), 1);
  writeJson(paths.result(turn), { ...readJson<Result>(paths.result(turn))!, unread: ["stop", "b"] });
  assert.match(claimNew(home)[0]!.text, /^t3 turn 1 finished[\s\S]*\n2 mid-turn messages were not confirmed read: "stop"; pp_send them again if still needed\.$/);
});

test("a finished turn that pp stopped after its answer reads background task stopped, not its exit code", () => {
  const home = tempDir();
  const turn = paths.turn(thread(home, 1), 1);
  writeJson(paths.result(turn), { ...readJson<Result>(paths.result(turn))!, exit: 143, stoppedAfterAnswer: true });
  assert.match(claimNew(home)[0]!.text, /^t1 turn 1 finished \(background task stopped, 4 min, \$0\.50\)\./);
});

test("claims each result and due wake once, re-reports until handled", () => {
  const home = tempDir();
  thread(home, 1, { turns: 2, final: "x".repeat(5000) });
  wake(home, "1.json", "2000-01-01T00:00:00Z", "check CI", "t1");
  wake(home, "2.json", "2999-01-01T00:00:00Z", "later");
  const first = claimNew(home);
  assert.deepEqual(first.map((r) => r.id), ["threads/t1-x/turns/1", "threads/t1-x/turns/2", "wakes/1.json"]);
  assert.match(first[0]!.text, /^t1 turn 1 finished \(exit 0, 4 min, \$0\.50\)\.\nx{4000}…$/);
  assert.deepEqual(claimNew(home), [], "a second poller claims nothing");
  assert.equal(unhandled(home).length, 3);
  markHandled(home, ["threads/t1-x/turns/1", "wakes/1.json"]);
  assert.deepEqual(unhandled(home).map((r) => r.id), ["threads/t1-x/turns/2"]);
  assert.match(formatBatch(first, threadLines(home)), /---[\s\S]*Open threads[\s\S]*next step/);
});

test("a command wake says it has not reported only when it fires with the command unfinished", () => {
  const home = tempDir();
  mkdirSync(paths.wakes(home), { recursive: true });
  writeJson(join(paths.wakes(home), "1.json"), { at: "2000-01-01T00:00:00Z", note: "ci", command: "gh pr checks" });
  assert.match(threadLines(home), /wake due: "ci"$/m);
  assert.match(claimNew(home)[0]!.text, /: ci\n`gh pr checks` has not reported/);
});

test("a malformed or empty result.json is reported as failed, a deleted turn is skipped", () => {
  const home = tempDir();
  for (const [n, body] of [[1, '{"final":null}'], [2, ""]] as const) writeFileSync(paths.result(paths.turn(thread(home, n), 1)), body);
  thread(home, 3);
  assert.deepEqual(claimNew(home).map((r) => `${r.id} ${r.failed ?? false}`), ["threads/t1-x/turns/1 true", "threads/t2-x/turns/1 true", "threads/t3-x/turns/1 false"]);
  markHandled(home, ["threads/t9-x/turns/1", "threads/t3-x/turns/1"]);
  assert.equal(unhandled(home).length, 2);
});

test("a turn whose claim cannot be written does not hold up the others", () => {
  const home = tempDir();
  const turn = paths.turn(thread(home, 1), 1);
  thread(home, 2);
  chmodSync(turn, 0o500); // its reported marker cannot be created
  const errors: string[] = [];
  const ids = claimNew(home, Date.now(), (id, err) => errors.push(`${id} ${(err as NodeJS.ErrnoException).code}`)).map((r) => r.id);
  chmodSync(turn, 0o755);
  assert.deepEqual(ids, ["threads/t2-x/turns/1"]);
  assert.deepEqual(errors, ["threads/t1-x/turns/1 EACCES"]); // shown in the status line, not swallowed
});

test("settle: handles seen reports, nudges once per result, nothing after an error", () => {
  const open = new Map<string, Report>([["a", { id: "a", thread: "t1", text: "" }], ["b", { id: "b", thread: "t2", text: "" }], ["w", { id: "w", text: "" }]]);
  const nudged = new Set<string>();
  const hasNextStep = (t: string) => t === "t2";
  assert.deepEqual(decideSettle({ outcome: "error", seen: ["a"], open, nudged, hasNextStep }), { handled: [], nudge: null });
  assert.deepEqual(decideSettle({ outcome: "aborted", seen: ["a"], open, nudged, hasNextStep }), { handled: [], nudge: null });
  const r = decideSettle({ outcome: "completed", seen: ["a", "b", "w", "unknown"], open, nudged, hasNextStep });
  assert.deepEqual(r.handled, ["a", "b", "w"]);
  assert.match(r.nudge ?? "", /^t1 has no next step/);
  assert.equal(decideSettle({ outcome: "completed", seen: ["a"], open, nudged, hasNextStep }).nudge, null, "only once");
});

test("MEMORY.md: shown whole up to 3,000 chars, then cut with a prune notice", () => {
  const home = tempDir();
  assert.equal(memorySection(home), "", "no file: no section");
  writeFileSync(paths.memory(home), "  \n");
  assert.equal(memorySection(home), "", "empty: no section");
  writeFileSync(paths.memory(home), "- a fact\n" + "m".repeat(3100));
  const s = memorySection(home);
  assert.match(s, /^MEMORY\.md:\n- a fact\nm+\n… MEMORY\.md is 3109 chars, 3000 shown: prune it now/);
  assert.equal(s.split("\n")[2]!.length, 3000 - "- a fact\n".length);
});

test("project state: NOW.md age, open threads only, size cap", () => {
  const home = tempDir();
  assert.match(renderState(home).pp_now, /does not exist/);
  writeFileSync(paths.now(home), "Goal: ship v1.\n" + "y".repeat(3000));
  for (let n = 1; n <= 40; n++) thread(home, n, { state: n === 2 ? "closed" : "open", title: "a fairly long thread title ".repeat(3) });
  wake(home, "1.json", "2999-01-01T00:00:00Z", "ask about release", "t1");
  const s = renderState(home);
  assert.match(s.pp_now, /^NOW\.md, updated <1 min ago:\nGoal: ship v1\./);
  assert.match(s.pp_now, /… NOW\.md is 3015 chars \(limit 600\), 1300 shown: rewrite it now, actionable lines only; delete done, status and history\.$/);
  writeFileSync(paths.now(home), "z".repeat(700));
  assert.match(renderState(home).pp_now, /… NOW\.md is 700 chars \(limit 600\): rewrite it now/);
  assert.ok(s.pp_now.length + s.pp_threads.length <= 2000, `${s.pp_now.length + s.pp_threads.length}`);
  assert.match(s.pp_threads, /- t1: waiting: wake at 2999/);
  assert.doesNotMatch(s.pp_threads, /- t2:/);
  assert.match(s.pp_threads, /more; see pp_status/);
  const few = tempDir();
  thread(few, 1);
  assert.match(threadLines(few), /- t1 "thread 1" \(pi\): idle after turn 1 \(ok\): needs a next step\n  Done means: CI is green\./);
});

test("a meta.json without a string id or unparsable is skipped and listed; no title, no wake note or a bad wake time still work", { timeout: 5000 }, () => {
  const home = tempDir();
  thread(home, 1);
  for (const [name, body] of [["x", '{"id":5}'], ["y", "{"]] as const) {
    mkdirSync(join(paths.threads(home), name));
    writeFileSync(paths.meta(join(paths.threads(home), name)), body);
  }
  writeJson(paths.meta(thread(home, 2)), { id: "t2", agent: "pi", sessionId: "s", state: "open", created: "" }); // hand-made: no title
  wake(home, "1-a.json", "soon", undefined as unknown as string);
  const unreadable: string[] = [];
  assert.deepEqual(listThreads(home, unreadable).map((t) => `${t.meta.id} ${t.meta.title}`), ["t1 thread 1", "t2 t2"]);
  assert.deepEqual(unreadable.sort(), ["threads/x/meta.json", "threads/y/meta.json"]);
  assert.match(threadLines(home), /- t2 "t2"[^]*- wake due: ""/);
  assert.ok(claimNew(home).some((r) => r.id === "wakes/1-a.json")); // an unparsable time fires instead of never
});
