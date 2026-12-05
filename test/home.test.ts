import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, mark, readJson, writeOnce } from "../src/home.ts";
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
  writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", cap: 2 }));
  assert.deepEqual(loadConfig(dir), { repo: "/r", base: "origin/main", cap: 2, timeout: 60, agentArgs: {}, coordinatorExtensions: ["builtin:codemode"] });
});

test("loadConfig rejects values that would break turns", () => {
  const dir = tempDir();
  for (const bad of [{ timeout: null }, { timeout: -1 }, { timeout: 1e304 }, { timeout: "5" }, { cap: 1.5 }, { agentArgs: null }]) {
    writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", ...bad }));
    assert.throws(() => loadConfig(dir), /must be/, JSON.stringify(bad));
  }
  writeFileSync(join(dir, "pp.json"), JSON.stringify({ repo: "/r", cap: 0 }));
  assert.equal(loadConfig(dir).cap, 0);
});
