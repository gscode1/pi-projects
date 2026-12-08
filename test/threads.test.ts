import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findThread, paths, readJson, writeJson, type Config, type PidFile, type Result, type RunSpec, type ThreadRef } from "../src/home.ts";
import { isPidAlive, processStart } from "@gscode1/agent-adapters/proc";
import { closeThread, newThread, queueMessage, startTurn, stopThread, sweepLost, threadStatus, briefPrompt } from "../src/threads.ts";
import { claimNew } from "../src/reports.ts";
import { fakeAgentsOnPath, fixture, tempDir, waitFor, withEnv } from "./helpers.ts";

fakeAgentsOnPath();

function project(cap = 3): { home: string; cfg: Config } {
  const repo = join(tempDir(), "code");
  mkdirSync(repo);
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  g("add", "-A");
  g("commit", "-qm", "init");
  const home = tempDir();
  const cfg: Config = { repo, base: "main", cap, timeout: 1, agentArgs: {}, coordinatorExtensions: ["builtin:codemode"] };
  writeJson(paths.config(home), cfg);
  return { home, cfg };
}

const result = async (ref: ThreadRef, turn: number): Promise<Result> => {
  const file = paths.result(paths.turn(ref.dir, turn));
  await waitFor(() => existsSync(file), 20_000);
  return readJson<Result>(file)!;
};

test("a thread's model and thinking are stored and reach the agent's argv on every turn", async () => {
  const { home, cfg } = project();
  const argvLog = join(tempDir(), "argv");
  const env = { FAKE_FIXTURE: fixture("pi-ok"), FAKE_ARGV: argvLog };
  const { ref, turn } = await withEnv(env, () => newThread(home, cfg, { title: "t", agent: "pi", brief: "b", model: "m1", thinking: "high", worktree: false }));
  await result(ref, turn);
  assert.equal(ref.meta.thinking, "high");
  assert.equal(readJson<{ thinking?: string }>(paths.meta(ref.dir))?.thinking, "high");
  await withEnv(env, () => startTurn(home, cfg, findThread(home, ref.meta.id)!, "next"));
  await result(ref, 2);
  const runs = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.equal(runs.length, 2);
  for (const argv of runs) {
    assert.equal(argv[argv.indexOf("--thinking") + 1], "high");
    assert.equal(argv[argv.indexOf("--model") + 1], "m1");
  }
});

test("startTurn with model or thinking switches pi, claude and opencode and resumes the same session", async () => {
  const { home, cfg } = project(9);
  const cases = [
    { agent: "pi", ok: "pi-ok", resume: "--session-id", want: ["--model", "m2", "--thinking", "high"] },
    { agent: "claude", ok: "claude-ok", resume: "--resume", want: ["--model", "m2", "--effort", "high"] },
    { agent: "opencode", ok: "", resume: "--session", want: ["--model", "m2#high"] },
  ] as const;
  for (const { agent, ok, resume, want } of cases) {
    const argvLog = join(tempDir(), "argv");
    const withArgs = { ...cfg, agentArgs: { [agent]: ["--keep", "me"] } };
    await withEnv({ ...(ok ? { FAKE_FIXTURE: fixture(ok) } : { FAKE_OC: "1" }), FAKE_ARGV: argvLog }, async () => { // opencode: live
      const { ref } = await newThread(home, withArgs, { title: agent, agent, brief: "b", model: "m1", thinking: "low" });
      await result(ref, 1);
      const sessionId = findThread(home, ref.meta.id)!.meta.sessionId;
      if (agent === "claude") { // claude resumes only a session whose file it finds
        mkdirSync(join(process.env.CLAUDE_CONFIG_DIR!, "projects", "p"), { recursive: true });
        writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "projects", "p", `${sessionId}.jsonl`), "");
      }
      startTurn(home, withArgs, findThread(home, ref.meta.id)!, "harder", { model: "m2", thinking: "high" });
      await result(ref, 2);
      startTurn(home, withArgs, findThread(home, ref.meta.id)!, "more"); // the switch stays
      await result(ref, 3);
      const runs = readFileSync(argvLog, "utf8").split("\n").filter((l) => l.includes('"--model"')).map((l) => (JSON.parse(l) as string[]).join(" "));
      assert.equal(runs.length, 3);
      for (const argv of runs.slice(1)) for (const part of [want.join(" "), `${resume} ${sessionId}`, "--keep me"]) assert.ok(argv.includes(part), `${agent}: ${part} not in ${argv}`);
      const { model, thinking } = findThread(home, ref.meta.id)!.meta;
      assert.deepEqual([model, thinking], ["m2", "high"]);
      // Each report names what its turn ran with, not what the thread has by now.
      assert.match(claimNew(home).map((r) => r.text).join("\n"), new RegExp(`turn 1 finished \\(${agent} m1/low, [\\s\\S]*turn 2 finished \\(${agent} m2/high, `));
    });
  }
});

