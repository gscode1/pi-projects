import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths, readJson, writeJson, type AgentName, type PidFile, type Result, type RunSpec } from "../src/home.ts";
import { isPidAlive } from "../src/proc.ts";
import { finish, runTurn, spawnWrapper } from "../src/pp-run.ts";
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

test("output the adapter cannot parse still ends in a result", () => {
  const dir = tempDir();
  const spec: RunSpec = { agent: "claude", argv: [], cwd: dir, sessionId: "s1", deadline: 0 };
  writeFileSync(paths.out(dir), JSON.stringify({ type: "result", subtype: "success", result: "ok", permission_denials: [null] }) + "\n");
  finish(dir, spec, new Date().toISOString(), { exit: 0 });
  assert.match(readJson<Result>(paths.result(dir))?.error ?? "", /could not parse/);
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

test("a setup that changes directory leaves the agent in the turn's cwd", async () => {
  const { dir } = await turn("pi", {}, { setup: "mkdir sub && cd sub", argv: ["/bin/sh", "-c", ": > here"] });
  assert.ok(existsSync(join(dir, "here")));
});
