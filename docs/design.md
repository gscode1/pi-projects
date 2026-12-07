# pi-projects: design

Status: accepted 2026-12-05; built and in use for pi, claude, agy, opencode and codex agents. Rex mode (threads on remote hosts, §3.6) is opt-in and checked on one Linux host (a container without systemd). This is the one design page; decisions are listed in section 8. Drafted with Fable's review; its claims about the pi 1.8 docs, macOS `setsid`, `opencode --standalone` and `pi --session-id` were checked locally.

## 1. Goal

"Projects in Claude Desktop, for coding agents." Per project:

- the operator talks to one long-running coordinator chat in a terminal (a Rex pane, so it is reachable from the phone and from remote hosts);
- the project has its own instructions and memory as plain files;
- the coordinator delegates goals to threads, each run by a coding agent of any kind (pi, Claude Code, agy, opencode and Codex) in its own git worktree, and follows up with them;
- the coordinator is woken when a thread's turn finishes or a timer fires, and reports to the operator.

Non-goals for v1:

- multi-user;
- a GUI or web app;
- a hosted relay;
- cloud agents;
- sandboxing beyond worktrees;
- cost caps;
- guarantees enforced in code beyond those in section 4.

## 2. Why a new, small thing

- **pi-projects-old** (the first attempt, 2026-11-29..12-03): about 34k lines of non-test TypeScript, 30 tables and about 300 decisions. The weight is structural:
  - long-lived pi RPC children need a watchdog, fencing, kill trees and recovery;
  - every rule is enforced in code;
  - the design came from adversarial review.

  It is also pi-only at the transport level, and its AGENTS.md contract (projectd terms and process) does not fit this design. That is why this is a new repo, not a branch.
- **Orca** (stablyai/orca): about 4.8M lines. Its "Bots" are the product we want. The coordinator is just an agent with a long prompt; the weight is in driving interactive TUIs, federation, a hosted relay and an Electron IDE. Too big to fork. We borrow ideas and wording.
- **Rex spike 1:** panes die when the Rex server restarts and come back as fresh shells. Rex is the terminal and phone UI, but nothing may depend on a pane staying alive.
- **The key simplification** (Opus and Fable independently): a thread is a **session id plus a worktree**, not a live process. Each turn is one headless CLI run that resumes the agent's own session and exits. Nothing long-lived needs supervising.

## 3. Design

```
 Rex pane (per project)                        detached thread turns
 ┌────────────────────────────┐  pp_send      ┌───────────────────────────────┐
 │ pi 1.8 coordinator         │─────────────▶ │ pp-run wrapper (detached      │
 │  + pp extension (-e only)  │               │ process group, caffeinate,    │
 │   tools / 3-5 s poll /     │◀── followUp ──│ deadline) → agent argv        │
 │   status line              │   (batched)   │ writes threads/<t>/turns/<n>/ │
 └────────────────────────────┘               └───────────────────────────────┘
          │ edits                                        │ runs in
          ▼                                              ▼
 project home (a folder in the repo)           git worktree per thread
```

### 3.1 Coordinator

