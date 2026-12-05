// GitHub PR and CI state for the footer (design §3.2). Best effort: any failure means "show nothing".
import { execFile } from "node:child_process";

export type Mark = "red" | "yellow" | "green" | "";
export interface Pr { number: number; state: string; isDraft: boolean; headRefName: string; statusCheckRollup?: Check[] | null }
interface Check { status?: string; conclusion?: string; state?: string }

const BAD = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"];

// Check runs carry status+conclusion; commit status contexts carry only state.
export function mark(checks: Check[] | null | undefined): Mark {
  if (!checks?.length) return "";
  if (checks.some((c) => BAD.includes(c.conclusion ?? "") || BAD.includes(c.state ?? ""))) return "red";
  if (checks.some((c) => (c.status !== undefined && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED")) return "yellow";
  return "green";
}

// PRs whose head branch is in `branches`, oldest first. gh already lists each branch's PRs newest first.
export function matchAll(prs: Pr[], branches: string[]): Pr[] {
  return prs.filter((p) => branches.includes(p.headRefName)).sort((x, y) => x.number - y.number);
}

// Branches ever checked out in this worktree: all worktrees share refs, but each has its own HEAD reflog.
// Workers push under other names than meta.branch (AGENTS.md: <issue>-<slug>), so the fallback is only a seed.
export function worktreeBranches(worktree: string, fallback: string): Promise<string[]> {
  return new Promise((resolve) => execFile("git", ["-C", worktree, "reflog", "--format=%gs"], { timeout: 5000 }, (err, out) => {
    const names = new Set([fallback]);
    for (const m of err ? [] : out.matchAll(/^checkout: moving from (\S+) to (\S+)$/gm)) { names.add(m[1]!); names.add(m[2]!); }
    resolve([...names]);
  }));
}

export function listPrs(repo: string): Promise<Pr[]> {
  if (process.env.PP_NO_GH) return Promise.reject(new Error("gh disabled")); // tests must not reach the network
  const args = ["pr", "list", "--state", "all", "--limit", "50", "--json", "number,headRefName,state,isDraft,statusCheckRollup"];
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd: repo, timeout: 15_000, maxBuffer: 16 << 20, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (err, out) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(out) as Pr[]); } catch (e) { reject(e); }
    });
  });
}
