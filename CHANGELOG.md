# Changelog

## [Unreleased]

- `/pp view [path]`: read a file a thread changed (picked from a list, or `f` in the thread viewer) or any path, in the viewer overlay; markdown is rendered.
- `pp-host-setup`: a coordinator skill that sets up a remote host for Rex mode step by step. The README host recipe now points to it.
- Rex mode (opt-in, not yet verified on a real host): `hosts` in `pp.json` and `pp_thread_new(host)` run a thread on a remote machine through the `rex` CLI. Without `hosts`, nothing changes and Rex is not needed.
- Thread viewer: stays under the header (thread rows hidden while open), scrolls (Up/Down, PgUp/PgDn), shows failed turns, closes with Ctrl+Q, no longer leaks its timer or runs `ps` per frame. `pp_read` of a running turn returns readable lines.

## [0.1.0]

First public release.

- `pi-projects init` and `pi-projects chat`: a project home of plain files and one long-running pi coordinator chat.
- The `pp` pi extension: `pp_thread_new`, `pp_send`, `pp_status`, `pp_read`, `pp_stop`, `pp_thread_close` and `pp_wake`, with a poller that wakes the coordinator when a worker turn finishes or a wake is due.
- Workers: pi, Claude Code and agy, each in its own git worktree. opencode is not supported yet.
