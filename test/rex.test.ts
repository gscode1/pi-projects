import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, paths, readJson, writeJson, type Config, type PidFile, type Result, type RunSpec, type ThreadRef } from "../src/home.ts";
import { closeThread, newThread, queueMessage, startTurn, stopThread, threadStatus } from "../src/threads.ts";
import { hostErrors, launch, pollRemote, rexTimeout } from "../src/rex.ts";
import { fakeAgentsOnPath, fixture, tempDir, waitFor, withEnv } from "./helpers.ts";

fakeAgentsOnPath();
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// Host h1 is a temp dir (its $HOME) with the repo at ~/code; the turn timeout is long, so only the grace test reaches it.
function project(): { home: string; cfg: Config; host: string; mirror: (ref: ThreadRef) => string } {
  process.env.FAKE_REX_HOSTS = tempDir();
  const host = join(process.env.FAKE_REX_HOSTS, "h1");
  const repo = join(host, "code");
  mkdirSync(repo, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "init"], ["remote", "add", "origin", repo]]) execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  const home = tempDir();
  const cfg: Config = { repo: home, base: "origin/main", cap: 5, timeout: 600, agentArgs: {}, coordinatorExtensions: [], hosts: { h1: { repo: "~/code" } } };
  writeJson(paths.config(home), cfg);
  return { home, cfg, host, mirror: (ref) => join(host, ".pp-remote", basename(home), relative(home, ref.dir)) };
}

let clock = Date.now(); // each poll is 30 s later, so the per-host cadence lets it through
const result = (ref: ThreadRef, n = 1) => readJson<Result>(paths.result(paths.turn(ref.dir, n)));
async function pulled(home: string, ref: ThreadRef, n = 1): Promise<Result> {
  for (let i = 0; i < 100 && !result(ref, n); i++) await pollRemote(home, (clock += 30_000)).then(() => new Promise((r) => setTimeout(r, 100)));
  return result(ref, n)!;
}
const newOn = (home: string, cfg: Config, env: Record<string, string>, agent: "pi" | "claude" = "pi") =>
  withEnv(env, async () => (await newThread(home, cfg, { title: "r", agent, brief: "b", host: "h1" })).ref);