- An ordinary interactive `pi` 1.8.0 session in the project home, inside a Rex pane. `pi-projects chat` warns on stderr, and still starts, when `pi --version` is not 1.8.x; it runs `pi --no-extensions -e <each of pp.json `coordinatorExtensions`, default `builtin:codemode`> -e <extension>` there, so no MCP server connects and no other extension loads; the operator opts in by adding entries such as `builtin:mcp`; `pi-projects init` creates a project home (with `.pi/settings.json` setting `hideThinkingBlock` and the coordinator's tool allowlist `defaultTools`: read, bash, edit, write, codemode and the `pp_*` tools; coordinator only): by default `<repo>/.pp` when run inside a repo, or any folder given explicitly (multi-repo and non-code projects). `pi-projects chat` from anywhere in the repo finds `<repo>/.pp`. There is no `pp` binary: `/opt/homebrew/bin/pp` and `/usr/bin/pp` already exist.
- The extension is loaded only through `-e` and is **inert unless the cwd has `pp.json`**, so pi thread agents never get its tools or its poller. pi's nesting variables are scrubbed from the agent environment (§3.3).
- pi loads `AGENTS.md` from the project home natively (pi docs `configuration.md`), so the instructions need no injection code. pi also loads `AGENTS.md` from parent folders, such as the code repo's, which is written for thread agents; the extension drops those from the coordinator's `contextFiles` in `before_agent_start`, and the home's `AGENTS.md` points to the repo's file to read when briefing or judging (pi's startup list still shows it).
- The model is the operator's choice; default `openai-codex`, because the coordinator only briefs and summarises. Claude models only with an API key: Anthropic restricts subscription use in third-party harnesses.
- Context growth: the truth lives in files, not in the session. Every run started by the operator or an idle wake gets a "project state" prompt section rebuilt from files (§3.2); reports and nudges carry its thread lines. pi compaction stays on as the overflow net. The operator can `/new` at any time; automatic rotation is deferred (§8).

### 3.2 The `pp` pi extension (the only "app")

- **Tools:**
  - `pp_thread_new(title, agent, brief, model?, thinking?, repo?, base?, worktree=true, host?)`: creates the thread folder `threads/t<n>-<slug>/` and the worktree `<repo parent>/worktrees/<repo>-t<n>-<slug>` on branch `pp/t<n>-<slug>` (or none, for research threads, which run in the thread folder with the agent's context-file loading off: pi `--no-context-files`, claude `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, so the home's `AGENTS.md` is not their rules), and starts turn 1. Turn 1's wrapper runs the project `setup` command in the worktree before the agent, so the coordinator never waits for it and the deadline covers it. A successful setup writes `setup-done` in the thread folder; until it exists every turn reruns setup, and a turn whose setup fails ends with the error "setup failed".
  - `pp_send(thread, message, timeout?)`: starts the next turn, resuming the session. If no earlier turn's `out.jsonl` has a JSON event, the agent never started and has no session, so the message goes after the full brief prompt. It **refuses if the thread already has a running turn** or the concurrency cap is reached.
  - `pp_status([thread])`, `pp_read(thread, turn?)` (the last 4k characters; of the viewer's readable lines for a running turn), `pp_stop(thread)` (writes a `stopped` marker, then kills the turn's tree; its result says it was stopped).
  - `pp_thread_close(thread)`: marks the thread closed, drops its pending wakes, removes the worktree only if it is clean, and keeps the branch.
  - `pp_wake(at, note, thread?, command?)`: writes `wakes/<ts>.json`. The poll loop delivers it when due. With `thread`, it counts as that thread's next step. This is how "check CI in 30 min" reaches the coordinator; pi-tick jobs start separate sessions and cannot. With `command`, `/bin/sh -c` starts it in the home folder at once, in its own process group, so the coordinator never waits in a bash call; `at` becomes the latest time, at most 24 days ahead (Node's timer limit). When the command exits, the wake file is rewritten (atomically, `at` = now) with `exit <code> after <n> s` and the last 2,000 characters of output, and the poller delivers it as any wake. About 2 s before `at` the command's tree is killed and the wake says so. The rewrite is skipped if the wake file is gone (thread closed) or already claimed. The child belongs to the pi process: if pi restarts mid-wait the result is lost and the wake fires at `at` saying the command did not report. Until the rewrite the file holds `command` next to the plain note, and only that firing adds the "has not reported" line, so the state block shows a running command's wake as set, not failed.
  - **Quiet chat:** a tool renderer hides every tool call and result completely: no row, no blank line, nothing to expand (coordinator only; thread agents never load the extension).
  - No notification tool: the operator follows the coordinator in its Rex pane.
- **Skills:** the extension contributes the package's `skills/` folder through `resources_discover` while it is active, so only a coordinator sees them: pi threads run with `--no-extensions`, and claude, agy, opencode and codex do not read pi skills. They are not in `package.json` `"pi"`, which would hand them to every pi once the package is installed, worker threads included. Names start with `pp-`, because on a name clash the operator's own skills load first and win. Only rare procedures that touch the operator's machines are skills; whatever shapes every run stays in `pp_guide`. The one skill is `pp-host-setup` (§3.6).
- **Poller:**
  - Runs every 3-5 s, started in `session_start` and cleared in `session_shutdown`. After `/new` the old `pi` and `ctx` objects are stale, and a leaked timer would double-report.
  - Each poll claims new results and due wakes by creating a `reported` marker with `open(..., "wx")`, so two pi instances in one home don't both report.
  - It sends **one batched message** per poll with `pi.sendMessage(msg, { triggerTurn: true, deliverAs: "followUp" })`. That works whether the session is idle or streaming, and does not disturb the operator's typing.
  - Each result shows thread, turn, exit code or signal, duration and the agent's final message, capped at 4,000 characters, the limit the thread prompt gives; a longer one keeps its beginning, where the outcome is.
  - Reporting is at-least-once. At `session_start` the extension re-reports every claimed result and wake without a `handled` marker, so a crash or restart between claiming and handling loses nothing.
  - It skips a tick while pi is neither idle nor streaming (manual compaction): unlike `prompt()`, `sendMessage` has no guard for it.
  - The poller also detects lost turns (section 4).
  - It never awaits `sendMessage` and catches its errors: an idle `sendMessage` with `triggerTurn` waits for the whole run and can throw without `agent_settled`.
- **No silent stop** (pi 1.8 `agent_before_settle`):
  - Each report carries its result ids in `details`. In `agent_before_settle` with `outcome === "completed"`, ids present in the context and not pending are confirmed as handled by writing an empty `handled` marker next to `reported`.
  - If a handled result's thread is open with no running turn and no pending wake, the extension appends one hidden message ("t3 has no next step: send, wake, close, or tell the operator what you need") and returns `continue: true`. Once per result id (an in-memory set), so it cannot loop; whatever the coordinator then does is accepted.
  - The handler must check `outcome === "completed"` itself: pi's docs say errored runs are hard exits, but its code does not block a continuation after an error.
  - **Failed wake turns:** pi already retries transient errors (`retry.*`). If a run still settles with an error while reports are unconfirmed, the poller sends a one-line retry trigger every 5 minutes, at most 3 times, then stops and shows "t3 unreported" in the status line. The report itself is already in the session, so nothing is re-sent.
  - **Operator abort (Esc):** no retry; the operator's next message sees the report. Esc also clears pi's queue, dropping a report queued as a follow-up without a settle event, so at each idle poll the extension resends every open report whose id is in no `pp-report` entry of the session branch (`ctx.sessionManager.getBranch()`).
- **"Waiting for the operator" is derived, not declared:** an open thread with no running turn and no wake is shown as "t3 idle" in the status line. There is no park tool or thread state for it.
- **Project state:** `renderState()` builds at most 2k characters from files: `NOW.md` with its age ("NOW.md, updated 3 days ago"; clipped to 1,300 characters plus notice (1,500 hard cap); over 600 a notice says "NOW.md is N chars (limit 600): rewrite it now…" and, when clipped, how many are shown), then one line per open thread (title, done-means, running/waiting/idle/unreported, next wake), then due wakes. Closed threads are omitted; above about 15 open threads, lines shrink to id, state and next step.
  - It is set in `before_agent_start` as `systemPromptOptions.sections` (`pp_now`, `pp_threads`), so pi patches only what changed. Never `systemPrompt` or `forceSystemPrompt`.
  - Its thread lines (not `NOW.md`, which is already in the section) are also appended to every poller report and settle nudge, because pi 1.8 does not fire `before_agent_start` for follow-ups queued while streaming or for settle continuations (both go through `agent.continue()`).
  - Reports, wakes and retries are sent with `display: true`, but a message renderer (`registerMessageRenderer`) draws each as one dim line with the kind, thread titles and time (`── report · codex agent support · 08:45`; kind is report, failed, wake or retry), so a run started by a report is visibly a new run; the label is fixed in `details` at send time. Nudges stay `display: false`. The model gets the same content either way and the turn still starts (pi `sendCustomMessage`/`convertToLlm` ignore `display` and `details`).
  - It is a snapshot from run start; tool results (`pp_send`, `pp_status`) are newer, and the prompt says so.
- **UI:** one widget row per open thread (title, agent, state and turn age), refreshed by the poller with no model call. The status line is only for exceptions ("pp: poll error: …", "pp: not active, …", due or unreported wakes, bad turns) and is cleared on recovery; there is no routine "working"/"quiet" line. `hideThinkingBlock` leaves a permanent "Thinking..." label in chat; the extension sets the label to "" (`ui.setHiddenThinkingLabel`), which pi 1.8.0 renders as nothing, not even a blank line. Each thread also shows its GitHub PR number and a coloured CI dot (red failed, yellow running, green passed; merged accent, closed dim, no words), from one `gh pr list` per repo every 60 s in the background; without `gh`, a login or a GitHub remote it shows nothing. `/pp [thread [id]]` (the extension's only command, with `view` below; without an id a selector of open threads with agent and state, skipped when only one is open; `thread` may be left out or written `threads`; `getArgumentCompletions` offers the open threads' ids with their titles) watches a thread; Ctrl+Q (`registerShortcut`) is the same as `/pp`: a full-screen overlay (`ui.custom` with `overlay: true`, 100% width and height, so the chat is not visible) shows the current or last turn's `out.jsonl` as readable lines (assistant text, tool calls with their first argument, failed tools and errors, stderr) per agent format, re-read every second when the file grew (files and `ps` are read in a loader, never per frame); the header is state first (`t82 turn 3 failed: <error> · agent · title`, `running, quiet 4 min`); tool rows are one dim truncated line with a leading `cd <path> &&` dropped; the header and the hint line are background bars and every row is padded, so it never looks like the chat; the thread rows are hidden while it is open; Up/Down scroll a line, PgUp/PgDn a page, the end is followed at 0 and the view holds still while scrolled up (`holdBack`); Tab moves to the next open thread (re-read, so new threads show up); Esc or Ctrl+Q closes it, and the timer stops on any disposal (`/reload`, session switch). `/pp view [path]` shows a file in the same overlay: without a path a collapsible folder tree (`changeTree`, a pure function) of the files that open local threads changed since their base (`meta.json` `base`, else `pp.json` `base`; `git diff --name-only <merge-base>` plus untracked files; Rex threads skipped, their files are on the host), each file tagged with the threads that changed it and `*` when the change is not committed yet (`git diff HEAD` or untracked); folders start expanded, collapsed when more than 30 files changed; Up/Down move, Enter or Left/Right fold a folder, Enter on a file opens it (when several threads changed it, a selector asks whose version), Esc closes; paths are also offered as completions; `f` in the thread viewer opens the same tree for the shown thread only; a path is resolved against the project home. Markdown is rendered with pi's `Markdown` component and `getMarkdownTheme()`, other files are plain text; the view opens at the top and re-reads the file when it changes. Read-only, and nothing is sent to the conversation or its context.
- **Usage:** deferred. The turn's tokens and cost are in `result.json`; `pi.appendUsage` and project totals come later if wanted.

### 3.3 Thread turns (`pp-run`)

- **Detached:** each turn is started with Node `spawn(..., { detached: true })` plus `unref()`; macOS has no `setsid`.
  - The wrapper runs the agent in its own process group under `caffeinate -i`, so it survives the coordinator's pane, the Rex server and pi restarts, and keeps the laptop awake while working.
  - It stops it with SIGTERM, then SIGKILL, sent to every process group in the agent's descendant tree, the agent's own last. pi and claude run each Bash tool command in its own process group, so a SIGKILL to the agent's group alone orphans it (spike, issue #1).
  - A SIGKILL mid-stream leaves a valid session file (spike: three kills each); the partial reply is lost.
  - The groups are listed before SIGTERM: once the agent dies, its children belong to pid 1 and can't be found. The agent pid is in `turns/<n>/pid`, so the poller can kill a turn whose wrapper died. A process that daemonizes itself still escapes.
  - After a *normal* exit the wrapper does not kill leftovers: the groups can't be listed any more, and a snapshot taken beforehand would be code for something the thread prompt already forbids ("do not leave background tasks running"). A dev server an agent leaves behind keeps running until the operator or coordinator stops it; only the deadline and `pp_stop` kill the tree.
- **Turn allocation:** `mkdir turns/<n>` is atomic and is the lock. Two concurrent turns on one session are not refused by pi or claude: they fork it silently, and the next resume follows the last-written branch. So a turn counts as lost only when its process is gone. Tool calls can run in parallel, but the cap check, `mkdir` and spawn in `startTurn` are synchronous, so no other call can interleave there and no mutex is needed.
- **Output:** stdout and stderr go to `turns/<n>/out.jsonl`. The wrapper's own output goes to `turns/<n>/wrapper.log`. When a turn ends without a final event or setup fails, the last few non-JSON lines of `out.jsonl` (an expired login, a bad flag) are appended to `result.error`.
  - The extension writes `run.json` (agent, argv, cwd, session id, deadline) and starts `node pp-run.js <turn dir>`; the wrapper writes `pid` (its own and the agent's pid with start times).
  - On exit the wrapper writes `result.json`: exit code or signal, final message, error, session id, usage, start and end time, `timedOut`, `lost`.
  - The exit code is not enough: pi exits 0 on a model error (last assistant message has `stopReason` `"error"`, `"aborted"` or `"length"`, the last a truncated answer), and claude's `result` line can say `subtype: "success"` with `is_error: true`. A killed run has no terminal event (pi `agent_end`, claude `result`). claude's `total_cost_usd` is cumulative over the session; this turn's cost is the sum of `model_usage_since_last_result[*].costUSD`.
  - claude can emit several `result` lines in one run: a background task (`run_in_background`) keeps the process alive and adds a model turn when it ends. The last `result` can be a short follow-up, so the final message is all `result` texts joined; the cost is the sum over them. The thread prompt says not to leave background tasks running; the deadline covers the rest.
  - The write goes to a temp file and is then `link()`ed into place, so the first writer wins over the poller's lost-turn writer.
- **Timeout:** one project default (`pp.json`), with a per-send override. The deadline is stored and checked against `Date.now()` on an interval, so laptop sleep can't stretch it unnoticed.
- **Session ids**, written to `meta.json` as soon as known, so a timed-out first turn does not lose the session:

  | Agent | First turn | Later turns |
  |---|---|---|
  | pi | `pi -p --mode json --session-id <id>` (creates if missing; looked up per cwd) | same |
  | claude | `claude -p --session-id <uuid> --output-format stream-json --verbose` | `claude -p --resume <uuid>`, same cwd. Use `--resume` exactly when `~/.claude/projects/*/<uuid>.jsonl` (or `$CLAUDE_CONFIG_DIR/projects/*/<uuid>.jsonl`) exists: `--session-id` on an existing session and `--resume` on a missing one both fail |
  | agy | `agy --output-format stream-json --dangerously-skip-permissions --settings <MCP deny> -p <prompt>`; agy assigns the id: it is read from the first (`init`) event and written to `meta.json` when the turn ends, also when it was killed | same plus `--conversation <id>` (conversations persist; `-p` takes the next argument, so it goes last) |
  | opencode | `opencode run --standalone --auto --format json --session ses_<hex>` (creates if missing; ids must start with `ses`) | same |
  | codex | `codex exec --json --ignore-user-config --dangerously-bypass-approvals-and-sandbox <prompt>`; codex assigns the id: it is read from the first (`thread.started`) event and kept as for agy | `codex exec resume ... <id> <prompt>` |

- **Permissions:** thread agents run unattended inside their worktree. This is a stated policy, not a sandbox.
  - claude: `--setting-sources project,local --permission-mode dontAsk --allowedTools "Bash,Read,Grep,Glob,Edit(./**),Write(./**)" --disallowedTools Task,Agent,Monitor,CronCreate,CronDelete,ScheduleWakeup,RemoteTrigger`, prompt after `--` (the flags are variadic), stdin closed. Anything else is denied without a prompt and listed in `permission_denials`. Without the operator's user settings, whose allow list and hooks would otherwise decide what an agent may do, Edit and Write are confined to the worktree (reads are not: Bash reads anywhere anyway); login still works.
  - Thread agents run without the operator's MCP servers and pi extensions: pi `--no-extensions` (built-in MCP included), claude `--strict-mcp-config`, agy `--settings '{"permissions":{"deny":["mcp(*)"]}}'` (agy cannot skip its global servers per run, but deny rules hold under `--dangerously-skip-permissions`), opencode `OPENCODE_CONFIG_DIR=/var/empty` (drops the operator's global config, plugins and MCP servers included; logins and sessions are in its data dir). An inheriting agent could load a globally installed `pp` extension, writes shared state such as memory unattended, and can stall on MCP logins nobody answers. `agentArgs` in `pp.json` adds per-agent flags to opt back in: pi `-e builtin:mcp --tools read,bash,edit,write,mcp__<server>__<tool>,...`; claude `--mcp-config <absolute file> --allowedTools mcp__<server>__<tool>,...` (merges with the built-in list); agy its own `--settings`, which replaces the default deny, so it must deny everything the agent should not reach; opencode only through the repo's own `opencode.json`, since `agentArgs` cannot undo an environment variable; codex `--ignore-user-config` drops the operator's `config.toml` (MCP servers, default model) but keeps the login, and `agentArgs` adds servers back with `-c mcp_servers.<name>.command=...`. A thread's `model` and `thinking` (low, medium or high: pi `--thinking`, claude and agy `--effort`, opencode the model variant `--model <model>#<thinking>`, so it is dropped without a model, codex `-c model=...` and `-c model_reasoning_effort=...`) are placed after `agentArgs`; pi and claude take the last occurrence of these flags (pi's arg parser overwrites; claude checked with two `--model` flags); agy and codex `-c` are assumed to do the same, so the thread wins. codex refuses a second `-m`, so the model goes through `-c`, and `agentArgs` for codex must be valid for both `exec` and `exec resume`.
  - Bash is not confined, so staying in the worktree is still a policy.
  - The env scrub drops the nesting markers `CLAUDECODE`, `AI_AGENT`, `AGENT`, `OPENCODE`, `OPENCODE_SESSION_ID`, `PI_CODING_AGENT`, `PI_SESSION_ID`, `PI_SESSION_FILE`, `CLAUDE_CODE_*` and `PI_CODING_AGENT_*`, but keeps logins and config locations: `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_*`, `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` (their `*_FILE_DESCRIPTOR` variants are dropped).
  - agy: `--dangerously-skip-permissions`, the only unattended mode. It does not confine edits to the worktree (policy, not sandbox), and agy also reads the operator's `~/.gemini` settings. It has no switch to ignore `AGENTS.md`/`GEMINI.md`, so `agy` with `worktree: false` (a research thread) is refused. `-p` starts no daemon. Its answer is `result.response`, an error is `status: "ERROR"` (a SIGTERM kill still prints one), and usage is tokens only, no cost.
  - opencode: `--auto` approves every permission that is not denied (policy, not sandbox); `--standalone` runs a private server that ends with the run, where the shared background service would escape the kill. `OPENCODE_DISABLE_FILEWATCHER=1`: the watcher walks `/` and `$HOME` first (40 s per turn). It reads `AGENTS.md`, so research threads are refused as for agy. There is no end event: a turn has completed when a `step_finish` has a reason other than `tool-calls`, or on an `error` event. The answer is the text of the last step that has text; usage is the sum of `step_finish` tokens and cost.
  - codex: `--dangerously-bypass-approvals-and-sandbox`: its `workspace-write` sandbox blocks the network and the worktree's `.git`, which lives in the main repo, so commits and pushes would fail. Not confined (policy, not sandbox). It reads `AGENTS.md` with no per-run switch checked, so research threads are refused as for agy. The answer is the last `agent_message` item; `turn.completed` ends the turn with its usage (input includes cached tokens, output includes reasoning; no cost); `turn.failed` is an error. A failure before the turn (an unknown session id) prints only `Error: ...` on stderr and exits 1.
  - The exact flags are recorded per agent in the adapter table.
