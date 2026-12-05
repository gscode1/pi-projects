import { test } from "node:test";
import assert from "node:assert/strict";
import { mark, match, type Pr } from "../src/pr.ts";

test("mark: failed beats pending beats passed; no checks, no dot", { timeout: 5000 }, () => {
  const ok = { status: "COMPLETED", conclusion: "SUCCESS" };
  assert.equal(mark([]), "");
  assert.equal(mark(null), "");
  assert.equal(mark([ok]), "green");
  assert.equal(mark([ok, { status: "IN_PROGRESS" }]), "yellow");
  assert.equal(mark([{ state: "PENDING" }, ok]), "yellow");
  assert.equal(mark([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "TIMED_OUT" }]), "red");
  assert.equal(mark([{ state: "ERROR" }]), "red");
});

test("match: newest PR with the branch name wins", { timeout: 5000 }, () => {
  const pr = (number: number, headRefName: string): Pr => ({ number, headRefName, state: "OPEN", isDraft: false });
  assert.equal(match([pr(9, "a"), pr(8, "b"), pr(7, "b")], "b")?.number, 8);
  assert.equal(match([pr(9, "a")], "x"), undefined);
});