test("a host thread: worktree on the host, results pulled, claude resumed there, close", async () => {
  const { home, cfg, host } = project();
  const env = { FAKE_FIXTURE: fixture("claude-ok"), FAKE_ARGV: join(tempDir(), "argv") };
  const ref = await newOn(home, cfg, env, "claude");
  assert.equal(ref.meta.worktree, "~/worktrees/code-t1-r");
  assert.ok(existsSync(join(host, "worktrees", "code-t1-r", ".git")));
  assert.equal(threadStatus(ref).state, "running");
  const spec = readJson<RunSpec>(paths.run(paths.turn(ref.dir, 1)))!; // a print turn: no inbox route through Rex
  assert.deepEqual([spec.live, spec.argv.at(-2), spec.stdin?.startsWith(readFileSync(paths.prompt(paths.turn(ref.dir, 1)), "utf8")), existsSync(paths.inbox(paths.turn(ref.dir, 1)))], [undefined, "--session-id", true, false]);
  assert.throws(() => queueMessage(ref, 1, "x"), /running turn \(1\); it runs on Rex host h1\./);
  assert.equal((await pulled(home, ref)).final, "HERON-4");
  mkdirSync(join(host, ".claude", "projects", "p"), { recursive: true });
  writeFileSync(join(host, ".claude", "projects", "p", `${ref.meta.sessionId}.jsonl`), "");
  await withEnv(env, () => launch(home, ref, startTurn(home, cfg, ref, "next")));
  await pulled(home, ref, 2);
  const runs = readFileSync(env.FAKE_ARGV, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.ok(runs[0]!.includes("--session-id") && runs[1]!.includes("--resume"));
  assert.match(readFileSync(paths.prompt(paths.turn(ref.dir, 1)), "utf8"), /on host h1 in a git worktree[\s\S]*push it at the end of every turn/);
  writeFileSync(join(host, "worktrees", "code-t1-r", "wip"), "");
  assert.match(await closeThread(ref), /^t1 closed; host h1: .*uncommitted changes/);
  const clean = await newOn(home, cfg, { FAKE_FIXTURE: fixture("pi-ok") });
  await pulled(home, clean);
  assert.match(await closeThread(clean), /^t2 closed; worktree removed on h1/);
  assert.ok(!existsSync(join(host, "worktrees", "code-t2-r")));
  assert.deepEqual(readdirSync(join(host, ".blocks")), [], "no failed block left open");
});

test("a definite launch failure rolls back both sides; after a dropped connection the turn is kept and never started twice", async () => {
  const { home, cfg, host, mirror } = project();
  await assert.rejects(newThread(home, { ...cfg, hosts: { h1: { repo: "~/nope" } } }, { title: "x", agent: "pi", brief: "b", host: "h1" }), /host h1: pi-projects: no repo at .*nope on this host/);
  assert.deepEqual([readdirSync(paths.threads(home)), readdirSync(join(host, ".blocks"))], [[".ids"], []]);
  assert.ok(!existsSync(join(host, ".pp-remote", basename(home), "threads", "t1-x", "turns", "1")));
  const flaky = join(tempDir(), "flaky"); // the push is reported cut off once, then retried
  const ref = await newOn(home, cfg, { FAKE_REX_DROP: "launch2", FAKE_REX_FLAKY_CP: flaky, FAKE_FIXTURE: fixture("pi-ok") });
  assert.ok(existsSync(flaky));
  assert.equal(threadStatus(ref).state, "running");
  assert.equal((await pulled(home, ref)).final, "PELICAN-7");
  const hostOp = (dir: string, now: number, op = "launch2") => spawnSync(process.execPath, [cli, "remote", op, dir, String(now), "main"], { env: { ...process.env, HOME: host }, encoding: "utf8" });
  assert.match(hostOp(join(mirror(ref), "turns", "1"), Date.now()).stderr, /t2 turn 1 was already started/);
  assert.match(hostOp(mirror(ref), Date.now(), "launch").stderr, /unknown op launch; the host has another pi-projects version/); // an older coordinator's prompt is in argv
  mkdirSync(join(mirror(ref), "turns", "9"));
  assert.match(hostOp(join(mirror(ref), "turns", "9"), Date.now() - 120_000).stderr, /clock differs/);
  assert.ok(!existsSync(join(mirror(ref), "turns", "9")));
  writeJson(paths.config(home), { ...cfg, base: "gone" }); // the host gets the thread's own base, not pp.json's
  await withEnv({ FAKE_FIXTURE: fixture("pi-ok") }, () => newThread(home, { ...cfg, base: "gone" }, { title: "b", agent: "pi", brief: "b", host: "h1", base: "origin/main" }));
});

test("a host that runs 0.7.0 refuses launch2 with a hint to update it, and the turn is rolled back", async () => {
  const { home, cfg } = project();
  await assert.rejects(withEnv({ FAKE_REX_OLD_HOST: "1" }, () => newThread(home, cfg, { title: "x", agent: "pi", brief: "b", host: "h1" })),
    /^Error: host h1 runs an older pi-projects \(before 0\.8\.0\); update it on the host: host h1: pi-projects: no thread at \S+\/turns\/1$/);
  assert.deepEqual(readdirSync(paths.threads(home)), [".ids"]);
});

test("stop, a dead host wrapper, a host down past the grace, a hung host, and no rex call without hosts", async () => {
  const { home, cfg, host, mirror } = project();
  const slow = { FAKE_SLEEP_MS: "60000" };
  const [a, b] = [await newOn(home, cfg, slow), await newOn(home, cfg, slow)];
  const pid = (ref: ThreadRef) => readJson<PidFile>(paths.pid(join(mirror(ref), "turns", "1")));
  await waitFor(() => pid(a)?.agent !== undefined && pid(b)?.agent !== undefined);
  assert.match(await stopThread(a), /^t1 stopped on h1/);
  assert.equal((await pulled(home, a)).error, "stopped by the coordinator");
  process.kill(pid(b)!.wrapper, "SIGKILL"); // the host sweep finds it lost once its agent is gone too
  process.kill(-pid(b)!.agent!, "SIGKILL");
  assert.match((await pulled(home, b)).error ?? "", /^lost: the wrapper died/);
  const f = await newOn(home, cfg, { FAKE_FIXTURE: fixture("pi-ok") });
  await pulled(home, f);
  startTurn(home, cfg, f, "next"); // pi died before launch pushed turn 2
  utimesSync(paths.turn(f.dir, 2), new Date(), new Date(0)); // no local pid file, yet running: past the start grace
  assert.equal(threadStatus(f).state, "running");
  await assert.rejects(stopThread(f), /t3 turn 2 is not running on h1 yet; it may still be launching/);
  utimesSync(paths.run(paths.turn(f.dir, 2)), new Date(), new Date(Date.now() - 11 * 60_000));
  assert.match(await stopThread(f), /^t3 turn 2 is not running on h1/);
  assert.match(result(f, 2)!.error ?? "", /host h1 never received the turn/);
  const g = await newOn(home, cfg, { FAKE_FIXTURE: fixture("pi-ok") });
  await waitFor(() => existsSync(join(mirror(g), "turns", "1", "result.json")));
  utimesSync(paths.run(paths.turn(g.dir, 1)), new Date(), new Date(Date.now() - 11 * 60_000));
  assert.match(await stopThread(g), /^t4 turn 1 is not running on h1/);
  assert.equal(result(g)!.final, "PELICAN-7", "the host's result is pulled, not replaced by lost");
  const c = await newOn(home, cfg, { FAKE_SLEEP_MS: "1500", FAKE_FIXTURE: fixture("pi-ok") });
  const deadline = readJson<RunSpec>(paths.run(paths.turn(c.dir, 1)))!.deadline;
  await withEnv({ FAKE_REX_DOWN: "1" }, () => pollRemote(home, deadline + 14 * 60_000));
  assert.equal(result(c), null, "not lost within the grace");
  const down = join(tempDir(), "log");
  await withEnv({ FAKE_REX_DOWN: "1", FAKE_REX_LOG: down }, () => pollRemote(home, deadline + 16 * 60_000));
  assert.match(result(c)!.error ?? "", /no result from host h1 .*; last error: host h1 unreachable: Error: no Rex server/);
  assert.equal(readFileSync(down, "utf8").match(/"cp"/g)?.length, 1, "one pull after the sweep found the host unreachable");
  await waitFor(() => existsSync(join(mirror(c), "turns", "1", "result.json")));
  await pollRemote(home, (clock += 3_600_000));
  assert.match(result(c)!.error ?? "", /no result from host h1/, "a late remote result does not replace it");
  const d = await newOn(home, { ...cfg, timeout: 1200 }, slow); // not lost at the poll below
  await withEnv({ FAKE_REX_HANG: "300" }, async () => {
    let over = false;
    const hung = pollRemote(home, (clock = deadline + 17 * 60_000)).then(() => (over = true)); // past c's last poll
    await pollRemote(home, (clock += 60_000)); // the host is busy: nothing queues behind the hung call
    assert.equal(over, false);
    await hung;
  });
  await stopThread(d);
  const e = await newOn(home, cfg, { FAKE_SLEEP_MS: "1500" });
  writeJson(paths.config(home), { ...cfg, hosts: {} }); // h1 removed while e runs
  await assert.rejects(stopThread(e), /host h1 is not in pp.json hosts, so the turn cannot be stopped there/);
  await pollRemote(home, readJson<RunSpec>(paths.run(paths.turn(e.dir, 1)))!.deadline + 20 * 60_000); // past the poll after c's grace
  assert.match(result(e)!.error ?? "", /no result from host h1/);
  const [local, log] = [tempDir(), join(tempDir(), "log")];
  writeJson(paths.config(local), { ...cfg, hosts: undefined });
  await withEnv({ FAKE_REX_LOG: log }, async () => {
    const { ref } = await newThread(local, cfg, { title: "l", agent: "pi", brief: "b", worktree: false });
    await waitFor(() => threadStatus(ref).state === "done");
    await Promise.all([pollRemote(local, (clock += 60_000)), closeThread(ref)]);
  });
  assert.ok(!existsSync(log), "without hosts, rex is never called");
});

test("a launch call that ended unknown is probed after 20 failed pulls: lost when the host has no turn, stopped and then lost when it has one; a launched turn is never probed", { timeout: 60_000 }, async () => {
  const { home, cfg, host, mirror } = project();
  assert.throws(() => (writeJson(paths.config(home), { ...cfg, hosts: { h1: { repo: "code" } } }), loadConfig(home)), /"hosts.h1.repo" must be absolute or start with ~\//);
  writeJson(paths.config(home), cfg);
  await assert.rejects(newThread(home, cfg, { title: "r", agent: "pi", brief: "b", host: "h1", repo: "code" }), /repo code on host h1 must be absolute/);
  await assert.rejects(newThread(home, cfg, { title: "r", agent: "pi", brief: "b", host: "h1", base: "main" }), /use a remote branch such as origin\/main/);
  const slow = { FAKE_SLEEP_MS: "60000" };
  const [y, z] = [await newOn(home, cfg, slow), await newOn(home, cfg, slow)];
  // The local launch call gives up while the host fails and removes its turn dir (x) or starts the turn (w).
  const x = await newOn(home, { ...cfg, hosts: { h1: { repo: "~/nope" } } }, { FAKE_REX_DROP: "launch2" });
  assert.ok(!existsSync(join(mirror(x), "turns", "1")));
  const w = await newOn(home, cfg, { ...slow, FAKE_REX_DROP: "launch2" });
  await waitFor(() => [y, w].every((r) => readJson<PidFile>(paths.pid(join(mirror(r), "turns", "1")))?.agent !== undefined));
  const log = join(tempDir(), "log");
  let now = Date.now(); // well before the deadlines
  const stops = () => (existsSync(log) ? readFileSync(log, "utf8").match(/"stop"/g)?.length ?? 0 : 0);
  await withEnv({ FAKE_REX_CP_FAIL: `${basename(y.dir)}|${basename(w.dir)}`, FAKE_REX_LOG: log }, async () => {
    for (let i = 0; i < 19; i++) await pollRemote(home, (now += 30_000));
    assert.match(hostErrors.get("h1") ?? "", /^rex cp on host h1 failed/);
    assert.equal(stops(), 0, "not before 20 failed pulls");
    await pollRemote(home, (now += 30_000));
    assert.equal(stops(), 2, "x and w are probed, y and z never");
    for (let i = 0; i < 50 && !result(w); i++) await pollRemote(home, (now += 30_000)).then(() => new Promise((r) => setTimeout(r, 100)));
  });
  assert.match(result(x)!.error ?? "", /^lost: host h1 has no running turn for it; last error: rex cp on host h1 failed/);
  assert.match(result(w)!.error ?? "", /^lost: host h1 has no running turn for it since pp stopped it there; last error/);
  assert.doesNotMatch(readFileSync(log, "utf8"), new RegExp(`"stop","[^"]*(${basename(y.dir)}|${basename(z.dir)})`));
  assert.deepEqual([result(y), result(z)], [null, null], "a launched turn is left alone");
  await Promise.all([stopThread(y), stopThread(z)]);
});

test("after an unreachable sweep a finished turn is still pulled; the first failed pull ends the poll's pulls", async () => {
  const { home, cfg, mirror } = project();
  const f = await newOn(home, cfg, { FAKE_FIXTURE: fixture("pi-ok") });
  const [g, h] = [await newOn(home, cfg, { FAKE_SLEEP_MS: "60000" }), await newOn(home, cfg, { FAKE_SLEEP_MS: "60000" })];
  await waitFor(() => existsSync(join(mirror(f), "turns", "1", "result.json")));
  const log = join(tempDir(), "log");
  await withEnv({ FAKE_REX_DROP: "sweep", FAKE_REX_CP_FAIL: basename(g.dir), FAKE_REX_LOG: log }, () => pollRemote(home, Date.now())); // the shared clock is past g's and h's deadlines by now
  assert.equal(result(f)!.final, "PELICAN-7");
  assert.doesNotMatch(readFileSync(log, "utf8"), new RegExp(basename(h.dir)));
  for (const m of await Promise.all([stopThread(g), stopThread(h)])) assert.match(m, /stopped on h1/); // else they sleep on after the test
});

test("remote launch gets 150 s for the host's fetch and worktree add; other ops 60 s, cp 120 s", { timeout: 5000 }, async () => {
  const { home, cfg } = project();
  const log = join(tempDir(), "log");
  await newOn(home, cfg, { FAKE_REX_LOG: log, FAKE_FIXTURE: fixture("pi-ok") });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).map((a) => a.slice(a.indexOf("--autostart=false") + 1)).filter((a) => a[0] !== "block"); // block close has its own 60 s
  assert.deepEqual(calls.map((a) => [a.includes("launch2") ? "launch2" : a[0], rexTimeout(a)]), [["run", 60_000], ["cp", 120_000], ["launch2", 150_000]]);
});