- **Code reuse from pi-tick: copy, do not import** (about 250 lines, each marked "from pi-tick"):
  - claude stream parsing, env scrub and usage;
  - agy conversation-id parsing;
  - the process-group kill;
  - `isPidAlive` plus process start time;
  - `gitEnv`/`NO_HOOKS`.

  Its adapters do the opposite of what thread agents need (no session persistence, no Bash for claude, its own cleanup of agy conversations; agy keeps them), and its runner is tied to its catalog. Extract a shared module only if a third consumer appears. pi-tick stays the operator's tool for standalone scheduled jobs.

### 3.4 Project home (no database)

```
<project-home>/                    default <repo>/.pp, a plain folder; git tracks only the operator's files
  pp.json                          { repo (".." for <repo>/.pp), base, setup, cap, timeout, agentArgs, coordinatorExtensions, hosts }
  AGENTS.md                        operator-owned instructions; pi loads it natively
  SYSTEM.md                        optional, operator-owned: replaces the built-in guide (`pp_guide`); written by `pi-projects system`
  MEMORY.md                        one line per fact; details in memory/<topic>.md
  NOW.md                           coordinator-owned: only actionable lines: goals in progress, asks not yet threads, what waits on the operator (at most 600 chars; 1,500 hard cap including notice)
  memory/
  wakes/<ts>.json                  pending wakes (local) (claimed with a reported marker)
  threads/<id>-<slug>/
    meta.json                      agent, model, thinking, repo, worktree, branch, base, host, session id, state
    brief.md                       goal and "done means"
    turns/<n>/{prompt.md,run.json,pid,out.jsonl,wrapper.log,result.json,stopped,reported,handled}
```

