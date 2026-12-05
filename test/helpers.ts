import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after } from "node:test";

process.env.PP_NO_GH = "1"; // no test may call the real gh

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pp-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A temp bin dir with the fake agent as `pi`, `claude` and `agy`, put first on PATH.
export function fakeAgentsOnPath(): string {
  const bin = tempDir();
  const fake = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));
  for (const name of ["pi", "claude", "agy"]) symlinkSync(fake, join(bin, name));
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  return bin;
}

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}.jsonl`, import.meta.url));
