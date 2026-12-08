import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agents, turnCommand } from "../src/agents.ts";
import { MIDTURN, paths, readJson, writeJson, type AgentName, type PidFile, type Result, type RunSpec, type ThreadRef } from "../src/home.ts";
import { isPidAlive } from "@gscode1/agent-adapters/proc";
import { finish, runTurn, spawnWrapper } from "../src/pp-run.ts";
import { queueMessage } from "../src/threads.ts";
import { viewLines } from "../src/view.ts";
import { fakeAgentsOnPath, fixture, tempDir, waitFor, withEnv } from "./helpers.ts";

fakeAgentsOnPath();

async function turn(agent: AgentName, env: Record<string, string>, spec: Partial<RunSpec> = {}, stopped = false): Promise<{ dir: string; result: Result }> {
  const dir = join(tempDir(), "turns", "1");
  mkdirSync(dir, { recursive: true });
  writeJson(paths.run(dir), { agent, argv: [agent, "-p", "hi"], cwd: dir, sessionId: "s1", deadline: Date.now() + 60_000, graceMs: 300, ...spec });
  if (stopped) writeFileSync(paths.stopped(dir), "");
  Object.assign(process.env, env);
  spawnWrapper(dir);
  for (const k of Object.keys(env)) delete process.env[k];
  await waitFor(() => existsSync(paths.result(dir)), 20_000);
  return { dir, result: readJson<Result>(paths.result(dir))! };
}

test("a finished turn writes one result with the parsed answer", async () => {
  const { dir, result } = await turn("pi", { FAKE_FIXTURE: fixture("pi-ok") });
  assert.equal(result.final, "PELICAN-7");
  assert.equal(result.error, null);
  assert.equal(result.exit, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.sessionId, "s1");
  assert.ok(readJson<PidFile>(paths.pid(dir))?.agent);
  await waitFor(() => !isPidAlive(readJson<PidFile>(paths.pid(dir))!.wrapper)); // result.json is linked before writeOnce removes its tmp
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("a model error with exit 0 is still an error", async () => {
  const { result } = await turn("pi", { FAKE_FIXTURE: fixture("pi-model-error") });
  assert.equal(result.exit, 0);
  assert.match(result.error ?? "", /not supported/);
});

test("the deadline kills the whole tree, including a group that ignores SIGTERM", async () => {
  const [dir, escape] = [join(tempDir(), "turns", "1"), join(tempDir(), "escape.pid")];
  mkdirSync(dir, { recursive: true });
  writeJson(paths.run(dir), { agent: "claude", argv: ["claude"], cwd: dir, sessionId: "s1", deadline: 1000, graceMs: 300 });
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 }); // the deadline passes only once the escaped child runs
  try {
    const ran = withEnv({ FAKE_SLEEP_MS: "60000", FAKE_ESCAPE: escape }, () => runTurn(dir));
    await waitFor(() => existsSync(escape) && Number(readFileSync(escape, "utf8")) > 0);
    mock.timers.tick(1000); // past the deadline: SIGTERM
    mock.timers.tick(300); // past the grace: SIGKILL
    await ran;
  } finally {
    mock.timers.reset();
  }
  const result = readJson<Result>(paths.result(dir))!;
  assert.equal(result.timedOut, true);
  assert.match(result.error ?? "", /deadline/);
  const agent = readJson<PidFile>(paths.pid(dir))!.agent!;
  const child = Number(readFileSync(escape, "utf8"));
  await waitFor(() => !isPidAlive(agent) && !isPidAlive(child));
});

test("a failing agent's plain-text error ends up in result.error", async () => {
  const { dir, result } = await turn("pi", { FAKE_STDERR: "Error: login expired", FAKE_EXIT: "1" });
  assert.match(result.error ?? "", /ended without a final event \(exit 1\): Error: login expired/);
  assert.ok(existsSync(join(dir, "wrapper.log")));
});

test("an agent that cannot start still gets a result", async () => {
  const { result } = await turn("pi", {}, { argv: ["/nonexistent/agent"] });
  assert.match(result.error ?? "", /could not start|ended without/);
});

