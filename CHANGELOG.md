# Changelog

## [0.10.0] - 2026-12-08

Rex hosts on 0.9.x keep working with a 0.10.0 coordinator; their reports gain the git facts and the check once the host is updated too. Restart running coordinators (`pi-projects chat`) to get the new prompt and guide. A `MEMORY.md` over 3,000 characters gets pruned by the coordinator on its next run.

### Features

- Each worktree turn's report says what pi-projects saw, not only what the agent claims: commits on the base, uncommitted files, pushed or not, and the result of an optional `pp.json` `check` command (e.g. `npm test`) run in the worktree after the turn.
- The coordinator sees `MEMORY.md` in its prompt (up to 3,000 characters), so lasting facts survive `/new` and compaction, and its guide says when to add a line. A longer `MEMORY.md` is cut with a notice asking the coordinator to prune it and move details to `memory/<topic>.md`.

## [0.9.1] - 2026-12-08

### Fixes

- The "newer version available" notice says `pi update npm:@gscode1/pi-projects` when pi-projects was installed with `pi install`, instead of `npm i -g`, which would add a second copy.
- README: installed with `pi install`, pi-projects needs a link to put the `pi-projects` command on your `PATH`; the Install section now shows it.

## [0.9.0] - 2026-12-08

The agent CLIs run through `@gscode1/agent-adapters` 0.3.4. Hosts on 0.8.0 keep working with a 0.9.0 coordinator (the Rex host ops are unchanged); update them for the turn fixes on the host.

### Features

- The coordinator warns when pi's auto-compaction would fire far too late (above 400k tokens) or on every check, when it is off, when the model is virtual, and when a `compaction.modelOverrides` key matches no model. It checks at session start and on a model switch.

### Fixes

