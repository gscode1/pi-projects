import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { loadConfig, lockHolder, mark, paths, readJson, releaseLock, takeLock, writeOnce } from "../src/home.ts";
import { processStart } from "@gscode1/agent-adapters/proc";
import { tempDir } from "./helpers.ts";

test("writeOnce: the first writer wins, also when racing", async () => {
  const dir = tempDir();
  const file = join(dir, "result.json");
  const wins = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => writeOnce(file, { i }))));
  assert.equal(wins.filter(Boolean).length, 1);
  assert.equal(readJson<{ i: number }>(file)?.i, wins.indexOf(true));
});

test("mark claims a marker exactly once", () => {
  const file = join(tempDir(), "reported");
  assert.equal(mark(file), true);
  assert.equal(mark(file), false);
  assert.equal(readFileSync(file, "utf8"), "");
});

test("loadConfig fills defaults and requires repo", () => {
  const dir = tempDir();
  assert.throws(() => loadConfig(dir));
  writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "" })); // would resolve to the home itself
  assert.throws(() => loadConfig(dir), /without "repo"/);
  writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", cap: 2 }));
  assert.deepEqual(loadConfig(dir), { repo: "/r", base: "origin/main", cap: 2, timeout: 60, agentArgs: {}, coordinatorExtensions: ["builtin:codemode"] });
});

test("loadConfig rejects values that would break turns", () => {
  const dir = tempDir();
  for (const bad of [{ timeout: null }, { timeout: -1 }, { timeout: 1e304 }, { timeout: "5" }, { cap: 1.5 }, { agentArgs: null }, { base: 5 }, { setup: { cmd: "x" } }, { check: ["npm test"] }]) {
    writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", ...bad }));
    assert.throws(() => loadConfig(dir), /must be/, JSON.stringify(bad));
  }
  writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", cap: 0 }));
  assert.equal(loadConfig(dir).cap, 0);
});

test("takeLock takes over a stale lock but not a live one, and a stale takeover file does not block", () => {
  const home = tempDir();
  const lock = paths.lock(home);
  const live = { pid: process.ppid, start: processStart(process.ppid) };
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, start: null })); // no such process
  writeFileSync(`${lock}.taking`, JSON.stringify({ pid: 2 ** 22 + 2, start: null }));
  assert.equal(takeLock(home), null);
  assert.equal(lockHolder(home), process.pid);
  assert.equal(takeLock(home), null); // our own pid (/reload) is kept
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, start: null }));
  writeFileSync(`${lock}.taking`, JSON.stringify(live)); // another live starter is mid-takeover
  assert.equal(takeLock(home), process.ppid);
  writeFileSync(lock, JSON.stringify(live));
  assert.equal(takeLock(home), process.ppid);
  releaseLock(home); // another coordinator's lock stays
  assert.equal(lockHolder(home), process.ppid);
});

test("takeLock does not answer 'held by me' after losing every round to racers", { timeout: 5000 }, () => {
  const home = tempDir();
  writeFileSync(paths.lock(home), JSON.stringify({ pid: 2 ** 22 + 1, start: null })); // stale
  // Racers recreate the lock and the takeover file each time: every link finds a file there.
  const link = mock.method(fs, "linkSync", () => { throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => takeLock(home), /could not take/);
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(takeLock(home), null);
});
