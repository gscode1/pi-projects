# pi-projects

Projects for coding agents, in a terminal. You get one long-running [pi](https://pi.dev) chat per project, the *coordinator*. It hands goals to *threads*, each run by a coding *agent* (pi, Claude Code, agy, opencode or Codex) in its own git worktree, and tells you when they finish.

One entry point: you don't open a new session per feature or bug fix. Everything for the project goes through that single coordinator chat, one ongoing conversation. You say what you want; the coordinator starts a *thread* per goal, tracks its *turns*, and reports back in the same chat.

- No daemon and no database: a pi extension plus plain files in a *project home*.
- Each thread turn is one detached headless run that resumes the agent's own session and exits.
- Works in any terminal. A multiplexer such as tmux keeps the chat reachable from your phone.

![Demo: one coordinator chat starts a claude thread and an agy thread; each opens a PR and reports back](https://raw.githubusercontent.com/gscode1/pi-projects/main/docs/demo.gif)

*Two goals in one message: claude and agy work in their own worktrees and the chat stays free, `/pp` shows a thread's output while it works, the reports arrive by themselves, `/pp view` opens the files they changed. Recorded with [demo/demo.tape](https://github.com/gscode1/pi-projects/blob/main/demo/demo.tape).*

![Architecture: the coordinator chat starts threads, each run by an agent with its own git worktree](https://raw.githubusercontent.com/gscode1/pi-projects/main/docs/architecture.svg)

*How it fits together: one coordinator chat, many threads.*

Status: in use; see [CHANGELOG.md](https://github.com/gscode1/pi-projects/blob/main/CHANGELOG.md) for the current release. Design: [docs/design.md](https://github.com/gscode1/pi-projects/blob/main/docs/design.md).

## Requirements

- macOS or Linux (not Windows), Node 24.2+, git.
- [pi](https://pi.dev) 1.8.0 on your `PATH`, logged in to a model provider (`/login` in pi, or an API key). Other pi versions are untested; `pi-projects chat` warns when pi is not 1.8.x.
- For threads, the agent CLIs you want to use, each installed and logged in: `pi`, [`claude`](https://claude.com/claude-code) (Claude Code), `agy`, [`opencode`](https://opencode.ai), [`codex`](https://developers.openai.com/codex/cli) (Codex CLI).
- Optional: [`gh`](https://cli.github.com), logged in, for each thread's PR number, coloured by CI.

## Install

Pick one of the two ways. Both give you the `pi-projects` command, which `init` and `chat` need, but with `pi install` you have to link it yourself.

**npm (recommended):** one command puts `pi-projects` on your `PATH`, and the extension loads only in the coordinator, not in your other pi sessions.

```sh
npm install -g @gscode1/pi-projects
```

**pi package:** `pi install` keeps packages in pi's own folder and does not put their commands on your `PATH`, so link the command into a folder that is (here `~/.local/bin`):

```sh
pi install npm:@gscode1/pi-projects
mkdir -p ~/.local/bin
ln -s ~/.pi/agent/npm/node_modules/.bin/pi-projects ~/.local/bin/pi-projects
```

If `~/.local/bin` is not on your `PATH` yet, add it in your shell profile. The link survives `pi update`. Installed this way, the extension also loads in your other pi sessions, where it stays inert in every directory that is not a project home. `pi-projects chat` loads it itself either way.

After an upgrade, restart every running coordinator: a running pi keeps the old build, and `/reload` is not enough. The status line says so when it happens, and also when npm has a newer version; `PI_OFFLINE=1` or `PI_SKIP_VERSION_CHECK=1` turns that check off.

## Quick start

```sh
cd ~/code/myapp                                   # a git repo
pi-projects init                                  # creates the project home <repo>/.pp, a folder you can commit
pi-projects chat --model <provider>/<model>       # the coordinator; extra arguments go to pi
pi-projects system                                # optional: write the built-in guide to .pp/SYSTEM.md to edit it
```

Then tell the coordinator what you want, for example "add a --verbose flag and open a PR". It starts a thread, an agent in a new worktree on branch `pp/t<n>-<slug>`, and reports back when the turn ends. You can run `pi-projects chat` from anywhere in the repo.

Edit `.pp/AGENTS.md` first: it holds your instructions for this project and the coordinator reads it at every start. `.pp` is a plain folder in your repo. Commit it: git picks up only your rules and config (`AGENTS.md`, `SYSTEM.md`, `pp.json`, `.pi/settings.json`). The coordinator's notes (`NOW.md`, `MEMORY.md`, `memory/`) and the threads stay on your machine; `.pp/.gitignore` says how to commit memory too, or put a single `*` in it to keep the whole folder private. Local files have no backup: never run `git clean -x` in the main checkout without `-e .pp`, and add `.pp` to `.dockerignore`. On a fresh clone, or after `pp.json` changes, `pi-projects chat` asks you to trust the home first, because `pp.json` can run a setup command. Read `pp.json`, then run `pi-projects trust`.

In the coordinator chat, `/pp` shows what the threads do, read-only and without a model call; nothing reaches the coordinator's conversation:

| Command | What it shows |
|---|---|
| `/pp` or Ctrl+Q | Pick an open thread (one opens directly) and watch its running or last turn: text, tool calls and errors, updated every second |
| `/pp t3` | That thread, open or closed |
| `/pp status` | Every open thread with agent, state and next step, wakes, running turns against `cap`, running and installed versions |
| `/pp view` | The files open threads changed since `base`, as a folder tree tagged by thread (`*` = not committed yet); Enter opens one |
| `/pp view <path>` or `/pp view t3` | A file, looked up in the project home and then in the repo (`/pp view NOW.md`, `/pp view README.md`); or that thread's changed files |
| `/pp changelog` | The releases newer than the running version; when a newer one is available, read from GitHub, else from the installed `CHANGELOG.md` |
| `/pp help` | The commands and viewer keys |

In the viewer: Up/Down and PgUp/PgDn scroll, g/G (or Home/End) jump to the top or end, `[` and `]` step to the previous or next turn, `b` shows the thread's brief, `f` its changed files, Tab the next open thread, Esc closes. Markdown is rendered as in the chat. Typing `/pp ` completes thread ids, the home's notes and changed files. Threads on Rex hosts have no file tree here: their files are on the host. The raw stream is `.pp/threads/<thread>/turns/<n>/out.jsonl`.

A project over several repos, or with no code, needs a folder for its home. Give `--repo` the main repo, if any:

```sh
pi-projects init ~/projects/shop --repo ~/code/shop-api
pi-projects chat ~/projects/shop --model <provider>/<model>
```

## Configuration

`pp.json` in the project home (all keys but `repo` are optional):

| Key | Default | Meaning |
|---|---|---|
| `repo` | the repo you ran `init` in | the code repo; worktrees go in a `worktrees/` folder beside it |
| `base` | `origin/main`; `init` writes the branch `origin/HEAD` points to | the ref new worktrees branch from, a plain ref name; `init` checks it exists (`--base <ref>` overrides) |
| `setup` | none | a shell command run in each new worktree before the first agent turn, e.g. `npm ci` |
| `check` | none | a shell command run in the worktree after each agent turn, e.g. `npm test`; the report says whether it passed |
| `cap` | `3` | most thread turns running at once |
| `timeout` | `60` | minutes per turn; the coordinator can override it per turn |
| `agentArgs` | `{}` | extra flags per agent, e.g. `{ "claude": ["--model", "sonnet"] }` |
| `coordinatorExtensions` | `["builtin:codemode"]` | the extensions the coordinator's pi loads, besides pp |
| `hosts` | none | opt-in remote hosts for threads, see [Remote hosts](#remote-hosts-rex-mode) |

The home also holds `AGENTS.md` (yours), an optional `SYSTEM.md` (below), `MEMORY.md` and `memory/`, `NOW.md` (the coordinator's short list of current goals) and `threads/`. `.pi/settings.json` lists the coordinator's tools in `defaultTools`.

The coordinator runs with every other pi extension off, MCP servers included. To opt in to more, add them to `coordinatorExtensions` (for example `"builtin:mcp"`) and add the tools they register to `defaultTools`. Thread agents also run without your MCP servers and pi extensions; `agentArgs` in `pp.json` opts back in per agent. For an MCP server: pi `-e builtin:mcp --tools read,bash,edit,write,mcp__<server>__<tool>`; claude `--mcp-config <absolute file> --allowedTools mcp__<server>__<tool>`; agy a `--settings` JSON whose `permissions.deny` lists what stays blocked (for example `mcp(other/*)`), because it replaces the default `mcp(*)` deny; this holds only for agy threads on a Rex host (see below). opencode threads run without your global opencode config (plugins and MCP servers included); a repo's own `opencode.json` still applies. codex threads run without your `~/.codex/config.toml` (MCP servers and default model included); add a server back with `-c mcp_servers.<name>.command="..."`.

## Customize it

Everything is plain files, so most changes are an edit. A `pp.json` for a project that needs `npm ci`, a fixed model per agent and one MCP server for claude threads:

```json
{
  "repo": "..",
  "base": "origin/develop",
  "setup": "npm ci",
  "cap": 5,
  "timeout": 90,
  "agentArgs": {
    "pi": ["--model", "<provider>/<model>"],
    "claude": ["--model", "sonnet", "--mcp-config", "/abs/path/mcp.json", "--allowedTools", "mcp__<server>__<tool>"]
  }
}
```

Your rules go in `.pp/AGENTS.md`, which the coordinator reads at every start. Plain sentences are enough:

```md
## Rules

- Merge a PR yourself once `gh pr checks` is green, unless it touches `.pp/` or `package.json`.
- Use claude for refactors and pi with a cheap model for docs.
- Docs and test-only changes: model "low" thinking. Anything touching auth: "high".
- Brief every thread with the exact check command (`npm run check`) as "done means".
```

- **Per thread:** the coordinator picks `agent`, `model` and `thinking` (low, medium or high) for each thread, and you can ask for them in chat: "use claude with opus, high thinking". A thread's choice wins over `agentArgs`. A follow-up can change both and keep the thread's context ("send it to opus, high thinking"); codex threads cannot be changed yet.
- **A different base or repo:** a thread can take its own `repo` and `base`; a project home outside the repo, with `--repo`, can serve several repos.
- **A new agent:** its command line and output parser go in `@gscode1/agent-adapters` first; then pi-projects adds its policy args in `src/agents.ts` and its name in the `agent` choices of `pp_thread_new` (`src/extension.ts`).

## Remote hosts (Rex mode)

Optional. A thread can run on another machine reached through Rex (the `rex` CLI). Without `hosts` in `pp.json` nothing here runs and Rex is not needed. Checked on one Linux host (a container without systemd); surviving a Rex restart and use over Tailscale are not verified yet.

To set up a host, ask the coordinator ("set up the host studio for threads"). It follows the `pp-host-setup` skill, which ships with pi-projects and is the one recipe: [skills/pp-host-setup/SKILL.md](https://github.com/gscode1/pi-projects/blob/main/skills/pp-host-setup/SKILL.md). It runs each step with a check, and stops for you to approve installs and to do the logins yourself. If the coordinator does not load the skill, type `/skill:pp-host-setup studio`, or follow the file by hand. The result is a `hosts` entry in `pp.json` (`home` defaults to `~/.pp-remote/<repo name>`):

```json
{ "hosts": { "studio": { "repo": "~/code/myapp", "home": "~/.pp-remote/myapp" } } }
```

The thread's worktree is on the host, beside its repo. The agent commits and pushes there: you see its work once it is pushed. Each turn's output and result are pulled every 30 s, so reports come up to 30 s late. If the host stays unreachable until 15 minutes after a turn's deadline, the turn is reported lost. A host `repo` must be absolute or start with `~/`, and a host thread's base must be a remote branch such as `origin/main`. Closing a thread on a host that is down closes it locally and leaves its worktree there. Remote threads show `@<host>` but no PR dot.

## Limits and known gaps

- Agents run unattended with no sandbox. Claude may only edit inside its worktree. pi, agy, opencode and codex are told to stay there but are not confined; agy runs with `--dangerously-skip-permissions`, opencode with `--auto` and codex with `--dangerously-bypass-approvals-and-sandbox`. Run it on a machine and repos where that is acceptable.
- Local agy threads run through `agy acp` (so they take a mid-turn `pp_send`), which on current agy ignores the MCP deny, your `agentArgs` one included ([agy #1966](https://github.com/google-antigravity/antigravity-cli/issues/1966)), so an unattended agy thread can use every MCP server enabled in agy, deletes included, unless you turn it off with `agy mcp disable <server>`.
- `pp.json` can run commands (`setup`), so `chat` refuses a home that `init` did not create on this machine, for instance one that came with a clone. The same goes for a home whose `pp.json` changed since it was trusted (a pull, a merged PR). It prints the command that trusts the current `pp.json` once you have read it. `pi-projects trust [dir]` does the same: it prints `pp.json` and trusts it. A pi session started in such a home shows `pp: not active, pp.json is not trusted or changed; run pi-projects trust` and the extension stays off. If `pp.json` changes while the coordinator runs, its pp tools refuse and polling pauses until you trust it again. Only `pp.json` is checked: review other changes to `.pp/` in pull requests as you would review code.
- One coordinator per project home.
- Nothing polls while the coordinator's pi is not running. Finished turns wait on disk and are reported when you start `pi-projects chat` again.
- No notifications: you follow the coordinator in its terminal.
- Not supported yet: Windows, automatic session rotation (use `/new` yourself when the chat grows), cost caps.
- agy, opencode and codex cannot ignore `AGENTS.md`, so they cannot run research threads (threads without a worktree). opencode's `thinking` is a model variant (`<model>#high`), so it needs a `model`.

## Releasing

Bump `version` in `package.json` and `CHANGELOG.md` in a PR and merge it. Then push the tag `vX.Y.Z` on `main`. `.github/workflows/publish.yml` runs the checks, verifies the tag matches `version`, publishes with provenance through npm trusted publishing (no token) and creates the GitHub release. A prerelease tag such as `vX.Y.Z-rc.1` publishes under the npm dist-tag `next` (never `latest`) and makes a GitHub prerelease. Merging a PR never publishes.

## License

MIT, see [LICENSE](LICENSE).