- agy live: a second text-only prompt in the same agy process no longer returns both answers joined (agent-adapters 0.3.4).
- A pi, codex or opencode turn that fails with an empty error message is now reported as failed, not finished (agent-adapters 0.3.4).
- Live opencode: an attached `-ma/b` in `agentArgs` is dropped like `-m a/b` when the thread sets a model, and a dropped flag's value is never read as a flag.
- claude turns keep the Bedrock, Vertex and client-certificate variables (`CLAUDE_CODE_SKIP_*_AUTH`, `CLAUDE_CODE_CLIENT_*`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`) (agent-adapters 0.3.4).
- A thread whose first turn failed before the model saw the brief (no login, a refused model, agy's ACP setup) gets the brief again on its next turn. Before, any JSON line in an earlier turn's output counted as a started session, so the next turn sent only the coordinator's message (#313).
- A report that pi's compaction summarised out of the context before the run settled is now marked handled, and its thread still gets the "no next step" nudge. Before, it stayed open for the whole session and was reported again after a restart.
- `pp_thread_new` refuses a model that starts with "-" or holds a control character, as `pp_send` already did; before, it reached the agent's command line as an option.
- `/new`, `/reload`, `/resume` and fork keep the coordinator lock, as the design says; before, a `pi-projects chat` started in that moment could take the home.
- `pi-projects init` refuses the repo itself as the home folder; before, it wrote a `pp.json` that `chat` then refused.
- `pp_thread_close` keeps a worktree whose HEAD is detached (also mid-rebase) and says so; before, it removed it and left commits made there on no branch.

## [0.8.0] - 2026-12-08

Update pi-projects on your hosts together with the coordinator: the Rex host op is renamed (`launch` → `launch2`), so a host and a coordinator of different versions refuse each other's turn starts instead of running an agent without its prompt. A 0.7.0 host's refusal reads `host <h> runs an older pi-projects (before 0.8.0); update it on the host`.

### Changes

- The agent CLIs are driven through the shared package [`@gscode1/agent-adapters`](https://github.com/gscode1/agent-adapters) 0.3.3 (pinned): command lines, output parsing, outcome, the child environment and the process-tree kill. pi-projects keeps its own permissions, live opencode and the ACP client.
- Print turns (host threads, codex) take the prompt on stdin, so the 120,000-byte message limit now applies only to local opencode threads.
- A turn that finished its answer before the deadline kill is reported as finished, not as "deadline reached".
- A finished turn that pp stopped after its answer, because the agent stayed (a claude background task), is reported as "finished (background task stopped, …)" instead of "finished (exit 143, …)".
- A thread's `model` and `thinking` replace the same flags in `pp.json` `agentArgs` instead of being added after them, so pi and claude no longer get two `--model` flags (and pi `--thinking`, claude and agy `--effort` likewise).
- pp-host-setup skill: hosts need opencode 2.4 or newer (`opencode run --standalone`); 1.19.6 fails every turn with its usage text.
- opencode: a turn counts as finished only when opencode exited 0 or when its wrapper died and nobody saw the exit (a killed run can contain a finished step); a step cut off by the output limit is an error ("response truncated"), another unexpected finish reason reads "the run ended with reason X", and output that ends after a tool-call step has no final event.
- agy: output tokens no longer add the thinking tokens a second time (print mode and ACP), so agy token counts drop. Any agy status other than `SUCCESS` is an error. A killed agy print turn's answer is the streamed text of its last response step. Over ACP, usage is kept for an unfinished turn, and a stop for the token limit reads "response truncated: output token limit reached" (was "agy stopped: max_tokens").
- claude: an unknown-model error no longer starts with `success:`; refused tools are still added to the report.
- codex: the thread's model is passed as `-m` (was `-c model=...`).
- Usage is left empty when an agent reports none (pi, agy, opencode wrote zeros), and a cost is empty when the agent reports none.
- The agent's environment also drops codex's, agy's and `OPENCODE_TERMINAL` nesting variables. The laptop is kept awake by `caffeinate -i -w <agent pid>` beside the agent instead of running the agent under `caffeinate -i`.

## [0.7.0] - 2026-12-07

After an upgrade, restart every running coordinator, and update pi-projects on your hosts too.

### Features

- `pp_send` reaches a running local opencode turn, which now runs against its own private `opencode serve`: the message is queued and read before the agent's next step, and the turn's report names messages not confirmed read.
- `pp_send` reaches a running local agy turn, which now runs over ACP (`agy acp`): the message is read after the running command, with the caveat that under ACP agy ignores every MCP deny ([agy #1966](https://github.com/google-antigravity/antigravity-cli/issues/1966)), so local agy threads can reach the MCP servers configured in agy, while host agy turns keep the deny. codex and host threads, and turns started by an older version, still refuse while running.
- `pp_send` takes optional `model` and `thinking`: the thread's next turn runs on them with its session and context kept, and so do later turns. Refused while a turn runs, and for codex threads.
- A turn's report names the agent, model and thinking it ran with, when a model or thinking is set.

## [0.6.0] - 2026-12-07

After an upgrade, restart every running coordinator, and update pi-projects on your hosts too.

### Features

- `pp_send` reaches a running local pi or claude turn: the message is queued and read before the agent's next step, and `/pp view` shows it as `› coordinator: …`. The turn's report names messages not confirmed read, so they can be sent again. codex, agy, opencode and host threads, and turns started by an older version, still refuse while running.
- The 120,000-byte message limit no longer applies to local pi and claude threads; their prompt now goes over stdin.
- Each thread row below the editor ends with the thread's tokens so far (`812k tok`). They are left out when the row would not fit the terminal.
- The line that marks a run started by a thread report reads `── message from thread: <title> · <time>` instead of `── report · <title> · <time>`.

### Fixes

- Repo hooks and project settings are off in thread turns: pi gets `--no-approve` (project-local pi files are ignored) and claude gets `disableAllHooks` (all hooks, your own included).
- A pid that cannot be verified as the thread's agent is never killed: `pp_stop`, or the lost-turn report after the deadline, says so instead.
- A pi follow-up turn that finds no session to resume is reported as failed (`lost context`) instead of passing as a normal answer from an empty session.

### Development

- Doc-only pull requests skip the CI test matrix.

## [0.5.2] - 2026-12-07

- A failed update check, or a reply without a version, is retried after an hour instead of a day and no longer removes a notice already shown.
- The update notice now reads `pi-projects <version> available, update it: npm i -g @gscode1/pi-projects`, in colour, after any other status text.
- `/pp changelog` lists the releases newer than the running version. When the update check knows a newer release, it reads that release's changelog from GitHub, so you can decide before upgrading; offline or on a failure it shows the installed file and the link.
- `/pp help` (or `/pp ?`) lists the subcommands and viewer keys; an unknown word shows it. `/pp status` shows the thread lines and the running and installed versions without a model call. `/pp view <path>` tries the project home, then the `pp.json` repo; `/pp view <id>` opens that thread's files. Dead ends name the next step (`pp: not active: <reason>`, no thread, no changed files). Viewer keys: `[` `]` previous/next turn, `b` brief, `g`/`G` and Home/End. Completions insert `t3`, and add status, help, the home's notes and the last five closed threads.

## [0.5.1] - 2026-12-07

- The coordinator can no longer block the chat in a bash call: bash calls are killed after 60 s, and `gh … --watch` and `gh run watch` are refused with a hint to run the non-waiting form or give the command to `pp_wake` as `command`. The guide now says what counts as long (CI checks, workflow runs, builds, installs, test suites, deploys, releases) and to hand such waits to `pp_wake` with `command`. A legitimate coordinator command that takes over 60 s is killed on purpose: that work belongs to a thread.

## [0.5.0] - 2026-12-07

- After an upgrade, restart every running coordinator; `/reload` is not enough. A coordinator running an older build than the one installed now says so in the status line and tells the model to ask for a restart. The pp tools reject unknown arguments instead of ignoring them.
- The status line says when npm has a newer pi-projects (one request at start, then at most daily; off with `PI_OFFLINE` or `PI_SKIP_VERSION_CHECK`).
- One bad file no longer kills or blinds the coordinator: an `out.jsonl` line that is `null` no longer crashes the viewer; a `meta.json` without a string `id` is skipped (a missing title or wake note no longer drops the guide), and an unreadable `meta.json` shows in the status line instead of hiding the thread; errors while claiming reports show in the status line; the lock is never "held by me" after losing every round to racers; a wake whose time cannot be parsed is due instead of never.
- `pi-projects init` refuses a repo whose git dir has no `.git` path component (bare repo with worktrees, `--separate-git-dir`) before writing anything, and refuses unknown options (`--base=dev`, `--help`) with the usage text. The lock refusal names `coordinator.lock`; a `pp.json` whose repo path is gone says so instead of "not trusted". `pp.json` needs a string `setup` and `base` and a non-empty `repo` (it stops loading until fixed).
- Footer thread rows are tidier: `Fix hunt 4 · claude opus/medium · running 1m · #271`. Ages are short (`1m`, `2h`, `3d`, also in the viewer header), the PR number carries the CI colour instead of a dot, the title is bold without colour and a running turn is blue, so yellow only means CI running.
- A message over 120,000 bytes (with the brief) is refused; it used to kill the wrapper on Linux. A turn that cannot start, or whose worktree is gone, reports the real cause instead of "lost".
- opencode threads start on Linux (`OPENCODE_CONFIG_DIR` is now an empty dir in the thread dir, set by the host's `pp-run`; update hosts with the coordinator). `-m`/`--model` in `agentArgs.codex` no longer overrides a thread's model. A command wake whose background child keeps stdout open is reported when the command exits.
- Remote hosts: a poll error shows in the status line (`pp: host h1: …`) and in the lost verdict; an unreachable host no longer holds the tools up with a pull per turn; `remote launch` gets 150 s; a launch whose call ended unknown and that failed on the host is reported lost after about 10 min of failed pulls instead of deadline + 15 min. A host `repo` that is not absolute or `~/` is refused (pp.json stops loading until fixed), and so is a host thread whose base is a local branch (use `origin/main`).
- Size budget raised.

## [0.4.0]

- A running coordinator pauses (pp tools refuse, no polling) when `pp.json` changes after it was trusted; the coordinator is told never to trust it itself.
- `pi-projects init` refuses a base that is not a plain branch or ref name.
- A thread keeps its own base (`meta.json`), used by `/pp view` and a host relaunch.
- Every finished turn is reported, even when a `result.json` or marker is bad; an empty or malformed `result.json` is reported as failed.
- A pi answer that was aborted or cut off at the token limit is a failed turn; claude error results carry their reasons.
- A stop or deadline is reported as the turn's cause, not the agent's kill error.
- The brief is sent again when no earlier turn started the agent; `setup` runs in a subshell, so a `cd` cannot move the agent.
- A report dropped from pi's queue (Esc) is resent.
- `pp_status` lists every open thread; a command wake says "has not reported" only when it fires before the command ends; a command wake is limited to 24 days.
- Remote hosts: a turn gets the lost verdict after its host leaves `pp.json`; `pp_stop` settles a turn the host never received.
- Fixes: trust list only in a real `.git` dir, main checkout found in submodules and separate-git-dir repos, viewer no longer crashes on an unreadable file, PR polling stops only when `gh` is missing.
- Many more tests; flaky tests made deterministic. Size budget raised.

## [0.3.2]

- Claude Code threads may use Read, Grep and Glob outside their working directory.
- `pp_wake` takes an optional `command`: it runs in the background and wakes the coordinator when it exits.
- Coordinator guide: no bash call longer than about 20 s; use a background wake instead.

## [0.3.1]

- Fix `pi-projects` failing right after a global install: the CLI no longer imports `@earendil-works/pi-tui`.
- CI packs the package and runs the CLI from a global install as a smoke test.

## [0.3.0]

- A failed turn says why: the reason is in `result.error` and the wrapper's output is kept in `wrapper.log`.
- A thread report keeps its first 4000 characters.
- An untrusted `pp.json` shows a notice in the chat; `pi-projects trust` trusts it.
- The chat warns when pi is not 1.8.x.
- `pi-projects init` checks the base branch and defaults it from `origin/HEAD`.
- Fixes: flaky sweep test.
- Size budget raised.

## [0.2.0]

- opencode and Codex as thread agents, next to pi, Claude Code and agy.
- `/pp view [path]`: read a file a thread changed (picked from a list, or `f` in the thread viewer) or any path, in the viewer overlay; markdown is rendered.
- `pp-host-setup`: a coordinator skill that sets up a remote host for Rex mode step by step. The README host recipe now points to it.
- Rex mode (opt-in, not yet verified on a real host): `hosts` in `pp.json` and `pp_thread_new(host)` run a thread on a remote machine through the `rex` CLI. Without `hosts`, nothing changes and Rex is not needed.
- Thread viewer: stays under the header (thread rows hidden while open), scrolls (Up/Down, PgUp/PgDn), shows failed turns, closes with Ctrl+Q, no longer leaks its timer or runs `ps` per frame. `pp_read` of a running turn returns readable lines.
- `/pp thread` (and Ctrl+Q, Tab to cycle) watches a thread's turn live in a full-screen overlay.
- The coordinator chat marks report, wake and retry runs.
- Footer and `pp_threads` show each thread's agent, model and effort; threads without a label are named after their `agentArgs` model.
- The project home is a plain folder in the project repo, not a nested git repo; only operator-written files are tracked. A home is trusted by its path and the hash of its `pp.json`.
- The shortest useful reply is the coordinator default.
- agy threads get no MCP by default.
- "worker" is renamed to thread or agent everywhere.
- Fixes: close/send race, late wrapper start, parse crash, lost `pp_read` label, time-zone-safe liveness, agent logins kept, `CLAUDE_CONFIG_DIR` on resume, exit code in reports.
- Tag-triggered npm publish workflow with trusted publishing and provenance.

## [0.1.0]

First public release.

- `pi-projects init` and `pi-projects chat`: a project home of plain files and one long-running pi coordinator chat.
- The `pp` pi extension: `pp_thread_new`, `pp_send`, `pp_status`, `pp_read`, `pp_stop`, `pp_thread_close` and `pp_wake`, with a poller that wakes the coordinator when a worker turn finishes or a wake is due.
- Workers: pi, Claude Code and agy, each in its own git worktree. opencode is not supported yet.