test("startTurn with model or thinking switches agy through ACP config options, not argv, and the switch stays", async () => {
  const { home, cfg } = project();
  const argvLog = join(tempDir(), "argv");
  const withArgs = { ...cfg, agentArgs: { agy: ["--keep", "me"] } };
  await withEnv({ FAKE_STDIN: "agy", FAKE_ARGV: argvLog }, async () => {
    const { ref } = await newThread(home, withArgs, { title: "a", agent: "agy", brief: "b", model: "m1", thinking: "low" });
    await result(ref, 1);
    startTurn(home, withArgs, findThread(home, ref.meta.id)!, "harder", { model: "m2", thinking: "high" });
    await result(ref, 2);
    startTurn(home, withArgs, findThread(home, ref.meta.id)!, "more"); // the switch stays
    await result(ref, 3);
    const lines = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown[]);
    const argv = lines.find((x) => x[0] === "acp") as string[]; // agy's own argv, once per turn
    assert.deepEqual([argv.includes("--keep"), argv.includes("--model"), argv.includes("--effort")], [true, false, false]);
    const configs = lines.filter((x) => x[0] === "session/set_config_option").map((x) => {
      const p = x[1] as { configId: string; value: string };
      return [p.configId, p.value];
    });
    assert.deepEqual(configs, [["model", "m1"], ["thought_level", "low"], ["model", "m2"], ["thought_level", "high"], ["model", "m2"], ["thought_level", "high"]]);
    const { model, thinking } = findThread(home, ref.meta.id)!.meta;
    assert.deepEqual([model, thinking], ["m2", "high"]);
    assert.match(claimNew(home).map((r) => r.text).join("\n"), new RegExp(`turn 1 finished \\(agy m1/low, [\\s\\S]*turn 2 finished \\(agy m2/high, `));
  });
});

test("a bad model or thinking switch is refused: no turn, and the thread keeps its own", () => {
  const { home, cfg } = project();
  const dir = join(paths.threads(home), "t1-x");
  mkdirSync(dir, { recursive: true });
  const send = (agent: "pi" | "opencode" | "codex", opts: { model?: string; thinking?: string }) => {
    writeJson(paths.meta(dir), { id: "t1", title: "x", agent, sessionId: "s", state: "open", created: "" });
    return () => startTurn(home, cfg, findThread(home, "t1")!, "m", opts);
  };
  for (const thinking of ["max", ""]) assert.throws(send("pi", { model: "m", thinking }), /is not valid; use low, medium, high/);
  for (const model of ["", " ", "--yolo", "a\0", "a\x1b[31m"]) assert.throws(send("pi", { model }), /is not a model name/);
  assert.throws(send("opencode", { thinking: "high" }), /send model too/);
  assert.throws(send("codex", { model: "m" }), /codex thread yet/);
  assert.deepEqual([existsSync(paths.turns(dir)), findThread(home, "t1")!.meta.model], [false, undefined]);
});