- Thread state comes from the files: running means a turn with no `result.json` whose pid and start time are alive; lost means no result and the process is gone.
- `<repo>/.pp` is a plain folder, not a nested repo. `init` writes `.pp/.gitignore` as an allow-list: git tracks what the operator writes (`pp.json`, `AGENTS.md`, `SYSTEM.md`, `.pi/settings.json`). What the coordinator writes (`NOW.md`, `MEMORY.md`, `memory/`) and machine state (`threads/`, `wakes/`, the lock) stay local, as does any other file in the folder; the file lists the three lines that add memory, and a lone `*` keeps the whole home private. Local files are not backed up, and `git clean -fdx` in the main checkout deletes them (`-e .pp` keeps them). For a home in the repo `init` writes `repo` as `..`, so a clone elsewhere works.
- Every thread worktree therefore holds a copy of the tracked part of `.pp` (rules and config, no memory) as of its base commit. The copy is never the home: `chat` and the extension use only a trusted home (below), and a home's trust is its own path plus its `pp.json` hash. The thread prompt tells the agent not to edit or commit that copy; the coordinator edits `.pp` in the main checkout, which stays on `main`, and the operator commits it. A research thread's folder is inside the main checkout, so its prompt forbids git commands that change it (`commit -a`, `stash`, `reset --hard`, `checkout`, `clean`).
- An explicit home folder elsewhere still allows multi-repo and non-code projects (`repo` stays absolute).
- `pp.json` can run commands (`setup`), and a clone brings the tracked `.pp` files, so `chat` uses only a home that `init` made on this machine: `init` appends a line `<sha256 of pp.json> <home real path>` to `pp-homes` in the code repo's git dir (`<repo>/.git/pp-homes`), which a clone can never contain. `repo` in `pp.json` is untrusted too and could name a fake bare repo the clone brought, so only a git dir whose real path has a `.git` component counts (git never checks out a path of that name). A home is trusted only while that exact line is present, so a `pp.json` changed later (by `git pull` or a merged PR) is untrusted again. On a fresh clone or after such a change `chat` refuses and prints the one-line `echo '<hash> <home>' >> '<repo>/.git/pp-homes'` that trusts the current version, after the operator has read `pp.json`; `pi-projects trust` prints `pp.json` and appends the same line. A pi session started in an untrusted home shows a status notice instead of going silent; in a running coordinator the pp tools refuse and polling pauses, with a status notice, while `pp.json` is untrusted. Only `pp.json` is hashed: `AGENTS.md` is prompt text, not code that runs. Old path-only lines never match and so count as untrusted. A PR that touches `.pp/` still needs the operator's OK, and the coordinator never runs `pi-projects trust` or edits `pp-homes` itself (coordinator guidance).

