#!/usr/bin/env node
// pi-projects init <dir> --repo <path> [--base <ref>] | pi-projects chat [dir] [pi args...]
// Not `pp`: /opt/homebrew/bin/pp and /usr/bin/pp exist (design §8, decision 9).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DEFAULTS, isHome, paths } from "./home.ts";

const EXTENSION = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./extension.ts" : "./extension.js", import.meta.url));

const AGENTS_MD = `# Project instructions

Operator-owned. The coordinator reads this file at every start.

## Project

(What this project is, who it is for, where the code lives.)

## Rules

- Merging a PR needs the operator's OK.
`;

export function init(dir: string, repo: string, base: string = CONFIG_DEFAULTS.base): void {
  if (isHome(dir)) throw new Error(`${dir} is already a project home`);
  if (!existsSync(resolve(repo, ".git"))) throw new Error(`${repo} is not a git repository`);
  mkdirSync(resolve(dir, "memory"), { recursive: true });
  writeFileSync(paths.config(dir), JSON.stringify({ repo: resolve(repo), base, cap: CONFIG_DEFAULTS.cap, timeout: CONFIG_DEFAULTS.timeout, agentArgs: {} }, null, 2) + "\n");
  for (const [name, body] of [["AGENTS.md", AGENTS_MD], ["MEMORY.md", "# Memory\n\nOne line per lasting fact; details in memory/<topic>.md.\n"], [".gitignore", "threads/*/turns/\nwakes/\n"]] as const) {
    if (!existsSync(resolve(dir, name))) writeFileSync(resolve(dir, name), body);
  }
  if (!existsSync(resolve(dir, ".git"))) spawnSync("git", ["init", "-q"], { cwd: dir });
}

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (cmd === "init") {
    const at = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    const dir = resolve(rest.find((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--")) ?? ".");
    const repo = at("--repo");
    if (!repo) throw new Error("usage: pi-projects init [dir] --repo <path> [--base origin/main]");
    init(dir, repo, at("--base"));
    console.log(`project home created at ${dir}; start it with: pi-projects chat ${dir}`);
  } else if (cmd === "chat") {
    const dir = resolve(rest[0] && !rest[0].startsWith("-") ? rest.shift()! : ".");
    if (!isHome(dir)) throw new Error(`${dir} has no pp.json; run pi-projects init first`);
    const child = spawn("pi", ["-e", EXTENSION, ...rest], { cwd: dir, stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 1));
  } else {
    console.log("usage: pi-projects init [dir] --repo <path> [--base <ref>]\n       pi-projects chat [dir] [pi args...]");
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