test("a new thread with a model that is not a model name is refused before anything is made", async () => {
  const { home, cfg } = project();
  await assert.rejects(newThread(home, cfg, { title: "x", agent: "codex", brief: "b", model: "--extension=/tmp/x.ts" }), /is not a model name/);
  assert.equal(existsSync(paths.threads(home)), false);
});

test("a new thread gets a worktree, runs setup there and resumes its session", async () => {
  const { home, cfg } = project();
  const argvLog = join(tempDir(), "argv");
  const { ref, turn } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok"), FAKE_ARGV: argvLog }, () =>
    newThread(home, { ...cfg, setup: "echo ready > setup.txt" }, { title: "Fix the Login bug!", agent: "pi", brief: "Done means: tests pass." }));
  assert.equal(ref.meta.id, "t1");
  assert.equal(ref.meta.branch, "pp/t1-fix-the-login-bug");
  assert.equal((await result(ref, turn)).final, "PELICAN-7");
  assert.equal(readFileSync(join(ref.meta.worktree!, "setup.txt"), "utf8"), "ready\n");
  const two = await withEnv({ FAKE_FIXTURE: fixture("pi-ok"), FAKE_ARGV: argvLog }, () => startTurn(home, cfg, ref, "next"));
  assert.equal(two, 2);
  await result(ref, 2);
  const runs = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.equal(runs.length, 2);
  for (const argv of runs) assert.equal(argv[argv.indexOf("--session-id") + 1], ref.meta.sessionId);
  assert.deepEqual([1, 2].map((n) => readJson<{ resume?: boolean }>(paths.run(paths.turn(ref.dir, n)))!.resume), [undefined, true]);
  const prompt = (n: number) => readFileSync(paths.prompt(paths.turn(ref.dir, n)), "utf8"); // a live pi turn gets it on stdin
  assert.match(prompt(2), /^next\n\nEnd with a short report: at most 15 lines/);
  assert.match(prompt(1), /thread t1[\s\S]*Done means: tests pass\./);
  await assert.rejects(() => newThread(home, cfg, { title: "x", agent: "pi", brief: "b", base: "--upload-pack=touch /tmp/x" }), /not a plain ref name/);
});

test("one running turn per thread, the cap, and stop", async () => {
  const { home, cfg } = project(1);
  const { ref } = await withEnv({ FAKE_SLEEP_MS: "60000" }, () => newThread(home, cfg, { title: "slow", agent: "claude", brief: "b", worktree: false }));
  assert.equal(ref.meta.worktree, undefined);
  assert.throws(() => startTurn(home, cfg, ref, "again"), /already has a running turn/);
  const { ref: idle } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, { ...cfg, cap: 2 }, { title: "idle", agent: "pi", brief: "b", worktree: false }));
  await result(idle, 1);
  assert.throws(() => startTurn(home, cfg, idle, "x"), /cap of 1/);
  await assert.rejects(() => newThread(home, cfg, { title: "other", agent: "pi", brief: "b" }), /cap of 1/);
  assert.ok(!existsSync(join(home, "threads", ".ids", "3")), "refused before it claims an id or adds a worktree");
  await waitFor(() => existsSync(paths.pid(paths.turn(ref.dir, 1))));
  await waitFor(() => readJson<PidFile>(paths.pid(paths.turn(ref.dir, 1)))?.agent !== undefined);
  assert.match(await stopThread(ref), /stopped/);
  assert.equal((await result(ref, 1)).error, "stopped by the coordinator");
  assert.equal(threadStatus(ref).state, "done");
});

