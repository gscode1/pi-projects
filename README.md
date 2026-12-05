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

For a project spanning several repos, give `init` a folder and `--repo` for the main one. The project home holds `pp.json` (`repo`, `base`, `setup`, `cap`, `timeout` in minutes, `agentArgs`, `coordinatorExtensions`), `AGENTS.md` (your instructions), `.pi/settings.json` (hides thinking blocks and lists the coordinator's allowed tools in `defaultTools`: read, bash, edit, write, codemode and the `pp_*` tools), `MEMORY.md`, `NOW.md` and `threads/`. The coordinator has every extension off, MCP servers included (none connect), except pp and `builtin:codemode` (the default `coordinatorExtensions` in `pp.json`). To opt in to more, add entries to it, e.g. `"builtin:mcp"` or the path of a package such as pi-reactions, and add the tools they register (`react`, `mcp__<server>__*` names) to `defaultTools` in `.pi/settings.json`. Watch a worker live with `tail -f threads/<thread>/turns/<n>/out.jsonl`.

The previous, much larger attempt lives at [gscode1/pi-projects-old](https://github.com/gscode1/pi-projects-old).

License: MIT.
<!-- test PR A, do not merge -->