test("a spawn that throws (E2BIG, NUL) or a gone worktree still gets a result with the cause", async () => {
  const dir = join(tempDir(), "turns", "1");
  mkdirSync(dir, { recursive: true });
  writeJson(paths.run(dir), { agent: "pi", argv: ["pi", "a\0b"], cwd: dir, sessionId: "s1", deadline: Date.now() + 60_000 });
  await runTurn(dir);
  assert.match(readJson<Result>(paths.result(dir))!.error ?? "", /^could not start pi: .*null bytes/);
  rmSync(paths.result(dir));
  writeJson(paths.run(dir), { agent: "pi", argv: ["pi"], cwd: "/nonexistent/wt", sessionId: "s1", deadline: Date.now() + 60_000 });
  await runTurn(dir);
  assert.equal(readJson<Result>(paths.result(dir))!.error, "worktree /nonexistent/wt is gone");
});

test("opencode gets an empty config dir in the thread dir", async () => {
  const { dir } = await turn("opencode", {}, { argv: ["/bin/sh", "-c", 'printf %s "$OPENCODE_CONFIG_DIR" > env.txt'] });
  const configDir = readFileSync(join(dir, "env.txt"), "utf8");
  assert.equal(configDir, join(dirname(dirname(dir)), "opencode-config"));
  assert.deepEqual(readdirSync(configDir), []);
});

test("a stop marker does not override a turn that completed", async () => {
  const { result } = await turn("pi", { FAKE_FIXTURE: fixture("pi-ok") }, {}, true);
  assert.equal(result.error, null);
  assert.equal(result.final, "PELICAN-7");
});

test("a stop wins over the error agy prints when it is killed", async () => {
  assert.equal((await turn("agy", { FAKE_FIXTURE: fixture("agy-error") }, {}, true)).result.error, "stopped by the coordinator");
});

test("a turn the sweep already settled as lost does not start its agent", async () => {
  const dir = tempDir();
  writeJson(paths.run(dir), { agent: "pi", argv: ["pi", "-p", "hi"], cwd: dir, sessionId: "s1", deadline: Date.now() + 60_000 });
  writeFileSync(paths.result(dir), "{}");
  await runTurn(dir);
  assert.equal(existsSync(paths.pid(dir)), false);
});

test("output the adapter cannot parse still ends in a result; refused tools are added to the answer", (t) => {
  const dir = tempDir();
  const spec: RunSpec = { agent: "claude", argv: [], cwd: dir, sessionId: "s1", deadline: 0 };
  writeFileSync(paths.out(dir), readFileSync(fixture("claude-denied")));
  finish(dir, spec, new Date().toISOString(), { exit: 0 });
  assert.match(readJson<Result>(paths.result(dir))?.final ?? "", /\n\n\(permission denied: Bash\)$/);
  rmSync(paths.result(dir));
  t.mock.method(agents.claude, "parse", () => { throw new Error("bad line"); }); // the package's parsers do not throw on any input seen
  finish(dir, spec, new Date().toISOString(), { exit: 0 });
  assert.match(readJson<Result>(paths.result(dir))?.error ?? "", /could not parse claude output: bad line/);
});

test("a resumed pi turn that found no session is an error; a first turn is not", () => {
  for (const resume of [false, true]) {
    const dir = tempDir();
    writeFileSync(paths.out(dir), `Warning: No project session found with id 's1'; creating a new session with that id.\n${readFileSync(fixture("pi-ok"), "utf8")}`);
    finish(dir, { agent: "pi", argv: [], cwd: dir, sessionId: "s1", deadline: 0, resume }, new Date().toISOString(), { exit: 0 });
    assert.match(readJson<Result>(paths.result(dir))!.error ?? "none", resume ? /^lost context/ : /^none$/);
  }
});

test("a deadline kill is the cause even when the agent printed an error on its way out", () => {
  const dir = tempDir();
  writeFileSync(paths.out(dir), readFileSync(fixture("pi-model-error")));
  finish(dir, { agent: "pi", argv: [], cwd: dir, sessionId: "s1", deadline: 0 }, new Date().toISOString(), { exit: null, signal: "SIGTERM", timedOut: true });
  assert.equal(readJson<Result>(paths.result(dir))?.error, "deadline reached; the turn was killed");
});

function finished(agent: AgentName, name: string, partial: Partial<Result>): string | null {
  const dir = tempDir();
  writeFileSync(paths.out(dir), readFileSync(fixture(name)));
  finish(dir, { agent, argv: [], cwd: dir, sessionId: "s1", deadline: 0 }, "", partial);
  return readJson<Result>(paths.result(dir))!.error;
}