test("close removes only a clean worktree and keeps the branch", async () => {
  const { home, cfg } = project();
  const env = { FAKE_FIXTURE: fixture("pi-ok") };
  const a = await withEnv(env, () => newThread(home, cfg, { title: "clean", agent: "pi", brief: "b" }));
  const b = await withEnv(env, () => newThread(home, cfg, { title: "dirty", agent: "pi", brief: "b" }));
  await result(a.ref, 1);
  await result(b.ref, 1);
  writeFileSync(join(b.ref.meta.worktree!, "wip.txt"), "x");
  assert.match(await closeThread(a.ref), /removed, branch pp\/t1-clean kept/);
  assert.match(await closeThread(b.ref), /kept, it has uncommitted changes/);
  // A commit on a detached HEAD is on no branch: removing the worktree would leave it to git gc.
  const d = await withEnv(env, () => newThread(home, cfg, { title: "detached", agent: "pi", brief: "b" }));
  await result(d.ref, 1);
  execFileSync("git", ["checkout", "-q", "--detach"], { cwd: d.ref.meta.worktree! });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "lost?"], { cwd: d.ref.meta.worktree! });
  assert.match(await closeThread(d.ref), /kept, it has a detached HEAD/);
  assert.equal(existsSync(a.ref.meta.worktree!), false);
  assert.equal(existsSync(b.ref.meta.worktree!), true);
  execFileSync("git", ["rev-parse", "--verify", "pp/t1-clean"], { cwd: cfg.repo, stdio: "ignore" });
  assert.equal(findThread(home, "t1")?.meta.state, "closed");
  assert.throws(() => startTurn(home, cfg, findThread(home, "t1")!, "x"), /closed/);
  // A pp_send in parallel with the close must not start a turn in a worktree being removed.
  const c = await withEnv(env, () => newThread(home, cfg, { title: "race", agent: "pi", brief: "b" }));
  await result(c.ref, 1);
  const closing = closeThread(findThread(home, "t4")!);
  assert.throws(() => startTurn(home, cfg, findThread(home, "t4")!, "x"), /closed/);
  assert.match(await closing, /removed/);
});

test("the sweep writes a lost result, and kills an orphaned agent at its deadline", async () => {
  const { home, cfg } = project();
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "a", agent: "pi", brief: "b", worktree: false }));
  await result(ref, 1);
  const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  // Spawned by the test itself, not via a short-lived middle process: no reparenting window in which the pid can look dead.
  const orphanProc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  orphanProc.unref();
  const orphan = String(orphanProc.pid);
  try {
    // Turn 3: wrapper and agent gone, output on disk. Turn 2 in a second thread: agent outlived its wrapper.
    const fake = (r: ThreadRef, n: number, agent: number, deadline: number, agentStart = processStart(agent)) => {
      const dir = paths.turn(r.dir, n);
      mkdirSync(dir, { recursive: true });
      writeJson(paths.run(dir), { agent: "pi", argv: [], cwd: dir, sessionId: r.meta.sessionId, deadline, graceMs: 200 });
      writeJson(paths.pid(dir), { wrapper: Number(dead), wrapperStart: null, agent, agentStart });
      return dir;
    };
    // Without a recorded start time the pid may be a stranger's: neither stop nor the sweep may kill it.
    const unproven = fake(ref, 2, Number(orphan), Date.now() + 60_000, null);
    assert.match(await stopThread(ref), /not stopped/);
    await sweepLost(home, Date.now() + 120_000);
    assert.match(readJson<Result>(paths.result(unproven))!.error ?? "", /not killed/);
    assert.equal(isPidAlive(Number(orphan)), true);
    const lostDir = fake(ref, 3, Number(dead), Date.now() + 60_000);
    copyFileSync(fixture("pi-killed"), paths.out(lostDir));
    const other = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "b", agent: "pi", brief: "b", worktree: false }));
    await result(other.ref, 1);
    const orphanDir = fake(other.ref, 2, Number(orphan), Date.now() + 60_000);
    assert.equal(isPidAlive(Number(orphan)), true, "the orphan is up before the first sweep");
    assert.deepEqual(await sweepLost(home), [lostDir], "an orphan before its deadline still counts as running");
    const lost = readJson<Result>(paths.result(lostDir))!;
    assert.equal(lost.lost, true);
    assert.match(lost.error ?? "", /^lost/);
    assert.deepEqual(await sweepLost(home, Date.now() + 120_000), [orphanDir]);
    assert.equal(readJson<Result>(paths.result(orphanDir))!.timedOut, true);
    assert.match(readJson<Result>(paths.result(orphanDir))!.error ?? "", /^deadline reached/);
    await waitFor(() => !isPidAlive(Number(orphan)));
  } finally {
    try { process.kill(Number(orphan), "SIGKILL"); } catch {} // the sweep should have, but never leak it
  }
});

