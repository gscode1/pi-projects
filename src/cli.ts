#!/usr/bin/env node
// pi-projects init [dir] [--repo <path>] [--base <ref>] | pi-projects chat [dir] [pi args...] | pi-projects system [dir]
// Not `pp`: /opt/homebrew/bin/pp and /usr/bin/pp exist (design §8, decision 9).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DEFAULTS, isHome, loadConfig, lockHolder, paths, readJson, type Config } from "./home.ts";
import { remote } from "./rex.ts";
import { GUIDE } from "./state.ts";
import { checkPlainRef } from "./threads.ts";

const HOME_DIR = ".pp";
const EXTENSION = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./extension.ts" : "./extension.js", import.meta.url));

const agentsMd = (where: string): string => `# Project instructions

Operator-owned. The coordinator reads this file at every start.

## Project

(What this project is and who it is for.)

## Code

The code is in ${where}. Its own AGENTS.md (if any) is written for thread agents and is kept out of your prompt: read it when you write a brief or judge a report (checks, git workflow, merge rules), but do not follow its coding instructions yourself.

## Rules

- Merging a PR needs the operator's OK.
`;

// The common git dir is in the main checkout even when cwd is a linked worktree.
const gitCommonDir = (cwd: string): string | null => {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

// The common dir's parent is wrong in a submodule (<super>/.git/modules/m) and with --separate-git-dir.
export const mainCheckout = (cwd: string): string | null => {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (r.status !== 0) return null;
  const [gitDir, common, top] = r.stdout.trim().split("\n");
  if (gitDir === common) return top!;
  // A linked worktree: a submodule's common dir names its checkout in core.worktree; a --separate-git-dir one names none, so it stays unknown.
  const sub = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: common!, encoding: "utf8" });
  return sub.status === 0 ? sub.stdout.trim() : dirname(common!);
};

// The coordinator's tool allowlist; the operator edits it per project in .pp/.pi/settings.json.
// Pi cannot take patterns here, so the pp tools are named (keep in sync with extension.ts).
export const COORDINATOR_TOOLS = ["read", "bash", "edit", "write", "codemode", "pp_thread_new", "pp_send", "pp_status", "pp_read", "pp_stop", "pp_thread_close", "pp_wake"];

// `chat` turns off every extension, MCP included (no server connects), then loads pp and
// the home's coordinatorExtensions from pp.json (default codemode only), so no MCP server connects and codemode reaches no MCP tool.
export function chatArgs(extensions: string[], extra: string[]): string[] {
  return ["--no-extensions", ...[...extensions, EXTENSION].flatMap((e) => ["-e", e]), ...extra];
}

// Reporting relies on pi 1.8 hooks (agent_before_settle, design §3.2); other versions are untested, so warn but still start.
export const piVersionWarning = (version: string): string | null =>
  /^1\.8\./.test(version.trim()) ? null : `pi-projects: warning: pi ${version.trim() || "(unknown version)"} found, pi 1.8.x expected; reports may not arrive`;

// The branch origin/HEAD points to (origin/master on a master repo), else the default.
function defaultBase(repo: string): string {
  const head = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: repo, encoding: "utf8" });
  return head.status === 0 && head.stdout.trim() ? head.stdout.trim() : CONFIG_DEFAULTS.base;
}

