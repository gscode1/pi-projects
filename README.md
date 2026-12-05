# pi-projects

Projects for coding agents, in a terminal: one long-running [pi](https://pi.dev) coordinator chat per project that delegates goals to worker agents (pi, Claude Code, and later others), each in its own git worktree, and reports back when they finish.

- No daemon, no database: a pi extension plus plain files.
- Each worker turn is one headless run that resumes the agent's own session.
- Built to be used from a terminal multiplexer such as Rex, on desktop or phone.

Status: design only, nothing is built yet. See [docs/design.md](docs/design.md).

The previous, much larger attempt lives at [gscode1/pi-projects-old](https://github.com/gscode1/pi-projects-old).

License: MIT.