test("the sweep also covers an older lost turn under a newer one, and a turn with no run.json", async () => {
  const { home, cfg } = project();
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "a", agent: "pi", brief: "b", worktree: false }));
  await result(ref, 1);
  const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  const turn2 = paths.turn(ref.dir, 2);
  mkdirSync(turn2);
  writeJson(paths.run(turn2), { agent: "pi", argv: [], cwd: turn2, sessionId: ref.meta.sessionId, deadline: Date.now() + 60_000 });
  writeJson(paths.pid(turn2), { wrapper: Number(dead), wrapperStart: null, agent: null, agentStart: null });
  const turn3 = paths.turn(ref.dir, 3); // never got a run.json
  mkdirSync(turn3);
  utimesSync(turn3, 1, 1);
  // pi restarts; the coordinator sends before the first sweep.
  const n = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => startTurn(home, cfg, ref, "again"));
  assert.equal(n, 4);
  await result(ref, 4);
  const swept = await sweepLost(home, Date.now() + 60_000);
  assert.deepEqual(swept.sort(), [turn2, turn3]);
  assert.equal(readJson<Result>(paths.result(turn2))!.lost, true);
  assert.equal(readJson<Result>(paths.result(turn3))!.lost, true);
});

test("a thread id claimed by another pi instance is skipped", async () => {
  const { home, cfg } = project();
  // Another instance has claimed t1 but not yet written its thread dir.
  mkdirSync(join(home, "threads", ".ids"), { recursive: true });
  writeFileSync(join(home, "threads", ".ids", "1"), "");
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "x", agent: "pi", brief: "b", worktree: false }));
  assert.equal(ref.meta.id, "t2");
});

test("a report carries the git facts and the check the wrapper saw, not the agent's claim", { timeout: 60_000 }, async () => {
  const { home, cfg } = project();
  const remote = join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  // setup stands in for the agent's work: one commit, one file left uncommitted.
  const setup = "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m work && echo x > dirty.txt";
  const c = { ...cfg, setup, check: "echo checking; exit 3" };
  const { ref, turn } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, c, { title: "f", agent: "pi", brief: "b" }));
  const r = await result(ref, turn);
  assert.equal(r.git, "1 commit on main, 1 uncommitted file, not pushed");
  assert.deepEqual(r.check, { exit: 3, tail: "checking" });
  assert.match(claimNew(home)[0]!.text, /^t1 turn 1 finished \(exit 0, .*\)\.\nSeen by pi-projects: 1 commit on main, 1 uncommitted file, not pushed; check FAILED \(exit 3\):\n  \| checking\nPELICAN-7$/);
  for (const args of [["remote", "add", "origin", remote], ["push", "-q", "-u", "origin", "HEAD"]]) execFileSync("git", args, { cwd: ref.meta.worktree! });
  const two = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => startTurn(home, { ...c, check: "exit 0" }, ref, "next"));
  assert.equal((await result(ref, two)).git, "1 commit on main, 1 uncommitted file, pushed");
  assert.match(claimNew(home)[0]!.text, /\nSeen by pi-projects: 1 commit on main, 1 uncommitted file, pushed; check passed\nPELICAN-7$/);
  const three = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => startTurn(home, { ...c, check: "sleep 30" }, ref, "again", { timeout: 0.03 }));
  assert.equal((await result(ref, three)).check?.exit, null);
  assert.match(claimNew(home)[0]!.text, /check FAILED \(killed at the deadline\)/);
  // A research thread has no worktree: no facts and no check.
  const { ref: research, turn: t } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, c, { title: "r", agent: "pi", brief: "b", worktree: false }));
  const rr = await result(research, t);
  assert.ok(rr.git === undefined && rr.check === undefined);
});

