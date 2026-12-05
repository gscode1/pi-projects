# pi-projects

Projects for coding agents, in a terminal: one long-running [pi](https://pi.dev) coordinator chat per project that delegates goals to worker agents (pi, Claude Code, and later others), each in its own git worktree, and reports back when they finish.

- No daemon, no database: a pi extension plus plain files.
- Each worker turn is one headless run that resumes the agent's own session.
- Built to be used from a terminal multiplexer such as Rex, on desktop or phone.

Status: v1, early. See [docs/design.md](docs/design.md).

## Use

Needs Node 24+, pi 1.8.0 and, for claude workers, Claude Code, each logged in.

```sh
npm install && npm run build
cd ~/code/myapp
node <pi-projects>/dist/cli.js init                              # creates the project home in .pp (untracked)
node <pi-projects>/dist/cli.js chat --model <provider/model>     # the coordinator (pi args pass through)
```

For a project spanning several repos, give `init` a folder and `--repo` for the main one. The project home holds `pp.json` (`repo`, `base`, `setup`, `cap`, `timeout` in minutes, `agentArgs`), `AGENTS.md` (your instructions), `.pi/settings.json` (hides thinking blocks and lists the coordinator's allowed tools; edit it to change them; `chat` also loads no extensions except pp, codemode and pi-reactions), `MEMORY.md`, `NOW.md` and `threads/`. Watch a worker live with `tail -f threads/<thread>/turns/<n>/out.jsonl`.

The previous, much larger attempt lives at [gscode1/pi-projects-old](https://github.com/gscode1/pi-projects-old).

License: MIT.
