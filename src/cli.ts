#!/usr/bin/env node
// pi-projects init [dir] [--repo <path>] [--base <ref>] | pi-projects chat [dir] [pi args...] | pi-projects --version
// Not `pp`: /opt/homebrew/bin/pp and /usr/bin/pp exist (design §8, decision 9).
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DEFAULTS, isHome, loadConfig, lockHolder, paths } from "./home.ts";

const HOME_DIR = ".pp";
const EXTENSION = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./extension.ts" : "./extension.js", import.meta.url));

const agentsMd = (repo: string): string => `# Project instructions

Operator-owned. The coordinator reads this file at every start.

## Project

(What this project is and who it is for.)

## Code

The code is in ${repo}. Its own AGENTS.md (if any) is written for workers and is kept out of your prompt: read it when you brief a worker or judge a report (checks, git workflow, merge rules), but do not follow its coding instructions yourself.

## Rules

- Merging a PR needs the operator's OK.
`;

// The common git dir is in the main checkout even when cwd is a linked worktree.
export function mainCheckout(cwd: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" });
  return r.status === 0 ? dirname(r.stdout.trim()) : null;
}

// A home inside the repo (the default <repo>/.pp) stays untracked without a commit:
// info/exclude is shared by all worktrees, so .pp never reaches a worker's checkout.
function exclude(repo: string, dir: string): void {
  const rel = relative(repo, dir);
  if (!rel || rel.startsWith("..")) return;
  const file = resolve(repo, spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: repo, encoding: "utf8" }).stdout.trim());
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!text.split("\n").includes(`/${rel}/`)) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}/${rel}/\n`);
  }
}

// The coordinator's tool allowlist; the operator edits it per project in .pp/.pi/settings.json.
// Pi cannot take patterns here, so the pp tools are named (keep in sync with extension.ts).
export const COORDINATOR_TOOLS = ["read", "bash", "edit", "write", "codemode", "pp_thread_new", "pp_send", "pp_status", "pp_read", "pp_stop", "pp_thread_close", "pp_wake"];

// `chat` turns off every extension, MCP included (no server connects), then loads pp and
// the home's coordinatorExtensions from pp.json (default codemode only), so no MCP server connects and codemode reaches no MCP tool.
export function chatArgs(extensions: string[], extra: string[]): string[] {
  return ["--no-extensions", ...[...extensions, EXTENSION].flatMap((e) => ["-e", e]), ...extra];
}

export function init(dir: string, repo: string, base: string = CONFIG_DEFAULTS.base): void {
  if (isHome(dir)) throw new Error(`${dir} is already a project home`);
  if (!existsSync(resolve(repo, ".git"))) throw new Error(`${repo} is not a git repository`);
  mkdirSync(resolve(dir, "memory"), { recursive: true });
  writeFileSync(paths.config(dir), JSON.stringify({ repo: resolve(repo), base, cap: CONFIG_DEFAULTS.cap, timeout: CONFIG_DEFAULTS.timeout, agentArgs: {}, coordinatorExtensions: CONFIG_DEFAULTS.coordinatorExtensions }, null, 2) + "\n");
  for (const [name, body] of [["AGENTS.md", agentsMd(resolve(repo))], ["MEMORY.md", "# Memory\n\nOne line per lasting fact; details in memory/<topic>.md.\n"], [".gitignore", "threads/*/turns/\nthreads/*/setup-done\nthreads/.ids/\nwakes/\ncoordinator.lock*\n"]] as const) {
    if (!existsSync(resolve(dir, name))) writeFileSync(resolve(dir, name), body);
  }
  // Project settings apply only to the coordinator (cwd = home); workers run in their own worktrees.
  const settings = resolve(dir, ".pi", "settings.json");
  if (!existsSync(settings)) {
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ hideThinkingBlock: true, defaultTools: COORDINATOR_TOOLS }, null, 2) + "\n");
  }
  exclude(resolve(repo), resolve(dir));
  if (!existsSync(resolve(dir, ".git"))) spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(trustMarker(dir), "created by pi-projects init\n");
}

// pp.json can run commands (setup). A home that came with a clone must not be
// used, and a clone can never bring files inside the home's own .git.
export const trustMarker = (dir: string): string => join(dir, ".git", "pp-home");

export const isTrustedHome = (dir: string): boolean => isHome(dir) && existsSync(trustMarker(dir));

export function checkHome(dir: string): void {
  if (!isHome(dir)) throw new Error(`${dir} has no pp.json; run pi-projects init first`);
  if (!isTrustedHome(dir)) throw new Error(`${dir} was not created by pi-projects init on this machine (no ${trustMarker(dir)}); check its pp.json, then create that file to trust it`);
}

// The home to chat in: the given dir, the cwd if it is one, else <repo>/.pp.
export function findHome(cwd: string, dir?: string): string {
  if (dir) return resolve(cwd, dir);
  for (let d = cwd; ; d = dirname(d)) { // inside a home (e.g. a subfolder of .pp)
    if (isHome(d)) return d;
    if (d === dirname(d)) break;
  }
  const main = mainCheckout(cwd);
  return main ? join(main, HOME_DIR) : cwd;
}

const USAGE = "usage: pi-projects init [dir] [--repo <path>] [--base <ref>]   (in a repo: creates <repo>/.pp)\n       pi-projects chat [dir] [pi args...]\n       pi-projects --version";

// ../package.json from both src/cli.ts and dist/cli.js; npm always packs package.json.
const version = (): string => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v") {
    console.log(version());
  } else if (cmd === "init") {
    const at = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    const dirArg = rest.find((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
    const repo = at("--repo") ?? mainCheckout(process.cwd());
    if (!repo) throw new Error(`not in a git repository; ${USAGE}`);
    const dir = dirArg ? resolve(dirArg) : join(resolve(repo), HOME_DIR);
    init(dir, repo, at("--base"));
    console.log(`project home created at ${dir}; start it with: pi-projects chat${dirArg ? ` ${dir}` : " (from the repo)"}`);
  } else if (cmd === "chat") {
    // The first argument is the home only if it is one; otherwise it is a pi argument (a message, @file).
    const dir = findHome(process.cwd(), rest[0] && isHome(resolve(rest[0])) ? rest.shift() : undefined);
    checkHome(dir);
    const other = lockHolder(dir);
    if (other) throw new Error(`a coordinator (pid ${other}) already runs ${dir}`);
    const child = spawn("pi", chatArgs(loadConfig(dir).coordinatorExtensions, rest), { cwd: dir, stdio: "inherit" });
    child.on("error", (e) => {
      console.error(`pi-projects: cannot run pi: ${e.message}`);
      process.exit(1);
    });
    child.on("exit", (code) => process.exit(code ?? 1));
  } else {
    console.log(USAGE);
    process.exitCode = cmd ? 1 : 0;
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`pi-projects: ${(err as Error).message}`);
    process.exit(1);
  }
}