test("a failed setup is reported as such and rerun on the next turn", async () => {
  const { home, cfg } = project();
  const flag = join(tempDir(), "ok");
  const setup = `test -e ${flag}`;
  const { ref, turn } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, { ...cfg, setup }, { title: "s", agent: "pi", brief: "b" }));
  assert.match((await result(ref, turn)).error ?? "", /setup failed/);
  writeFileSync(flag, "");
  writeFileSync(paths.out(paths.turn(ref.dir, turn)), "sh: setup output, not a session\n");
  const n = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => startTurn(home, { ...cfg, setup }, ref, "again"));
  assert.equal((await result(ref, n)).error, null);
  // The failed setup never started the agent, so this turn opens its session and gets the brief.
  assert.match(readFileSync(paths.prompt(paths.turn(ref.dir, n)), "utf8"), /thread t1[\s\S]*Brief:\nb\n\nThe coordinator adds:\nagain$/);
  assert.ok(existsSync(join(ref.dir, "setup-done")));
});

test("a first turn that printed JSON but never reached the model leaves the brief for the next turn (#313)", async () => {
  const { home, cfg } = project();
  const brief = /Brief:\nb\n\nThe coordinator adds:\nagain$/;
  // pi's session header and a refused model; agy's ACP answers and a refused set_config_option.
  for (const [agent, env] of [["pi", { FAKE_FIXTURE: fixture("pi-model-error"), FAKE_EXIT: "1" }], ["agy", { FAKE_STDIN: "agy", FAKE_REFUSE: "1" }]] as const) {
    const { ref, turn } = await withEnv(env, () => newThread(home, cfg, { title: agent, agent, brief: "b", model: "m1" }));
    assert.ok((await result(ref, turn)).error);
    const n = await withEnv({ FAKE_FIXTURE: fixture("pi-ok"), FAKE_STDIN: agent === "agy" ? "agy" : "" }, () => startTurn(home, cfg, findThread(home, ref.meta.id)!, "again"));
    assert.match(readFileSync(paths.prompt(paths.turn(ref.dir, n)), "utf8"), brief, agent);
    assert.equal(readJson<RunSpec>(paths.run(paths.turn(ref.dir, n)))!.resume, undefined, agent);
    await result(ref, n);
  }
});

test("a thread whose first turn cannot start leaves no dir, worktree or branch", async () => {
  const { home, cfg } = project();
  // agentArgs missing makes startTurn throw after the worktree exists.
  await assert.rejects(newThread(home, { ...cfg, agentArgs: undefined } as unknown as Config, { title: "x", agent: "pi", brief: "b" }));
  assert.deepEqual(readdirSync(paths.threads(home)).filter((f) => f !== ".ids"), []);
  assert.equal(execFileSync("git", ["branch", "--list", "pp/*"], { cwd: cfg.repo, encoding: "utf8" }).trim(), "");
  assert.equal(execFileSync("git", ["worktree", "list"], { cwd: cfg.repo, encoding: "utf8" }).trim().split("\n").length, 1);
});

