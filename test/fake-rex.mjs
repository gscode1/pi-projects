#!/usr/bin/env node
// Stands in for `rex`: `-S <host>` is $FAKE_REX_HOSTS/<host>, that host's $HOME (missing: the server is down).
// `run --wait -- pi-projects ...` runs src/cli.ts there; a failed or --keep-open block stays in .blocks/ until closed.
// FAKE_REX_LOG: append argv as a JSON line. FAKE_REX_DOWN=1: no server. FAKE_REX_HANG=<ms>: hang, then
// drop. FAKE_REX_DROP=<op>: run a command with that word, then drop the connection (empty stdout, exit 4).
// FAKE_REX_FLAKY_CP=<file>: the first cp copies, then reports it was cut off (seen on a real host).
// FAKE_REX_CP_FAIL=<regex>: a cp whose source path matches it fails, as a pull of a big out.jsonl that times out.
// FAKE_REX_OLD_HOST=1: the host runs 0.7.0, whose launch2 looks for meta.json in the turn dir it is given.
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { basename, join } from "node:path";

const env = process.env;
const argv = process.argv.slice(2);
if (env.FAKE_REX_LOG) appendFileSync(env.FAKE_REX_LOG, JSON.stringify(argv) + "\n");
const home = join(env.FAKE_REX_HOSTS ?? "/nonexistent", argv[argv.indexOf("-S") + 1]);
const exit = (code, msg) => (process.stderr.write(`Error: ${msg}\n`), process.exit(code));
if (env.FAKE_REX_DOWN || !existsSync(home)) exit(4, "no Rex server is running");
if (env.FAKE_REX_HANG) await new Promise((r) => setTimeout(r, Number(env.FAKE_REX_HANG))).then(() => exit(4, "connection lost"));
const [cmd, ...rest] = argv.slice(argv.indexOf("--autostart=false") + 1);
const onHost = (p) => (p.startsWith(":/") ? p.slice(1) : join(home, p.slice(1).replace(/^~\/?/, "")));
const block = (id) => join(home, ".blocks", id.replace(":", "-"));
if (cmd === "cp") { // like rex: no parents are created; a directory that exists is merged into
  const [src, dest] = rest.slice(-2);
  const [from, to] = dest.startsWith(":") ? [src, onHost(dest)] : [onHost(src), dest];
  if (env.FAKE_REX_CP_FAIL && new RegExp(env.FAKE_REX_CP_FAIL).test(src)) exit(1, "timed out");
  if (!existsSync(from) || !existsSync(to)) exit(1, `${existsSync(from) ? dest : src} not found`);
  cpSync(from, join(to, basename(from)), { recursive: true, preserveTimestamps: true });
  if (env.FAKE_REX_FLAKY_CP && !existsSync(env.FAKE_REX_FLAKY_CP)) (appendFileSync(env.FAKE_REX_FLAKY_CP, ""), exit(1, "the copy was cut off before it finished; nothing was changed"));
} else if (cmd === "run") {
  const [prog, ...args] = rest.slice(rest.indexOf("--") + 1);
  const id = `block:${process.pid}`;
  mkdirSync(join(home, ".blocks"), { recursive: true });
  const screen = openSync(block(id), "w");
  const childEnv = { ...env, HOME: home, FAKE_REX_LOG: "", CLAUDE_CONFIG_DIR: "" }; // the host's own ~/.claude
  const cli = prog === "pi-projects" ? [new URL("../src/cli.ts", import.meta.url).pathname] : [];
  const r = env.FAKE_REX_OLD_HOST && args[1] === "launch2" ? (writeSync(screen, `pi-projects: no thread at ${args[2]}\n`), { status: 1 }) : spawnSync(cli.length ? process.execPath : prog, [...cli, ...args], { cwd: home, env: childEnv, stdio: ["ignore", screen, screen] });
  if (env.FAKE_REX_DROP && args.includes(env.FAKE_REX_DROP)) exit(4, "connection lost");
  console.log(id);
  if (r.status === 0 && !rest.includes("--keep-open")) rmSync(block(id)); // only a block that exits 0 closes itself
  process.exitCode = r.status ?? 1;
} else if (cmd === "capture") process.stdout.write(readFileSync(block(rest[rest.indexOf("-b") + 1]), "utf8"));
else if (cmd === "block") rmSync(block(rest.at(-1)));