### 3.5 Operator reach

- Desktop and phone: the Rex pane (Rex app on mobile, `rex -S` for remote hosts).
- No push notifications in v1 (operator decision 2026-12-05). Add one later only if Rex alone proves not enough.

### 3.6 Rex mode (threads on remote hosts, opt-in)

- **Opt-in:** `pp.json` `hosts: { <rex host label>: { repo, home? } }` and `pp_thread_new(..., host)`. The coordinator sets up a host itself with the `pp-host-setup` skill (the only host recipe; logins and installs wait for the operator). Without `hosts` no new code runs and Rex is not needed; all remote code is in `src/rex.ts` and is reached only for a thread with `meta.host`. `worktree: false` is refused on a host.
- **Mirror:** the host keeps a mirror of the project home at `home` (default `~/.pp-remote/<repo name>`), same layout. There the thread is an ordinary local thread (its `meta.json` without `host`), so the host runs the existing code: `addWorktree` (with its fetch), `spawnWrapper`, pp-run, `sweepLost`, `stopThread` and `closeThread`. `meta.repo` and `meta.worktree` are paths on the host; `~` is kept as written and expanded there (Rex passes argv quoted).
- **Calls:** every call is `rex -S <host> --autostart=false run --wait --keep-open --focus=false -s pp -- pi-projects remote <op> <path> [now base]` through the host's login shell (where node, pi-projects and the agents are on `PATH`; never `--shell=none`), or `rex cp -r`. A `block:` line on stdout means the host ran the op and the exit code is its own; an empty stdout is Rex's or the transport's error (exit 1, 3 or 4), so the host is unreachable and may or may not have run it. Every block is kept open, read on failure (its screen is the error message) and closed: without `--keep-open`, a block that fails after its first moments closes itself and loses its screen (observed, Rex 0.1.0-preview.27). The operator creates the session `pp` once per host; a missing session is an error that names the command. All calls to one host go through one promise chain; `run` has a 60 s and `cp` a 120 s timeout.
- **Turn start:** `startTurn` is unchanged except that it does not spawn for a host; the caller then awaits `launch`: `remote mkdir`, one atomic `rex cp` of `meta.json` and the turn dir (prompt, `run.json`), then `remote launch`. The host refuses clock skew over 60 s and a turn dir that already has `pid` or `out.jsonl`, creates the worktree from the thread's base if missing, drops `setup` once `setup-done` exists there, picks claude's `--resume`/`--session-id` by its own session files, and spawns the wrapper (on Linux under a Rex systemd service, through `systemd-run --user --scope` when that works, because systemd kills a service's whole cgroup on restart and `setsid` does not leave it). A failure there removes the remote turn dir. Locally, a definite failure (a cp error or a non-zero op) removes the turn dir and fails the tool; a dropped connection after the push keeps the turn as running, since its wrapper may be running, and the host sweep or the grace settles it.
- **Poll:** fire-and-forget from the tick, per host at most every 30 s and never two at once: `remote sweep` (the host's `sweepLost`), then one `rex cp` pull per remote turn without a local result (out.jsonl, pid, result.json; atomic). The poller is the only local writer of a remote result. If a turn still has none 15 minutes after its deadline (host down, asleep or rebooted), the poller writes a lost result ("no result from host h"); a later remote result stays on the host; a host removed from `hosts` is no longer called, so its turns can only end this way, and stopping one is refused. An agy session id in a pulled result is copied to the local `meta.json`.
- **Stop and close:** `remote stop` and `remote close` run `stopThread` and `closeThread` on the host. If the host has no such thread or no running turn (a pi died mid-launch) and the turn is over 10 minutes old (another pi may still be launching it), stop pulls the turn once and, still without a result, writes the lost verdict ("host h never received the turn"). On an unreachable host, close still closes the thread locally and says that the worktree is left there.
- **Shown:** a remote turn is running until its result is pulled (no local pid check); `@host` in the thread rows and state lines; no PR dot (its branches are on the host). The thread prompt tells the agent to push at the end of every turn: the coordinator sees only pushed work.
- **Checked on a real host** (2026-12-06, `k8s-sandbox`: a gVisor pod, aarch64, Ubuntu 24.04, node 22, no systemd): the login `PATH`, a pi turn that commits and pushes, pi resuming on turn 2, claude's `--resume` swap, stop, clean close, a definite launch failure with its captured message, `ps -o lstart` liveness, no leaked blocks. A poll takes about 0.7 s; a 39 MB pull 4 s. Once, `rex cp` reported a completed push as cut off, so the push is retried once (a repeat merges the same files). **Not yet:** a turn surviving a Rex restart (Linux under systemd: with and without the scope), a reboot mid-turn, use over Tailscale, a macOS host.

## 4. Enforced in code (only these)

1. One git worktree per thread (when the thread has a worktree). The branch is kept; nothing is force-pushed or deleted automatically, and the worktree is removed only when clean, on close.
2. Every thread turn ends in exactly one `result.json`, also on timeout kill, crash or loss. It is written by temp file plus `link()`, and the first writer wins. Liveness is pid plus process start time.
3. No silent stop. Every result and due wake is reported to the coordinator at least once and is `handled` only after a run that saw it completed without error (persisted; re-reported at startup). A failed run gets one retry trigger every 5 minutes, at most 3, then a status-line flag. A handled result whose thread has no next step gets one nudge.
4. At most one running turn per thread (`mkdir turns/<n>`), and a project-wide cap on running turns (default 3).
5. A per-turn wall-clock deadline that kills the process group.
6. Every coordinator run started by the operator or by a wake, and every report and nudge, carries the current project state derived from files.
7. One coordinator per project home. The extension takes `coordinator.lock` (pid plus process start time) at session start and releases it at shutdown; a dead or pid-reused holder is taken over (removing the stale lock is serialised by `coordinator.lock.taking`, so two starters cannot both win), and `/new` and `/reload` keep it. A session that finds a live holder stays inert (no polling, no reports) and shows its pid in the status line; `pi-projects chat` refuses to start.

For a thread on a host (Rex mode, §3.6) these differ: (1) the worktree is created and removed on the host by the same code and clean rule; (2) the host writes one result as above, and locally there is one result, from an atomic pull or the poller's lost verdict at deadline + 15 min, which can be wrong for a host that comes back later; liveness is pid plus start time on the host, seen up to 30 s late; (3) reports arrive up to 30 s late; (4) a remote turn without a local result counts as running toward the project-wide cap, also while its host is unreachable; (5) the host's wrapper enforces the deadline, and if it dies, the orphaned agent is killed only by the host sweep, that is while the coordinator polls and reaches the host; the absolute deadline assumes the clocks agree (a launch with more than 60 s of skew is refused).

Everything else is prompt guidance in `AGENTS.md` and the extension's system-prompt addition (`pp_guide`, the built-in guide, or `<home>/SYSTEM.md` instead when it exists; read at every prompt build): do only quick tasks (status, a lookup of one or two tool calls, NOW.md, a short draft) and delegate the rest, the shortest useful reply by default (outcome plus any decision needed; no method, detail lists or restated reports) at goal level (no thread ids or branch names), one short line before the first tool call of a run (tool calls are hidden, so the chat would look frozen), when to delegate, how to brief ("done means"), rewrite `NOW.md` whole (very concise, only actionable lines: goals in progress, asks not yet threads, what waits on the operator; no status, history or standing rules; done entries deleted) when the operator gives or changes a goal, a report finishes one or it asks the operator for a decision (an open ask is one line: question, options, its pick; the coordinator auto-compacts without a turn beforehand), never read diffs or logs itself (start a thread), asking the operator with options, PR ownership, evidence before merging (`gh pr checks`), one retry of a failed turn, model and thinking by difficulty, routine progress in one line, memory hygiene. Thread prompts ask for a short final report (at most 15 lines; long detail goes in a file) because reports and `pp_read` cut at 4k characters. Wording is borrowed from Orca's bot and worker preambles.

## 5. Dropped from pi-projects-old, and what is kept

- **Dropped:**
  - `projectd`, the store, the operator socket, the outbox, the watchdog, `run_gen`;
  - RPC children and the in-child package;
  - faux and chaos testing;
  - cards, requests, modes and digest;
  - cost caps, provenance memory and trace export;
  - the T1-T4 tiers and the seams;
  - the six design docs.
- **Kept or reused:** prompt tone and briefing rules; the copied pi-tick helpers.
- pi-projects-old stays as it is, as a reference; nothing is migrated.

## 6. Size budget and process

- At most about 2,490 lines of source, including the copied helpers, and about 1,540 lines of tests. Exceeding the budget needs an explicit operator decision.
- This proposal is the one design page; decisions are a short list at its end. No multi-round adversarial reviews.
- Tests with a fake agent script cover:
  - the result writer (first writer wins);
  - the poller's claim and batching;
  - lost-turn detection;
  - timeout kill;
  - the one-turn-per-thread lock;
  - the settle check: one nudge per result, no continuation after an error or abort, the retry limit, re-report of unhandled results at startup;
  - `renderState`: the size cap, closed threads omitted, the thread lines in report and nudge;
  - Rex mode, with a fake `rex` that maps each host to a temp dir: launch, pull, resume, rollback, a dropped or hung connection, a down host, stop and close.

  One manual smoke run per real agent, and a manual amnesia test: a fresh session on a project mid-work is asked "what's next?" and must name every open thread's next step.

## 7. Risks and first spikes

| Risk | Spike (cheap) |
|---|---|
| Headless resume differs per agent (ids, flags, json, permissions) | Matrix for pi and claude first, about 1 h each: start with a chosen id, resume, kill mid-turn, resume again; record the flags. Done for pi and claude, including a real worktree, concurrent turns and kills mid-stream (issue #1) |
| `sendMessage` followUp + triggerTurn racing with the operator typing | Checked in pi 1.8.0 code: `isStreaming` is set synchronously at run start and `prompt()` re-checks it. Covered by the smoke run; the poller skips ticks during manual compaction |
| Background services escape the group kill (`opencode` without `--standalone`, `claude --bg`, `agy remote-control`) | Always use standalone or foreground flags; kill every process group in the descendant tree, listed before SIGTERM (pi and claude tool commands have their own). Self-daemonizing processes still escape |
| `agent_before_settle` continuation after an error is not blocked by pi (docs say it is) | The handler checks `outcome === "completed"`; the settle PR starts with a smoke run that forces a provider error and an Esc, checks that the report stays in the session (also when the first request errors) and that no loop starts |
| Coordinator pi not running: nothing polls | Accepted for v1. Thread turns are detached and results are on disk; unhandled results are re-reported at the next `session_start` |
| Coordinator context grows over weeks | State section, compaction, and `/new` by the operator; amnesia smoke test. Automatic rotation only if this proves insufficient |
| State section changes cost cache or context (the full section is re-sent per change; folded into the head on models without `supportsMidConvoSystemMessages`) | Spike: check the flag for the coordinator model, measure cache hits over 20 runs; keep the section at most 2k |
| `NOW.md` goes stale (guidance only) | Shown with its age to the model every run |
| A thread turn without output looks hung | `/pp` or Ctrl+Q; the deadline covers real hangs |
| Subscription terms for headless Claude use | Threads run the real `claude` binary; check the usage page after the first runs |

## 8. Decisions

1. A new repo named `pi-projects` (public). The previous attempt was renamed to `gscode1/pi-projects-old` and stays active as a reference. npm `pi-projects` belongs to someone else; publish as `@gscode1/pi-projects` (decided 2026-12-05).
2. The project home is a plain folder, not a nested git repo; `pp.json` points at the code repo(s). Default location `<repo>/.pp`. Git tracks only what the operator writes (`pp.json`, `AGENTS.md`, `.pi/settings.json`); `NOW.md`, memory and machine state are local unless the operator opts in (operator, 2026-12-05; narrows #156, where everything but machine state was tracked: unreviewed coordinator text would be published and the main checkout was never clean); the repo's `AGENTS.md` is kept out of the coordinator's prompt and referenced instead (operator and Fable, 2026-12-05).
3. Coordinator model `openai-codex` by default.
4. First agents pi and claude; agy added after its resume check (decision 13); opencode after its smoke runs (decision 27); codex once installed (decision 28).
5. pi-tick: copy about 250 lines; do not import or extract.
6. No push notifications in v1; Rex is the only operator channel (decided 2026-12-05).
7. Thread agents run without the operator's MCP servers and pi extensions by default, and claude without the operator's user settings; `agentArgs` in `pp.json` opts back in, per project and per agent (decided 2026-12-05; user settings added from the spike; agy MCP deny and pi without `--no-mcp`, which `agentArgs` could not undo, from #141).
8. No automatic session rotation in v1: the state section plus the operator's `/new` cover it (Fable review, 2026-12-05).
9. The CLI is `pi-projects` (`init`, `chat`, `system`), not `pp`, which clashes with existing binaries; `pp-run` is started as `node <absolute path>`, never through PATH (2026-12-05).
10. One coordinator per home, enforced by `coordinator.lock` in the extension (a second pi on the same home claimed t18's report and the operator never saw it) (2026-12-05).
11. Test budget raised from about 500 to about 800 lines; source stays at about 1,500 (operator, 2026-12-05). The tests grew from bug fixes worth keeping.
12. Source budget raised from about 1,500 to about 1,600 lines; tests stay at about 800 (operator, 2026-12-05). The source grew from bug fixes.
13. agy added as a third agent; its conversation id comes from the `init` event so a killed first turn keeps it. Research threads (no worktree) are refused for agy, which cannot ignore context files. Source budget raised from about 1,600 to about 1,650 lines; tests stay at about 800 (operator, 2026-12-05).
14. PR/CI status in the footer (one widget row per open thread below the editor, led by the thread title (24 chars max, id if untitled) and the thread's agent, at most 8 then "+N more"; wakes and errors show in the status line only when present) is built in with `gh`, held in memory only (no files, not in `renderState` or reports, so §4 item 6 is unchanged); errors clear it silently and retry after 10 min. Source budget raised to about 1,700 lines and tests to about 825 (operator, 2026-12-05).
15. The coordinator replaces pi's footer (`setFooter`, only while active) to drop token and cost stats; folder, branch, model, context usage and statuses stay. Source budget raised to about 1,725 lines (operator, 2026-12-05).
16. Test budget raised to about 875 lines (operator, 2026-12-05).
17. Source budget raised from about 1,725 to about 1,750 lines; tests stay at about 875 (operator, 2026-12-05). The source grew from the batch C bug fixes.
18. `/pp thread [id]`, the extension's only command, watches a thread's current or last turn live and read-only (§3.2). Source budget raised from about 1,750 to about 1,850 lines and tests from about 875 to about 1,000 (operator, 2026-12-05).
19. Terms: a *thread* is the unit of work (a goal, its turns, its worktree); its *agent* is the CLI that runs it (pi, claude, agy, opencode, codex). Docs, prompts and code use only these two words for it (operator, 2026-12-05).
20. Ctrl+Q opens the thread viewer and Tab cycles through the open threads inside it (§3.2). Plain `/pp` and `/pp threads` open the selector too and ids are completed, because the operator rarely knows a thread's id. Ctrl+Q is the only Ctrl+letter that pi 1.8.0 leaves unbound on macOS and Linux and that a terminal does not turn into another key (Ctrl+H, I and M are Backspace, Tab and Enter), so any terminal app, including a phone's, can send it. No per-row quick keys (Ctrl+digit needs the Kitty keyboard protocol, Alt is awkward on a phone) and no click-to-open (pi routes mouse events to components only in fullscreen mode).
21. A home is trusted by its path and the sha256 of its `pp.json`, not by path alone: a `pp.json` that changed after trust (pull, merged PR) is untrusted until the operator trusts it again (§3.4). `AGENTS.md` is not hashed (operator, 2026-12-05). Source went from 1,852 to 1,855 lines, slightly over the 1,850 budget, accepted by the operator.
22. Source budget raised from about 1,850 to about 1,900 lines; tests stay at about 1,000 (operator, 2026-12-05). Source was at 1,861 after the model/effort footer change.
23. Test budget raised from about 1,000 to about 1,100 lines, after regression tests for real bugs (operator, 2026-12-05).
24. Rex mode: threads can run on remote hosts through the `rex` CLI, opt-in per project (`hosts`) and per thread (`host`); local mode is unchanged and needs no Rex (§3.6). From the t107 spike and the t108 review: a mirror home on the host that reuses the local code, the poller as the only local writer, a definite vs ambiguous launch, the operator creates the session `pp`, no version check, the absolute deadline with a skew check. Source budget raised from about 1,900 to about 2,100 lines and tests from about 1,100 to about 1,250 (operator, 2026-12-06).
25. One coordinator skill, `pp-host-setup`, delivered by the extension through `resources_discover` (§3.2), is the single recipe for setting up a Rex host; the README points to it. No `pi-projects host setup` command: most of the steps are operator approvals and logins (Fable review t110; operator, 2026-12-06).
26. Reports, wakes and retries show in the coordinator chat as one dim marker line (kind, thread titles, time) through a message renderer; the model's context is unchanged and "Checking." stays (t112 option A; operator, 2026-12-06). Source budget raised from about 2,100 to about 2,150 lines.
27. opencode added as a fourth agent (#180): pp picks a `ses_` session id, the operator's global opencode config is not loaded, research threads are refused as for agy, and `thinking` becomes the model variant. Checked with real turns (start, resume, deadline kill) on `anthropic/claude-haiku-5-5`. Source budget raised from about 2,150 to about 2,250 lines and tests from about 1,250 to about 1,300 (operator, 2026-12-06).
28. codex added as a fifth agent (#186): codex assigns the session id (read from `thread.started`, as for agy), the operator's `config.toml` is not loaded, it runs without sandbox, research threads are refused. Checked with real turns (start, resume) through `newThread`/`startTurn` on `gpt-6-luna` at medium effort (codex 0.174.0, 2026-12-06). Fits the budget of decision 27: source 2,220 lines, tests 1,300.
29. `/pp view [path]` shows a file in the thread viewer overlay, picked from the files open local threads changed since `base` or by path; `f` in the thread viewer picks one of the shown thread's files; markdown renders with pi's `Markdown` component (t114 option B; no external extension). Source budget raised from about 2,250 to about 2,300 lines and tests from about 1,300 to about 1,330 (operator, 2026-12-06).
30. `<home>/SYSTEM.md`, if present, replaces the built-in guide as `pp_guide`; `pi-projects system [dir]` writes the default there and refuses to overwrite (#193, operator, 2026-12-06). A replaced guide gets no later guide updates. `init` is unchanged and a home made earlier needs `!SYSTEM.md` in its `.gitignore` to commit it. Source 2,295 lines (within budget), tests 1,351; test budget raised from about 1,330 to about 1,360 (operator, 2026-12-06).
31. `/pp view` lists changed files as a collapsible tree tagged by thread and committed/uncommitted (#195); a file several threads changed is one row, and Enter asks whose version to open. A full repo explorer was rejected: threads' changes live in their own worktrees. Source 2,358 lines, tests 1,363; budgets raised to about 2,360 and 1,365 (operator, 2026-12-06).
32. Budgets raised to about 2,450 lines of source and about 1,450 of tests (operator, 2026-12-06). The growth came from the five review fixes: fail reasons, the report cap, the `pp.json` trust notice, the pi version warning and the `init` base check (default `origin/HEAD`'s branch, verified with `git rev-parse`, refused with a hint otherwise).
33. `pp_wake` takes an optional `command` (#208): it runs in the background and wakes the coordinator as soon as it exits, `at` being the latest time; the guide forbids any bash call over about 20 s. No new tool, file format, state or report kind (proposal: t130). A cap on bash in code was not added. Source 2,424 lines; test budget raised from about 1,450 to about 1,470 (operator, 2026-12-06).
34. The bug-hunt fixes (#212-#219: trust list only in a real `.git` dir, viewer read guard, Esc-dropped report resend, brief on a fresh session, removed Rex host, stop/deadline cause, PR polling on a missing repo, submodule checkout) put source at 2,449 lines and tests at 1,506; budgets raised to about 2,460 and 1,510 (operator, 2026-12-06).
35. Bug hunt 2 fixes (#230-#236: every finished turn is reported even with a bad result.json or marker, pp tools refuse a pp.json changed after trust, setup runs in a subshell, pp_stop settles a remote turn its host never received, a command wake is limited to 24 days, init refuses a non-plain base, a thread keeps its own base) put source at 2,483 lines and tests at 1,535; budgets raised to about 2,490 and 1,540 (operator, 2026-12-06).