test("a finished answer stands after a deadline kill, opencode's only with exit 0", () => {
  const kill = { exit: null, signal: "SIGTERM", timedOut: true } as const;
  assert.deepEqual([finished("pi", "pi-ok", kill), finished("opencode", "opencode-ok", kill), finished("opencode", "opencode-ok", { exit: 0 })], [null, "deadline reached; the turn was killed", null]);
});

test("a finished opencode answer stands when its wrapper died and nobody saw the exit, unless the deadline killed it", () => {
  assert.deepEqual([finished("opencode", "opencode-ok", { lost: true }), finished("opencode", "opencode-ok", { lost: true, timedOut: true })], [null, "deadline reached; the turn was killed"]);
});

test("a print turn's prompt goes over stdin through setup", async () => {
  const { dir } = await turn("pi", {}, { setup: "true", stdin: "PROMPT", argv: ["/bin/sh", "-c", "cat > got"] });
  assert.equal(readFileSync(join(dir, "got"), "utf8"), "PROMPT");
});

test("a setup that changes directory leaves the agent in the turn's cwd", async () => {
  const { dir } = await turn("pi", {}, { setup: "mkdir sub && cd sub", argv: ["/bin/sh", "-c", ": > here"] });
  assert.ok(existsSync(join(dir, "here")));
});

// A live turn (docs/midturn-pp-send.md §6.1): prompt.md and inbox/ as startTurn leaves them; `before` queues ahead of the agent.
async function live(agent: "pi" | "claude" | "opencode" | "agy", env: Record<string, string>, spec: Partial<RunSpec> = {}, before: string[] = [], prompt = "hi"): Promise<{ dir: string; ref: ThreadRef; send: (m: string) => string; result: () => Promise<Result> }> {
  const home = tempDir();
  const dir = join(home, "turns", "1");
  mkdirSync(paths.inbox(dir), { recursive: true });
  writeFileSync(paths.prompt(dir), prompt);
  const c = liveCommand(agent, dir, prompt);
  const argv = agent === "opencode" ? [c.bin, ...c.args] : [agent];
  writeJson(paths.run(dir), { agent, argv, ...(c.stdin !== null ? { stdin: c.stdin } : {}), cwd: dir, sessionId: "s1", deadline: Date.now() + 60_000, graceMs: 300, idleMs: 300, live: true, ...spec });
  const ref = { dir: home, meta: { id: "t1", title: "t", agent, sessionId: "s1", state: "open", created: "" } } satisfies ThreadRef;
  const send = (m: string) => queueMessage(ref, 1, m);
  before.forEach(send);
  await withEnv(env, () => spawnWrapper(dir));
  return { dir, ref, send, result: async () => (await waitFor(() => existsSync(paths.result(dir)), 20_000), readJson<Result>(paths.result(dir))!) };
}
// As startTurn: the stdin codec's first line, "" for ACP, opencode's serve script with the prompt in argv.
const liveCommand = (agent: AgentName, turnDir: string, prompt = "hi") => turnCommand(agent, { sessionId: "s1", prompt, extra: [], live: true, turnDir });
const inboxFiles = (dir: string) => readdirSync(paths.inboxClosed(dir)).map((f) => f.replace(/^.*\./, ""));