export function init(dir: string, repo: string, given?: string): void {
  if (isHome(dir)) throw new Error(`${dir} is already a project home`);
  if (!existsSync(resolve(repo, ".git"))) throw new Error(`${repo} is not a git repository`);
  const list = listIn(gitCommonDir(resolve(repo)));
  if (!list) throw new Error(`${repo}: its git dir has no .git path component to keep the trust list in (bare-repo and --separate-git-dir layouts are not supported)`);
  const base = given ?? defaultBase(repo);
  checkPlainRef(base);
  // Fail here, not at the first thread with a raw git error.
  if (spawnSync("git", ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], { cwd: repo }).status !== 0) {
    throw new Error(`base ${base} does not exist in ${repo} (no such branch, no origin, or no commits yet); pass --base <ref> with a ref that exists, for instance --base master`);
  }
  // A home inside the repo is tracked with it, so pp.json must not hold a path that only exists on this machine.
  const inRepo = !relative(resolve(repo), resolve(dir)).startsWith("..");
  mkdirSync(resolve(dir, "memory"), { recursive: true });
  writeFileSync(paths.config(dir), JSON.stringify({ repo: inRepo ? relative(resolve(dir), resolve(repo)) : resolve(repo), base, cap: CONFIG_DEFAULTS.cap, timeout: CONFIG_DEFAULTS.timeout, agentArgs: {}, coordinatorExtensions: CONFIG_DEFAULTS.coordinatorExtensions }, null, 2) + "\n");
  // An allow-list: git tracks only what the operator writes. What the coordinator writes (NOW.md, memory) and machine state stay local.
  for (const [name, body] of [["AGENTS.md", agentsMd(inRepo ? "the repo that contains this folder" : resolve(repo))], ["MEMORY.md", "# Memory\n\nOne line per lasting fact; details in memory/<topic>.md.\n"], [".gitignore", "# Git tracks only the files listed here; the rest of this folder stays on this machine.\n# To commit memory too, add the lines: !MEMORY.md  !memory/  !memory/**\n# To keep everything private, make `*` the only line.\n*\n!.gitignore\n!pp.json\n!AGENTS.md\n!SYSTEM.md\n!.pi/\n!.pi/settings.json\n"]] as const) {
    if (!existsSync(resolve(dir, name))) writeFileSync(resolve(dir, name), body);
  }
  // Project settings apply only to the coordinator (cwd = home); thread agents run in their own worktrees.
  const settings = resolve(dir, ".pi", "settings.json");
  if (!existsSync(settings)) {
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ hideThinkingBlock: true, defaultTools: COORDINATOR_TOOLS }, null, 2) + "\n");
  }
  appendFileSync(list, `${trustLine(dir)}\n`);
}

// pp.json can run commands (setup), and a clone brings a tracked .pp. So `chat` uses only a home that
// `init` listed on this machine, in the code repo's git dir (a clone can never contain it). The list holds
// the home's own path, so the copy of .pp in every thread worktree is not a home, and a hash of its
// pp.json, so a pp.json changed later (a pull, a merged PR) must be trusted again. Old path-only lines never match.
// repo comes from the untrusted pp.json and could name a fake bare repo planted in the clone, so the git dir must
// have a path component .git (<repo>/.git, .git/modules/<sub>): git never checks out a file or folder of that name.
const listIn = (common: string | null): string | null => (common && realpathSync(common).split(sep).includes(".git") ? join(common, "pp-homes") : null);
export const trustList = (dir: string): string | null => {
  const repo = readJson<Partial<Config>>(paths.config(dir))?.repo;
  return listIn(typeof repo === "string" ? gitCommonDir(resolve(dir, repo)) : null);
};

// A moved repo would otherwise read as "not trusted", and trust would then fail without naming the cause.
const checkRepo = (dir: string): void => {
  const repo = readJson<Partial<Config>>(paths.config(dir))?.repo;
  if (typeof repo === "string" && !existsSync(resolve(dir, repo))) throw new Error(`${dir}: the repo path in pp.json (${repo}) was not found; fix "repo" in pp.json`);
};

export const trustLine = (dir: string): string => `${createHash("sha256").update(readFileSync(paths.config(dir))).digest("hex")} ${realpathSync(dir)}`;

export function isTrustedHome(dir: string): boolean {
  const list = trustList(dir);
  return isHome(dir) && !!list && existsSync(list) && readFileSync(list, "utf8").split("\n").includes(trustLine(dir));
}