test("startTurn refuses a NUL byte and leaves no turn dir behind when it fails; a print turn takes a 120 kB message on stdin", async () => {
  const { home, cfg } = project();
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("codex-ok") }, () => newThread(home, cfg, { title: "x", agent: "codex", brief: "b" }));
  await result(ref, 1);
  assert.throws(() => startTurn(home, cfg, ref, "a\0b"), /NUL byte/);
  assert.throws(() => startTurn(home, { ...cfg, agentArgs: undefined } as unknown as Config, ref, "again")); // fails after mkdir
  assert.deepEqual(readdirSync(paths.turns(ref.dir)), ["1"]);
  assert.equal(threadStatus(ref).state, "done");
  const big = "é".repeat(60_000); // E2BIG as one argv entry on Linux
  await withEnv({ FAKE_FIXTURE: fixture("codex-ok") }, () => startTurn(home, cfg, ref, big));
  assert.ok(readJson<RunSpec>(paths.run(paths.turn(ref.dir, 2)))!.stdin!.startsWith(big));
  assert.equal((await result(ref, 2)).error, null);
});

test("a live turn takes a 120 kB message over stdin; pp_send to a running turn queues or refuses with the reason", async () => {
  const { home, cfg } = project();
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "x", agent: "pi", brief: "b", worktree: false }));
  await result(ref, 1);
  const big = "é".repeat(60_000);
  assert.equal(startTurn(home, cfg, ref, big), 2);
  const dir = paths.turn(ref.dir, 2);
  assert.deepEqual([readJson<{ live?: boolean }>(paths.run(dir))?.live, existsSync(paths.inbox(dir))], [true, true]);
  await result(ref, 2);
  assert.throws(() => queueMessage(ref, 2, "a", { timeout: 5 }), /timeout only applies to a new turn/);
  assert.throws(() => queueMessage(ref, 2, "a\0b"), /NUL byte/);
  writeJson(paths.run(dir), { ...readJson<object>(paths.run(dir)), live: undefined }); // a turn from before the upgrade
  assert.throws(() => queueMessage(ref, 2, "a"), /^Error: t1 already has a running turn \(2\); this turn started without a message channel\. Wait for its report, or pp_stop it and pp_send after\.$/);
  assert.throws(() => queueMessage({ ...ref, meta: { ...ref.meta, agent: "codex" } }, 2, "a"), /codex exec has no input channel/);
});

test("live opencode: a thread starts and resumes its ses_ session on a private server; its prompt stays in argv", { timeout: 30_000 }, async () => {
  const { home, cfg } = project();
  const argvLog = join(tempDir(), "argv");
  const env = { FAKE_OC: "1", FAKE_ARGV: argvLog };
  const { ref } = await withEnv(env, () => newThread(home, cfg, { title: "o", agent: "opencode", brief: "b" }));
  assert.equal((await result(ref, 1)).final, "done");
  await withEnv(env, () => startTurn(home, cfg, findThread(home, ref.meta.id)!, "next"));
  assert.equal((await result(ref, 2)).error, null);
  const runs = readFileSync(argvLog, "utf8").split("\n").filter((l) => l.startsWith('["run"')).map((l) => JSON.parse(l) as string[]);
  assert.deepEqual(runs.map((a) => [a[1], a[a.indexOf("--session") + 1], a.includes("--standalone")]), [["--server", ref.meta.sessionId, false], ["--server", ref.meta.sessionId, false]]);
  assert.match(ref.meta.sessionId, /^ses_[0-9a-f]{32}$/);
  assert.throws(() => startTurn(home, cfg, findThread(home, ref.meta.id)!, "é".repeat(60_000)), /over the limit/);
});

test("a bad turn dir does not stop the sweep of the others and is reported", async () => {
  const { home, cfg } = project();
  const bad = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "bad", agent: "pi", brief: "b", worktree: false }));
  await result(bad.ref, 1);
  const badDir = paths.turn(bad.ref.dir, 2);
  mkdirSync(badDir);
  writeJson(paths.run(badDir), { agent: "bogus", argv: [], cwd: badDir, sessionId: "x", deadline: 0 });
  utimesSync(badDir, 1, 1);
  const good = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "good", agent: "pi", brief: "b", worktree: false }));
  await result(good.ref, 1);
  const goodDir = paths.turn(good.ref.dir, 2);
  mkdirSync(goodDir);
  utimesSync(goodDir, 1, 1);
  const errors: string[] = [];
  assert.deepEqual(await sweepLost(home, Date.now(), (dir) => errors.push(dir)), [goodDir]);
  assert.deepEqual(errors, [badDir]);
});