test("live pi: queued messages reach the running turn in order, one line per tick, and are marked read", async () => {
  const gate = join(tempDir(), "gate");
  const { dir, send, result } = await live("pi", { FAKE_STDIN: "pi", FAKE_GATE: gate }, {}, ["m1", "m2"]);
  await waitFor(() => readdirSync(paths.inbox(dir)).filter((f) => f.endsWith(".sent")).length === 2);
  assert.match(send("m3"), /^t1 turn 1 is running; message queued/);
  await waitFor(() => readdirSync(paths.inbox(dir)).filter((f) => f.endsWith(".sent")).length === 3);
  writeFileSync(gate, "9");
  const r = await result();
  assert.deepEqual([r.error, r.unread, r.final], [null, undefined, `got ${MIDTURN}m3`]);
  assert.deepEqual(inboxFiles(dir), ["read", "read", "read"]);
  const rows = viewLines("pi", readFileSync(paths.out(dir), "utf8"));
  assert.deepEqual(rows.filter((l) => l.startsWith("› coordinator")), ["› coordinator: m1", "› coordinator: m3"]); // m1 and m2 were one line
  assert.match(send("late"), /^t1 turn 1 is ending; not delivered/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("live pi: a settle from before the message's echo does not end stdin while pi works on it", async () => {
  const gate = join(tempDir(), "gate");
  const { dir, result } = await live("pi", { FAKE_STDIN: "pi", FAKE_GATE: gate }, {}, ["m1"]);
  await waitFor(() => readdirSync(paths.inbox(dir)).some((f) => f.endsWith(".sent")));
  writeFileSync(gate, "1"); // the prompt's step settles, then the message's step echoes it and works
  await waitFor(() => readdirSync(paths.inbox(dir)).some((f) => f.endsWith(".read")));
  assert.ok(existsSync(paths.inbox(dir)), "stdin still open");
  writeFileSync(gate, "9");
  assert.deepEqual([(await result()).final, readFileSync(paths.out(dir), "utf8").match(/agent_settled/g)?.length], [`got ${MIDTURN}m1`, 2]);
});

test("live claude: a message never echoed is unread once the agent is quiet after its settle; both answers stand", async () => {
  const r = await (await live("claude", { FAKE_STDIN: "claude", FAKE_STDIN_IGNORE: "1" }, {}, ["fix it"])).result();
  assert.deepEqual([r.error, r.unread], [null, ["fix it"]]);
  assert.equal(r.final, `got hi\n\ngot ${MIDTURN}fix it`);
});

test("live: an agent that stays after EOF is killed after the idle wait, and its answer stands", async () => {
  const { dir, send, result } = await live("pi", { FAKE_STDIN: "pi", FAKE_IGNORE_EOF: "1" });
  await waitFor(() => existsSync(paths.inboxClosed(dir)));
  assert.match(send("too late"), /is ending/);
  const r = await result();
  assert.deepEqual([r.error, r.timedOut, r.stoppedAfterAnswer, r.final, r.unread], [null, false, true, "got hi", undefined]);
});

test("live pi: a refused prompt settles the turn with pi's error", async () => {
  assert.equal((await (await live("pi", { FAKE_STDIN: "pi", FAKE_REFUSE: "1" })).result()).error, "no model");
});

test("live: a message written to a closed stdin (EPIPE) is unread and the wrapper still writes its result", async () => {
  const gate = join(tempDir(), "gate");
  const { dir, send, result } = await live("claude", { FAKE_STDIN: "claude", FAKE_CLOSE_STDIN: "1", FAKE_GATE: gate });
  await waitFor(() => existsSync(paths.out(dir)) && readFileSync(paths.out(dir), "utf8").includes('"user"'));
  send("lost");
  await waitFor(() => readdirSync(paths.inbox(dir)).some((f) => f.endsWith(".sent")));
  writeFileSync(gate, "9");
  const r = await result();
  assert.deepEqual([r.error, r.final, r.unread], [null, "got hi", ["lost"]]);
  assert.equal(readFileSync(join(dir, "wrapper.log"), "utf8"), "");
});

test("live: setup cannot read the prompt from stdin, and a 120 kB prompt goes over stdin", async () => {
  assert.equal((await (await live("pi", { FAKE_STDIN: "pi" }, { setup: "read x || true" })).result()).final, "got hi");
  const big = "é".repeat(70_000); // E2BIG as one argv entry on Linux
  assert.equal((await (await live("claude", { FAKE_STDIN: "claude" }, {}, [], big)).result()).final, `got ${big}`);
});

test("live: the deadline kills a turn with a queued message; it is unread", async () => {
  const dir = join(tempDir(), "turns", "1");
  mkdirSync(paths.inbox(dir), { recursive: true });
  writeFileSync(paths.prompt(dir), "hi");
  writeJson(paths.run(dir), { agent: "pi", argv: ["pi"], stdin: liveCommand("pi", dir).stdin!, cwd: dir, sessionId: "s1", deadline: 1000, graceMs: 300, live: true });
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  try {
    const ran = withEnv({ FAKE_STDIN: "pi", FAKE_GATE: join(dir, "never") }, () => runTurn(dir));
    await waitFor(() => existsSync(paths.out(dir)) && readFileSync(paths.out(dir), "utf8").includes('"user"'));
    writeFileSync(join(paths.inbox(dir), "1-a.txt"), "steer");
    mock.timers.tick(250);
    assert.deepEqual(readdirSync(paths.inbox(dir)), ["1-a.sent"]);
    mock.timers.tick(1000);
    mock.timers.tick(300);
    await ran;
  } finally {
    mock.timers.reset();
  }
  const r = readJson<Result>(paths.result(dir))!;
  assert.deepEqual([r.timedOut, r.error, r.unread], [true, "deadline reached; the turn was killed", ["steer"]]);
});

test("finish closes the inbox and lists queued and sent messages as unread, in name order, for stop and lost alike", () => {
  for (const lost of [false, true]) {
    const dir = tempDir();
    mkdirSync(paths.inbox(dir));
    for (const [f, t] of [["2.txt", "b"], ["1.sent", "a"], ["0.read", "r"]]) writeFileSync(join(paths.inbox(dir), f!), t!);
    if (!lost) writeFileSync(paths.stopped(dir), "");
    finish(dir, { agent: "pi", argv: [], cwd: dir, sessionId: "s1", deadline: 0, live: true }, "", { lost, signal: lost ? null : "SIGTERM" });
    const r = readJson<Result>(paths.result(dir))!;
    assert.deepEqual([r.error, r.unread, existsSync(paths.inbox(dir))], [lost ? "lost: the wrapper died before the turn ended" : "stopped by the coordinator", ["a", "b"], false]);
  }
});

// The fake server's requests, and whether it still answers.
const requests = (log: string) => readFileSync(log, "utf8").split("\n").filter((l) => /^\["(GET|POST|DELETE)"/.test(l)).map((l) => JSON.parse(l) as string[]);
const serverUp = (dir: string) => fetch(readFileSync(join(dir, "server.txt"), "utf8").trim().split(" ").at(-1)!).then(() => true, () => false);

test("live opencode: a message posted to the turn's server is read once it leaves the server's inbox", { timeout: 30_000 }, async () => {
  const [gate, log] = [join(tempDir(), "gate"), join(tempDir(), "log")];
  const { dir, send, result } = await live("opencode", { FAKE_OC: "1", FAKE_GATE: gate, FAKE_ARGV: log }, {}, ["m1"]);
  await waitFor(() => readdirSync(paths.inbox(dir)).some((f) => f.endsWith(".read")));
  writeFileSync(gate, "");
  const r = await result();
  assert.deepEqual([r.error, r.final, r.unread, inboxFiles(dir)], [null, "done", undefined, ["read"]]);
  assert.deepEqual(requests(log).filter((q) => q[0] === "POST").map((q) => [q[1], JSON.parse(q[2]!)]), [["/api/session/s1/prompt", { text: `${MIDTURN}m1`, delivery: "steer", resume: false }]]);
  assert.match(send("late"), /is ending/);
  assert.equal(await serverUp(dir), false);
  // A missing session has nothing to clean: run must not sit out the 3 s cap (about 12 asks).
  assert.ok(requests(log).findIndex((q) => q[1] === "/run") < 5);
});

for (const fail of [0, 2]) test(`live opencode: what a killed turn left and what this run never took are deleted from the server, and its own is unread (${fail} failed GETs first)`, { timeout: 30_000 }, async () => {
  const [gate, log] = [join(tempDir(), "gate"), join(tempDir(), "log")];
  const { dir, result } = await live("opencode", { FAKE_OC: "left", FAKE_OC_FAIL: String(fail), FAKE_GATE: gate, FAKE_ARGV: log, FAKE_STDIN_IGNORE: "1" }, {}, ["m1"]);
  await waitFor(() => readdirSync(paths.inbox(dir)).some((f) => f.endsWith(".sent")));
  writeFileSync(gate, "");
  const r = await result();
  assert.deepEqual([r.error, r.unread, existsSync(join(dir, "server-done"))], [null, ["m1"], true]);
  const q = requests(log).map((x) => `${x[0]} ${x[1]}`);
  // run waits for server-ready, so a delete before it means the failed GETs did not write the marker.
  const dropped = q.indexOf("DELETE /api/session/s1/inbox/msg_0");
  assert.deepEqual([dropped > fail, dropped < q.indexOf("GET /run"), q.at(-1)], [true, true, "DELETE /api/session/s1/inbox/msg_1"]);
});

test("live opencode: the deadline kills the server with the run", { timeout: 30_000 }, async () => {
  const { dir, result } = await live("opencode", { FAKE_OC: "1", FAKE_GATE: join(tempDir(), "never") }, { deadline: Date.now() + 2000 });
  assert.equal((await result()).timedOut, true);
  assert.equal(await serverUp(dir), false);
});

test("opencode's live script refuses an empty password, and without its pp-run stops the server after the cap", { timeout: 30_000 }, async () => {
  const dir = tempDir();
  const { bin, args } = liveCommand("opencode", dir);
  const script = (password: string) => spawnSync(bin, args, { env: { ...process.env, FAKE_OC: "1", OPENCODE_SERVER_PASSWORD: password }, encoding: "utf8", timeout: 25_000 });
  const open = script("");
  assert.deepEqual([open.status !== 0, existsSync(join(dir, "server.txt"))], [true, false]);
  assert.match(open.stderr, /server would be open/);
  assert.equal(script("pw").status, 0);
  assert.deepEqual([existsSync(join(dir, "run-exit")), await serverUp(dir)], [true, false]);
});

// The fake's JSON-RPC requests (method, params) in order; the other lines are its argv.
const calls = (log: string) => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as [string, Record<string, unknown>]).filter((x) => typeof x[1] === "object");

test("live agy (ACP): config options before the prompt; a message supersedes the running prompt, is read once answered, and the last answer settles", { timeout: 30_000 }, async () => {
  const [gate, log] = [join(tempDir(), "gate"), join(tempDir(), "log")];
  const { dir, send, result } = await live("agy", { FAKE_STDIN: "agy", FAKE_GATE: gate, FAKE_ARGV: log }, { sessionId: "", config: { model: "m-low", thought_level: "high" } }, ["m1"]);
  await waitFor(() => existsSync(paths.out(dir)) && readFileSync(paths.out(dir), "utf8").includes('"id":5,"result":{"stopReason":"end_turn"}')); // the first prompt, superseded
  await new Promise((r) => setTimeout(r, 600)); // two idle waits: only the last prompt's answer settles
  assert.deepEqual(readdirSync(paths.inbox(dir)).map((f) => f.replace(/^.*\./, "")), ["sent"]);
  writeFileSync(gate, "9");
  const r = await result();
  assert.deepEqual([r.error, r.final, r.sessionId, r.unread, r.usage, inboxFiles(dir)], [null, `got ${MIDTURN}m1`, "acp-1", undefined, { input: 15, output: 2, cost: null }, ["read"]]);
  const c = calls(log);
  assert.deepEqual(c.map((x) => x[0]), ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt", "session/prompt"]);
  assert.deepEqual([c[1]![1], c[2]![1], c[3]![1]], [{ cwd: dir, mcpServers: [] }, { sessionId: "acp-1", configId: "model", value: "m-low" }, { sessionId: "acp-1", configId: "thought_level", value: "high" }]);
  assert.deepEqual([c[4]![1].prompt, c[5]![1].prompt], [[{ type: "text", text: "hi" }], [{ type: "text", text: `${MIDTURN}m1` }]]);
  assert.deepEqual(viewLines("agy", readFileSync(paths.out(dir), "utf8")), ["→ run_command sleep 1", "→ run_command sleep 1", `got ${MIDTURN.trim()}`, "m1"]);
  assert.match(send("late"), /is ending/);
});

test("live agy (ACP): a resumed turn loads its session and the replay is not the answer; a refused config option fails the turn with agy's error", { timeout: 30_000 }, async () => {
  const log = join(tempDir(), "log");
  const { dir, result } = await live("agy", { FAKE_STDIN: "agy", FAKE_ARGV: log });
  const r = await result();
  assert.deepEqual([r.error, r.final, r.sessionId], [null, "got hi", "s1"]);
  assert.deepEqual(calls(log)[1], ["session/load", { cwd: dir, mcpServers: [], sessionId: "s1" }]);
  assert.ok(!viewLines("agy", readFileSync(paths.out(dir), "utf8")).includes("old answer"));
  const refused = await (await live("agy", { FAKE_STDIN: "agy", FAKE_REFUSE: "1", FAKE_ARGV: log }, { config: { model: "x" } }, ["m1"])).result();
  assert.deepEqual([refused.error, refused.final, refused.unread], ["Unknown model ID: x", "", ["m1"]]);
  assert.equal(calls(log).filter((x) => x[0] === "session/prompt").length, 1); // only the first turn's
});
