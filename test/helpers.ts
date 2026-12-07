import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { trustLine } from "../src/cli.ts";

process.env.PP_NO_GH = "1"; // no test may call the real gh

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pp-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Sets env vars for the duration of fn; they reach the agents and rex children it starts.
export async function withEnv<T>(env: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

export async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A temp bin dir with the fake agent as `pi`, `claude`, `agy`, `opencode` and `codex`, and the fake `rex`, put first on PATH.
export function fakeAgentsOnPath(): string {
  const bin = tempDir();
  const fake = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));
  for (const name of ["pi", "claude", "agy", "opencode", "codex"]) symlinkSync(fake, join(bin, name));
  symlinkSync(fileURLToPath(new URL("./fake-rex.mjs", import.meta.url)), join(bin, "rex"));
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  process.env.CLAUDE_CONFIG_DIR = tempDir(); // claude's session lookup must not read the real ~/.claude
  return bin;
}

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}.jsonl`, import.meta.url));

// Trust a temp home whose pp.json has `repo: home`: make it a git repo and trust it in .git/pp-homes, as init does.
export function trust(home: string): void {
  execFileSync("git", ["init", "-q"], { cwd: home });
  writeFileSync(join(home, ".git", "pp-homes"), `${trustLine(home)}\n`);
}