test("a new thread's branch does not track the base, so a plain push targets its own branch", async () => {
  const { home, cfg } = project();
  const { ref } = await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, cfg, { title: "t", agent: "pi", brief: "b" }));
  const out = spawnSync("git", ["config", "--get", `branch.${ref.meta.branch}.merge`], { cwd: cfg.repo, encoding: "utf8" });
  assert.equal(out.stdout, "");
  assert.equal(readJson<{ base?: string }>(paths.meta(ref.dir))?.base, "main"); // /pp view and a host relaunch use it, not pp.json base
  assert.match(briefPrompt(ref.meta, "b"), /git push -u origin HEAD/);
  assert.match(briefPrompt(ref.meta, "b"), /do not edit or commit it/);
});

test("a failed thread creation keeps a branch that already existed", async () => {
  const { home, cfg } = project();
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: cfg.repo, encoding: "utf8" });
  g("branch", "pp/t1-t");
  g("checkout", "-q", "pp/t1-t");
  writeFileSync(join(cfg.repo, "work.txt"), "w\n");
  g("add", "-A");
  g("commit", "-qm", "work");
  const tip = g("rev-parse", "pp/t1-t");
  g("checkout", "-q", "main");
  await assert.rejects(newThread(home, cfg, { title: "t", agent: "pi", brief: "b" }), /worktree add failed/);
  assert.equal(g("rev-parse", "pp/t1-t"), tip);
});

test("agy: research threads are refused; a live turn runs agy acp with config options, keeps the session id when killed and loads it on turn 2", async () => {
  const { home, cfg } = project();
  const argvLog = join(tempDir(), "argv");
  await assert.rejects(() => newThread(home, cfg, { title: "r", agent: "agy", brief: "b", worktree: false }), /use pi or claude/);
  await assert.rejects(() => newThread(home, cfg, { title: "r", agent: "opencode", brief: "b", worktree: false }), /^Error: opencode has no switch/);
  await assert.rejects(() => newThread(home, cfg, { title: "r", agent: "codex", brief: "b", worktree: false }), /^Error: codex has no switch/);
  const acfg = { ...cfg, agentArgs: { agy: ["--settings", '{"permissions":{"deny":[]}}', "--effort", "low"] } };
  const { ref } = await withEnv({ FAKE_STDIN: "agy", FAKE_GATE: join(tempDir(), "never"), FAKE_ARGV: argvLog }, async () => {
    const t = await newThread(home, acfg, { title: "a", agent: "agy", brief: "b", model: "m" });
    await waitFor(() => existsSync(argvLog) && readFileSync(argvLog, "utf8").includes("session/prompt"));
    await stopThread(t.ref);
    return t;
  });
  const spec = readJson<{ argv: string[]; config: Record<string, string> }>(paths.run(paths.turn(ref.dir, 1)))!;
  assert.deepEqual([spec.argv, spec.config], [["agy", "acp", "--dangerously-skip-permissions"], { model: "m", thought_level: "low" }]);
  assert.equal((await result(ref, 1)).sessionId, "acp-1");
  assert.equal(readJson<{ sessionId: string }>(paths.meta(ref.dir))?.sessionId, "acp-1");
  await withEnv({ FAKE_STDIN: "agy", FAKE_ARGV: argvLog }, () => startTurn(home, acfg, findThread(home, "t1")!, "next"));
  assert.match((await result(ref, 2)).final, /^got next\n\nEnd with a short report/);
  const loads = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown[]).filter((x) => x[0] === "session/load" || x[0] === "session/new");
  assert.deepEqual(loads.map((x) => [x[0], (x[1] as { sessionId?: string }).sessionId]), [["session/new", undefined], ["session/load", "acp-1"]]);
});
