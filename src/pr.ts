// GitHub PR and CI state for the footer (design §3.2). Best effort: any failure means "show nothing".
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export type Mark = "red" | "yellow" | "green" | "merged" | "closed" | "";
export interface Pr { number: number; state: string; headRefName: string; statusCheckRollup?: Check[] | null }
interface Check { status?: string; conclusion?: string; state?: string }

const BAD = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];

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
// Thread agents push under other names than meta.branch (AGENTS.md: <issue>-<slug>), so the fallback is only a seed.
export function worktreeBranches(worktree: string, fallback: string): Promise<string[]> {
  return new Promise((resolve) => execFile("git", ["-C", worktree, "reflog", "--format=%gs"], { timeout: 5000 }, (err, out) => {
    const names = new Set([fallback]);
    for (const m of err ? [] : out.matchAll(/^checkout: moving from (\S+) to (\S+)$/gm)) { names.add(m[1]!); names.add(m[2]!); }
    resolve([...names]);
  }));
}

// One call per head branch: `gh pr list` without --head only returns the newest PRs, so a long-lived thread's PR would fall out.
export function listPrs(repo: string, branch: string): Promise<Pr[]> {
  if (process.env.PP_NO_GH) return Promise.reject(new Error("gh disabled")); // tests must not reach the network
  const args = ["pr", "list", "--state", "all", "--head", branch, "--json", "number,headRefName,state,statusCheckRollup"];
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd: repo, timeout: 15_000, maxBuffer: 16 << 20, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (err, out) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(out) as Pr[]); } catch (e) { reject(e); }
    });
  });
}

// A missing cwd also gives ENOENT with path "gh", so only an existing cwd means gh itself is missing.
export const ghMissing = (e: unknown, cwd: string): boolean => (e as NodeJS.ErrnoException).code === "ENOENT" && existsSync(cwd);

export interface PrDot { text: string; mark: Mark }
export interface PollThread { id: string; repo: string; worktree: string; branch: string }

// PR dots per thread id. A repo where gh fails only loses its own threads' dots; `failed` asks for an early retry.
export async function pollPrs(threads: PollThread[], list = listPrs): Promise<{ found: Map<string, PrDot[]>; failed: boolean; stop: boolean }> {
  const found = new Map<string, PrDot[]>();
  const cache = new Map<string, Pr[]>();
  let failed = false;
  for (const t of threads) {
    try {
      const prs: Pr[] = [];
      const branches = await worktreeBranches(t.worktree, t.branch);
      for (const b of branches) {
        const key = `${t.repo}\0${b}`;
        if (!cache.has(key)) cache.set(key, await list(t.repo, b));
        prs.push(...cache.get(key)!);
      }
      const all = matchAll(prs, branches);
      if (all.length) found.set(t.id, all.map((p) => ({ text: `#${p.number}`, mark: p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : mark(p.statusCheckRollup) })));
    } catch (err) {
      if (ghMissing(err, t.repo)) return { found, failed: true, stop: true };
      failed = true;
    }
  }
  return { found, failed, stop: false };
}
