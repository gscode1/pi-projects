import { test } from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { ghMissing, mark, matchAll, pollPrs, worktreeBranches, type Pr } from "../src/pr.ts";
import { tempDir } from "./helpers.ts";

test("mark: failed beats pending beats passed; no checks, no dot", { timeout: 5000 }, () => {
  const ok = { status: "COMPLETED", conclusion: "SUCCESS" };
  assert.equal(mark([]), "");
  assert.equal(mark(null), "");
  assert.equal(mark([ok]), "green");
  assert.equal(mark([ok, { status: "IN_PROGRESS" }]), "yellow");
  assert.equal(mark([{ state: "PENDING" }, ok]), "yellow");
  assert.equal(mark([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "TIMED_OUT" }]), "red");
  assert.equal(mark([{ state: "ERROR" }]), "red");
  assert.equal(mark([{ status: "COMPLETED", conclusion: "STARTUP_FAILURE" }]), "red");
});

test("matchAll: every PR from the branches, oldest first", { timeout: 5000 }, () => {
  const pr = (number: number, headRefName: string): Pr => ({ number, headRefName, state: "OPEN" });
  assert.deepEqual(matchAll([pr(9, "c"), pr(8, "x"), pr(7, "b")], ["b", "c"]).map((p) => p.number), [7, 9]);
  assert.deepEqual(matchAll([pr(9, "a")], ["x"]), []);
});

test("worktreeBranches: branches checked out in the worktree plus the fallback", { timeout: 10000 }, async () => {
  const dir = tempDir();
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "c1");
  git("commit", "-q", "--allow-empty", "-m", "x");
  git("checkout", "-q", "-b", "c2");
  assert.deepEqual((await worktreeBranches(dir, "pp/t1")).sort(), ["c1", "c2", "pp/t1"]);
  assert.deepEqual(await worktreeBranches(join(dir, "missing"), "pp/t1"), ["pp/t1"]);
});

test("pollPrs: a failing repo only loses its own threads; a missing gh stops polling", { timeout: 10000 }, async () => {
  const th = (id: string, repo: string) => ({ id, repo, worktree: join(repo, "none"), branch: `pp/${id}` });
  const pr: Pr = { number: 5, headRefName: "pp/t1", state: "MERGED" };
  const seen: string[] = [];
  const list = async (repo: string, branch: string) => {
    seen.push(`${repo}:${branch}`);
    if (repo === "bad") throw new Error("no git remotes found");
    return branch === "pp/t1" ? [pr] : [];
  };
  const r = await pollPrs([th("t1", "good"), th("t2", "bad"), th("t3", "good")], list);
  assert.deepEqual([...r.found], [["t1", [{ text: "#5", mark: "merged" }]]]);
  assert.deepEqual([r.failed, r.stop], [true, false]);
  assert.equal(seen.length, 3);
  const dir = tempDir(), gone = join(dir, "gone"); // a missing gh and a missing cwd both give ENOENT with path "gh"
  const enoent = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT", path: "gh" });
  assert.deepEqual([ghMissing(enoent, dir), ghMissing(enoent, gone)], [true, false]);
  assert.equal((await pollPrs([th("t1", gone), th("t3", dir)], async (repo) => { if (repo === gone) throw enoent; return []; })).stop, false);
  assert.equal((await pollPrs([th("t1", dir)], async () => { throw enoent; })).stop, true);
});