export function checkHome(dir: string): void {
  if (!isHome(dir)) throw new Error(`${dir} has no pp.json; run pi-projects init first`);
  checkRepo(dir);
  if (!isTrustedHome(dir)) throw new Error(`${dir} was not created by pi-projects init on this machine, or its pp.json changed since; check its pp.json, then trust it: echo '${trustLine(dir)}' >> '${trustList(dir) ?? "<repo>/.git/pp-homes"}'`);
}

// The home to chat in: the given dir, the cwd (or a folder of it) if that is a trusted home, else <repo>/.pp.
// A thread worktree has its own copy of a tracked .pp: it is not trusted, so the main checkout's wins.
export function findHome(cwd: string, dir?: string): string {
  if (dir) return resolve(cwd, dir);
  for (let d = cwd; ; d = dirname(d)) {
    if (isTrustedHome(d)) return d;
    if (d === dirname(d)) break;
  }
  const main = mainCheckout(cwd);
  return main ? join(main, HOME_DIR) : cwd;
}

// Writes the built-in guide for the operator to edit; never overwrites (design §3.2).
export function writeSystem(dir: string): string {
  if (!isHome(dir)) throw new Error(`${dir} has no pp.json; run pi-projects init first`);
  const file = paths.system(dir);
  if (existsSync(file)) throw new Error(`${file} already exists; edit it, or delete it to get the built-in guide back`);
  writeFileSync(file, GUIDE);
  return file;
}

const USAGE = "usage: pi-projects init [dir] [--repo <path>] [--base <ref>]   (in a repo: creates <repo>/.pp)\n       pi-projects chat [dir] [pi args...]\n       pi-projects trust [dir]   (prints pp.json and trusts it on this machine)\n       pi-projects system [dir]   (writes the built-in guide to <home>/SYSTEM.md to edit; it replaces the guide)\n       pi-projects --version | -v";

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v") { // ../ reaches package.json from both src/ and dist/
    console.log(readJson<{ version: string }>(fileURLToPath(new URL("../package.json", import.meta.url)))!.version);
  } else if (cmd === "init") {
    const bad = rest.find((a, i) => a.startsWith("-") && !["--repo", "--base"].includes(a) && !["--repo", "--base"].includes(rest[i - 1] ?? ""));
    if (bad) throw new Error(`unknown option ${bad}\n${USAGE}`);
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
    if (other) throw new Error(`a coordinator (pid ${other}) already runs ${dir} (lock file ${paths.lock(dir)})`);
    const warning = piVersionWarning(spawnSync("pi", ["--version"], { encoding: "utf8" }).stdout ?? "");
    if (warning) console.error(warning);
    const child = spawn("pi", chatArgs(loadConfig(dir).coordinatorExtensions, rest), { cwd: dir, stdio: "inherit" });
    child.on("error", (e) => {
      console.error(`pi-projects: cannot run pi: ${e.message}`);
      process.exit(1);
    });
    child.on("exit", (code) => process.exit(code ?? 1));
  } else if (cmd === "trust") { // the same line the refusal asks the operator to paste
    const dir = findHome(process.cwd(), rest[0]);
    if (!isHome(dir)) throw new Error(`${dir} has no pp.json; run pi-projects init first`);
    checkRepo(dir);
    const list = trustList(dir);
    if (!list) throw new Error(`${dir}: cannot find the code repo's git dir to keep the trust list in`);
    console.log(readFileSync(paths.config(dir), "utf8").trimEnd());
    if (!isTrustedHome(dir)) appendFileSync(list, `${trustLine(dir)}\n`);
    console.log(`trusted ${dir}`);
  } else if (cmd === "system") {
    console.log(`wrote ${writeSystem(findHome(process.cwd(), rest[0]))}; it replaces the built-in guide in the next prompt`);
  } else if (cmd === "remote") { // Rex mode: run on a host by the coordinator's machine (design §3.6)
    remote(rest).catch((e: Error) => {
      console.error(`pi-projects: ${e.message}`);
      process.exit(1);
    });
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
